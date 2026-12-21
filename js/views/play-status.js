// 跑团阅读视图专用。只从字符串生成临时展示数据，不写入章节或请求。
import { el } from '../util.js';
import { parseReply } from '../parse.js';
import { isJournal, journalField } from './play-journal.js';

const known = new Set('cat status panel diary notebook stat stats hud journal memo tracker state card info'.split(' '));
const voidTags = new Set('area base br col embed hr img input link meta param source track wbr basefont bgsound command frame keygen spacer'.split(' '));
const reserved = new Set(`
  think thinking reasoning analysis details summary
  html head title body style script noscript template slot main header footer section nav article aside search address
  h1 h2 h3 h4 h5 h6 hgroup blockquote div p pre ol ul menu li dl dt dd figure figcaption
  a abbr b bdi bdo cite code data dfn em i kbd mark q rp rt ruby s samp small span strong sub sup time u var
  audio canvas iframe map object picture video svg math del ins table caption colgroup thead tbody tfoot tr th td
  button datalist fieldset form label legend meter optgroup option output progress select selectedcontent textarea dialog
  acronym applet big blink center content dir font frameset image isindex listing marquee menuitem multicol nextid
  nobr noembed noframes plaintext rb rtc shadow strike tt xmp portal fencedframe
`.trim().split(/\s+/));

// 只遮掉代码区域的尖括号。长度和换行保持不变，切片始终取自原字符串。
function maskCode(source) {
  if (!source.includes('`') && !source.includes('~~~')) return source;
  let fence = '';
  const mask = text => text.replace(/</g, ' ');
  const result = [];
  let paragraph = [];
  // 颜文字里常有单个反引号。只有同一段内成对、等长的反引号才能遮住标签。
  function flush() {
    if (!paragraph.length) return;
    const text = paragraph.join('\n');
    const ticks = [...text.matchAll(/`+/g)];
    const next = new Map();
    for (let i = ticks.length - 1; i >= 0; i--) {
      const tick = ticks[i];
      tick.end = next.get(tick[0].length);
      next.set(tick[0].length, i);
    }
    let start = 0;
    for (let i = 0; i < ticks.length; i++) {
      const tick = ticks[i];
      if (tick.end == null || text[tick.index - 1] === '\\') continue;
      const closing = ticks[tick.end];
      result.push(text.slice(start, tick.index), mask(text.slice(tick.index, closing.index)));
      start = closing.index;
      i = tick.end;
    }
    result.push(text.slice(start), '\n');
    paragraph = [];
  }
  for (const line of source.split('\n')) {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (!fence && !marker && line.trim()) { paragraph.push(line); continue; }
    flush();
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = '';
    } else if (marker) fence = marker[1];
    result.push(mask(line), '\n');
  }
  flush();
  return result.join('').slice(0, -1);
}

// 分隔符只在双花括号之外有意义。整行必须匹配，避免吃掉半截字段或尾注。
function mustache(text, records) {
  const token = records ? /#\s*\{\{([\s\S]*?)\}\}\s*/y : /\{\{([\s\S]*?)\}\}\s*/y;
  const values = [];
  while (token.lastIndex < text.length) {
    const match = token.exec(text);
    if (!match || match[1].includes('{{')) return null;
    values.push(match[1].trim());
  }
  return values.length ? values : null;
}

const parts = text => text.split(/[|｜]/).map(value => value.trim());
// 字段外的竖线切列，双花括号内的竖线属于字段值（例如同一天的多笔收入）。
function pipeField(label, content) {
  const bars = label.toLowerCase() === 'bars';
  if (bars || label.toLowerCase() === 'saves') {
    // 有些模型把井号一起包在指标名里，或在记录之间多输出一根竖线。
    // 仅规范指标边界，不拆文案里被 {{...}} 保护的 # 和 |。
    content = content.replace(/[\u200b\ufeff]/g, '').trim()
      .replace(/\{\{([\s\S]*?)\}\}|[＃﹟]/gu, (token, inner, offset, source) => {
        if (inner == null) return '#';
        if (!bars || !/^\s*[#＃﹟]/u.test(inner)) return token;
        const next = source.slice(offset + token.length);
        if (!/^[^|｜]+[|｜]\s*\d+\s*[|｜]/.test(inner) && !/^\s*[|｜]\s*(?:\{\{\s*)?\d+/.test(next)) return token;
        return inner.trim().replace(/^[＃﹟]/u, '#');
      });
    if (bars && /^[^#|｜]+[|｜]\s*\d+\s*[|｜][\s\S]*#[^#|｜]+[|｜]\s*\d+\s*[|｜]/.test(content)) content = '#' + content;
  }
  const metrics = bars && content.startsWith('#');
  if (/^#\s*\{\{/.test(content)) {
    const records = mustache(content, true);
    if (records) return { label, records: records.map(parts) };
    if (!metrics) return null;
  }
  const numbered = !metrics && /^#\d+\s*[|｜]/.test(content);
  const records = [];
  let start = 0, values = [];
  function push(end) {
    const raw = content.slice(start, end).trim();
    const wrapped = raw.match(/^\{\{([\s\S]*?)\}\}$/);
    values.push(wrapped ? wrapped[1].trim() : raw);
  }
  for (const token of content.matchAll(/\{\{[\s\S]*?\}\}|\{\{|\}\}|#|[|｜]/g)) {
    if (token[0] === '{{' || token[0] === '}}') return null;
    if (token[0].startsWith('{{')) continue;
    if (token[0] === '#') {
      // 命名指标按 # 分条，普通编号存档仍只在 #01| 这类边界分条。
      if (!metrics && !(numbered && /^\d+\s*[|｜]/.test(content.slice(token.index + 1)))) continue;
      if (token.index) {
        if (!metrics || values.length !== 3 || content.slice(start, token.index).trim()) push(token.index);
        records.push(values);
        values = [];
      }
    } else push(token.index);
    start = token.index + 1;
  }
  push(content.length);
  if (!numbered && !metrics) return { label, values };
  records.push(values);
  return metrics ? { label, records } : { label, records, numbered: true };
}

function field(line) {
  const template = line.match(/^\[([^\]|｜]+)\]\s*([\s\S]*)$/);
  if (template) {
    const label = template[1].trim();
    if (label.toLowerCase() === 'bars' && /^[#＃﹟]/u.test(template[2]) && /[|｜]/.test(template[2]))
      return pipeField(label, template[2]);
    const multi = template[2].startsWith('#');
    const values = mustache(template[2], multi);
    if (!label || !values) return null;
    return multi ? { label, records: values.map(parts) } : { label, values };
  }
  const pipe = line.match(/^\[([^\]|｜]+)[|｜]([\s\S]*)\]$/);
  if (pipe) {
    const label = pipe[1].trim(), content = pipe[2].trim();
    if (!label || !content) return null;
    return pipeField(label, content);
  }
  const pair = line.match(/^【([^】]+)】\s*(.+)$/)
    || line.match(/^(?:-\s*)?([^:：<>{}\[\]]{1,60})[：:]\s*(.+)$/);
  if (!pair || !pair[1].trim() || /^\d+$/.test(pair[1]) || pair[2].startsWith('//')) return null;
  return { label: pair[1].trim(), values: [pair[2].trim()] };
}

function rowsFor(content) {
  const rows = [];
  // 允许相邻字段写在同一行，保留值里的方括号。
  const lines = content.replace(/\{\{[\s\S]*?\}\}|\][ \t]*(?=\[[^\]\n|｜]+[|｜])/g,
    match => match.startsWith(']') ? ']\n' : match).split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const start = i;
    let line = lines[i].trim();
    if (!line) continue;
    // 存档条目和摘录允许在方括号内换行，缺失右括号时不吞掉下一字段。
    if (/^\[[^\]|｜]+[|｜]/.test(line) && !line.endsWith(']')) {
      for (let end = i + 1; end < lines.length && !/^\s*\[/.test(lines[end]); end++) {
        if (lines[end].trimEnd().endsWith(']')) {
          line = lines.slice(i, end + 1).join('\n').trim();
          i = end;
          break;
        }
      }
    }
    const last = rows.at(-1);
    const continuation = last?.records && !last.numbered && /^#\s*\{\{/.test(line);
    // 值偶尔跨行。遇到下一字段即停止尝试，不让缺失的右括号吞掉后续行。
    if (continuation || /^\[[^\]]+\]\s*#?\s*\{\{/.test(line)) {
      if (line.lastIndexOf('{{') > line.lastIndexOf('}}')) {
        let end = i + 1;
        while (end < lines.length && !/^\s*(?:\[|【|#?\s*\{\{)/.test(lines[end])) {
          if (lines[end].includes('}}')) {
            line = lines.slice(start, end + 1).join('\n').trim();
            i = end;
            break;
          }
          end++;
        }
      }
    }
    if (continuation) {
      const more = mustache(line, true);
      if (more) { last.records.push(...more.map(parts)); continue; }
    }
    rows.push(field(line) || { text: lines.slice(start, i + 1).join('\n') });
  }
  return rows;
}

// 酒馆卡嵌在正文中的短消息。只做就地文字排版，不取头像、表情文件或执行卡片脚本。
const onlineTag = /^(?:[lr]_(?:txt|vc|img|emj|hb|zz|ore)|xt|tap|bgm|t)$/;
function onlineText(name, raw) {
  if (!raw.trim() || /[\r\n]/.test(raw)) return '';
  const clean = value => value.trim().replace(/^\{\{(.*)\}\}$/, '$1').trim();
  if (name === 'xt' || name === 'tap') return '〔提示〕' + clean(raw);
  if (name === 'bgm') return '♫ ' + clean(raw);
  const fields = raw.split(/[|｜]/).map(clean);
  if (name === 't') {
    if (fields.length !== 7) return '';
    const [post, time, views, shares, quotes, likes, saves] = fields;
    return `〔动态〕${post}\n\n${time} · 查看 ${views} · 转发 ${shares} · 引用 ${quotes} · 喜欢 ${likes} · 收藏 ${saves}`;
  }
  const type = name.slice(2);
  const [sender, , detail, extra] = fields;
  if (!sender || fields.length !== (['vc', 'zz', 'ore'].includes(type) ? 4 : 3)) return '';
  const prefix = '〔' + sender + '〕';
  switch (type) {
    case 'txt': return detail ? prefix + detail : '';
    case 'img': return prefix + '图片描述 · ' + detail;
    case 'emj': return prefix + (/^(?:https?:|data:)|\.(?:png|gif|jpe?g|webp|svg|bmp|ico|tiff?)(?:[?#].*)?$/i.test(detail) ? '［表情包］' : '表情 · ' + detail);
    case 'vc': return prefix + '语音 ' + detail + ' · ' + extra;
    case 'hb': return prefix + '红包 · ' + detail;
    case 'zz': return prefix + '转账 ' + extra + ' · ' + detail;
    case 'ore': return prefix + '位置 · ' + detail + ' · ' + extra;
  }
}

export function projectPlayStatus(source, streaming = false) {
  const blocks = [];
  if (!source.includes('<')) return { mainText: source, blocks };
  try {
    const masked = maskCode(source);
    const tags = /<!--[\s\S]*?(?:-->|$)|<[ \t]*(\/?)[ \t]*([a-z][a-z\d_-]*)(?=[\s/>])((?:[^<>"']|"[^"]*"|'[^']*')*)>/gi;
    const protectedTags = [];
    let active = null, offset = 0, mainText = '';
    for (const token of masked.matchAll(tags)) {
      if (!token[2] || masked[token.index - 1] === '\\') continue;
      const name = token[2].toLowerCase(), closing = !!token[1];
      // 未知、未配对的标记不能截走后面真正的状态栏。
      if (active && active.name !== 'cot' && !known.has(active.name) && !closing && known.has(name) && !token[3].trim()) active = null;
      if (active) {
        if (!closing || name !== active.name || token[3].trim()) continue;
        const value = source.slice(active.start, token.index);
        if (name === 'cot' || onlineTag.test(name)) {
          const display = name === 'cot' ? '' : onlineText(name, value);
          if (display || name === 'cot') {
            mainText += source.slice(offset, active.index) + (display ? '\n\n' + display + '\n\n' : '');
            offset = token.index + token[0].length;
          }
          active = null;
          continue;
        }
        const rows = rowsFor(value);
        if (rows.length && (known.has(name) || rows.some(row => row.label))) {
          mainText += source.slice(offset, active.index);
          blocks.push({ name, rows });
          offset = token.index + token[0].length;
        }
        active = null;
        continue;
      }
      if (reserved.has(name)) {
        if (closing) {
          const index = protectedTags.lastIndexOf(name);
          if (index >= 0) protectedTags.length = index;
        } else if (!/\/\s*$/.test(token[3])) protectedTags.push(name);
        continue;
      }
      if (protectedTags.length || voidTags.has(name) || token[3].trim() || (!/^[a-z]+$/.test(name) && !onlineTag.test(name))) continue;
      if (!closing) active = { name, index: token.index, start: token.index + token[0].length };
    }
    if (active && (active.name === 'cot' || onlineTag.test(active.name))) {
      return { mainText: mainText + source.slice(offset, streaming ? active.index : undefined), blocks };
    }
    if (active && (known.has(active.name) || rowsFor(source.slice(active.start)).some(row => row.label))) {
      mainText += source.slice(offset, active.index);
      // 手账漏掉结束标签时，只有独立标题和可验证的弹幕/选项才构成明确边界。
      if (active.name === 'cat') {
        const tail = source.slice(active.start);
        const marker = /^[ \t]*(?:\*\*)?[【\[](?:弹幕|选项)[】\]](?:\*\*)?[：:]?[ \t]*\r?$/m.exec(tail);
        if (marker) {
          const rest = tail.slice(marker.index);
          const { danmu, options } = parseReply(rest);
          const rows = rowsFor(tail.slice(0, marker.index));
          if (isJournal('cat', rows) && (options.length >= 2 || danmu.some(d => d.name || /[｜|]/.test(d.text)))) {
            blocks.push({ name: 'cat', rows });
            return { mainText: mainText + '\n' + rest, blocks };
          }
        }
      }
      // 未闭合的尾段可能在【选项】之后。单独按纯文本还原，避免被选项数量上限截断。
      return streaming ? { mainText, blocks, pending: true } : { mainText, blocks, rawTail: source.slice(active.index) };
    }
    if (streaming && !protectedTags.length) {
      const partial = masked.match(/<[ \t]*([a-z_]*)[ \t]*$/i);
      if (partial && ([...known, 'cot', 'xt', 'tap', 'bgm'].some(name => name.startsWith(partial[1].toLowerCase())) ||
          /^[lr](?:_[a-z]*)?$/i.test(partial[1]))) {
        return { mainText: mainText + source.slice(offset, partial.index), blocks };
      }
    }
    return { mainText: mainText + source.slice(offset), blocks };
  } catch {
    return { mainText: '', blocks: [], rawTail: source };
  }
}

function valuesView(values) {
  const box = el('div', { class: 'play-status-values' });
  for (const text of values) {
    const numeric = values.length > 1 && /^[+−-]?[0-9.,]+%?$/.test(text);
    box.append(el('span', { class: numeric ? 'play-status-number' : null, text }));
  }
  return box;
}

export function statusViews({ blocks, pending, rawTail }, expanded) {
  const views = blocks.map(({ name, rows }, index) => {
    const journal = isJournal(name, rows);
    const first = rows[0];
    const brief = first.values?.slice(0, 2) || first.records?.[0]?.slice(0, 2) || [first.text];
    if (first.label && brief.length === 1) brief.unshift(first.label);
    const preview = brief.filter(Boolean).join(' · ');
    const summary = el('span', { class: 'play-status-preview' });
    if (journal && first.label?.toLowerCase() === 'intro' && first.values?.length === 2 && brief.every(Boolean)) {
      // 颜文字保持完整，日期、天气、地点优先按分隔符换行。
      summary.classList.add('journal-intro');
      summary.append(el('span', { text: brief[0] + ' ·' }), ' ');
      for (const [, space, text] of brief[1].matchAll(/(\s*)([^/／]*[/／]|[^/／]+$)/g)) {
        summary.append(space, el('span', { text }));
      }
    } else summary.textContent = preview;
    const title = (journal ? '手账' : '状态栏') + (blocks.length > 1 ? ' ' + (index + 1) : '');
    const card = el('details', { class: 'play-status', open: expanded.has(index) },
      el('summary', {}, el('span', { class: 'play-status-icon', 'aria-hidden': 'true' }),
        el('strong', { text: title }), summary),
      el('div', { class: 'play-status-body' }, ...rows.map(row => {
        if (!row.label) return el('div', { class: 'play-status-note', text: row.text });
        if (journal) {
          const entry = journalField(row);
          if (entry) return entry;
        }
        const value = row.records
          ? el('ol', { class: row.numbered ? 'numbered' : null },
            ...row.records.map(parts => el('li', {}, valuesView(parts))))
          : valuesView(row.values);
        return el('div', { class: 'play-status-field' }, el('div', { class: 'play-status-label', text: row.label }), value);
      })));
    // 原生 toggle 事件异步触发，下一段流式文本可能先替换掉整张卡。
    // 在本次点击中同步记录状态，键盘激活 summary 同样走这里。
    card.querySelector('summary').addEventListener('click', event => {
      event.preventDefault();
      card.open = !card.open;
      if (card.open) expanded.add(index);
      else expanded.delete(index);
    });
    return card;
  });
  if (pending) views.push(el('div', { class: 'play-status-wait', role: 'status', text: '状态栏生成中…' }));
  if (rawTail) views.push(el('div', { class: 'play-status-note', text: rawTail }));
  return views;
}
