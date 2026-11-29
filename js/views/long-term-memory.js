import { changeLongTermMemory, MEMORY_MODES, readLongTermMemory } from '../long-term-memory.js';
import { el, sheet, toast } from '../util.js';

const button = (label, click, attrs = {}) => el('button', { type: 'button', class: 'btn small', onclick: click, ...attrs }, label);
const muted = text => el('p', { class: 'deeptalk-subtle' }, text);
const actions = (...children) => el('div', { class: 'deeptalk-panel-actions' }, ...children);
const day = value => typeof value === 'number' && Number.isFinite(new Date(value).getTime())
  ? new Date(value).toLocaleString('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })
  : value?.replace?.('T', ' ') || '日期未知';
const normalized = value => String(value || '').normalize('NFKC').toLowerCase();

export function longTermMemoryPanel(initial, { onCarry, onClose }) {
  let state = initial;
  const query = el('input', { type: 'search', placeholder: '搜索正文或标签', 'aria-label': '搜索长期动态记忆' });
  const results = el('div');
  const pending = el('div');
  const root = el('div', {}, actions(button('手动添加', () => edit()), query), results,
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

  function showSource(row) {
    const dialog = sheet({ title: '长期记忆来源' });
    dialog.body.append(muted(row.source_turn_ids?.length ? '来源轮次 ' + row.source_turn_ids.join('、') : '手动添加'),
      ...[row.legacy?.quote && el('div', { class: 'deeptalk-quote' }, row.legacy.quote), row.reason && muted(row.reason)].filter(Boolean));
    dialog.foot.append(button('关闭', dialog.close));
  }

  function card(row, candidate) {
    const mode = el('select', { 'aria-label': '带入模式' }, Object.entries(MEMORY_MODES).map(([value, label]) => el('option', { value }, label)));
    mode.value = row.injection_mode || 'normal';
    mode.addEventListener('change', async () => {
      if (!await change(row, 'mode', { mode: mode.value }, mode)) mode.value = row.injection_mode;
    });
    const review = row.type === 'organizer_preference' ? '小工偏好' : row.type === 'conflict' ? '冲突候选' : '旧版候选';
    const replacement = row.replaced_by_id && (state.entries.find(item => item.id === row.replaced_by_id)?.content || row.replaced_by_id);
    const replaced = { merged: '已合并', outdated: '已失效' }[row.superseded_reason] || '已被替代';
    const subtitle = candidate ? review : [row.status === 'superseded' ? replaced : MEMORY_MODES[row.injection_mode],
      row.user_locked ? '已锁定' : '未锁定', row.user_edited && '手动编辑'].filter(Boolean).join(' · ');
    return el('article', { class: 'deeptalk-list-item' }, el('div', { class: 'deeptalk-quote' }, row.content),
      muted([subtitle, day(row.updated_at), ...(row.tags || [])].filter(Boolean).join(' · ')),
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
