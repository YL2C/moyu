import { db } from './db.js';
import { uid } from './util.js';
import { memoryDay } from './deeptalk-timeline.js';
import { fitLongTermAlways } from './long-term-memory-recall.js';
import { digest } from './vault-crypto.js';
import { LEGACY_MEMORY_KEY, LONG_TERM_KEY, LONG_TERM_KEYS, MEMORY_TOMBSTONES_KEY, PENDING_MEMORY_KEY,
  contentUpdatedAt, memoryFingerprint, memoryFingerprintTerms, memoryTombstone } from './long-term-memory-data.js';

export const MEMORY_MODES = { always: '常驻', normal: '普通', manual_only: '仅手动' };
const SETTINGS_KEY = 'deeptalk.v1.settings';
const sourceIds = row => row.turnId ? [row.turnId] : [];
const tagsFor = row => [row.kind === 'preference' ? '相处偏好' : row.kind === 'term' ? '术语' : '聊天记忆'];
const sensitive = row => !!(row.sensitiveTopics?.length || row.legacy?.sensitiveTopics?.length);

export function localNow() {
  const date = new Date();
  return new Date(+date - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 23);
}

function fromLegacy(row) {
  return { id: row.id, content: row.text ?? row.quote ?? '', tags: tagsFor(row), reason: '',
    created_at: row.at ?? row.day ?? null, updated_at: row.at ?? row.day ?? null,
    source_turn_ids: sourceIds(row), legacy: row };
}

export function legacyPendingMemory(row) {
  return { ...fromLegacy(row), type: row.kind === 'preference' ? 'organizer_preference' : 'legacy_candidate' };
}

export function longTermMemoryFromValues(values) {
  return { entries: values[LONG_TERM_KEY] || [], pending: values[PENDING_MEMORY_KEY] || [],
    tombstones: values[MEMORY_TOMBSTONES_KEY] || [] };
}

export function appendOrganizerPreferences(state, preferences) {
  const seen = new Set([...state.entries, ...state.pending].map(row => memoryFingerprint(row.content)));
  for (const row of state.tombstones) seen.add(row.fingerprint);
  const pending = [...state.pending];
  for (const row of preferences) {
    const fingerprint = memoryFingerprint(row.text);
    if (seen.has(fingerprint) || seen.has(memoryFingerprint(row.quote))) continue;
    seen.add(fingerprint);
    pending.push({ ...legacyPendingMemory(row), id: 'preference:' + JSON.stringify([row.turnId, memoryFingerprint(row.quote)]) });
  }
  return pending;
}

function planMigration(values) {
  const state = longTermMemoryFromValues(values);
  const legacy = values[LEGACY_MEMORY_KEY];
  const known = new Set([...state.entries, ...state.pending].map(row => row.id));
  const fingerprints = new Set(state.tombstones.map(row => row.fingerprint));
  for (const row of state.tombstones) if (row.entry_id) known.add(row.entry_id);
  const changes = {};
  const append = (key, existing, row) => (changes[key] ||= [...existing]).push(row);
  for (const row of legacy?.entries || []) {
    if (!row?.id || known.has(row.id)) continue;
    known.add(row.id);
    const mapped = fromLegacy(row);
    if (['deleted', 'ignored', 'rejected'].includes(row.status)) {
      append(MEMORY_TOMBSTONES_KEY, state.tombstones, memoryTombstone(mapped, 'legacy_removed'));
    } else if (row.status === 'candidate') {
      if (row.kind === 'preference' && fingerprints.has(memoryFingerprint(mapped.content))) continue;
      append(PENDING_MEMORY_KEY, state.pending, legacyPendingMemory(row));
    } else {
      append(LONG_TERM_KEY, state.entries, { ...mapped, status: row.status === 'superseded' ? 'superseded' : 'active',
        injection_mode: row.manualOnly || sensitive(row) ? 'manual_only' : row.pinned ? 'always' : 'normal',
        user_edited: row.origin === 'manual', user_locked: false });
    }
  }
  const omissionIds = new Set(state.tombstones.map(row => row.id));
  for (const row of legacy?.omitted || []) {
    const fingerprint = memoryFingerprint(row.quote);
    const id = 'legacy:' + JSON.stringify([row.turnId, row.fingerprint || fingerprint]);
    if (omissionIds.has(id)) continue;
    omissionIds.add(id);
    append(MEMORY_TOMBSTONES_KEY, state.tombstones, { id, fingerprint, fingerprint_terms: memoryFingerprintTerms(row.quote),
      tags: [], source_turn_ids: sourceIds(row),
      disposition: 'legacy_omission', legacy_fingerprint: row.fingerprint ?? null });
  }
  return { values: changes, result: longTermMemoryFromValues({ ...values, ...changes }) };
}

export async function readLongTermMemory() {
  const keys = [LEGACY_MEMORY_KEY, ...LONG_TERM_KEYS];
  const rows = await db.kvGetMany(keys);
  const planned = planMigration(Object.fromEntries(keys.map((key, i) => [key, rows[i]])));
  return Object.keys(planned.values).length ? db.kvUpdate(keys, planMigration) : planned.result;
}

const sourceEncoder = new TextEncoder();
export const memorySourceHash = text => digest(sourceEncoder.encode(text.normalize('NFKC').replace(/\r\n?/g, '\n').trim()));

async function sourceStatus(text, hash) {
  if (typeof text !== 'string') return 'missing';
  if (!hash) return 'unverified';
  return await memorySourceHash(text) === hash ? 'match' : 'changed';
}

export async function readLongTermSources(row) {
  const captured = row.sources || [];
  const legacyId = row.legacy?.turnId;
  const legacyQuote = row.legacy?.quote;
  const ids = [...new Set([...(row.source_turn_ids || []), legacyId, ...captured.map(source => source.turnId)].filter(Boolean))];
  const turns = await db.kvGetMany(ids.map(id => 'deeptalk.v1.turn.' + id));
  const byId = new Map(ids.map((id, index) => [id, turns[index]]));
  const origins = ids.flatMap(turnId => {
    const sources = captured.filter(source => source.turnId === turnId);
    const legacy = turnId === legacyId ? legacyQuote : undefined;
    return sources.length && !legacy ? sources : [{ turnId, legacyQuote: legacy }, ...sources];
  });
  if (row.legacy && !legacyId && (legacyQuote || !ids.length)) origins.unshift({ legacyQuote });
  return Promise.all(origins.map(async source => {
    const turn = byId.get(source.turnId);
    const reply = source.replyId ? turn?.replies?.find(item => item.id === source.replyId) : undefined;
    const [userStatus, replyStatus] = await Promise.all([
      sourceStatus(turn?.text, source.userTextHash),
      source.replyId ? sourceStatus(reply?.text, source.replyTextHash) : 'unverified',
    ]);
    return { ...source, turnText: turn?.text, replyText: reply?.text, turnAt: turn?.at, replyAt: reply?.at,
      userStatus, replyStatus, excluded: !!(turn?.excludeContext ||
        (source.turnId === legacyId && row.legacy?.excludedSource)) };
  }));
}

export async function changeLongTermMemory(id, action, data = {}) {
  await readLongTermMemory();
  return db.kvUpdate([...LONG_TERM_KEYS, SETTINGS_KEY], values => {
    const { entries, pending, tombstones } = longTermMemoryFromValues(values);
    const now = localNow();
    if (action === 'accept' || action === 'reject') {
      const row = pending.find(item => item.id === id);
      if (!row) throw new Error('这条候选已处理，请刷新列表。');
      const changed = { [PENDING_MEMORY_KEY]: pending.filter(item => item.id !== id) };
      if (action === 'accept') {
        const { type, target_id, ...record } = row;
        changed[LONG_TERM_KEY] = [...entries.filter(item => item.id !== id), { ...record, status: 'active',
          injection_mode: sensitive(row) ? 'manual_only' : 'normal', user_edited: false, user_locked: false, updated_at: now }];
      } else changed[MEMORY_TOMBSTONES_KEY] = [...tombstones, memoryTombstone(row, 'rejected')];
      return { values: changed };
    }
    if (action === 'add') {
      id = uid();
      const record = { id, ...editableMemory(data), reason: '', status: 'active', injection_mode: 'normal',
        user_edited: true, user_locked: false, created_at: now, updated_at: now, content_updated_at: Date.now(), source_turn_ids: [] };
      return { values: { [LONG_TERM_KEY]: [...entries, record] } };
    }
    const row = entries.find(item => item.id === id);
    if (!row) throw new Error('找不到这条长期记忆，请刷新列表。');
    if (action === 'delete') return { values: { [LONG_TERM_KEY]: entries.filter(item => item.id !== id),
      [MEMORY_TOMBSTONES_KEY]: [...tombstones, memoryTombstone(row, 'deleted')] } };
    let patch;
    if (action === 'edit') patch = { ...editableMemory(data), user_edited: true };
    else if (action === 'lock') patch = { user_locked: !row.user_locked };
    else if (action === 'mode' && Object.hasOwn(MEMORY_MODES, data.mode)) {
      const next = { ...row, injection_mode: data.mode };
      patch = { injection_mode: row.injection_mode === 'always' ? data.mode :
        fitLongTermAlways(entries, next, values[SETTINGS_KEY]).injection_mode };
    }
    else throw new Error('不支持的长期记忆操作。');
    const content_updated_at = action === 'edit' ? Date.now() : contentUpdatedAt(row);
    const updated = { ...row, ...patch, updated_at: now, content_updated_at };
    return { values: { [LONG_TERM_KEY]: entries.map(item => item === row ? updated : item) } };
  });
}

function editableMemory({ content, tags }) {
  const text = String(content || '').trim();
  const labels = [...new Set(String(tags || '').split(/[,，、\n]/u).map(label => label.trim()).filter(Boolean))];
  if (!text || labels.length < 1 || labels.length > 4) throw new Error('请填写正文和 1–4 个标签。');
  return { content: text, tags: labels };
}

export async function readLongTermForRecall(memory, state) {
  const hidden = new Set([...state.pending.map(row => row.id), ...state.tombstones.map(row => row.entry_id)]);
  const old = new Map((memory.entries || []).map(row => [row.id, row]));
  const ids = new Set(state.entries.map(row => row.id));
  const eligible = state.entries.filter(row => {
    const original = old.get(row.id);
    return row.status === 'active' && row.content?.trim() && !hidden.has(row.id) &&
      !row.legacy?.excludedSource && !original?.excludedSource &&
      (!original || !['superseded', 'deleted', 'ignored', 'rejected'].includes(original.status));
  });
  const sourceIds = [...new Set(eligible.flatMap(row => row.source_turn_ids || []))];
  const sourceTurns = await db.kvGetMany(sourceIds.map(id => 'deeptalk.v1.turn.' + id));
  const turns = new Map(sourceTurns.filter(Boolean).map(turn => [turn.id, turn]));
  const longTerm = eligible.flatMap(row => {
    const sources = (row.source_turn_ids || []).map(id => turns.get(id)).filter(Boolean);
    if (sources.some(turn => turn.excludeContext)) return [];
    const original = old.get(row.id);
    const topics = [...new Set([...(original?.sensitiveTopics || []), ...(row.sensitiveTopics || []),
      ...(row.legacy?.sensitiveTopics || []), ...sources.flatMap(turn => turn.sensitiveTopics || [])])];
    const injection_mode = topics.length || sources.some(turn => turn.manualOnly) ? 'manual_only' : row.injection_mode;
    const days = sources.map(turn => memoryDay(turn.at, turn.utcOffsetMinutes, 4)).filter(Boolean);
    const sourceDays = days.length ? [...new Set(days)] : row.legacy?.day ? [row.legacy.day] : [];
    return [{ ...row, injection_mode, sensitiveTopics: topics, sourceDays }];
  });
  return { ...memory, entries: [...old.values()].filter(row => !ids.has(row.id) && !hidden.has(row.id)), longTerm };
}
