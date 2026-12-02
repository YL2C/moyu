import { changeLongTermMemory, MEMORY_MODES, readLongTermMemory, readLongTermSources } from '../long-term-memory.js';
import { alwaysUsage, formatLongTermDate, LONG_TERM_INPUT_LIMIT, longTermAlwaysLimit } from '../long-term-memory-recall.js';
import { el, sheet, toast } from '../util.js';

const button = (label, click, attrs = {}) => el('button', { type: 'button', class: 'btn small', onclick: click, ...attrs }, label);
const muted = text => el('p', { class: 'deeptalk-subtle' }, text);
const actions = (...children) => el('div', { class: 'deeptalk-panel-actions' }, ...children);
const normalized = value => String(value || '').normalize('NFKC').toLowerCase();
const userSourceStatus = {
  match: '用户原话校验一致',
  changed: '原始用户发言在记忆写入后发生过修改',
  missing: '原始聊天记录已不可用',
  unverified: '旧记录未保存用户原话校验值',
};
const replySourceStatus = {
  match: '捕获时的回复版本校验一致',
  changed: '捕获时的回复版本在记忆写入后发生过修改',
  missing: '捕获时的回复版本已不可用',
  unverified: '旧记录未保存可核验的回复版本',
};
const quote = text => el('div', { class: 'deeptalk-quote' }, text);

function sourceSection(source, index) {
  const captured = source.capturedAt == null ? '' : '采集于 ' + formatLongTermDate(source.capturedAt);
  const userLabel = source.userStatus === 'changed' ? '用户发言（当前保存内容）' : '用户原话';
  const replyLabel = source.replyStatus === 'changed' ? '捕获版本的回复（当前保存内容）' : '捕获版本的回复';
  return el('section', { class: 'deeptalk-list-item' },
    el('h3', {}, '来源 ' + (index + 1)),
    source.turnId && muted('轮次 ' + source.turnId),
    captured && muted(captured),
    source.evidence ? [muted('写入时保存的核验短句'), quote(source.evidence)] : muted('旧记录未保存核验短句'),
    source.legacyQuote && muted('旧版保存的引文'),
    source.legacyQuote && quote(source.legacyQuote),
    muted(userSourceStatus[source.userStatus]),
    muted(replySourceStatus[source.replyStatus]),
    source.excluded && muted('此来源已设为不再联想'),
    source.turnText === undefined && source.replyId && muted('捕获时的回复版本 ' + source.replyId),
    (source.turnText !== undefined || source.replyText !== undefined) &&
      el('details', {}, el('summary', {}, '查看当时原话与回复'),
        source.turnText !== undefined && el('div', {}, muted(userLabel + ' · ' + formatLongTermDate(source.turnAt)), quote(source.turnText)),
        source.replyId && muted('捕获时的回复版本 ' + source.replyId),
        source.replyText !== undefined && el('div', {}, muted(replyLabel + ' · ' + formatLongTermDate(source.replyAt)), quote(source.replyText))));
}

export function longTermMemoryPanel(initial, { onCarry, onClose, settings }) {
  let state = initial;
  const query = el('input', { type: 'search', placeholder: '搜索正文或标签', 'aria-label': '搜索长期动态记忆' });
  const results = el('div');
  const pending = el('div');
  const capacity = muted('');
  const root = el('div', {}, capacity, actions(button('手动添加', () => edit()), query), results,
    el('h3', {}, '待确认'), pending);

  async function change(row, action, data, control) {
    if (control) control.disabled = true;
    try {
      await changeLongTermMemory(row?.id, action, data);
      state = await readLongTermMemory();
      render();
      return true;
    } catch (error) { toast(error.message); }
    finally { if (control) control.disabled = false; }
    return false;
  }

  function edit(row) {
    const dialog = sheet({ title: row ? '编辑长期记忆' : '添加长期记忆' });
    const content = el('textarea', { rows: '5', 'aria-label': '正文' }, row?.content || '');
    const tags = el('input', { type: 'text', value: row?.tags?.join('，') || '', placeholder: '用逗号分隔 1–4 个标签', 'aria-label': '标签' });
    dialog.body.append(el('label', { class: 'deeptalk-field' }, '正文', content), el('label', { class: 'deeptalk-field' }, '标签', tags));
    dialog.foot.append(button('取消', dialog.close), button('保存', async event => {
      if (await change(row, row ? 'edit' : 'add', { content: content.value, tags: tags.value }, event.currentTarget)) dialog.close();
    }));
  }

  async function showSource(row) {
    const dialog = sheet({ title: '长期记忆来源' });
    dialog.foot.append(button('关闭', dialog.close));
    const status = muted('正在核对来源…');
    status.setAttribute('role', 'status');
    if (row.reason) dialog.body.append(muted('写入理由 · ' + row.reason));
    dialog.body.append(status);
    try {
      const sources = await readLongTermSources(row);
      const sections = sources.map(sourceSection);
      if (sections.length && row.user_edited)
        sections.unshift(muted('当前记忆后来经过手动编辑，以下来源为历史写入依据。'));
      status.replaceWith(...(sections.length ? sections : [muted('手动添加，无聊天来源')]));
    } catch {
      status.textContent = '暂时无法读取来源，请重新打开查看。';
    }
  }

  function card(row, candidate) {
    const mode = el('select', { 'aria-label': '带入模式' }, Object.entries(MEMORY_MODES).map(([value, label]) => el('option', { value }, label)));
    mode.value = row.injection_mode || 'normal';
    mode.addEventListener('change', async () => {
      const requested = mode.value;
      if (!await change(row, 'mode', { mode: requested }, mode)) mode.value = row.injection_mode;
      else if (requested === 'always' && state.entries.find(item => item.id === row.id)?.injection_mode === 'normal') {
        toast('常驻额度不足，已设为普通。可切换其他条目的带入模式，或在整理设置调整额度。');
      }
    });
    const review = row.type === 'organizer_preference' ? '小工偏好' : row.type === 'conflict_candidate' ? '冲突候选' : '旧版候选';
    const replacement = row.replaced_by_id && (state.entries.find(item => item.id === row.replaced_by_id)?.content || row.replaced_by_id);
    const replaced = { merged: '已合并', outdated: '已失效' }[row.superseded_reason] || '已被替代';
    const subtitle = candidate ? review : [row.status === 'superseded' ? replaced : MEMORY_MODES[row.injection_mode],
      row.user_locked ? '已锁定' : '未锁定', row.user_edited && '手动编辑'].filter(Boolean).join(' · ');
    return el('article', { class: 'deeptalk-list-item' }, el('div', { class: 'deeptalk-quote' }, row.content),
      muted([subtitle, formatLongTermDate(row.updated_at ?? row.created_at), ...(row.tags || [])].filter(Boolean).join(' · ')),
      replacement && muted('替代条目 · ' + replacement), row.target_id && muted('冲突条目 · ' + row.target_id),
      candidate ? actions(button('确认保存', event => change(row, 'accept', {}, event.currentTarget)),
        button('拒绝', event => change(row, 'reject', {}, event.currentTarget)), button('来源', () => showSource(row))) :
        actions(button('编辑', () => edit(row)), button(row.user_locked ? '解锁' : '锁定', event => change(row, 'lock', {}, event.currentTarget)),
          row.status === 'active' && mode, button('来源', () => showSource(row)),
          row.status === 'active' && !row.legacy?.excludedSource && button('带入下一条', () => {
            onCarry?.('memory/' + row.id, row.content.slice(0, 24));
            onClose();
          }), button('删除', event => {
            if (window.confirm('删除这条长期记忆？')) void change(row, 'delete', {}, event.currentTarget);
          })));
  }

  function render() {
    const used = alwaysUsage(state.entries);
    const cap = longTermAlwaysLimit(settings);
    capacity.textContent = `常驻条目约 ${used} / ${cap} Token · 每轮长期记忆至多约 ${LONG_TERM_INPUT_LIMIT} Token。` +
      '额度不足时，新设常驻条目归为普通；超额资料留在库里，可按需检索。';
    const terms = normalized(query.value).trim().split(/\s+/u).filter(Boolean);
    const matches = row => terms.every(term => [row.content, ...(row.tags || [])].some(value => normalized(value).includes(term)));
    const entries = state.entries.filter(matches).reverse();
    const candidates = state.pending.filter(matches).reverse();
    results.replaceChildren(...(entries.length ? entries.map(row => card(row, false)) : [muted(terms.length ? '没有匹配的长期记忆。' : '暂无长期记忆。')]));
    pending.replaceChildren(...(candidates.length ? candidates.map(row => card(row, true)) : [muted(terms.length ? '没有匹配的候选。' : '暂无待确认候选。')]));
  }
  query.addEventListener('input', render);
  render();
  return root;
}
