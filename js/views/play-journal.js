// 仅按一组字段的组合识别手账，不依赖角色名、故事名或卡片携带的脚本。
import { el } from '../util.js';

// 兼容旧解析器和 [Bars]{{#好感度}}{{38}}{{文案#掌控欲}}… 这类扁平字段。
// 只有下一列确实是数值才把文案末尾的 #名称 当成新指标，失败就保留原行。
function flatMetrics(values) {
  if (!values || values.length < 5 || values.length % 2 !== 1) return null;
  const records = [];
  let name = values[0].replace(/^[#＃﹟]\s*/u, '');
  for (let i = 1; i < values.length; i += 2) {
    if (!name || !/^\d+$/.test(values[i])) return null;
    let words = values[i + 1];
    const next = i + 2 < values.length && words.match(/[#＃﹟]([^#＃﹟|｜\n]+)$/u);
    if (i + 2 < values.length && !next) return null;
    if (next) words = words.slice(0, next.index).trimEnd();
    records.push([name, values[i], words]);
    if (next) name = next[1].trim();
  }
  return records;
}

export function isJournal(name, rows) {
  if (name !== 'cat') return false;
  if (rows.some(row => row.label?.toLowerCase() === 'bars' && (row.records?.some(parts => parts.length === 3) || flatMetrics(row.values)))) return true;
  const keys = new Set(rows.map(row => row.label?.toLowerCase()));
  const anchors = ['bars', 'money'].filter(key => keys.has(key)).length;
  const others = ['intro', 'appearance', 'thoughts', 'saves', 'book'].filter(key => keys.has(key)).length;
  return anchors === 2 || (anchors === 1 && others >= 2) || others >= 4;
}

const block = (title, ...children) => el('div', { class: 'play-status-field journal-section' },
  title && el('div', { class: 'play-status-label', text: title }), ...children);
const line = (label, value) => el('div', { class: 'journal-line' },
  el('span', { text: label }), el('span', { text: value }));

function meter(label, value, integer = false) {
  const valid = (integer ? /^\d+$/ : /^\d+(?:\.\d+)?$/).test(value) && Number(value) <= 100;
  return el('div', { class: 'journal-meter' },
    el('div', {}, label, el('b', { text: value }), valid && el('small', {}, '/ 100')),
    valid && el('progress', { max: '100', value, 'aria-label': label, 'aria-valuetext': value + ' / 100' }));
}

function metrics(records) {
  return block('', el('div', { class: 'journal-metrics' }, ...records.map(parts => {
    const [name, value, comment] = parts;
    if (!name || !value || parts.length !== 3) return el('div', { text: parts.join(' · ') });
    const reason = comment.match(/(?:（[^（）]*）|\([^()]*\))$/u);
    const words = reason ? comment.slice(0, reason.index).trimEnd() : comment;
    const row = meter(name, value, true);
    if (words) row.append(el('p', { class: 'journal-words', text: words }));
    if (reason) row.append(el('p', { class: 'journal-reason', text: reason[0] }));
    return row;
  })));
}

// 以分为单位相加，只在各项都可明确解读时展示推算值。空值和解析失败不当作零。
function cents(text) {
  const m = text.match(/^([+−-]?)\s*[¥￥]?(\d+|\d{1,3}(?:,\d{3})+)(?:\.(\d{1,2}))?$/);
  if (!m || m[2].length > 24) return null;
  const value = BigInt(m[2].replaceAll(',', '') + (m[3] || '').padEnd(2, '0'));
  return /[−-]/.test(m[1]) ? -value : value;
}

function amount(value, sign = '') {
  const magnitude = value < 0n ? -value : value;
  const fraction = magnitude % 100n;
  return (value < 0n ? '−' : magnitude ? sign : '') + '¥' + (magnitude / 100n).toLocaleString('zh-CN') +
    (fraction ? '.' + String(fraction).padStart(2, '0') : '');
}

function bills(text, expense) {
  const plain = cents(text);
  const rows = [];
  let total = 0n;
  function add(label, raw) {
    const n = cents(raw);
    if (n == null || (expense ? raw.startsWith('+') : n < 0n)) return false;
    const value = n < 0n ? -n : n;
    total += value;
    if (label) rows.push({ label, value });
    return true;
  }
  if (plain != null) return add('', text) ? { rows, total } : null;
  const entry = /([^;；|｜]+)[;；]\s*([+−-]?\s*[¥￥]?[\d,]+(?:\.\d{1,2})?)(?:\s*[|｜、]\s*|\s+|$)/y;
  while (entry.lastIndex < text.length) {
    const match = entry.exec(text);
    if (!match || !match[1].trim() || !add(match[1].trim(), match[2].trim())) return null;
  }
  return rows.length ? { rows, total } : null;
}

// 无花括号时，竖线也可能分隔同一类收支。只按明确的正负号或两端的 0 还原边界。
function moneyColumns(values) {
  if (values.length === 4) return values;
  if (values.length < 4 || cents(values.at(-2)) == null) return null;
  const entries = values.slice(0, -2);
  const income = [], cost = [];
  for (const [i, entry] of entries.entries()) {
    const sign = entry.match(/^[^;；]+[;；]\s*([+−-])/u)?.[1];
    if (sign === '+' || (i === 0 && entry === '0')) {
      if (cost.length) return null;
      income.push(entry);
    } else if (sign === '-' || sign === '−' || (i === entries.length - 1 && entry === '0')) cost.push(entry);
    else return null;
  }
  if (!income.length || !cost.length) return null;
  return [income.join('|'), cost.join('|'), ...values.slice(-2)];
}

function ledger(values) {
  const columns = moneyColumns(values);
  if (!columns) return block('今日账本', el('div', { class: 'journal-unknown' },
    ...values.map(text => el('div', { text }))));
  const [incoming, outgoing, initial, note] = columns;
  const income = bills(incoming, false), cost = bills(outgoing, true), base = cents(initial);
  const book = el('div', { class: 'journal-ledger' });
  for (const [title, raw, items, sign] of [['今日收入', incoming, income, '+'], ['今日支出', outgoing, cost, '−']]) {
    const group = el('div', { class: 'journal-bills' }, line(title, items ? amount(items.total, sign) : raw || '未填写'));
    for (const item of items?.rows || []) group.append(line(item.label, amount(item.value, sign)));
    book.append(group);
  }
  book.append(line('初始资产', base == null ? initial || '未填写' : amount(base)));
  if (base != null && income && cost) {
    const balance = line('当前总资产（推算）', amount(base + income.total - cost.total));
    balance.classList.add('journal-balance');
    book.append(balance);
  }
  return block('今日账本', book, note && el('div', { class: 'journal-comment' },
    el('span', {}, '记号笔记录'), note));
}

function saves(records, numbered) {
  const list = el('ol', { class: 'journal-saves' });
  for (const [i, parts] of records.entries()) {
    const hasId = numbered || (parts.length >= 5 && /^\d+$/.test(parts[0]));
    const id = hasId ? parts[0] : String(i + 1).padStart(2, '0');
    const fields = hasId ? parts.slice(1) : parts;
    const content = el('div');
    if (fields.length >= 3) {
      const [when, where, title, ...notes] = fields;
      content.append(el('strong', { text: title }), el('div', { class: 'journal-meta', text: [when, where].join(' · ') }));
      for (const text of notes) content.append(el('div', { text }));
    } else content.textContent = fields.join(' · ');
    list.append(el('li', {}, el('span', { text: id }), content));
  }
  return block('近期存档', list);
}

export function journalField({ label, values, records, numbered }) {
  const key = label.toLowerCase();
  if (key === 'saves' && records) return saves(records, numbered);
  if (key === 'bars') {
    const groups = records || flatMetrics(values);
    if (groups) return metrics(groups);
  }
  if (!values) return null;
  if (key === 'money') return ledger(values);
  if (key === 'book' && values.length === 3) {
    const [title, excerpt, comment] = values;
    // 旧手账明确标出的意译或简介仍可阅读，但不再按引文排版。
    const summary = /^(?:[（(【\[]\s*)?(?:意译|大意|概述|内容简介|书籍介绍|书籍简介|书籍摘要|简介|摘要)\s*[）)】\]：:]/u.test(excerpt);
    return block('读书笔记', el('strong', { text: title }),
      excerpt === '原文待核实' ? el('div', { class: 'journal-meta', text: excerpt })
        : summary ? line('非原文', excerpt) : el('div', { class: 'journal-excerpt', text: excerpt }),
      line('读后感', comment));
  }
  if (values.length !== 2) return null;
  switch (key) {
    case 'intro': return block('此刻', el('div', { text: values.join('　') }));
    case 'appearance': return block('', line('着装', values[0]), line('姿态', values[1]));
    case 'bars': return block('', el('div', { class: 'journal-bars' }, meter('在意值', values[0]), meter('真心值', values[1])));
    case 'thoughts': return block('心里话', ...values.map(text => el('div', { text })));
    default: return null;
  }
}
