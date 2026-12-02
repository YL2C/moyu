import { textTokens } from './deeptalk-window.js';

export const LONG_TERM_INPUT_LIMIT = 1500;
export const LONG_TERM_ALWAYS_LIMIT = 1000;

export function longTermAlwaysLimit(settings = {}) {
  const value = settings.longTermAlwaysTokens;
  if (!Number.isInteger(value)) return LONG_TERM_ALWAYS_LIMIT;
  return Math.max(0, Math.min(LONG_TERM_ALWAYS_LIMIT, value));
}

const foldMemory = value => String(value ?? '').normalize('NFKC').toLowerCase();
export const normalizeMemory = value => foldMemory(value).replace(/[^\p{L}\p{N}]/gu, '');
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

const NORMAL_RELEVANCE_MIN = 6;
const RECALL_WORDS = /(\p{Script=Han}+)|(?:(?!\p{Script=Han})[\p{L}\p{N}])+/gu;
const FILLER = /(?:你)?还记得|(?:我|你|我们)(?:上(?:一)?次|之前|以前)?(?:提到过|提过|说过|说的|聊过)|请问|帮我(?:看看|想想)|的时候|是什么|为什么|怎么样/gu;
const RECALL_CUE = /还记得|记不记得|(?:上(?:一)?次|之前|以前|那次).{0,8}(?:提到|提过|说过|说的|聊过)/u;
const HABIT_QUESTION = /习惯|偏好|平时(?:怎么|会|都)|通常怎么/u;
const HABIT_RECORD = /习惯|偏好|一贯|从不|每(?:次|天|周)|只(?:选|用|在|喝|吃)/u;
const VAGUE_QUERY = /^(?:[嗯哦哈啊嘿]+|好[的呀啊吧]?|是的|对[的呀啊]?|行[呀啊吧]?|你好|早安|晚安|谢谢(?:你)?|收到|知道了|明白了?|了解了?|没错|我也是|然后呢|后来呢|那后来呢|那之后呢|继续说|对就是这个|这个|那个|什么|怎么了|ok(?:ay)?|hi|hello|thanks?)$/u;
const GENERIC_TERMS = new Set([
  '聊天记忆', '相处偏好', '术语', '长期记忆', '我平时', '我之前', '我觉得', '我的默认',
  'about', 'have', 'just', 'know', 'like', 'that', 'them', 'then', 'there', 'these', 'they',
  'this', 'want', 'what', 'when', 'where', 'which', 'with', 'would', 'your',
]);

// Keep punctuation between Han runs and word boundaries around other scripts.
function recallText(value) {
  return value.replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(RECALL_WORDS, (word, han) => han ? word : ' ' + word + ' ')
    .replace(/ +/g, ' ');
}

function recallQuery(text) {
  const raw = foldMemory(text).slice(0, 600);
  const exact = normalizeMemory(raw);
  if (Array.from(exact).length < 2 || VAGUE_QUERY.test(exact) || GENERIC_TERMS.has(exact)) return null;
  const lexical = recallText(raw.replace(FILLER, ' '));
  const clauses = raw.split(/[，,。！？!?；;\n]+/u);
  return { exact: recallText(raw).trim(), lexical, words: [...lexical.matchAll(RECALL_WORDS)],
    habitClauses: clauses.filter(clause => HABIT_QUESTION.test(clause)).map(recallText),
    recallClauses: clauses.filter(clause => RECALL_CUE.test(clause)).map(recallText) };
}

function contentMatches(words, content) {
  const matches = [];
  for (const { 0: word, 1: han, index } of words) {
    if (!han) {
      if (word.length >= 4 && /\p{L}/u.test(word) && !GENERIC_TERMS.has(word) && content.includes(' ' + word + ' ')) {
        matches.push({ value: word, start: index, end: index + word.length, score: word.length >= 7 ? 4 : 3 });
      }
      continue;
    }
    const chars = Array.from(han);
    let start = index;
    for (let at = 0; at <= chars.length - 3; at++) {
      for (let length = Math.min(6, chars.length - at); length >= 3; length--) {
        const value = chars.slice(at, at + length).join('');
        if (!content.includes(value) || GENERIC_TERMS.has(value)) continue;
        matches.push({ value, start, end: start + value.length, score: length === 6 ? 6 : length - 1 });
        break;
      }
      start += chars[at].length;
    }
  }
  return matches;
}

function normalRelevance(query, row) {
  const raw = foldMemory(row.content).slice(0, 6000);
  const content = recallText(raw);
  if (content.trim() === query.exact) return 8;
  const matches = contentMatches(query.words, content);
  let score = 0;
  if (query.habitClauses.length && HABIT_RECORD.test(raw)) {
    for (const match of matches) {
      const term = /^\p{Script=Han}+$/u.test(match.value) ? match.value : ' ' + match.value + ' ';
      if (match.score >= 3 && query.habitClauses.some(clause => clause.includes(term))) {
        score = Math.max(score, match.score + 3);
      }
    }
  }
  for (const tag of row.tags || []) {
    const value = normalizeMemory(tag);
    const length = Array.from(value).length;
    if (length < 2 || VAGUE_QUERY.test(value) || GENERIC_TERMS.has(value)) continue;
    const term = recallText(foldMemory(tag).trim());
    if (term.trim() === query.exact) return Math.max(score, 8);
    if (length < 3 || !/\p{L}/u.test(value)) continue;
    const start = query.lexical.indexOf(term);
    if (start < 0) continue;
    if (!content.includes(term) && query.recallClauses.some(clause => clause.includes(term))) score = Math.max(score, 6);
    matches.push({ value, start, end: start + term.length, score: length >= 5 ? 4 : 3 });
  }
  // Repeated or overlapping text supplies a single piece of evidence.
  matches.sort((a, b) => b.score - a.score);
  score = Math.max(score, matches[0]?.score || 0);
  for (const match of matches) {
    if (score >= match.score + matches[0].score) break;
    for (const other of matches) {
      if (score >= match.score + other.score) break;
      const separate = match.end <= other.start || other.end <= match.start;
      if (separate && !match.value.includes(other.value) && !other.value.includes(match.value)) {
        score = match.score + other.score;
        break;
      }
    }
  }
  return score;
}

export function selectLongTermMemory(rows, { text, settings, manualKeys, blocked, skipNormal = false, priorNormalKeys = [] } = {}) {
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
  const normal = skipNormal ? [] : automatic.filter(row => row.injection_mode === 'normal' && !blocked?.has(longTermKey(row)));
  const query = normal.length ? recallQuery(text) : null;
  const relevant = query ? normal.map(row => ({ row, score: normalRelevance(query, row) }))
    .filter(hit => hit.score >= NORMAL_RELEVANCE_MIN)
    .sort((a, b) => b.score - a.score || latestFirst(a.row, b.row))
    .map(hit => hit.row) : [];
  const fresh = new Set(relevant.map(longTermKey));
  const available = new Map(normal.map(row => [longTermKey(row), row]));
  const continuedKeys = new Set(priorNormalKeys.filter(key => available.has(key) && !fresh.has(key)));
  // Preserve the existing manual and always allocations independently of relevance.
  const reserve = normal.length ? LONG_TERM_INPUT_LIMIT - LONG_TERM_ALWAYS_LIMIT : 0;
  const manual = pack(explicit, LONG_TERM_INPUT_LIMIT - reserve, manualBlock, true);
  const always = pack(automatic.filter(row => row.injection_mode === 'always'),
    Math.min(longTermAlwaysLimit(settings), LONG_TERM_INPUT_LIMIT - manual.tokens - reserve), alwaysBlock);
  const regular = pack([...relevant, ...[...continuedKeys].map(key => available.get(key))],
    LONG_TERM_INPUT_LIMIT - manual.tokens - always.tokens, regularBlock);
  return { always, regular, manual, continuedKeys };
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
