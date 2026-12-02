import { streamWithRetry } from './api.js';
import { normalizeUsage } from './cost.js';
import { db } from './db.js';
import { activeChatReply } from './deeptalk-window.js';
import { canCheckFlexTools } from './flex-tool-check.js';
import { LEGACY_MEMORY_KEY, LONG_TERM_KEYS, LONG_TERM_KEY, PENDING_MEMORY_KEY, contentUpdatedAt, memoryFingerprint,
  memoryFingerprintTerms } from './long-term-memory-data.js';
import { localNow, longTermMemoryFromValues, memorySourceHash, readLongTermForRecall, readLongTermMemory } from './long-term-memory.js';
import { canAutoUseLongTerm, fitLongTermAlways } from './long-term-memory-recall.js';
import { COMMIT_MEMORY, LONG_TERM_WRITE_KIND, PROPOSE_MEMORY, WRITE_RULES, eligibleLongTermText,
  estimateWriterInput, forbidsAutoMemory, longTermWriteLimits } from './long-term-write-rules.js';
import { getRelay } from './relay.js';
import { stripReasoning } from './reasoning.js';
import { uid } from './util.js';

const SETTINGS_KEY = 'deeptalk.v1.settings';
const turnKey = id => 'deeptalk.v1.turn.' + id;
const deadlineMs = 60_000;
const summaryBudget = 1500;
const safeText = (value, limit) => typeof value === 'string' && value.trim().length <= limit ? value.trim() : '';

function overlap(a, b) {
  const terms = new Set(b);
  return a.filter(term => terms.has(term)).length;
}

function tombstoneMatches(tombstones, content, tags) {
  const fingerprint = memoryFingerprint(content);
  const terms = memoryFingerprintTerms(content);
  return tombstones.some(row => {
    if (row.fingerprint === fingerprint) return true;
    const oldTerms = row.fingerprint_terms || [];
    const common = overlap(terms, oldTerms);
    const similarity = common * 2 / (terms.length + oldTerms.length);
    return common >= 4 && (similarity >= 0.8 || (similarity >= 0.7 && overlap(tags, row.tags || []) > 0));
  });
}

function summary(entries, proposals) {
  const active = entries.filter(canAutoUseLongTerm);
  const pack = row => ({ id: row.id, content: row.content });
  if (estimateWriterInput(active.map(pack)) <= summaryBudget) return active.map(pack);
  const clues = memoryFingerprintTerms(proposals.map(row => row.content).join(' '));
  const tags = [...new Set(proposals.flatMap(row => row.tags))];
  const ranked = active.map(row => ({ row, score: overlap(clues, memoryFingerprintTerms(row.content)) +
    overlap(tags, row.tags || []) * 3 })).sort((a, b) => b.score - a.score || a.row.id.localeCompare(b.row.id));
  const result = [];
  for (const { row } of ranked) {
    const next = pack(row);
    if (estimateWriterInput([...result, next]) <= summaryBudget) result.push(next);
  }
  return result;
}

function readCalls(result, allowed) {
  const calls = result.toolCalls || [];
  if (result.flagged || result.truncated || (result.finish === 'tool_calls' && !calls.length) || calls.length > 2)
    throw new Error('无法读取写入工具返回');
  const seen = new Set();
  return calls.map(call => {
    const { id, function: fn } = call;
    if (!/^[\w-]{1,160}$/.test(id || '') || seen.has(id) || fn?.name !== 'save_long_term_memory' ||
      typeof fn.arguments !== 'string' || fn.arguments.length > 6000) throw new Error('写入工具参数无效');
    const args = JSON.parse(fn.arguments);
    if (!args || Array.isArray(args) || typeof args !== 'object' || Object.keys(args).some(key => !allowed.includes(key)))
      throw new Error('写入工具参数无效');
    seen.add(id);
    return { wire: { id, type: 'function', function: { name: fn.name, arguments: fn.arguments } }, id, args };
  });
}

function proposalFrom({ args, id }, turn) {
  const content = safeText(args.content, 600);
  const reason = safeText(args.reason, 120);
  const evidence = safeText(args.evidence, 500);
  if (!content || !reason || !evidence || !Array.isArray(args.tags) || args.tags.length < 1 || args.tags.length > 4 ||
      !args.tags.every(tag => safeText(tag, 24)) || !['normal', 'always'].includes(args.suggested_mode))
    throw new Error('长期记忆提案不完整');
  if (evidence.length < 5 || !turn.text.includes(evidence) || forbidsAutoMemory(evidence) ||
      forbidsAutoMemory(content) || memoryFingerprint(content) === memoryFingerprint(evidence)) return null;
  const restated = /^(?:我确认|我允许|请|可以)(?:你|把这条|你把这条)?重新(?:记住|保存|写入)(?:这条)?\s*[：:]\s*(.+)$/su.exec(turn.text)?.[1];
  return { id, content, reason, evidence: Array.from(evidence).slice(0, 150).join(''),
    tags: [...new Set(args.tags.map(tag => tag.trim()))],
    allowRestore: !!restated?.includes(evidence),
    injection_mode: turn.sensitiveTopics?.length ? 'manual_only'
      : /(?:请|帮我|把这条|以后).{0,12}(?:常驻|置顶)/u.test(evidence) ? args.suggested_mode : 'normal' };
}

function decisionFrom({ args }, proposals, targets) {
  const proposal = proposals.get(args.proposal_id);
  const operation = args.operation;
  const changesOld = operation === 'MERGE' || operation === 'SUPERSEDE';
  if (!proposal || !['SKIP_DUPLICATE', 'CREATE', 'MERGE', 'SUPERSEDE'].includes(operation) ||
      (changesOld ? !targets.has(args.target_id) : args.target_id != null)) throw new Error('长期记忆裁决无效');
  const replacement = args.content == null ? '' : safeText(args.content, 600);
  if ((args.content != null && !replacement) || (operation === 'MERGE' && !replacement) ||
      (replacement && (!changesOld || forbidsAutoMemory(replacement)))) throw new Error('替代正文无效');
  return { proposal, operation, target: changesOld ? targets.get(args.target_id) : null,
    content: replacement || proposal.content };
}

function unchangedSource(turn, original, replyId) {
  const reply = activeChatReply(turn);
  return turn?.text === original.text && !turn?.excludeContext && reply?.id === replyId && reply.status === 'done' &&
    !reply.flagged && JSON.stringify(turn.sensitiveTopics || []) === JSON.stringify(original.sensitiveTopics || []);
}

function writerRound(turn, current = false) {
  const reply = activeChatReply(turn);
  const assistant = !turn.sensitiveTopics?.length && !reply.refs?.length && reply.memorySearch?.status !== 'hit'
    ? stripReasoning(reply.text) : '';
  return { ...(current ? { current_user: turn.text } : { user: turn.text }), ...(assistant && { assistant }) };
}

function duplicate(entries, content) {
  const fingerprint = memoryFingerprint(content);
  return entries.some(row => row.status === 'active' && memoryFingerprint(row.content) === fingerprint);
}

async function commitMemory(original, reply, decisions, signal, report) {
  const replyId = reply.id;
  const [userTextHash, replyTextHash] = await Promise.all([memorySourceHash(original.text), memorySourceHash(reply.text)]);
  const source = { turnId: original.id, replyId, capturedAt: Date.now(), userTextHash, replyTextHash };
  return db.kvUpdate([SETTINGS_KEY, turnKey(original.id), ...LONG_TERM_KEYS], values => {
    const turn = values[turnKey(original.id)];
    if (signal.aborted || values[SETTINGS_KEY]?.autoWriteLongTermMemory === false ||
        !unchangedSource(turn, original, replyId) || activeChatReply(turn).text !== reply.text)
      return { values: {}, result: { ...report, status: 'skipped' } };
    let { entries, pending, tombstones } = longTermMemoryFromValues(values);
    const changed = [];
    const candidates = [];
    for (const { proposal, operation, target, content } of decisions) {
      if (operation === 'SKIP_DUPLICATE' || duplicate(entries, content) || (target && duplicate(entries, proposal.content)) ||
        (!proposal.allowRestore && (tombstoneMatches(tombstones, proposal.content, proposal.tags) ||
          tombstoneMatches(tombstones, content, proposal.tags)))) continue;
      const current = target && entries.find(row => row.id === target.id);
      if (target && (!current || !canAutoUseLongTerm(current))) continue;
      const now = localNow();
      const { content: _draft, id: _proposalId, allowRestore: _allowRestore, evidence, ...metadata } = proposal;
      const row = { ...metadata, id: uid(), content, created_at: now, updated_at: now, content_updated_at: Date.now(), source_turn_ids: [turn.id],
        sources: [{ ...source, evidence }],
        ...(turn.sensitiveTopics?.length && { sensitiveTopics: turn.sensitiveTopics }) };
      if (operation === 'MERGE') {
        row.source_turn_ids = [...new Set([...(current.source_turn_ids || []), turn.id])];
        row.sources = [...(current.sources || []), ...row.sources];
        if (current.legacy) row.legacy = current.legacy;
      }
      if (current?.user_locked || current?.user_edited || (current && row.injection_mode === 'manual_only')) {
        if (!pending.some(item => item.target_id === current.id && memoryFingerprint(item.content) === memoryFingerprint(content))) {
          pending = [...pending, { ...row, type: 'conflict_candidate', target_id: current.id }];
          candidates.push(row.id);
        }
        continue;
      }
      if (current && (current.content !== target.content || current.updated_at !== target.updated_at)) continue;
      if (current) entries = entries.map(item => item === current ? { ...item, status: 'superseded',
        superseded_reason: operation === 'MERGE' ? 'merged' : 'outdated', replaced_by_id: row.id,
        content_updated_at: contentUpdatedAt(item) } : item);
      const record = { ...row, status: 'active', user_edited: false, user_locked: false };
      entries = [...entries, fitLongTermAlways(entries, record, values[SETTINGS_KEY])];
      changed.push({ id: row.id, operation });
    }
    const result = { ...report, status: changed.length ? 'saved' : candidates.length ? 'pending' : 'no_change', changed, candidates };
    const storedTurn = withReport(turn, replyId, result);
    return { values: { ...(changed.length && { [LONG_TERM_KEY]: entries }),
      ...(candidates.length && { [PENDING_MEMORY_KEY]: pending }), [turnKey(turn.id)]: storedTurn }, result };
  });
}

function withReport(turn, replyId, report) {
  return { ...turn, replies: turn.replies.map(reply => reply.id === replyId ? { ...reply, longTermWrite: report } : reply) };
}

export async function runLongTermWriter({ turn, replyId, conn, history, foreground, reportUsage, onUpdate }) {
  const reply = turn.replies.find(item => item.id === replyId);
  if (!reply || !foreground || !unchangedSource(turn, turn, reply.id) || reply.refs?.some(ref => ref.story) ||
      !eligibleLongTermText(turn.text) || !canCheckFlexTools(conn) || conn.stream === false) return;
  if (conn.viaRelay && (await getRelay()).on) return;
  const key = turnKey(turn.id);
  const started = Date.now();
  const controller = new AbortController();
  const signal = controller.signal;
  const counts = { requests: 0, input: 0, output: 0, estimated: false };
  const report = status => ({ ...counts, status, started, ms: Date.now() - started,
    totalRequests: foreground.requests + counts.requests,
    totalInput: foreground.input + counts.input, totalOutput: foreground.output + counts.output,
    estimated: foreground.estimated || counts.estimated });
  const startedReport = await db.kvUpdate([key, SETTINGS_KEY], values => {
    const current = values[key];
    if (values[SETTINGS_KEY]?.autoWriteLongTermMemory === false || !unchangedSource(current, turn, reply.id) ||
        activeChatReply(current).longTermWrite) return { values: {}, result: null };
    const updated = withReport(current, reply.id, report('checking'));
    return { values: { [key]: updated }, result: updated };
  }).catch(() => { onUpdate(withReport(turn, reply.id, report('failed'))); return null; });
  if (!startedReport) return;
  onUpdate(startedReport);

  const timer = setTimeout(() => controller.abort('timeout'), deadlineMs);
  let status = 'no_change';
  let committed = false;
  try {
    const previous = await db.kvGetMany(history.slice(-3).map(item => turnKey(item.id)));
    const recent = [...previous.filter(item => item && !item.excludeContext && !item.manualOnly && !item.sensitiveTopics?.length &&
      activeChatReply(item)?.status === 'done').map(item => writerRound(item)), writerRound(turn, true)];
    const messages = [{ role: 'user', content: JSON.stringify({ recent }) }];
    const post = async (tools, toolMessages = []) => {
      if (signal.aborted) throw new Error('长期记忆判断超时');
      const [settings, source] = await db.kvGetMany([SETTINGS_KEY, key]);
      if (settings?.autoWriteLongTermMemory === false || !unchangedSource(source, turn, reply.id)) return { stopped: true };
      const limits = longTermWriteLimits(settings);
      const maxTokens = 1200;
      const estimated = estimateWriterInput({ system: WRITE_RULES, messages, toolMessages, tools });
      if (report().totalRequests >= limits.requests ||
          foreground.budgetInput + counts.input + estimated > limits.input) return { budget: true };
      const phaseStarted = Date.now();
      let posted = false;
      const request = { system: WRITE_RULES, messages, tools, toolMessages, parallelToolCalls: true, maxTokens,
        reasoningEffort: 'low', signal, direct: true, retainErrorUsage: true,
        onPost: () => { posted = true; counts.requests += 1; } };
      let result;
      try {
        result = await streamWithRetry(conn, request, { retries: 0, allowCompatibilityRetry: false,
          requestKind: LONG_TERM_WRITE_KIND });
      } catch (error) {
        if (posted) {
          const usage = normalizeUsage(error.usage, { inChars: estimated });
          counts.input += usage.est ? estimated : usage.input;
          counts.output += usage.output || 0;
          counts.estimated ||= usage.est;
          void reportUsage({ failed: true, usage: error.usage }, request, reply.id + ':write-' + counts.requests,
            Date.now() - phaseStarted).catch(() => {});
        }
        throw error;
      }
      const usage = normalizeUsage(result.usage, { inChars: estimated });
      counts.input += usage.est ? estimated : usage.input;
      counts.output += usage.est ? estimateWriterInput(result.toolCalls || result.text || '') : usage.output;
      counts.estimated ||= usage.est;
      void reportUsage(result, request, reply.id + ':write-' + counts.requests, Date.now() - phaseStarted).catch(() => {});
      return result;
    };

    const first = await post(PROPOSE_MEMORY);
    if (first.stopped || first.budget) status = first.budget ? 'budget' : 'skipped';
    else {
      const calls = readCalls(first, ['content', 'tags', 'reason', 'suggested_mode', 'evidence']);
      if (calls.length) {
        const state = await readLongTermMemory();
        const proposals = new Map();
        for (const call of calls) {
          const proposal = proposalFrom(call, turn);
          if (proposal && (proposal.allowRestore || !tombstoneMatches(state.tombstones, proposal.content, proposal.tags)) &&
              !duplicate(state.entries, proposal.content)) proposals.set(call.id, proposal);
        }
        if (proposals.size) {
          const legacy = await db.kvGet(LEGACY_MEMORY_KEY, {});
          const { longTerm } = await readLongTermForRecall(legacy, state);
          const active = summary(longTerm, [...proposals.values()]);
          const targets = new Map(state.entries.filter(row => active.some(item => item.id === row.id)).map(row => [row.id, row]));
          const toolMessages = [{ role: 'assistant', content: null, tool_calls: calls.map(call => call.wire) },
            ...calls.map(({ id }, i) => ({ role: 'tool', tool_call_id: id, content: JSON.stringify({
              ...(proposals.has(id) ? { status: 'ready', proposal_id: id } : { status: 'skip' }),
              ...(i === 0 && { active, instruction: '这份 active 简表供本批所有 ready 提案裁决。' }),
            }) }))];
          const second = await post(COMMIT_MEMORY, toolMessages);
          if (second.stopped || second.budget) status = second.budget ? 'budget' : 'skipped';
          else {
            const decisions = readCalls(second, ['proposal_id', 'operation', 'target_id', 'content'])
              .map(call => decisionFrom(call, proposals, targets));
            if (new Set(decisions.map(item => item.proposal.id)).size !== decisions.length) throw new Error('收到重复裁决');
            if (decisions.length) {
              const result = await commitMemory(turn, reply, decisions, signal, report());
              status = result.status;
              committed = status !== 'skipped';
            }
          }
        }
      }
    }
  } catch {
    status = signal.aborted ? 'timeout' : 'failed';
  } finally {
    clearTimeout(timer);
    if (committed) {
      const latest = await db.kvGet(key);
      onUpdate(latest || withReport(turn, reply.id, report(status)));
    } else {
      const updated = await db.kvUpdate([key], values => {
        const current = values[key];
        if (!current?.replies.some(item => item.id === reply.id)) return { values: {}, result: null };
        const updated = withReport(current, reply.id, report(status));
        return { values: { [key]: updated }, result: updated };
      }).catch(() => withReport(turn, reply.id, report('failed')));
      if (updated) onUpdate(updated);
    }
  }
}
