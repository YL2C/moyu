export const LONG_TERM_KEY = 'deeptalk.v1.longTerm.entries';
export const PENDING_MEMORY_KEY = 'deeptalk.v1.longTerm.pending';
export const MEMORY_TOMBSTONES_KEY = 'deeptalk.v1.longTerm.tombstones';
export const LONG_TERM_KEYS = [LONG_TERM_KEY, PENDING_MEMORY_KEY, MEMORY_TOMBSTONES_KEY];
export const LEGACY_MEMORY_KEY = 'deeptalk.v1.memory';
export const sourceTurnIds = row => [...new Set([...(row.source_turn_ids || []),
  ...(row.sources || []).map(source => source.turnId)].filter(Boolean))];

// The first copy preserves the captured snapshot when a source is replayed.
export function mergeSourceFields(...rows) {
  if (!rows.some(row => row?.sources)) return {};
  const sources = new Map();
  for (const row of rows) {
    for (const source of row?.sources || []) {
      const key = JSON.stringify([source.turnId, source.replyId, source.evidence]);
      if (!sources.has(key)) sources.set(key, source);
    }
  }
  return { sources: [...sources.values()], source_turn_ids: [...new Set(rows.filter(Boolean).flatMap(sourceTurnIds))] };
}

export function memoryFingerprint(content) {
  let hash = 0xcbf29ce484222325n;
  const normalized = String(content || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  for (const char of normalized) hash = BigInt.asUintN(64, (hash ^ BigInt(char.codePointAt(0))) * 0x100000001b3n);
  return hash.toString(16).padStart(16, '0');
}

export function memoryFingerprintTerms(content) {
  const text = Array.from(String(content || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')).slice(0, 500);
  return [...new Set(text.slice(1).map((char, i) => memoryFingerprint(text[i] + char)))].sort();
}

export function memoryTombstone(row, disposition) {
  return { id: 'entry:' + row.id, entry_id: row.id, fingerprint: memoryFingerprint(row.content),
    fingerprint_terms: memoryFingerprintTerms(row.content), tags: row.tags,
    source_turn_ids: row.source_turn_ids, disposition };
}

function timestamp(value) {
  if (typeof value === 'number') return Number.isFinite(new Date(value).getTime()) ? value : null;
  if (typeof value !== 'string') return null;
  const parts = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?)(Z|[+-]\d{2}:?\d{2})?)?$/u.exec(value.trim());
  if (!parts) return null;
  const [, day, time = '00:00:00', zone = ''] = parts;
  const calendarDay = new Date(day + 'T00:00:00Z');
  if (!Number.isFinite(+calendarDay) || calendarDay.toISOString().slice(0, 10) !== day) return null;
  const parsed = Date.parse(day + 'T' + time + zone);
  return Number.isFinite(parsed) ? parsed : null;
}

export function contentUpdatedAt(row) {
  if (row.content_updated_at !== undefined) return timestamp(row.content_updated_at);
  const created = timestamp(row.created_at);
  // Older writers replaced automatic entries without editing their body, but still advanced updated_at.
  if (row.status === 'superseded' && !row.user_edited) return created;
  return timestamp(row.updated_at) ?? (row.user_edited ? null : created);
}

const isNewer = (incoming, local) => incoming !== null && local !== null && incoming > local;
const byId = rows => new Map(rows.map(row => [row.id, row]));
const hasReplacement = row => typeof row.replaced_by_id === 'string' && row.replaced_by_id.trim() && row.replaced_by_id !== row.id;

function copyFields(target, source, keys) {
  for (const key of keys) {
    if (Object.hasOwn(source, key)) target[key] = source[key];
    else delete target[key];
  }
}

function mergeEntry(local, incoming) {
  const merged = { ...incoming, ...local, ...mergeSourceFields(local, incoming) };
  const localTime = contentUpdatedAt(local);
  const incomingTime = contentUpdatedAt(incoming);
  const body = isNewer(incomingTime, localTime) ? incoming : local;
  copyFields(merged, body, ['content', 'tags', 'user_edited', 'content_updated_at']);

  if (isNewer(timestamp(incoming.updated_at), timestamp(local.updated_at))) {
    merged.updated_at = incoming.updated_at;
    for (const key of ['user_locked', 'injection_mode']) {
      if (Object.hasOwn(incoming, key)) merged[key] = incoming[key];
    }
  }

  // The lifecycle donor supplies the entire replacement link, independent of the chosen body.
  const replacements = [local, incoming].filter(row => row.status === 'superseded');
  const lifecycle = replacements.find(hasReplacement) || replacements[0];
  if (lifecycle) copyFields(merged, lifecycle, ['status', 'replaced_by_id', 'superseded_reason']);

  const bodyTime = body === local ? localTime : incomingTime;
  // Preserve the original comparison on later restores, even if status or updated_at has changed.
  if (contentUpdatedAt(merged) !== bodyTime) merged.content_updated_at = bodyTime;
  return merged;
}

export function mergeLongTermRecords(local, incoming) {
  const combined = key => byId([...(incoming.get(key) || []), ...(local.get(key) || [])]);
  const markers = combined(MEMORY_TOMBSTONES_KEY);
  const removed = new Set([...markers.values()].map(row => row.entry_id).filter(Boolean));
  for (const side of [local, incoming]) {
    for (const row of side.get(LONG_TERM_KEY) || []) {
      if (row.status !== 'deleted' || removed.has(row.id)) continue;
      const marker = memoryTombstone(row, 'deleted');
      markers.set(marker.id, marker);
      removed.add(row.id);
    }
  }
  const tombstones = [...markers.values()];
  const saved = byId(incoming.get(LONG_TERM_KEY) || []);
  for (const row of local.get(LONG_TERM_KEY) || []) {
    if (removed.has(row.id)) continue;
    const other = saved.get(row.id);
    saved.set(row.id, other ? mergeEntry(row, other) : row);
  }
  const entries = [...saved.values()].filter(row => !removed.has(row.id))
    .map(row => ({ ...row, ...mergeSourceFields(row) }));
  const confirmed = new Set(entries.map(row => row.id));
  const rejected = new Set(tombstones.map(row => row.fingerprint));
  const backupPending = byId(incoming.get(PENDING_MEMORY_KEY) || []);
  const pending = [...combined(PENDING_MEMORY_KEY).values()].filter(row => !removed.has(row.id) && !confirmed.has(row.id) &&
    !(row.type === 'organizer_preference' && rejected.has(memoryFingerprint(row.content))))
    .map(row => ({ ...row, ...mergeSourceFields(row, backupPending.get(row.id)) }));
  return [[LONG_TERM_KEY, entries], [PENDING_MEMORY_KEY, pending], [MEMORY_TOMBSTONES_KEY, tombstones]];
}
