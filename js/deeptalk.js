import { CHAT_ORGANIZE_JOB, db } from './db.js';
import { appendOrganizerPreferences, longTermMemoryFromValues, readLongTermMemory, readLongTermForRecall } from './long-term-memory.js';
import { findLongTermMemory, formatLongTermHits } from './long-term-memory-recall.js';
import { LONG_TERM_KEYS, PENDING_MEMORY_KEY } from './long-term-memory-data.js';
import { runLongTermWriter } from './long-term-writer.js';
import { estimateWriterInput, LONG_TERM_WRITE_KIND, longTermWriteLimits } from './long-term-write-rules.js';
import { getConnections, canUseMemoryConnection } from './state.js';
import { streamWithRetry, supportsReasoningEffort, supportsVisionInput, guessFormat } from './api.js';
import { createPhoneMediaAdapter } from './phone/media-adapter.js';
import { deleteVisionUploads, uploadVisionImages, visionSelection, readVisionImages, MAX_VISION_IMAGES,
  visionPlaceholder, VISION_LINE_REQUIRED } from './deeptalk-images.js';
import { cancelRelayJob } from './relay.js';
import { normalizeUsage, computeCost, recordUsage, getRequestLog, CUR } from './cost.js';
import { uid, APP_VERSION } from './util.js';
import { buildDeepTalkContext, formatChatTimeContext, isRecallFeedback, recallContextKey, sensitiveTopics } from './deeptalk-context.js';
import { activeChatReply, CHAT_IDLE_GAP, chatInputCalibration, chatRoundReply, MAX_CHAT_ROUNDS,
  pendingChatOrganization, withChatWindow } from './deeptalk-window.js';
import { editMaterial, mergeMaterials } from './deeptalk-materials.js';
import { appendTimeline, memoryDay, migrateTimeline, TIMELINE_VERSION } from './deeptalk-timeline.js';
import { findHistoryHits, formatHistoryHits, historyExpansionInput, historyExpansionTerms, HISTORY_MISS,
  planHistoryRecall } from './deeptalk-history.js';
import { searchWeb, webSearchCall, WEB_SEARCH_KIND, WEB_SEARCH_TOOL } from './deeptalk-web-search.js';
import { MEMORY_SEARCH_TOOL, memorySearchCall, memorySearchLimit } from './deeptalk-search-tool.js';
import { TOPIC_RECALL_KIND, canSelectTopic, readStoryKeywordVariants, readTopicChoices, storyKeywordExpansionInput,
  topicSelectionInput } from './deeptalk-topics.js';
import { chatStoryReferences, findChatStoryReferences } from './deeptalk-story-recall.js';
import { maintainStoryIndexes, planStoryRoute, readStoryIndexes, readStoryRoute, storyRouteInput, storyRouteHints,
  STORY_INDEX_KIND, STORY_ROUTE_KIND } from './deeptalk-story-index.js';

const PREFIX = 'deeptalk.v1.';
const SETTINGS_KEY = PREFIX + 'settings';
const MATERIALS_KEY = PREFIX + 'materials';
const THREAD_KEY = PREFIX + 'thread';
const MEMORY_USAGE_KEY = PREFIX + 'memoryUsage';
export const MEMORY_KEY = PREFIX + 'memory';
const MEMORY_MIGRATION_BACKUP = PREFIX + 'memoryBeforeTimeline';
const emptyMemory = () => ({ entries: [], snapshot: [], processed: [], omitted: [], mutedContexts: [] });
export const EFFORT_LABELS = Object.freeze({ default: '接口默认', low: '轻松', medium: '标准', high: '深入', xhigh: '极深', max: '最大' });
const CHAT_KIND = '日常聊天';
export const MEMORY_KIND = '日常记忆整理';
const REWRITE_KIND = '重写日常回复';
const RETRY_KIND = '重试日常回复';
const RESUME_KIND = '接回日常回复';
const STORY_RESEARCH_KIND = '重搜';
const HISTORY_RESEARCH_KIND = '聊天原文扩词';
const HISTORY_TOOL_KIND = '日常聊天自主检索';
const CHAT_LABEL = '聊天回复';
const REPEAT_LABEL = '重写 / 重试';
const MEMORY_LABEL = '整理记忆';
const AUXILIARY_LABELS = { [MEMORY_KIND]: MEMORY_LABEL, [TOPIC_RECALL_KIND]: TOPIC_RECALL_KIND,
  [STORY_INDEX_KIND]: STORY_INDEX_KIND, [STORY_ROUTE_KIND]: '路由', [STORY_RESEARCH_KIND]: STORY_RESEARCH_KIND,
  [HISTORY_RESEARCH_KIND]: HISTORY_RESEARCH_KIND, [LONG_TERM_WRITE_KIND]: LONG_TERM_WRITE_KIND, [WEB_SEARCH_KIND]: WEB_SEARCH_KIND };
const REQUEST_LABELS = {
  [CHAT_KIND]: CHAT_LABEL, [REWRITE_KIND]: '重写回复', [RETRY_KIND]: '重试回复',
  [RESUME_KIND]: '接回回复', [HISTORY_TOOL_KIND]: '检索后作答', ...AUXILIARY_LABELS,
};
export const MAX_USER_CHARS = 24_000;
const RECALL_LIMIT = 30_000;
const WEB_TOOL_RESERVE = 8000; // Tool schemas, query, bounded summary and source URLs.
const turnKey = id => PREFIX + 'turn.' + id;
const defaultSettings = { connectionId: '', efforts: {}, memoryConnectionId: '', webSearchConnectionId: '', autoMemory: false, autoTopics: false,
  autoStoryRecall: false, autoSearchMemory: true, autoWriteLongTermMemory: true, storyRecallScope: 'all', storyRecallIds: [] };

export const deepTalkSettings = async () => ({ ...defaultSettings, ...await db.kvGet(SETTINGS_KEY, {}) });
export const deepTalkMaterials = () => db.kvGet(MATERIALS_KEY, {});
export async function deepTalkMemory() {
  const current = await db.kvGet(MEMORY_KEY, emptyMemory()) ?? emptyMemory();
  if (current.timelineVersion === TIMELINE_VERSION) return current;
  try {
    return await db.kvUpdate([MEMORY_KEY, MEMORY_MIGRATION_BACKUP], stored => {
      const original = stored[MEMORY_KEY];
      if (original?.timelineVersion === TIMELINE_VERSION) return { values: {}, result: original };
      const memory = migrateTimeline({ ...emptyMemory(), ...original });
      const values = { [MEMORY_KEY]: memory };
      if (original && !Object.hasOwn(stored[MEMORY_MIGRATION_BACKUP] || {}, 'memory')) {
        values[MEMORY_MIGRATION_BACKUP] = { memory: original };
      }
      return { values, result: memory };
    });
  } catch {
    return { ...current, timelineMigrationFailed: true };
  }
}
export const deepTalkConnections = async () => (await getConnections()).filter(canUseMemoryConnection);
export const selectedReply = activeChatReply;
export const usedStoryRecall = turn => selectedReply(turn)?.refs?.some(ref => ref.story === true);

export async function saveDeepTalkSettings(patch) {
  const result = await db.kvUpdate([SETTINGS_KEY], stored => {
    const before = { ...defaultSettings, ...stored[SETTINGS_KEY] };
    const settings = { ...before, ...patch, efforts: { ...before.efforts, ...patch.efforts } };
    return { values: { [SETTINGS_KEY]: settings }, result: settings };
  });
  if (['autoStoryRecall', 'memoryConnectionId', 'storyRecallScope', 'storyRecallIds'].some(key => key in patch)) {
    try { window.dispatchEvent(new Event('moyu:story-index-refresh')); } catch {}
  }
  return result;
}

export async function saveDeepTalkMaterials(documents) {
  return db.kvUpdate([MATERIALS_KEY], stored => {
    const result = mergeMaterials(stored[MATERIALS_KEY] || {}, documents);
    return { values: result.changed ? { [MATERIALS_KEY]: result.materials } : {}, result };
  });
}

export async function updateDeepTalkMaterial(slot, update) {
  return db.kvUpdate([MATERIALS_KEY], stored => {
    const materials = { ...stored[MATERIALS_KEY] };
    if (!materials[slot]) throw new Error('请先导入资料');
    materials[slot] = update(materials[slot]);
    return { values: { [MATERIALS_KEY]: materials }, result: materials };
  });
}

export const saveMaterialEdit = (slot, baseId, sectionId, text, manualOnly) =>
  updateDeepTalkMaterial(slot, record => editMaterial(record, baseId, sectionId, text, manualOnly, uid()));

export const restoreMaterialEdition = (slot, id) => updateDeepTalkMaterial(slot, record => {
  if (record.original.id !== id && !record.editions.some(edition => edition.id === id)) throw new Error('找不到这个版本');
  return { ...record, currentId: record.original.id === id ? null : id };
});

export async function readDeepTalkThread({ count = 30, before } = {}) {
  const ids = await db.kvGet(THREAD_KEY, []);
  const end = Number.isInteger(before) ? Math.min(before, ids.length) : ids.length;
  const start = Math.max(0, end - count);
  const turns = await db.kvGetMany(ids.slice(start, end).map(turnKey));
  return { turns: turns.filter(Boolean), start, total: ids.length };
}

function turnAtCutoff(turn, cutoff) {
  const replies = turn.replies?.filter(reply => (reply.at ?? turn.at) <= cutoff) || [];
  const selectedId = replies.some(reply => reply.id === turn.selectedId) ? turn.selectedId : replies.at(-1)?.id;
  return { ...turn, replies, selectedId };
}

async function prepareChatWindow({ thread, history, settings, conn, at, userMessageAt = at, idleAllowed, signal, originalOnly, ...options }) {
  const state = originalOnly ? null : await readLongTermMemory().catch(() => null);
  const memory = state && await readLongTermForRecall(options.memory, state).catch(() => null);
  const context = buildDeepTalkContext({ ...options, memory: originalOnly ? {} : memory || { ...options.memory, entries: [] },
    turns: history, longTermSettings: settings, at, prepareOnly: true });
  const time = formatChatTimeContext(at, history.at(-1)?.at, { timeZone: settings.timeZone, userMessageAt });
  context.messages[0].content = time + '\n\n' + context.messages[0].content;
  const known = memorySourceIds(options.memory, { longTerm: state });
  const earlier = [];
  let pendingOutside = 0;
  let eligible = history.filter(turn => chatRoundReply(turn, context.activeSensitive)).length;
  if (thread.start) {
    const ids = await db.kvGet(THREAD_KEY, []);
    for (let end = thread.start; end > 0 && !signal?.aborted; end -= 100) {
      let keys = ids.slice(Math.max(0, end - 100), end);
      if (eligible >= MAX_CHAT_ROUNDS) keys = keys.filter(id => !known.has(id));
      const page = await db.kvGetMany(keys.map(turnKey));
      for (const stored of page.reverse()) {
        if (!stored) continue;
        const turn = originalOnly ? turnAtCutoff(stored, at) : stored;
        if (eligible < MAX_CHAT_ROUNDS && chatRoundReply(turn, context.activeSensitive)) {
          earlier.push(turn);
          eligible++;
        } else if (pendingChatOrganization(turn, known)) pendingOutside++;
      }
    }
  }
  const hardLimit = Number(conn?.contextLimitTokens);
  return withChatWindow(context, [...earlier.reverse(), ...history], {
    target: settings.inputTokenBudget, minRounds: settings.minContextRounds, known, pendingOutside,
    calibration: conn ? chatInputCalibration(thread.turns, conn, guessFormat(conn)) : {},
    idle: idleAllowed && at - history.at(-1)?.at > CHAT_IDLE_GAP,
    ...(Number.isSafeInteger(hardLimit) && hardLimit > 0 && { hardLimit }),
    outputLimit: Number(conn?.maxTokens) || 8000,
  });
}

export async function* readDeepTalkPages({ beforeTurnId, skipLast = 0, signal } = {}) {
  const ids = await db.kvGet(THREAD_KEY, []);
  const boundary = beforeTurnId ? ids.indexOf(beforeTurnId) : -1;
  const end = boundary < 0 ? ids.length - skipLast : boundary;
  for (let from = 0; from < end && !signal?.aborted; from += 100) {
    const turns = await db.kvGetMany(ids.slice(from, Math.min(from + 100, end)).map(turnKey));
    if (!signal?.aborted) yield turns.filter(Boolean);
  }
}

export async function readDeepTalkTurn(id) { return db.kvGet(turnKey(id), null); }
export async function readDeepTalkTurns(ids) { return (await db.kvGetMany(ids.map(turnKey))).filter(Boolean); }

const normalizeChatSearch = text => text.normalize('NFKC').toLowerCase();

export async function searchDeepTalkMessages(query, { signal } = {}) {
  const term = normalizeChatSearch(query.trim());
  const user = [], assistant = [];
  if (!term) return { user, assistant };
  for await (const turns of readDeepTalkPages({ signal })) {
    for (const turn of turns) {
      const matches = text => typeof text === 'string' && normalizeChatSearch(text).includes(term);
      if (matches(turn.text)) user.push({ text: turn.text, at: turn.at, excludeContext: turn.excludeContext });
      for (const reply of turn.replies || []) {
        if (matches(reply.text)) assistant.push({
          text: reply.text, at: Number.isFinite(reply.at) ? reply.at : turn.at, excludeContext: turn.excludeContext,
          alternate: turn.selectedId != null && reply.id !== turn.selectedId,
          partial: !!reply.status && reply.status !== 'done',
        });
      }
    }
  }
  if (signal?.aborted) return { user: [], assistant: [] };
  const latestFirst = (a, b) => (b.at ?? -Infinity) - (a.at ?? -Infinity);
  return { user: user.sort(latestFirst), assistant: assistant.sort(latestFirst) };
}

async function searchDeepTalkHistory(plan, { signal, beforeTurnId, activeTopics, blocked, expand, limit }) {
  const turns = [];
  for await (const page of readDeepTalkPages({ beforeTurnId, signal })) {
    turns.push(...page.map(({ id, at, utcOffsetMinutes, text, replies, selectedId, ...flags }) => ({
      id, at, utcOffsetMinutes, text, selectedId, replies: replies?.filter(reply => reply.id === selectedId),
      sensitiveTopics: flags.sensitiveTopics, excludeContext: flags.excludeContext, manualOnly: flags.manualOnly,
    })));
  }
  if (signal.aborted || !turns.length) return { hits: [] };
  let hits = findHistoryHits(turns, plan, activeTopics, [], blocked);
  let expanded = false;
  let variants = [];
  if (!hits.length && plan.definite && expand && !signal.aborted) {
    expanded = true;
    variants = await expand();
    if (!signal.aborted && variants.length) hits = findHistoryHits(turns, plan, activeTopics, variants, blocked);
  }
  if (!hits.length || signal.aborted) return { hits: [], expanded };
  const positions = new Set(hits.flatMap(({ index }) => [-2, -1, 0, 1, 2].map(delta => index + delta))
    .filter(index => turns[index]));
  const current = await db.kvGetMany([...positions].map(index => turnKey(turns[index].id)));
  // Read the selected neighborhoods again so newly excluded or changed content cannot be sent.
  for (const [i, position] of [...positions].entries()) turns[position] = current[i] || { excludeContext: true };
  hits = hits.flatMap(({ index }) =>
    findHistoryHits([turns[index]], plan, activeTopics, variants, blocked).map(hit => ({ ...hit, index })));
  const render = (budget, count = hits.length) => formatHistoryHits(turns, hits.slice(0, count), activeTopics, blocked, budget);
  return { hits, expanded, text: render(limit), render };
}

async function searchMemoryForReply(call, { memory, signal, beforeTurnId, activeTopics, blocked, limit }) {
  const controller = new AbortController();
  let stop;
  const interrupted = new Promise(resolve => { stop = resolve; });
  const abort = () => { controller.abort(signal?.reason); stop(null); };
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  const timer = setTimeout(abort, 10_000);
  try {
    const [found, rows] = await Promise.race([interrupted, Promise.all([
      searchDeepTalkHistory({ terms: call.queries, days: call.days, identified: call.queries },
        { signal: controller.signal, beforeTurnId, activeTopics, blocked, limit }).catch(() => null),
      readLongTermMemory().then(state => readLongTermForRecall(memory, state))
        .then(data => findLongTermMemory(data.longTerm, call, blocked)).catch(() => null),
    ])]) || [];
    if (controller.signal.aborted) return { status: 'failed', count: 0, text: '' };
    const hasHistory = !!found?.text;
    const stored = formatLongTermHits((rows || []).slice(0, hasHistory ? 2 : 3),
      hasHistory ? Math.floor(limit * .5) : limit, call.queries);
    const count = hasHistory ? Math.min(found.hits.length, 3 - stored.count) : 0;
    const original = stored.count && hasHistory ? found.render(limit - stored.text.length - 2, count) : found?.text;
    const text = [stored.text, original].filter(Boolean).join('\n\n');
    return { status: text ? 'hit' : found || rows ? 'miss' : 'failed', count, text,
      ...(stored.count > 0 && { longTermCount: stored.count }) };
  } catch { return { status: 'failed', count: 0, text: '' }; }
  finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

const validTokenCount = value => Number.isSafeInteger(value) && value >= 0;

export function deepTalkUsageSplit(usage) {
  const input = Number(usage?.input ?? NaN);
  const output = Number(usage?.output ?? NaN);
  return validTokenCount(input) && validTokenCount(output) ? { input, output, est: !!usage.est } : null;
}

export function deepTalkReplyTokens(reply) {
  const usage = reply?.usage;
  if (!usage) return null;
  if (validTokenCount(usage.total)) return { total: usage.total, estimated: !!usage.totalEstimated };
  const split = deepTalkUsageSplit(usage);
  return split ? { total: split.input + split.output, estimated: split.est } : null;
}

function memoryUsageReceipts(receipt) {
  // 旧整理用量从全站最近调用记录迁入，后续整理的用量独立保留。
  return db.kvUpdate([MEMORY_USAGE_KEY, 'usageLog'], values => {
    const saved = values[MEMORY_USAGE_KEY];
    const receipts = saved ?? (values.usageLog || []).filter(row => row.kind === MEMORY_KIND).map(row => ({
      at: row.at, model: row.model, usage: row, cost: row.cost,
    }));
    if (receipt) receipts.push(receipt);
    return { values: receipt || (!saved && receipts.length) ? { [MEMORY_USAGE_KEY]: receipts } : {}, result: receipts };
  });
}

function spendBucket() {
  return { count: 0, total: 0, counted: 0, estimated: false, input: 0, output: 0, splitCount: 0,
    splitEstimated: false, cached: 0, written: 0, cacheCount: 0, priced: 0, costs: {} };
}

function addReceipt(bucket, receipt) {
  const { usage, cost } = receipt;
  const tokens = deepTalkReplyTokens(receipt);
  bucket.count++;
  if (tokens) {
    bucket.total += tokens.total;
    bucket.counted++;
    bucket.estimated ||= tokens.estimated;
  }
  const split = deepTalkUsageSplit(usage);
  if (split) {
    bucket.splitCount++;
    bucket.input += split.input;
    bucket.output += split.output;
    bucket.splitEstimated ||= split.est;
  }
  if (usage?.cacheReported || usage?.cached > 0 || usage?.written > 0) {
    bucket.cacheCount++;
    bucket.cached += Number(usage.cached) || 0;
    bucket.written += Number(usage.written) || 0;
  }
  if (Object.hasOwn(CUR, cost?.currency) && Number.isFinite(cost.amount)) {
    bucket.priced++;
    bucket.costs[cost.currency] = (bucket.costs[cost.currency] || 0) + cost.amount;
  }
}

function summarizeSpend(receipts, requests) {
  const total = spendBucket();
  const byKind = Object.fromEntries([CHAT_LABEL, REPEAT_LABEL, ...Object.values(AUXILIARY_LABELS)].map(kind => [kind, spendBucket()]));
  for (const receipt of receipts) {
    addReceipt(total, receipt);
    addReceipt(byKind[receipt.group], receipt);
  }
  const chat = byKind[CHAT_LABEL];
  return { total, byKind, averageInput: chat.splitCount ? Math.round(chat.input / chat.splitCount) : null,
    recent: receipts.filter(row => row.usage || row.cost).slice(0, 30), requests: requests.slice(0, 30) };
}

export async function getDeepTalkSpend(now = Date.now()) {
  const date = new Date(now);
  const year = date.getFullYear(), month = date.getMonth(), day = date.getDate();
  const todayStart = +new Date(year, month, day);
  const todayEnd = +new Date(year, month, day + 1);
  const monthStart = +new Date(year, month, 1);
  const monthEnd = +new Date(year, month + 1, 1);
  const [ids, memoryReceipts, requestLog] = await Promise.all([db.kvGet(THREAD_KEY, []), memoryUsageReceipts(), getRequestLog()]);
  const receipts = memoryReceipts.map(row => {
    const kind = AUXILIARY_LABELS[row.kind] || MEMORY_LABEL;
    return { ...row, kind, group: kind };
  });
  const latestFirst = (a, b) => b.at - a.at;
  const requests = requestLog.filter(row => !row.storyId && Object.hasOwn(REQUEST_LABELS, row.kind))
    .map(row => ({ ...row, kind: REQUEST_LABELS[row.kind] })).sort(latestFirst);

  // 每个回复版本保留自己的用量，换版本显示和最近用量日志的上限不影响统计。
  for (let start = 0; start < ids.length; start += 80) {
    const turns = await Promise.all(ids.slice(start, start + 80).map(readDeepTalkTurn));
    for (const turn of turns) {
      turn?.replies?.forEach((reply, index) => {
        if (reply.status === 'running' && !reply.usage) return;
        const group = index ? REPEAT_LABEL : CHAT_LABEL;
        receipts.push({ at: reply.at ?? turn.at, kind: REQUEST_LABELS[reply.kind] || group, group,
          model: reply.model, usage: reply.usage, cost: reply.cost });
      });
    }
  }
  receipts.sort(latestFirst);
  const today = row => row.at >= todayStart && row.at < todayEnd;
  const thisMonth = row => row.at >= monthStart && row.at < monthEnd;
  return { today: summarizeSpend(receipts.filter(today), requests.filter(today)),
    month: summarizeSpend(receipts.filter(thisMonth), requests.filter(thisMonth)), all: summarizeSpend(receipts, requests) };
}

function obsoleteDerivedMemory(memory, id, nextVersion) {
  if (!memory) return memory;
  return { ...memory, processed: memory.processed.filter(turnId => turnId !== id),
    ...(memory.backfilled && { backfilled: memory.backfilled.filter(turnId => turnId !== id) }),
    snapshot: memory.snapshot.filter(item => item.turnId !== id || item.replyId === nextVersion),
    ...(memory.timeline && { timeline: memory.timeline.map(row => row.entry.turnId === id
      ? { ...row, excluded: !nextVersion || row.entry.replyId !== nextVersion } : row) }),
    entries: memory.entries.map(item => {
      if (item.turnId !== id) return item;
      if (item.origin === 'organized' && item.replyId !== nextVersion && item.status !== 'deleted') return { ...item, status: 'superseded' };
      return { ...item, excludedSource: nextVersion == null };
    }) };
}

async function changeTurn(id, update, { invalidate = false } = {}) {
  const key = turnKey(id);
  return db.kvUpdate(invalidate ? [key, MEMORY_KEY] : [key], stored => {
    const before = stored[key];
    if (!before) throw new Error('找不到这条聊天');
    const next = update(before);
    const values = { [key]: next };
    if (invalidate && stored[MEMORY_KEY]) values[MEMORY_KEY] = obsoleteDerivedMemory(stored[MEMORY_KEY], id, next.excludeContext ? null : next.selectedId);
    return { values, result: next };
  });
}

export const chooseDeepTalkReply = (id, replyId) => changeTurn(id, turn => {
  if (!turn.replies.some(reply => reply.id === replyId)) throw new Error('找不到这个版本');
  return { ...turn, selectedId: replyId };
}, { invalidate: true });

export const setTurnExcluded = (id, excludeContext) => changeTurn(id, turn => ({ ...turn, excludeContext: !!excludeContext }), { invalidate: true });

async function putReply(id, replyId, patch, runningOnly = false) {
  return changeTurn(id, turn => ({ ...turn, replies: turn.replies.map(reply => reply.id === replyId && (!runningOnly || reply.status === 'running')
    ? { ...reply, ...patch } : reply) }));
}

async function startTurn(turn, reply, rewriting) {
  const key = turnKey(turn.id);
  return db.kvUpdate([THREAD_KEY, key, MEMORY_KEY], stored => {
    const ids = stored[THREAD_KEY] || [];
    if (rewriting && (!ids.includes(turn.id) || !stored[key])) throw new Error('找不到要重写的聊天');
    const old = stored[key];
    const value = { ...(old || turn), selectedId: reply.id,
      sensitiveTopics: [...new Set([...(old?.sensitiveTopics || []), ...turn.sensitiveTopics])],
      replies: [...(old?.replies || []), reply] };
    const values = { [key]: value };
    if (!rewriting) values[THREAD_KEY] = [...ids, turn.id];
    if (rewriting && stored[MEMORY_KEY]) values[MEMORY_KEY] = obsoleteDerivedMemory(stored[MEMORY_KEY], turn.id, reply.id);
    return { values, result: value };
  });
}

let generatingHere = false;
async function generationLock(callback) {
  if (globalThis.navigator?.locks?.request) {
    return navigator.locks.request('moyu-deeptalk-chat', { ifAvailable: true }, lock => {
      if (!lock) throw new Error('另一个墨游窗口正在聊天，请等它写完');
      return callback();
    });
  }
  if (generatingHere) throw new Error('正在等待日常聊天的回复');
  generatingHere = true;
  try { return await callback(); } finally { generatingHere = false; }
}

function contextLength(context) {
  return (context.system?.length || 0) + (context.messages || []).reduce((sum, message) => sum + message.content.length, 0) +
    (context.tools?.length ? JSON.stringify(context.tools).length : 0) +
    (context.toolMessages?.length ? JSON.stringify(context.toolMessages).length : 0);
}

function reportedTokenTotal(raw) {
  const total = Number(raw?.total_tokens ?? raw?.totalTokenCount);
  return validTokenCount(total) && total > 0 ? total : null;
}

function errorTokenUsage(raw) {
  const total = reportedTokenTotal(raw);
  const hasBreakdown = [[raw?.prompt_tokens, raw?.completion_tokens], [raw?.input_tokens, raw?.output_tokens],
    [raw?.promptTokenCount, raw?.candidatesTokenCount]].some(pair => pair.every(validTokenCount));
  if (total != null) return { ...(hasBreakdown ? normalizeUsage(raw) : {}), total, totalEstimated: false };
  return hasBreakdown ? normalizeUsage(raw) : null;
}

async function recordDeepTalkUsage(conn, result, context, replyId, elapsed, kind, savedInputChars = null) {
  const inChars = context ? contextLength(context) : savedInputChars;
  const normalized = normalizeUsage(result.usage, { inChars: inChars ?? 0,
    outChars: result.toolCalls?.length ? JSON.stringify(result.toolCalls).length : result.text?.length || 0 });
  const total = reportedTokenTotal(result.usage);
  const usage = result.failed ? errorTokenUsage(result.usage) : total != null ? { ...normalized, total, totalEstimated: false }
    : normalized.est && inChars == null ? null : normalized;
  const cost = deepTalkUsageSplit(usage) ? computeCost(usage, result.route || conn) : null;
  if (Object.hasOwn(AUXILIARY_LABELS, kind)) await memoryUsageReceipts({ at: Date.now(), kind, model: conn.model, usage, cost }).catch(() => {});
  if (!result.failed || usage) await recordUsage({ kind, requestId: replyId, connectionId: result.route?.id, slot: result.route?.slot, model: conn.model, usage, cost });
  return { usage, cost, elapsed, reasoningTokens: result.usage?.completion_tokens_details?.reasoning_tokens ?? null };
}

function combinedToolReceipt(first, final) {
  if (!first) return final;
  const parts = [first.usage, final.usage].filter(Boolean);
  const usage = {};
  for (const field of ['input', 'output', 'cached', 'written']) {
    if (parts.some(part => part[field] != null)) usage[field] = parts.reduce((sum, part) => sum + (part[field] || 0), 0);
  }
  usage.total = parts.reduce((sum, part) => sum + (deepTalkReplyTokens({ usage: part })?.total || 0), 0);
  usage.est = parts.some(part => part.est);
  usage.totalEstimated = parts.some(part => deepTalkReplyTokens({ usage: part })?.estimated);
  usage.cacheReported = parts.some(part => part.cacheReported);
  const cost = first.cost && final.cost ? { ...final.cost, amount: first.cost.amount + final.cost.amount,
    est: first.cost.est || final.cost.est } : final.cost || first.cost;
  const reasoningTokens = first.reasoningTokens != null || final.reasoningTokens != null
    ? (first.reasoningTokens || 0) + (final.reasoningTokens || 0) : null;
  return { ...final, usage, cost, reasoningTokens };
}

async function askTopicAssistant(connection, context, signal, { kind = TOPIC_RECALL_KIND, maxTokens = 128, routing = false } = {}) {
  if (signal.aborted) return { status: 'skipped' };
  const requestId = uid();
  const started = Date.now();
  let response;
  try {
    response = await streamWithRetry({ ...connection, stream: false, ...(routing ? { temperature: 0 } : {}) }, { ...context,
      signal, maxTokens, routing, reasoningEffort: supportsReasoningEffort(connection) ? 'low' : undefined,
      retainErrorUsage: true,
    }, { retries: 0, requestKind: kind });
  } catch (error) {
    response = { failed: true, usage: error.usage, errorKind: error.kind };
  }
  const receipt = await recordDeepTalkUsage(connection, response, context, requestId, Date.now() - started, kind).catch(() => null);
  if (response.failed) return { status: 'failed', errorKind: response.errorKind, usage: receipt?.usage };
  return response.text && !response.flagged && (routing || kind === STORY_INDEX_KIND || !response.truncated)
    ? { text: response.text, usage: receipt?.usage } : { status: 'invalid', usage: receipt?.usage };
}

let indexWorker;
export const storyIndexMaintenanceStatus = () => indexWorker?.status();
export const refreshStoryIndexesNow = () => (indexWorker || startStoryIndexMaintenance()).refresh();

export function startStoryIndexMaintenance(isBusy) {
  if (indexWorker) return indexWorker;
  indexWorker = maintainStoryIndexes({
    isBusy,
    getSettings: async () => {
      const settings = await deepTalkSettings();
      const connections = settings.autoStoryRecall ? await deepTalkConnections() : [];
      return { enabled: settings.autoStoryRecall, connection: connections.find(conn => conn.id === settings.memoryConnectionId),
        allowed: settings.storyRecallScope === 'selected' ? new Set(settings.storyRecallIds || []) : null };
    },
    generate: async (connection, context) => {
      const controller = new AbortController();
      let timer;
      const deadline = new Promise(resolve => { timer = setTimeout(() => { controller.abort('timeout'); resolve({ error: '辅助模型生成超时' }); }, 35_000); });
      try {
        const answer = await Promise.race([askTopicAssistant(connection, context, controller.signal,
          { kind: STORY_INDEX_KIND, maxTokens: 2000 }), deadline]);
        const details = { empty: '辅助模型没有输出正文', auth: '辅助接口鉴权失败', ratelimit: '辅助接口请求限流' };
        return answer.text || { error: answer.error || details[answer.errorKind] || (answer.status === 'invalid'
          ? '辅助模型没有返回可用索引' : '辅助接口请求失败'),
          retryable: !['ratelimit', 'auth', 'blocked'].includes(answer.errorKind) };
      } finally { clearTimeout(timer); }
    },
  });
  return indexWorker;
}

async function selectTopics(connection, { context, keys }, signal) {
  const answer = await askTopicAssistant(connection, context, signal);
  const choices = answer.text ? readTopicChoices(keys, answer.text) : null;
  if (answer.status) return { choices: [], status: answer.status };
  return { choices: choices || [], status: choices?.length ? 'selected' : choices ? 'declined' : 'invalid' };
}

function storyRecallSkip(text, previous, manualKeys) {
  if (manualKeys.length) return 'manual';
  if (!canSelectTopic(text) || isRecallFeedback(text)) return 'skipped';
  if (sensitiveTopics(text, previous).length) return 'sensitive';
  return '';
}

function emptyStoryLookupStatus(lookup) {
  if (lookup.skipped) return 'skipped';
  if (lookup.failed) return 'failed';
  if (lookup.clarify || lookup.ambiguous) return 'ambiguous';
  if (lookup.details?.outsideCardCount) return 'outside_scope';
  if (lookup.details?.searched === 0) return 'empty_scope';
  if (lookup.details?.partial) return 'partial';
  return 'no_match';
}

async function recallDeepTalkMaterials({ prompt, recent, recentTurns, anchor, settings, selector, materials, memory, signal,
  onSearching, historyPlan, historySelector, beforeTurnId, storySkip }) {
  const started = Date.now();
  const controller = new AbortController();
  const limit = controller.signal;
  let stopWaiting;
  const stopped = new Promise(resolve => { stopWaiting = resolve; });
  const stop = reason => {
    if (limit.aborted) return;
    controller.abort(reason);
    stopWaiting();
  };
  const abort = () => stop(signal.reason);
  signal?.addEventListener('abort', abort, { once: true });
  const wait = task => limit.aborted ? undefined : Promise.race([task(), stopped]);
  let lookup = { rows: [] };
  let indexes = [];
  let storyRoute;
  let storyRouting;
  let semanticUsed = false;
  let storyScope = settings;
  let historyRecall;
  const blocked = new Set((memory.mutedContexts || []).filter(item => item.context === recallContextKey(prompt)).flatMap(item => item.keys));
  const available = found => found.rows.filter(row => !blocked.has(row.key));
  const requestedCards = () => storyRoute ? (lookup.requestedCards || []).filter(row => row.storyId === storyRoute.storyId && !blocked.has(row.key)) : [];
  const lookupStories = async (variants, qualifierTerms) => {
    const scanStarted = Date.now();
    const found = await wait(() => findChatStoryReferences({ text: prompt, recent, settings: storyScope, signal: limit, variants, qualifierTerms,
      routed: storyRoute?.method === 'semantic',
    }).catch(() => ({ rows: [], failed: true })));
    lookup = found || lookup;
    if (storyRouting) storyRouting.scanMs = (storyRouting.scanMs || 0) + Date.now() - scanStarted;
    if (lookup.qualifierStory && !storyRoute) storyRoute = lookup.qualifierStory;
  };
  const finish = (storyLookupStatus, automaticStories = [], automaticTopic = '') => ({
    storyLookupStatus, automaticStories, automaticTopic, storyClarification: lookup.clarify,
    storyLookupDetails: lookup.details, storyRoute, storyTitle: storyRoute?.title, storyRouting, storyRecallMs: Date.now() - started, historyRecall,
  });
  const timer = setTimeout(() => stop('timeout'), RECALL_LIMIT);

  try {
    if (signal?.aborted) return finish('skipped');
    if (historyPlan) {
      onSearching('history');
      const activeTopics = historyPlan.definite ? sensitiveTopics(prompt) : [];
      const found = await wait(() => searchDeepTalkHistory(historyPlan, {
        signal: limit, beforeTurnId, activeTopics, blocked,
        expand: historySelector && (async () => {
          onSearching('history-expand');
          const answer = await askTopicAssistant(historySelector, historyExpansionInput(prompt), limit,
            { kind: HISTORY_RESEARCH_KIND, routing: true, maxTokens: 100 });
          return answer.text ? historyExpansionTerms(answer.text) : [];
        }),
      }).catch(() => null));
      const status = found?.text ? 'hit' : limit.aborted ? 'timeout' : found ? 'miss' : 'failed';
      historyRecall = {
        status, definite: historyPlan.definite, days: historyPlan.days, ms: Date.now() - started,
        expanded: !!found?.expanded, text: found?.text,
        hits: (found?.hits || []).map(({ id, day }) => ({ id, day })),
      };
      if (status === 'hit' || historyPlan.definite || limit.aborted) return finish('skipped');
    }
    if (storySkip) return finish(settings.autoStoryRecall ? storySkip : 'off');
    if (settings.autoStoryRecall) {
      onSearching('start');
      indexes = await wait(() => readStoryIndexes(settings).catch(() => [])) || [];
      const plan = planStoryRoute(prompt, indexes, anchor);
      storyRouting = { ready: indexes.filter(index => index.state === 'ready').length, total: indexes.length,
        semanticStatus: 'not_needed' };
      const previousStory = indexes.some(index => index.storyId === anchor?.storyId) ? anchor : null;
      if (plan.exclude) storyScope = { ...settings, storyRecallScope: 'selected',
        storyRecallIds: indexes.filter(index => index.storyId !== plan.exclude).map(index => index.storyId) };

      if (!limit.aborted && plan.qualifiers?.length) {
        onSearching('originals');
        await lookupStories(undefined, plan.qualifiers);
      }
      if (!limit.aborted && plan.probeExact) await lookupStories();
      if (lookup.failed) return finish('failed');
      if (plan.quiet) lookup = { rows: [], skipped: true };
      const originals = (lookup.qualifierCandidates || []).map(item => ({ ...item, rows: available(item) }))
        .filter(item => item.rows.length);
      if (plan.qualifiers?.length) storyRouting.rawMatches = originals.length;
      const candidates = indexes;
      const pinned = plan.probeExact && !lookup.clarify && !lookup.ambiguous && available(lookup).find(row => row.pinned || (indexes.length === 1 && (row.reliable || (row.kind === 'setting' && row.mentioned?.length))));
      const exact = pinned && indexes.find(index => index.storyId === pinned.storyId);
      let story = plan.story || lookup.qualifierStory || exact;
      let method = plan.method || lookup.qualifierStory?.method || (exact ? 'entity' : undefined);
      let terms = plan.terms;


      if (!limit.aborted && !story && plan.semantic && candidates.length &&
          !lookup.details?.outsideCardCount && !(indexes.length === 1 && lookup.expansionKeyword)) {
        if (!selector) storyRouting.semanticStatus = 'no_helper';
        else {
          semanticUsed = true;
          onSearching('locating');
          const hints = await wait(() => storyRouteHints(prompt, indexes, originals, previousStory, limit));
          if (limit.aborted) return finish(signal?.aborted ? 'skipped' : 'timeout');
          const semanticStarted = Date.now();
          const answer = await wait(() => askTopicAssistant(selector, storyRouteInput(prompt, recentTurns, previousStory, indexes, hints, plan.exclude), limit,
            { kind: STORY_ROUTE_KIND, maxTokens: 30, routing: true }).catch(() => ({ status: 'failed' })));
          storyRouting.semanticMs = Date.now() - semanticStarted;
          storyRouting.rawOutput = answer?.text?.slice(0, 2000) || '';
          storyRouting.usage = answer?.usage;
          const parsed = readStoryRoute(answer?.text, candidates);
          const decision = parsed?.story && parsed.story.storyId === plan.exclude ? null : parsed;
          storyRouting.semanticStatus = limit.aborted ? 'timeout' : decision?.story ? 'locked'
            : decision ? 'no_match' : answer?.status || 'invalid';
          if (decision?.story) {
            story = decision.story;
            method = 'semantic';
            terms = decision.terms || plan.terms;
          } else if (!limit.aborted && !decision) {
            return finish(answer?.status === 'failed' ? 'failed' : 'invalid');
          } else if (decision) {
            plan.daily = true;
            lookup = { rows: [], details: lookup.details };
          }
        }
      }

      if (story) {
        storyRoute = { storyId: story.storyId, title: story.title, method };
        storyScope = { ...settings, storyRecallScope: 'selected', storyRecallIds: [story.storyId] };
      }

      if (!limit.aborted && !plan.daily) {
        const latest = story && originals.find(item => item.storyId === story.storyId);
        // A successful semantic choice can reuse the original excerpts already read for that story.
        if (latest) lookup = { ...lookup, rows: latest.rows, requestedCards: latest.requestedCards };
        else if ((!plan.qualifiers?.length && !plan.probeExact) || (story && !lookup.qualifierStory && !pinned)) {
          if (semanticUsed) onSearching('start');
          await lookupStories(terms, plan.qualifiers);
        } else if (!story && originals.length) lookup = { ...lookup, rows: [] };
      }
    }
    // Legacy keyword expansion can only run within an already selected scope.
    if (!limit.aborted && selector && !semanticUsed && !lookup.details?.outsideCardCount && lookup.expansionKeyword &&
        (storyRoute || indexes.length === 1)) {
      const only = storyRoute || indexes[0];
      storyScope = { ...settings, storyRecallScope: 'selected', storyRecallIds: [only.storyId] };
      const answer = await wait(() => askTopicAssistant(selector, storyKeywordExpansionInput(lookup.expansionKeyword), limit,
        { kind: STORY_RESEARCH_KIND }).catch(() => ({ status: 'failed' })));
      if (!limit.aborted && answer?.status) return finish(answer.status);
      const variants = answer?.text ? readStoryKeywordVariants(answer.text) : [];
      if (variants.length) {
        await lookupStories(variants);
        if (!storyRoute && available(lookup).some(row => row.reliable || row.key === lookup.fallback))
          storyRoute = { storyId: only.storyId, title: only.title, method: 'qualifier' };
      }
    }

    if (limit.aborted) return signal?.aborted ? finish('skipped') : finish('timeout');
    if (lookup.failed) return finish('failed');
    if (!storyRoute && indexes.length === 1 && !lookup.ambiguous && !lookup.clarify &&
        available(lookup).some(row => row.pinned || row.key === lookup.fallback || row.exactEntity)) {
      const [only] = indexes;
      storyRoute = { storyId: only.storyId, title: only.title, method: 'entity' };
    }
    if (storyRoute) {
      const rows = available(lookup).filter(row => row.storyId === storyRoute.storyId);
      const fallback = rows.find(row => row.key === lookup.fallback);
      const cards = requestedCards();
      const pinned = rows.some(row => row.pinned);
      const selection = selector && rows.length && !rows.every(row => row.pinned)
        ? topicSelectionInput({ text: prompt, materials: {}, recent, storyRows: rows }) : null;
      let choices = [];
      if (selection) {
        const picked = await wait(() => selectTopics(selector, selection, limit).catch(() => ({ status: 'failed' })));
        if (limit.aborted) return signal?.aborted ? finish('skipped') : finish('timeout');
        if (['failed', 'invalid'].includes(picked?.status)) return finish(picked.status);
        choices = picked?.choices || [];
      }
      if (!choices.length && fallback && !pinned) choices = [{ key: fallback.key, cards: [] }];
      if (pinned || choices.length || cards.length) {
        const stories = await wait(() => chatStoryReferences(rows, choices, prompt, recent, cards)
          .catch(() => null));
        if (limit.aborted) return signal?.aborted ? finish('skipped') : finish('timeout');
        return finish(stories?.length ? 'selected' : stories ? 'changed' : 'failed', stories || []);
      }
      return finish(rows.length ? 'declined' : emptyStoryLookupStatus(lookup));
    }

    const status = settings.autoStoryRecall ? emptyStoryLookupStatus(lookup) : 'off';
    const topic = selector && settings.autoTopics ? topicSelectionInput({ text: prompt, materials, recent, requireMatch: true }) : null;
    if (!topic) return finish(status);
    onSearching('start');
    const picked = await wait(() => selectTopics(selector, topic, limit).catch(() => ({ status: 'failed' })));
    if (limit.aborted) return signal?.aborted ? finish('skipped') : finish('timeout');
    return finish(['failed', 'invalid'].includes(picked?.status) ? picked.status : status, [], picked?.choices?.[0]?.key);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

function priorStoryAnchor(turn) {
  if (!turn || turn.excludeContext || turn.sensitiveTopics?.length) return null;
  const reply = selectedReply(turn);
  if (reply?.status !== 'done') return null;
  if (reply.storyRoute) return reply.storyRoute;
  const ids = new Map();
  for (const ref of reply.refs || []) {
    if (!ref.story || !ref.key?.startsWith('story/')) continue;
    try {
      const [id] = JSON.parse(ref.key.slice(6));
      if (typeof id === 'string') ids.set(id, ref.title?.split(' · ')[0] || '');
    } catch {}
  }
  if (ids.size !== 1) return null;
  const [[storyId, title]] = ids;
  return { storyId, title };
}

export async function generateDeepTalk({ text, imageFiles = [], turnId = '', resume = false, deeper = false, manualKeys = [], signal,
  onSearching = () => {}, onToolPending = () => {}, onStart = () => {}, onWindowPressure = () => {}, onMemoryUpdate = () => {},
  onText = () => {}, onThinking = () => {}, onImageWarning = () => {} }) {
  const submitted = new Date();
  const files = Object.freeze([...imageFiles]);
  if (files.length > MAX_VISION_IMAGES) throw new Error('一次最多发送 4 张图片。');
  return generationLock(async () => {
    const ids = turnId ? await db.kvGet(THREAD_KEY, []) : [];
    const anchorIndex = turnId ? ids.indexOf(turnId) : -1;
    if (turnId && anchorIndex < 0) throw new Error('找不到要重写的聊天');
    const pastAnchor = !!turnId && anchorIndex < ids.length - 1;
    if (resume && pastAnchor) throw new Error('只能接回最后一条回复');
    const [settings, connections, thread, materials, memory] = await Promise.all([
      deepTalkSettings(), deepTalkConnections(),
      readDeepTalkThread({ count: MAX_CHAT_ROUNDS + (turnId ? 1 : 0), before: turnId ? anchorIndex + 1 : undefined }),
      deepTalkMaterials(), deepTalkMemory(),
    ]);
    const previousTurn = turnId ? thread.turns.at(-1) : null;
    if (turnId && previousTurn?.id !== turnId) throw new Error('找不到要重写的聊天');
    const pending = resume ? selectedReply(previousTurn) : null;
    if (resume && !pending?.relayJob) throw new Error('这条回复没有可接回的后台任务');
    const configured = connections.find(conn => conn.id === (pending?.connectionId ?? settings.connectionId));
    if (!configured) throw new Error('请先为日常聊天选择一条有效的 API 连接');
    let conn = pending ? { ...configured, model: pending.model, format: pending.format, stream: pending.stream } : configured;
    const visionSupported = supportsVisionInput(conn);
    const anchorImages = turnId ? previousTurn.attachments?.length : files.length;
    if (!pending && anchorImages && !visionSupported) throw new Error(VISION_LINE_REQUIRED);
    const typed = String(text ?? '').trim();
    const attachmentOnly = !turnId && !typed && files.length > 0;
    const prompt = previousTurn?.text ?? (attachmentOnly ? visionPlaceholder(files.length) : typed);
    if (!prompt || prompt.length > MAX_USER_CHARS) throw new Error('请输入 1 至 24000 字');
    if (!turnId && isRecallFeedback(prompt)) await muteLastRecall(thread.turns.at(-1));
    let history = previousTurn ? thread.turns.slice(0, -1) : thread.turns;
    if (pastAnchor) history = history.map(turn => turnAtCutoff(turn, previousTurn.at));
    const historySelector = connections.find(conn => conn.id === settings.memoryConnectionId);
    const selector = (settings.autoTopics || settings.autoStoryRecall) && historySelector;
    const previous = history.at(-1);
    const skipped = storyRecallSkip(prompt, previous, manualKeys);
    const historyPlan = !pending && !pastAnchor && !anchorImages && !['manual', 'skipped'].includes(skipped) && planHistoryRecall({
      text: prompt, at: previousTurn?.at ?? +submitted,
      offset: previousTurn ? previousTurn.utcOffsetMinutes : -submitted.getTimezoneOffset(), recent: history, memory,
    });
    let recall = { storyLookupStatus: settings.autoStoryRecall ? skipped || 'skipped' : 'off' };
    if (!pending && !pastAnchor && !signal?.aborted && (historyPlan || (!skipped && (settings.autoStoryRecall || selector)))) {
      const recent = previous && !previous.excludeContext && !previous.sensitiveTopics?.length ? previous.text : '';
      const recentTurns = history.slice(-3).flatMap(turn => {
        const reply = selectedReply(turn);
        return turn.excludeContext || turn.sensitiveTopics?.length || reply?.status !== 'done' ? []
          : [{ user: turn.text, assistant: reply.text }];
      });
      const anchor = priorStoryAnchor(previous);
      recall = await recallDeepTalkMaterials({ prompt, recent, recentTurns, anchor, settings, selector, materials, memory, signal, onSearching,
        historyPlan, historySelector, beforeTurnId: previousTurn?.id, storySkip: skipped });
    }
    let { storyLookupStatus } = recall;
    const { historyRecall } = recall;
    if (signal?.aborted) return null;
    const context = pending ? null : await prepareChatWindow({
      text: prompt, thread, history, materials, memory, manualKeys, settings, conn, at: pastAnchor ? previousTurn.at : +submitted, originalOnly: pastAnchor,
      userMessageAt: previousTurn?.at ?? +submitted, idleAllowed: !turnId, signal, ...recall,
    });
    if (signal?.aborted) return null;
    if (context?.contextWindow.hardBlocked && !(historyRecall?.definite && historyRecall.status !== 'hit'))
      throw new Error('本轮输入已超出这条连接的上下文硬上限。请精简本轮发言或手选资料，或换可容纳更长上下文的连接。');
    if (storyLookupStatus === 'timed_partial') {
      if (!context?.used.some(ref => ref.story || ref.topic === 'automatic')) storyLookupStatus = 'timeout';
    } else if (storyLookupStatus === 'invalid_card') {
      if (!context?.used.some(ref => ref.story)) storyLookupStatus = 'invalid';
    } else if (context?.used.some(ref => ref.story)) storyLookupStatus = 'sent';
    else if (storyLookupStatus === 'selected') storyLookupStatus = 'filtered';
    const storedEffort = settings.efforts[conn.id];
    const effort = supportsReasoningEffort(conn) ? (deeper ? 'high' : Object.hasOwn(EFFORT_LABELS, storedEffort) ? storedEffort : 'medium') : null;
    const kind = !previousTurn ? CHAT_KIND : selectedReply(previousTurn)?.status === 'done' ? REWRITE_KIND : RETRY_KIND;
    const replyTime = new Date();
    const historyMiss = historyRecall?.definite && historyRecall.status !== 'hit';
    let toolLimit = 0;
    const writeLimits = longTermWriteLimits(settings);
    if (!pastAnchor && settings.autoSearchMemory && context && !manualKeys.length && historyRecall?.status !== 'hit' && !historyRecall?.expanded &&
        !context.used.some(ref => ref.story) && !isRecallFeedback(prompt) && writeLimits.requests > 1 &&
        context.contextWindow.estimatedInputTokens * 2 + 2000 <= writeLimits.input) {
      toolLimit = memorySearchLimit(conn, context.contextWindow, prompt);
    }
    const searchConnection = connections.find(item => item.id === settings.webSearchConnectionId);
    const window = context?.contextWindow;
    const webAllowed = searchConnection && window && !historyMiss && !context.activeSensitive?.length &&
      guessFormat(conn) === 'openai' && conn.stream !== false &&
      (!window.hardLimit || window.estimatedInputTokens + WEB_TOOL_RESERVE + (Number(conn.maxTokens) || 8000) <= Math.floor(window.hardLimit * .9));
    const tools = [...(toolLimit ? MEMORY_SEARCH_TOOL : []), ...(webAllowed ? WEB_SEARCH_TOOL : [])];
    if (signal?.aborted) return null;
    const recallReport = historyRecall && {
      status: historyRecall.status, hits: historyRecall.hits, days: historyRecall.days, ms: historyRecall.ms, expanded: historyRecall.expanded,
    };
    const media = createPhoneMediaAdapter();
    const attachments = !turnId && files.length ? await uploadVisionImages(media, files, signal) : [];
    const reply = pending || { id: uid(), kind, connectionId: conn.id, model: conn.model, format: guessFormat(conn), stream: conn.stream !== false,
      effort, status: 'running', text: '', at: +replyTime, utcOffsetMinutes: -replyTime.getTimezoneOffset(), inputChars: contextLength(context),
      refs: context.used, always: context.always, longTermInput: context.longTermInput, contextKey: context.contextKey,
      storyLookupStatus, contextWindow: context.contextWindow,
      ...(recallReport && { historyRecall: recallReport }),
      storyLookupDetails: recall.storyLookupDetails, storyRouting: recall.storyRouting, storyRecallMs: recall.storyRecallMs,
      storyRoute: storyLookupStatus !== 'ambiguous' && (context.used.some(ref => ref.story) || ['title', 'continuation'].includes(recall.storyRoute?.method))
        ? recall.storyRoute : undefined, appVersion: APP_VERSION };
    const draft = pending ? null : { id: turnId || uid(), at: +submitted, utcOffsetMinutes: -submitted.getTimezoneOffset(),
      text: prompt, sensitiveTopics: context.activeSensitive,
      ...(attachments.length && { attachments, ...(attachmentOnly && { attachmentOnly }) }) };
    let turn;
    try {
      signal?.throwIfAborted();
      turn = pending ? await putReply(turnId, reply.id, { status: 'running', error: '' }) : await startTurn(draft, reply, !!turnId);
    } catch (error) {
      await deleteVisionUploads(media, attachments);
      throw error;
    }
    onStart(turn);
    if (historyMiss && !toolLimit) {
      turn = await putReply(turn.id, reply.id, { status: 'done', text: HISTORY_MISS, refs: [], always: [],
        longTermInput: 0, inputChars: 0, contextWindow: null });
      onText(HISTORY_MISS);
      return turn;
    }
    let visible = pending?.text || '';
    let relayJob = pending?.relayJob ?? '';
    let relayServer = pending?.relayServer ?? '';
    let lastCheckpoint = 0;
    let toolReceipt;
    let toolReport;
    let webSearch;
    let selectionJob;
    let toolPending = false;
    const setToolPending = value => {
      if (toolPending === value) return;
      toolPending = value;
      onToolPending(value);
    };
    const postedInputs = [];
    const foreground = usage => {
      const estimatedInput = postedInputs.reduce((sum, input) => sum + input, 0);
      const actual = usage?.est === false && usage.input > 0;
      const complete = actual && postedInputs.length <= (toolReceipt ? 2 : 1);
      return { requests: postedInputs.length, input: complete ? usage.input : estimatedInput,
        output: usage?.output || 0, budgetInput: Math.max(estimatedInput, usage?.input || 0),
        estimated: !complete && !!postedInputs.length, ms: Date.now() - started };
    };
    let writeAfterReply = false;
    const started = Date.now();
    try {
      if (!pastAnchor && context?.organizeBefore && settings.autoMemory && settings.memoryConnectionId)
        void Promise.resolve().then(() => onWindowPressure(context.organizeBefore)).catch(() => {});
      const selection = context && visionSupported
        ? visionSelection(turn, history, context.historyTurnIds, context.messages.length - 1) : [];
      const missing = new Set();
      const visionImages = await readVisionImages(media, selection, signal, index => missing.add(index));
      const currentMissing = context && missing.has(context.messages.length - 1);
      if (missing.size) {
        const imageWarning = currentMissing && turnId
          ? '原图片目前无法读取，因此本次重写不会包含该图片。'
          : '有图片目前无法读取，本次请求会以文字占位。';
        turn = await putReply(turn.id, reply.id, { imageWarning });
        onImageWarning(imageWarning);
      }
      if (visionImages.length) turn = await putReply(turn.id, reply.id, { visionUsed: true });
      const messages = currentMissing && !turn.attachmentOnly
        ? context.messages.map((message, index, list) => index === list.length - 1
          ? { ...message, content: message.content + '\n' + visionPlaceholder(turn.attachments.length) } : message)
        : context?.messages;
      const request = {
        system: context?.system, messages, visionImages, reasoningEffort: pending?.effort ?? effort,
        cachePrefix: context?.cachePrefix, cacheScope: 'deeptalk', signal, retainErrorUsage: true,
        resumeJob: relayJob || null, relayServer, routeSnapshot: pending?.routes,
        firstByteMs: /:flex$/i.test(conn.model) ? 270_000 : 180_000,
        onJob: async (id, server, routes) => {
          relayJob = id;
          relayServer = server;
          await putReply(turn.id, reply.id, { relayJob: id, relayServer: server, routes }, true);
        },
        onText: (_delta, full) => {
          visible = full;
          onText(full);
          if (Date.now() - lastCheckpoint < 1600) return;
          lastCheckpoint = Date.now();
          void putReply(turn.id, reply.id, { text: full }, true).catch(() => {});
        },
        onThinking,
        onPost: (body, textBody) => postedInputs.push(estimateWriterInput(textBody ?? body)),
      };
      const ordinaryOptions = { retries: 0, requestKind: resume ? RESUME_KIND : kind };
      let result;
      let finalContext = context;
      if (!tools.length) {
        result = await streamWithRetry(conn, {
          ...request, vertexRetry: true,
          // 只接回旧任务时没有原始提示，不重新发起聊天。
          onModelChange: pending || visionImages.length ? null : async next => {
            conn = next;
            relayJob = relayServer = '';
            await putReply(turn.id, reply.id, { connectionId: next.id, model: next.model, format: next.format,
              stream: next.stream !== false, relayJob, relayServer, routes: undefined }, true);
          },
        }, ordinaryOptions);
      } else {
        setToolPending(true);
        // Selection jobs are never persisted as resumable answers.
        const toolRequest = { ...request, tools, parallelToolCalls: false, onText: undefined,
          onJob: (id, server) => { selectionJob = { id, server }; } };
        const onePost = { ...ordinaryOptions, allowCompatibilityRetry: false };
        finalContext = { ...context, tools };
        try { result = await streamWithRetry(conn, toolRequest, onePost); }
        catch (error) {
          const unsupported = error.kind === 'badreq' && [400, 422].includes(error.status) &&
            /(?:\btools?\b|tool_calls?|tool_choice|functions?|parallel_tool_calls)/i.test(error.detail || '');
          if (signal?.aborted || error.receivedOutput || (!unsupported && error.kind !== 'no_stream_options')) throw error;
          selectionJob = null; // The server returned a complete rejection.
          setToolPending(false);
          toolReport = { status: 'unavailable', count: 0 };
          finalContext = context;
          result = await streamWithRetry(conn, { ...request, onText: historyMiss ? undefined : request.onText }, onePost);
        }
        signal?.throwIfAborted();
        selectionJob = null;
        if (!result.flagged && (result.toolCalls?.length || result.finish === 'tool_calls')) {
          toolReceipt = await recordDeepTalkUsage(conn, result, finalContext, reply.id + ':lookup', null, CHAT_KIND);
          const at = previousTurn?.at ?? +submitted;
          const offset = previousTurn ? previousTurn.utcOffsetMinutes : -submitted.getTimezoneOffset();
          const call = toolLimit && memorySearchCall(result.toolCalls, prompt, at, offset);
          const web = webAllowed && webSearchCall(result.toolCalls);
          const executable = result.finish === 'tool_calls' && !result.truncated && !signal?.aborted;
          toolReport = { status: 'invalid', count: 0 };
          let toolMessages;
          if (call && executable) {
            onSearching('memory-tool');
            const currentMemory = await deepTalkMemory().catch(() => null);
            const blocked = new Set((currentMemory?.mutedContexts || []).filter(item => item.context === context.contextKey)
              .flatMap(item => item.keys));
            const found = currentMemory ? await searchMemoryForReply(call, {
              memory: currentMemory, signal, beforeTurnId: turn.id, activeTopics: historyPlan?.definite ? sensitiveTopics(prompt) : [],
              blocked, limit: toolLimit,
            }) : { status: 'failed', count: 0, text: '' };
            toolReport = { status: found.status, count: found.count, ...(found.longTermCount && { longTermCount: found.longTermCount }) };
            toolMessages = [call.message, { role: 'tool', tool_call_id: call.id, content: JSON.stringify(found.text
              ? { status: 'hit', excerpts: found.text } : { status: found.status, excerpts: '' }) }];
          } else if (web && executable) {
            toolReport = undefined;
            onSearching('web');
            try {
              signal?.throwIfAborted();
              const found = await searchWeb(searchConnection, web.query, { signal,
                reportUsage: (connection, response, input, ms) =>
                  recordDeepTalkUsage(connection, response, input, reply.id + ':web', ms, WEB_SEARCH_KIND).catch(() => {}) });
              webSearch = found.report;
              await putReply(turn.id, reply.id, { webSearch }, true);
              toolMessages = [web.message, { role: 'tool', tool_call_id: web.id, content: JSON.stringify(found.data) }];
            } finally { onSearching('web-done'); }
          }
          signal?.throwIfAborted();
          setToolPending(false);
          const follow = { ...request, onText: historyMiss && toolReport?.status !== 'hit' ? undefined : request.onText,
            tools, toolMessages, toolChoice: 'none' };
          finalContext = { ...context, tools, toolMessages };
          result = await streamWithRetry(conn, follow, { ...onePost, requestKind: HISTORY_TOOL_KIND });
        }
        setToolPending(false);
        if (toolLimit && !webSearch) toolReport ||= { status: 'not_used', count: 0 };
        if (historyMiss && toolReport?.status !== 'hit')
          result = { ...result, text: HISTORY_MISS, truncated: false };
        request.onText('', result.text);
      }
      const finalReceipt = await recordDeepTalkUsage(conn, result, finalContext, reply.id, Date.now() - started, CHAT_KIND, reply.inputChars);
      const receipt = combinedToolReceipt(toolReceipt, finalReceipt);
      const firstUsage = (toolReceipt || finalReceipt).usage;
      const diagnostics = context && tools.length && { ...context.contextWindow,
        ...(firstUsage?.est === false && firstUsage.input > 0 && { actualInputTokens: firstUsage.input }) };
      turn = await putReply(turn.id, reply.id, { status: result.truncated ? 'partial' : 'done', text: result.text,
        error: result.truncated ? '回复达到输出上限' : '', relayJob: '', relayServer: '', routes: undefined, ...receipt,
        ...(result.flagged && { flagged: true }),
        requestMetrics: foreground(receipt.usage),
        ...(diagnostics && { contextWindow: diagnostics }), ...(toolLimit && toolReport && { memorySearch: toolReport }) });
      writeAfterReply = !turnId && !historyMiss && !result.flagged && !result.truncated &&
        toolReport?.status !== 'unavailable' && settings.autoWriteLongTermMemory &&
        !isRecallFeedback(prompt) && !manualKeys.length;
    } catch (error) {
      if (selectionJob) void cancelRelayJob(selectionJob.id, selectionJob.server).catch(() => {});
      const stopped = signal?.aborted || error.kind === 'aborted';
      const canResume = relayJob && (!stopped || ['leave', 'reconnect'].includes(signal?.reason)) &&
        /^(?:relay_network|relay_throttled|network|timeout|aborted)$/.test(error.kind || '');
      const usage = errorTokenUsage(error.usage);
      const failed = usage ? { usage, cost: deepTalkUsageSplit(usage) ? computeCost(usage, error.route || conn) : null } : {};
      const elapsed = Date.now() - started;
      turn = await putReply(turn.id, reply.id, { status: stopped ? 'stopped' : visible ? 'partial' : 'error',
        text: visible, relayJob: canResume ? relayJob : '', relayServer: canResume ? relayServer : '',
        error: stopped ? '已停止' : error.kind === 'toolong'
          ? '接口拒绝了这一轮的上下文。可以在此连接填入已知的上下文硬上限后重试，或换上下文更长的连接。原文已保留。'
          : selectionJob ? '工具选择请求中断，可以重试。'
            : [[error.message || '日常聊天请求失败', error.hint].filter(Boolean).join('。'), error.diagnostic].filter(Boolean).join('\n'),
        ...(toolReceipt && { contextWindow: { ...context.contextWindow,
          actualInputTokens: toolReceipt.usage?.est === false ? toolReceipt.usage.input : null } }),
        ...(toolLimit && toolReport && { memorySearch: { ...toolReport, followFailed: true } }),
        ...combinedToolReceipt(toolReceipt, { ...failed, elapsed }) });
    } finally { media.dispose(); setToolPending(false); }
    if (writeAfterReply) void runLongTermWriter({ turn, replyId: reply.id, conn, history,
      foreground: turn.replies.find(item => item.id === reply.id)?.requestMetrics,
      onUpdate: onMemoryUpdate, reportUsage: (result, context, id, elapsed) =>
        recordDeepTalkUsage(conn, result, context, id, elapsed, LONG_TERM_WRITE_KIND) }).catch(() => {});
    return turn;
  });
}

export async function stopPendingDeepTalk(turn) {
  const reply = selectedReply(turn);
  if (!reply?.relayJob) return;
  await cancelRelayJob(reply.relayJob, reply.relayServer);
  return putReply(turn.id, reply.id, { status: 'stopped', relayJob: '', relayServer: '', error: '已停止' });
}

export async function deepTalkRequestPreview(text, manualKeys = []) {
  const [thread, materials, memory, settings, connections] = await Promise.all([
    readDeepTalkThread(), deepTalkMaterials(), deepTalkMemory(), deepTalkSettings(), deepTalkConnections(),
  ]);
  const { turns } = thread;
  const prompt = text.trim();
  const now = new Date();
  const context = await prepareChatWindow({ text: prompt, thread, history: turns, materials, memory, manualKeys,
    settings, conn: connections.find(item => item.id === settings.connectionId), at: +now, idleAllowed: true });
  const previous = turns.at(-1);
  const skipped = storyRecallSkip(prompt, previous, manualKeys);
  const historyPlan = !['manual', 'skipped'].includes(skipped) && planHistoryRecall({
    text: prompt, at: +now, offset: -now.getTimezoneOffset(), recent: turns, memory,
  });
  if (historyPlan) return { ...context, appVersion: APP_VERSION, historyRecall: { status: 'on_send', days: historyPlan.days } };
  if (!settings.autoStoryRecall || skipped) return { ...context, appVersion: APP_VERSION,
    storyLookupStatus: settings.autoStoryRecall ? skipped : 'off' };
  const recent = previous && !previous.excludeContext && !previous.sensitiveTopics?.length ? previous.text : '';
  const indexes = await readStoryIndexes(settings).catch(() => []);
  const plan = planStoryRoute(prompt, indexes, priorStoryAnchor(previous));
  if (plan.daily) return { ...context, appVersion: APP_VERSION, storyLookupStatus: 'skipped' };
  if (plan.semantic && settings.memoryConnectionId && indexes.length)
    return { ...context, appVersion: APP_VERSION, storyLookupStatus: 'locating_on_send' };
  const scope = plan.story ? { ...settings, storyRecallScope: 'selected', storyRecallIds: [plan.story.storyId] } : settings;
  const lookup = await findChatStoryReferences({ text: prompt, recent, settings: scope, variants: plan.terms, qualifierTerms: plan.qualifiers }).catch(() => ({ rows: [], failed: true }));
  const blocked = new Set((memory.mutedContexts || []).filter(item => item.context === context.contextKey).flatMap(item => item.keys));
  const rows = lookup.rows.filter(row => !blocked.has(row.key));
  return { ...context, appVersion: APP_VERSION, storyLookupDetails: lookup.details,
    storyRoute: plan.story && { storyId: plan.story.storyId, title: plan.story.title, method: plan.method },
    storyLookupStatus: rows.length ? 'candidates' : lookup.rows.length ? 'filtered' : emptyStoryLookupStatus(lookup),
    storyPreview: rows.slice(0, 3).map(row => ({ title: row.title, pinned: row.pinned })),
    storyClarification: lookup.clarify, storyMayExpand: !!lookup.expansionKeyword && !lookup.details?.outsideCardCount };
}

export async function updateDeepTalkMemory(update) {
  return db.kvUpdate([MEMORY_KEY], stored => {
    const memory = { entries: [], snapshot: [], processed: [], omitted: [], mutedContexts: [], ...stored[MEMORY_KEY] };
    const next = update(memory);
    return { values: { [MEMORY_KEY]: next }, result: next };
  });
}

export function showLegacyMemory(enabled) {
  return updateDeepTalkMemory(memory => ({ ...memory, timelineLegacyView: !!enabled }));
}

function omission(turnId, quote) {
  // Source ID blocks re-extraction. The fingerprint identifies the removed quote within that source.
  let hash = 2166136261;
  for (const char of String(quote || '').normalize('NFKC').replace(/\s+/gu, '')) {
    hash = Math.imul(hash ^ char.codePointAt(0), 16777619);
  }
  return { turnId, quote, fingerprint: (hash >>> 0).toString(16).padStart(8, '0') };
}

export function changeMemoryTimeline(id, action) {
  return updateDeepTalkMemory(memory => {
    const row = memory.timeline?.find(item => item.id === id);
    if (!row) throw new Error('找不到这条记忆');
    if (action === 'pin') {
      return { ...memory, timeline: memory.timeline.map(item => item === row
        ? { ...item, pinned: !(item.pinned ?? item.entry.pinned) } : item) };
    }
    if (action !== 'delete') throw new Error('不支持的记忆操作');
    const { turnId, quote, label } = row.entry;
    const matches = entry => entry.turnId === turnId && entry.quote === quote && entry.label === label;
    const omitted = turnId ? [...memory.omitted, omission(turnId, quote)] : memory.omitted;
    return { ...memory, omitted, timeline: memory.timeline.filter(item => item !== row),
      snapshot: memory.snapshot.filter(entry => !matches(entry)) };
  });
}

async function muteLastRecall(turn) {
  const reply = selectedReply(turn);
  if (!reply?.refs?.length || !reply.contextKey) return;
  await updateDeepTalkMemory(memory => {
    const old = memory.mutedContexts.find(item => item.context === reply.contextKey);
    const muted = { context: reply.contextKey, keys: [...new Set([...(old?.keys || []), ...reply.refs.map(part => part.key)])] };
    return { ...memory, mutedContexts: [...memory.mutedContexts.filter(item => item.context !== reply.contextKey), muted] };
  });
}

export async function rememberDeepTalkTurn(turn, reply = null) {
  const quote = (reply?.text ?? turn.text).trim();
  if (!quote) throw new Error('这一条还没有可记的文字');
  return updateDeepTalkMemory(memory => {
    if (memory.entries.some(entry => entry.status === 'active' && entry.quote === quote && entry.turnId === turn.id)) return memory;
    const at = Date.now();
    const item = { id: uid(), at, day: memoryDay(at), text: quote, quote, origin: 'manual', status: 'active', turnId: turn.id,
      replyId: reply?.id || '', sensitiveTopics: turn.sensitiveTopics || [], manualOnly: false, pinned: false };
    return { ...memory, entries: [...memory.entries, item] };
  });
}

export async function reviseDeepTalkMemory(id, patch) {
  return updateDeepTalkMemory(memory => {
    const entry = memory.entries.find(item => item.id === id);
    if (!entry) throw new Error('找不到这条记忆');
    const edited = typeof patch.text === 'string' && patch.text !== entry.text;
    const removed = patch.status === 'deleted';
    const omit = (removed || edited) && entry.turnId
      ? [...memory.omitted, omission(entry.turnId, entry.quote ?? entry.text)] : memory.omitted;
    const next = { ...entry, ...patch, ...(edited ? { origin: 'manual', quote: patch.text } : {}) };
    const keepSource = item => item.turnId !== entry.turnId || item.quote !== entry.quote;
    return { ...memory, omitted: omit, entries: memory.entries.map(item => item.id === id ? next : item),
      snapshot: removed || edited ? memory.snapshot.filter(keepSource) : memory.snapshot };
  });
}

export function memorySourceIds(memory, { backfill = false, longTerm } = {}) {
  return new Set([
    ...(memory.backfilled || []),
    ...(backfill ? [] : memory.processed || []),
    ...(memory.omitted || []).map(item => item.turnId),
    ...(memory.timeline || []).filter(row => !row.excluded).map(row => row.entry.turnId),
    ...(memory.snapshot || []).map(item => item.turnId),
    ...(memory.entries || []).filter(entry => entry.status === 'deleted' ||
      (entry.status !== 'superseded' && !entry.excludedSource)).map(entry => entry.turnId),
    ...[...(longTerm?.entries || []).filter(row => row.status === 'active' && !row.legacy?.excludedSource &&
      row.legacy?.status === 'candidate'), ...(longTerm?.pending || []), ...(longTerm?.tombstones || [])]
      .flatMap(row => row.source_turn_ids || []),
  ]);
}

export async function saveOrganizedDeepTalk(batch, snapshot, candidates, { signal, owner, backfill = false } = {}) {
  const keys = [MEMORY_KEY, ...LONG_TERM_KEYS, ...new Set(batch.map(turn => turnKey(turn.id)))];
  if (owner) keys.push(CHAT_ORGANIZE_JOB);
  return db.kvUpdate(keys, stored => {
    if (signal?.aborted || (owner && stored[CHAT_ORGANIZE_JOB]?.owner !== owner)) return { values: {}, result: { added: 0, processed: 0 } };
    const memory = { entries: [], snapshot: [], processed: [], omitted: [], mutedContexts: [], ...stored[MEMORY_KEY] };
    const longTerm = longTermMemoryFromValues(stored);
    const known = memorySourceIds(memory, { backfill, longTerm });
    const stable = new Map(batch.flatMap(turn => {
      const current = stored[turnKey(turn.id)];
      if (!current || known.has(turn.id) || current.selectedId !== turn.selectedId || current.text !== turn.text ||
          current.excludeContext || usedStoryRecall(current) || selectedReply(current)?.status !== 'done') return [];
      return [[turn.id, current]];
    }));
    if (!stable.size) return { values: {}, result: { added: 0, processed: 0 } };
    const protect = items => items.filter(item => stable.has(item.turnId)).map(item => {
      const topics = stable.get(item.turnId).sensitiveTopics;
      return topics?.length ? { ...item, sensitiveTopics: topics, manualOnly: true } : item;
    });
    const seen = new Set(memory.entries.filter(entry => entry.status !== 'superseded')
      .map(entry => String(entry.quote ?? entry.text ?? '').trim()));
    const additions = [];
    const preferences = [];
    for (const entry of protect(candidates)) {
      if (seen.has(entry.quote.trim())) continue;
      seen.add(entry.quote.trim());
      if (entry.kind === 'preference') preferences.push(entry);
      else additions.push(entry);
    }
    const pending = appendOrganizerPreferences(longTerm, preferences);
    const addedPending = pending.length - longTerm.pending.length;
    const rows = protect(snapshot);
    const latestByLabel = new Map();
    for (const row of rows) if (!latestByLabel.has(row.label)) latestByLabel.set(row.label, row);
    const next = { ...memory,
      snapshot: !backfill && rows.length ? [...latestByLabel.values()] : memory.snapshot,
      ...(memory.timeline && rows.length && { timeline: appendTimeline(memory.timeline, rows) }),
      entries: [...memory.entries, ...additions],
      processed: [...new Set([...memory.processed, ...stable.keys()])],
      ...(backfill && { backfilled: [...new Set([...(memory.backfilled || []), ...stable.keys()])] }),
    };
    return { values: { [MEMORY_KEY]: next, ...(addedPending ? { [PENDING_MEMORY_KEY]: pending } : {}) },
      result: { added: additions.length + addedPending, processed: stable.size } };
  });
}

export { recordDeepTalkUsage };
