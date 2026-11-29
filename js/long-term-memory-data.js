export const LONG_TERM_KEY = 'deeptalk.v1.longTerm.entries';
export const PENDING_MEMORY_KEY = 'deeptalk.v1.longTerm.pending';
export const MEMORY_TOMBSTONES_KEY = 'deeptalk.v1.longTerm.tombstones';
export const LONG_TERM_KEYS = [LONG_TERM_KEY, PENDING_MEMORY_KEY, MEMORY_TOMBSTONES_KEY];
export const LEGACY_MEMORY_KEY = 'deeptalk.v1.memory';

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

export function mergeLongTermRecords(local, incoming) {
  const merged = key => [...new Map([...(incoming.get(key) || []), ...(local.get(key) || [])]
    .map(row => [row.id, row])).values()];
  const tombstones = merged(MEMORY_TOMBSTONES_KEY);
  const removed = new Set(tombstones.map(row => row.entry_id).filter(Boolean));
  const entries = merged(LONG_TERM_KEY).filter(row => !removed.has(row.id));
  const confirmed = new Set(entries.map(row => row.id));
  const rejected = new Set(tombstones.map(row => row.fingerprint));
  const pending = merged(PENDING_MEMORY_KEY).filter(row => !removed.has(row.id) && !confirmed.has(row.id) &&
    !(row.type === 'organizer_preference' && rejected.has(memoryFingerprint(row.content))));
  return [[LONG_TERM_KEY, entries], [PENDING_MEMORY_KEY, pending], [MEMORY_TOMBSTONES_KEY, tombstones]];
}
