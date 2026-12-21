import { el, sheet, toast, uid } from '../util.js';
import { MODULE_MODES } from '../state.js';
import { canEditRule, deleteModules, deleteStoryRules, saveRule } from '../rules.js';
import { KIND_LABEL } from '../tavern.js';

const stopClick = event => event.stopPropagation();
const chars = n => n >= 10000 ? (n / 10000).toFixed(1).replace(/\.0$/, '') + ' 万字' : n + ' 字';

function describeRule(rule) {
  const words = String(rule.keywords || '');
  const trigger = rule.mode === 'keyword' && words
    ? words.slice(0, 40) + (words.length > 40 ? '…' : '') : MODULE_MODES[rule.mode];
  return [trigger, (rule.text?.length || 0) + ' 字', !canEditRule(rule) && '只读'].filter(Boolean).join(' · ');
}

export function rulePanel({ mods, packs = [], enabled, storyId, onChange = () => {}, onDelete, onGroup,
  onUndo, onDeletePack, onDeleted, beforeDelete, onOpen, onCopy }) {
  const root = el('div', { class: 'rule-manager', 'data-source': storyId ? 'story' : 'shared' });
  const selected = new Set();
  const toolbar = el('div', { class: 'row batch-bar' });
  const summary = el('span', { class: 'hint' });
  const batch = el('details', { class: 'rule-batch', open: !enabled && !storyId }, el('summary', {}, '批量操作', summary), toolbar);
  const updates = [];
  const sync = () => {
    updates.forEach(update => update());
    summary.textContent = `已选 ${selected.size}/${mods.length}`;
    toolbar.querySelectorAll('[data-needs-selection]').forEach(button => button.disabled = !selected.size);
  };
  function selectBox(ids, label, caption = '') {
    const input = el('input', { type: 'checkbox', 'aria-label': label, onchange: () => {
      ids.forEach(id => input.checked ? selected.add(id) : selected.delete(id));
      sync();
    } });
    updates.push(() => {
      input.checked = ids.every(id => selected.has(id));
      input.indeterminate = !input.checked && ids.some(id => selected.has(id));
    });
    return el('label', { class: 'rule-select', onclick: stopClick }, input, caption);
  }
  function change(ids, value) {
    ids.forEach(id => enabled[id] = value);
    onChange();
    sync();
  }
  function enableSwitch(ids, label, defaults) {
    const input = el('input', { type: 'checkbox', 'aria-label': label, onchange: () => {
      change(defaults && input.checked ? defaults : ids, input.checked);
    } });
    updates.push(() => {
      input.checked = defaults ? ids.some(id => enabled[id]) : ids.every(id => enabled[id]);
      input.indeterminate = !input.checked && ids.some(id => enabled[id]);
    });
    return el('label', { class: 'switch', onclick: stopClick }, input, el('span'));
  }
  function action(label, work, needsSelection = false) {
    return el('button', { type: 'button', class: 'btn small', 'data-needs-selection': needsSelection,
      onclick: async () => {
        try { await work([...selected]); } catch (error) { toast(error.message); }
      } }, label);
  }
  const all = mods.map(m => m.id);
  toolbar.append(
    action('全选', () => { all.forEach(id => selected.add(id)); sync(); }),
    action('反选', () => { all.forEach(id => selected.has(id) ? selected.delete(id) : selected.add(id)); sync(); }),
  );
  if (enabled) toolbar.append(
    action('开启所选', ids => change(ids, true), true), action('关闭所选', ids => change(ids, false), true),
    action('全部开启', () => change(all, true)), action('全部关闭', () => change(all, false)),
  );
  if (onGroup) toolbar.append(action('归为预设', onGroup, true));
  if (onDelete) toolbar.append(action('删除所选', onDelete, true));
  if (onUndo) toolbar.append(action('撤销上次删除', onUndo));
  if (mods.length || onUndo) root.append(batch);
  const groups = new Map();
  for (const m of mods) {
    const key = m.pack || '';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(m);
  }
  for (const [key, members] of groups) {
    const pack = packs.find(p => p.id === key);
    const name = pack?.name || (key ? '导入的预设' : '未分组模块');
    const ids = members.map(m => m.id);
    const details = el('details', { class: 'rule-pack' });
    const count = el('small');
    const title = el('summary', {}, el('span', { class: 'rule-pack-name' }, name, count));
    const controls = el('div', { class: 'row rule-group-controls' }, selectBox(ids, '选择整组 ' + name, '选择整组'));
    const localPack = enabled && pack && onDeletePack && !/\.docx$/i.test(pack.file || '');
    if (localPack) {
      // 酒馆整包开关按导入时的默认值恢复；组内开关仍可一次全开。
      const defaults = members.filter(m => m.defaultOn !== false).map(m => m.id);
      const master = enableSwitch(ids, '整包开关 ' + name, defaults.length ? defaults : ids);
      const header = el('div', { class: 'rule-pack-with-master' }, details, master);
      root.append(header);
    } else root.append(details);
    if (enabled) controls.append(el('div', { class: 'row rule-group-all' }, '整组全开', enableSwitch(ids, '启用整组 ' + name)));
    updates.push(() => {
      const active = enabled && members.filter(m => enabled[m.id]);
      count.textContent = [KIND_LABEL[pack?.kind], active ? `已开 ${active.length}/${members.length} 条` : `${members.length} 条`,
        localPack && active.length && '每轮约 ' + chars(active.reduce((sum, m) => sum + (m.text?.length || 0), 0))]
        .filter(Boolean).join(' · ');
    });
    details.append(title, controls);
    if (onCopy) {
      const selectedHere = () => members.filter(m => selected.has(m.id));
      const copy = action('', () => {
        const picked = selectedHere();
        onCopy(picked.length ? picked : members, pack);
      });
      copy.classList.add('rule-copy');
      updates.push(() => {
        const n = selectedHere().length;
        copy.textContent = n && n < ids.length ? '复制本组所选 ' + n + ' 条到本故事' : '复制整组到本故事';
      });
      details.append(copy);
    }
    for (const m of members) {
      const name = el('span');
      const meta = el('small');
      const select = selectBox([m.id], '选择模块 ' + m.name);
      const toggle = enabled && enableSwitch([m.id], '启用模块 ' + m.name);
      const refresh = () => {
        name.textContent = m.name;
        meta.textContent = describeRule(m);
        select.firstChild.setAttribute('aria-label', '选择模块 ' + m.name);
        toggle?.firstChild.setAttribute('aria-label', '启用模块 ' + m.name);
      };
      const open = event => {
        event.stopPropagation();
        const editor = editRuleModule(m, { storyId, beforeDelete, onDeleted,
          onCopy: onCopy && (draft => onCopy([draft], pack, editor)),
          onSaved: () => { refresh(); sync(); } });
        onOpen?.(editor);
      };
      refresh();
      details.append(el('div', { class: 'switch-row rule-row', 'data-rule-id': m.id }, select,
        el('button', { type: 'button', class: 'lbl rule-content', onclick: open }, name, meta),
        toggle || el('button', { type: 'button', class: 'btn small ghost', onclick: open }, canEditRule(m) ? '编辑' : '查看')));
    }
    if (localPack) details.append(el('div', { class: 'rule-pack-footer' },
      el('button', { type: 'button', class: 'btn small ghost danger-text',
        disabled: members.some(m => !canEditRule(m)), onclick: () => onDeletePack(pack, members) }, '删除这个包')));
  }
  if (!mods.length) root.append(el('div', { class: 'hint', text: '还没有规则模块。' }));
  sync();
  return root;
}

export function collapseSettings(wrap, section = '') {
  const children = [...wrap.children];
  let current = null, index = 0;
  const groups = [];
  for (const child of children) {
    if (child.classList.contains('section-title')) {
      const key = 'moyu-yl2c.settings.fold.' + (child.dataset.foldKey || child.id || child.textContent);
      let stored = null; try { stored = localStorage.getItem(key); } catch {}
      const active = child.id === 'sec-' + section;
      current = el('details', { class: 'settings-section', id: child.id || 'settings-section-' + index++ });
      current.open = active || stored === 'open' || (stored === null && child.textContent === '关于');
      current.append(el('summary', { 'data-section': child.textContent, text: child.textContent }));
      current.addEventListener('toggle', () => { try { localStorage.setItem(key, currentForEvent.open ? 'open' : 'closed'); } catch {} });
      const currentForEvent = current;
      child.replaceWith(current); groups.push(current);
    } else if (current) current.append(child);
  }
  wrap.prepend(el('div', { class: 'row fold-tools' },
    el('button', { class: 'btn small', onclick: () => groups.forEach(g => g.open = true) }, '全部展开'),
    el('button', { class: 'btn small', onclick: () => groups.forEach(g => g.open = false) }, '全部收起')));
}

// 在游玩和番外中用对象归属区分共用规则与故事规则，即使两边同名也能定位原条目。
export function editStoryRule(story, rule, refresh) {
  const storyId = story.localModules?.some(m => m.id === rule.id) ? story.id : undefined;
  return editRuleModule(rule, { storyId, onSaved: refresh, onDeleted: refresh });
}

export function editRuleModule(existing, { storyId, onSaved, onDeleted, beforeDelete, onCopy } = {}) {
  const isNew = !existing;
  const m = existing || { id: uid(), name: '', text: '', note: '', mode: 'always', keywords: '' };
  const writable = canEditRule(existing);
  let busy = false;
  const s = sheet({ title: isNew ? '新规则模块' : writable ? '编辑模块' : '查看模块', canDismiss: () => !busy });
  s.panel.classList.add('rule-editor');
  s.body.append(el('div', { class: 'rule-source' }, storyId ? '仅用于当前故事' : '共用规则 · 修改会同步到使用它的故事'));
  const name = el('input', { type: 'text', placeholder: '例：成人场景、弹幕写法、现代奢华' }); name.value = m.name ?? '';
  const mode = el('select');
  for (const [k, v] of Object.entries(MODULE_MODES)) mode.append(el('option', { value: k }, v));
  mode.value = m.mode || 'always';
  const kw = el('input', { type: 'text', placeholder: '用顿号分开，例：宴会、晚宴、酒会' }); kw.value = m.keywords || '';
  const kwField = el('div', { class: 'field' }, el('label', { text: '关键词' }), kw, el('div', { class: 'hint', text: '最近的剧情或你的输入里出现其中任何一个，这一轮就发送这个模块。' }));
  const text = el('textarea', { class: 'tall', placeholder: '发给模型的规则正文' }); text.value = m.text ?? ''; text.style.minHeight = '34vh';
  const note = el('textarea', { placeholder: '为什么定这条、原话、例子……只给自己看，不发给模型，不花钱。' }); note.value = m.note || '';
  const syncKw = () => { kwField.style.display = mode.value === 'keyword' ? '' : 'none'; };
  mode.addEventListener('change', syncKw); syncKw();
  s.body.append(
    el('div', { class: 'field' }, el('label', { text: '名字' }), name),
    el('div', { class: 'field' }, el('label', { text: '什么时候发送' }), mode,
      el('div', { class: 'hint', text: '“一直发送”：启用的故事每轮都带上。“手动开关”：在游玩页右上角打开才带上，适合成人场景这类情境规则。“关键词”：提到时才带上。' })),
    kwField,
    el('div', { class: 'field' }, el('label', { text: '规则正文（发给模型）' }), text),
    el('div', { class: 'field' }, el('label', { text: '备注（不发给模型）' }), note),
  );
  const fields = { name, mode, keywords: kw, text, note };
  const initial = {};
  for (const [key, field] of Object.entries(fields)) {
    field.setAttribute('aria-label', field.closest('.field').querySelector('label').textContent);
    initial[key] = field.value;
    if (!writable) {
      if (field === mode) field.disabled = true;
      else field.readOnly = true;
    }
  }
  function changesFromFields() {
    if (!name.value.trim()) throw new Error('起个名字');
    // 未改过的 textarea 保留原始换行符。
    const changes = isNew ? { ...m } : {};
    for (const [key, field] of Object.entries(fields)) {
      if (isNew || field.value !== initial[key])
        changes[key] = key === 'name' || key === 'keywords' ? field.value.trim() : field.value;
    }
    return changes;
  }
  if (onCopy) s.body.querySelector('.rule-source').append(el('button', {
    class: 'btn small rule-copy', type: 'button', onclick: () => {
      try { onCopy({ ...m, ...changesFromFields() }); } catch (error) { toast(error.message); }
    },
  }, '复制到本故事'));
  const close = el('button', { class: 'btn ghost', onclick: s.close }, writable ? '取消' : '关闭');
  if (!writable) { s.foot.append(close); return s; }
  function commit(work) {
    return async () => {
      if (busy) return;
      busy = true;
      for (const button of s.foot.children) button.disabled = true;
      try { await work(); s.close(); }
      catch (error) { toast(error.message); }
      finally {
        busy = false;
        for (const button of s.foot.children) button.disabled = false;
      }
    };
  }
  if (existing) s.foot.append(el('button', {
    class: 'btn danger', style: { marginRight: 'auto' },
    onclick: () => {
      const scope = storyId ? '只删除本故事中的这条规则。' : '所有故事将停止使用这条共用规则。';
      if (!confirm(`删除模块「${existing.name}」？${scope}`)) return;
      void commit(async () => {
        await beforeDelete?.();
        const saved = storyId ? await deleteStoryRules(storyId, [existing.id]) : await deleteModules([existing.id]);
        await onDeleted?.(saved);
        toast('已删除');
      })();
    },
  }, '删除'));
  s.foot.append(close, el('button', { class: 'btn primary', onclick: commit(async () => {
    const changes = changesFromFields();
    if (!Object.keys(changes).length) return;
    const saved = await saveRule(existing, changes, storyId);
    if (existing) Object.assign(existing, saved);
    await onSaved?.(saved);
    toast(existing ? '模块已保存' : '模块已添加。记得在故事的“规则”里启用它');
  }) }, '保存'));
  return s;
}
