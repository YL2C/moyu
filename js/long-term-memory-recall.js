import { textTokens } from './deeptalk-window.js';

export const LONG_TERM_INPUT_LIMIT = 1500;
export const LONG_TERM_ALWAYS_LIMIT = 1000;

export function longTermAlwaysLimit(settings = {}) {
  const value = settings.longTermAlwaysTokens;
  if (!Number.isInteger(value)) return LONG_TERM_ALWAYS_LIMIT;
  return Math.max(0, Math.min(LONG_TERM_ALWAYS_LIMIT, value));
}

export const normalizeMemory = value => String(value ?? '').normalize('NFKC')
  .toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
export const longTermKey = row => 'memory/' + row.id;

const heading = (title, rows) => rows.length ? '【' + title + '】\n' + rows.map(row => '・' + row.content.trim()).join('\n') : '';
const cost = block => block ? textTokens('\n\n' + block) : 0;
const alwaysBlock = rows => heading('长期动态记忆 · 常驻', rows);
const regularBlock = rows => heading('长期动态记忆 · 本轮参考', rows);
const manualBlock = rows => heading('长期动态记忆 · 本轮手动带入', rows);

function timestamp(value) {
  if (typeof value === 'number') return value;
  if (typeof value !== 'string' || !value) return NaN;
  const iso = value.length === 10 ? value + 'T00:00:00' : value.replace(/^(\d{4}-\d\d-\d\d) /, '$1T');
  return Date.parse(iso);
}

export function formatLongTermDate(value) {
  const time = timestamp(value);
  if (value == null || value === '' || !Number.isFinite(time)) return '日期未知';
  const date = new Date(time);
  if (!Number.isFinite(+date)) return '日期未知';
  const label = `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`;
  const digits = part => String(part).padStart(2, '0');
  return typeof value === 'string' && value.length === 10 ? label
    : `${label} ${digits(date.getHours())}:${digits(date.getMinutes())}`;
}

const latestFirst = (a, b) => (timestamp(b.updated_at || b.created_at) || 0) - (timestamp(a.updated_at || a.created_at) || 0);
export const canAutoUseLongTerm = row => row.status === 'active' && row.injection_mode !== 'manual_only' &&
  !row.sensitiveTopics?.length && !row.legacy?.sensitiveTopics?.length && !row.legacy?.excludedSource;

export function alwaysUsage(rows) {
  const distinct = new Map();
  for (const row of rows) {
    if (row.injection_mode !== 'always' || !canAutoUseLongTerm(row)) continue;
    const key = normalizeMemory(row.content);
    if (key && !distinct.has(key)) distinct.set(key, row);
  }
  return cost(alwaysBlock([...distinct.values()]));
}

export function fitLongTermAlways(rows, row, settings) {
  if (row.injection_mode !== 'always' || !canAutoUseLongTerm(row)) return row;
  const always = rows.filter(item => item.id !== row.id);
  return alwaysUsage([...always, row]) > longTermAlwaysLimit(settings) ? { ...row, injection_mode: 'normal' } : row;
}

export function selectLongTermMemory(rows, { settings, manualKeys, blocked, skipNormal = false } = {}) {
  const seen = new Set();
  function pack(candidates, budget, format, allowExcerpt = false) {
    const picked = [];
    for (const row of candidates) {
      const exact = normalizeMemory(row.content);
      if (!exact || seen.has(exact)) continue;
      let part = row;
      if (cost(format([...picked, row])) > budget) {
        if (!allowExcerpt || budget - cost(format(picked)) < 40) continue;
        const chars = Array.from(row.content.trim());
        let low = 0, high = chars.length;
        while (low < high) {
          const mid = Math.ceil((low + high) / 2);
          const content = chars.slice(0, mid).join('') + '…';
          if (cost(format([...picked, { content }])) <= budget) low = mid;
          else high = mid - 1;
        }
        if (!low) continue;
        part = { ...row, content: chars.slice(0, low).join('') + '…', clipped: true };
      }
      seen.add(exact);
      picked.push(part);
    }
    const text = format(picked);
    return { picked, text, tokens: cost(text) };
  }
  const selected = new Set(manualKeys);
  const explicit = rows.filter(row => selected.has(longTermKey(row)));
  const automatic = rows.filter(row => !selected.has(longTermKey(row)) && canAutoUseLongTerm(row));
  const normal = skipNormal ? [] : automatic.filter(row => row.injection_mode === 'normal' && !blocked?.has(longTermKey(row))).sort(latestFirst);
  const reserve = normal.length ? LONG_TERM_INPUT_LIMIT - LONG_TERM_ALWAYS_LIMIT : 0;
  const manual = pack(explicit, LONG_TERM_INPUT_LIMIT - reserve, manualBlock, true);
  const always = pack(automatic.filter(row => row.injection_mode === 'always'),
    Math.min(longTermAlwaysLimit(settings), LONG_TERM_INPUT_LIMIT - manual.tokens - reserve), alwaysBlock);
  const regular = pack(normal, LONG_TERM_INPUT_LIMIT - manual.tokens - always.tokens, regularBlock);
  return { always, regular, manual };
}

export function findLongTermMemory(rows, { queries, days }, blocked) {
  return rows.flatMap(row => {
    if (!canAutoUseLongTerm(row) || blocked.has(longTermKey(row)) ||
        (days.length && !row.sourceDays?.some(day => days.includes(day)))) return [];
    const content = normalizeMemory(row.content);
    const tags = (row.tags || []).map(normalizeMemory);
    const score = queries.reduce((total, query) => total + (tags.includes(query) ? 4
      : content.includes(query) ? 3 : tags.some(tag => tag.includes(query)) ? 2 : 0), 0);
    return score ? [{ row, score }] : [];
  }).sort((a, b) => b.score - a.score || latestFirst(a.row, b.row)).slice(0, 3).map(hit => hit.row);
}

export function formatLongTermHits(rows, limit, queries) {
  const header = '【已保存的长期动态记忆】';
  const lines = [];
  const keys = new Set();
  let remaining = limit - header.length;
  for (const row of rows) {
    const content = row.content.trim();
    const exact = normalizeMemory(content);
    if (!exact || keys.has(exact) || remaining < 14) continue;
    let excerpt = content;
    if (content.length > remaining - 2) {
      const raw = content.toLowerCase();
      const anchor = queries.map(query => raw.indexOf(query)).find(index => index >= 0);
      const start = Math.min(Math.max(0, (anchor ?? 0) - Math.floor(remaining / 3)), content.length - remaining + 4);
      const end = start + remaining - (start > 0 ? 4 : 3);
      excerpt = (start > 0 ? '…' : '') + content.slice(start, end)
        .replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/gu, '') + '…';
    }
    const line = '・' + excerpt;
    lines.push(line);
    keys.add(exact);
    remaining -= line.length + 1;
  }
  return { text: lines.length ? [header, ...lines].join('\n') : '', count: lines.length };
}
