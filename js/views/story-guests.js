import { db } from '../db.js';
import { el, toast } from '../util.js';
import { freezeGuest, guestConflicts, guestDisplayName, guestEntities, guestFixedBlock, guestPackages,
  guestPath, readGuestSource, validateGuest } from '../story-guests.js';

const SOURCE_STATUS = {
  source_unavailable: '来源不可用。已冻结资料仍保留。',
  history_changed: '来源历史已变化，需要刷新客串资料。',
};

export function storyGuestSettings(story, editor, onUpdate) {
  const list = el('div');
  const sources = new Map();
  const packages = guestPackages(story);

  function save(change) {
    return db.updateStory(story.id, current => {
      if (!current) throw new Error('当前故事已不可用');
      return { ...current, guestPackages: change(guestPackages(current), current), updatedAt: Date.now() };
    }).then(onUpdate);
  }

  function update(old, next) {
    return save((rows, current) => {
      if (old && !rows.some(row => row.id === old.id && JSON.stringify(row) === JSON.stringify(old))) {
        throw new Error('客串资料已变化，请重新打开设置');
      }
      if (!old && rows.some(row => row.sourceStoryId === next.sourceStoryId && row.sourceEntityId === next.sourceEntityId)) {
        throw new Error('该来源角色已在客串列表中');
      }
      if (next) validateGuest(current, next);
      return old ? rows.flatMap(row => row.id !== old.id ? [row] : next ? [next] : []) : [...rows, next];
    });
  }

  function editMappings(sheet, guest, old, source) {
    const pending = [...guestConflicts(story, guest), ...guestFixedBlock(story, guest).conflicts];
    const known = new Map([...guest.entities, ...pending].map(entity => [entity.id, entity]));
    const required = new Set(pending.map(entity => entity.id));
    const fields = [];
    const advanced = el('details', {}, el('summary', {}, '其他名称映射'));
    const must = el('div');
    for (const entity of known.values()) {
      const mapping = guest.mappings[entity.id] || {};
      const name = el('input', { type: 'text', 'aria-label': entity.name + '的当前故事称呼' });
      name.value = mapping.name || '';
      const aliases = el('input', { type: 'text', 'aria-label': entity.name + '的本故事别名' });
      aliases.value = (mapping.aliases || []).join('、');
      fields.push({ id: entity.id, name, aliases });
      const target = required.has(entity.id) ? must : advanced;
      target.append(
        el('label', { class: 'field' }, el('span', {}, entity.name + '的当前故事称呼'), name),
        el('label', { class: 'field' }, el('span', {}, '本故事别名（用顿号分开）'), aliases));
    }
    const preview = el('details', {}, el('summary', {}, '查看本次冻结的厚卡、关系与关键经历'),
      el('div', { style: { whiteSpace: 'pre-wrap' } }, guest.snapshot.text +
        (guest.snapshot.keyExperiences.length ? '\n\n关键经历：\n' + guest.snapshot.keyExperiences.join('\n') : '')));
    const warning = el('p', { class: 'hint', role: 'status' });
    const confirm = el('button', { class: 'btn primary', onclick: async () => {
      confirm.disabled = true;
      warning.textContent = '';
      try {
        if (source && source.stamp !== await db.storyLookupStamp(guest.sourceStoryId)) {
          throw new Error('确认期间来源历史有变化，请重新打开后再确认');
        }
        const mappings = {};
        for (const field of fields) {
          const name = field.name.value.trim();
          const aliases = field.aliases.value.split(/[，、,;；]+/u).map(value => value.trim()).filter(Boolean);
          if (aliases.length && !name) throw new Error('设置本故事别名前请填写对应称呼');
          if (name) mappings[field.id] = { name, aliases };
        }
        const entities = [...known.values()].filter(row => guest.entities.some(item => item.id === row.id) || mappings[row.id]);
        await update(old, { ...guest, entities, mappings,
          pendingConflicts: (guest.pendingConflicts || []).filter(row => !mappings[row.id]) });
        sheet.close();
      } catch (error) { warning.textContent = error.message || '保存客串资料失败'; }
      finally { confirm.disabled = false; }
    } }, source ? '确认冻结' : '保存名称映射');
    sheet.body.replaceChildren(
      el('p', {}, '来源：' + guest.sourceTitle + '。截至第 ' + guest.sourceCutoffTurn + ' 章。'),
      preview, ...(required.size ? [el('p', { class: 'hint' }, '请先处理名称冲突，再保存客串资料。'), must] : []),
      advanced, warning);
    sheet.foot.replaceChildren(el('button', { class: 'btn', onclick: () => sheet.close() }, '取消'), confirm);
  }

  async function openGuest(old, action) {
    const sheet = editor(action === 'refresh' ? '刷新客串资料' : old ? '名称映射' : '添加客串');
    const warning = el('p', { class: 'hint', role: 'status' });
    sheet.body.append(warning);
    sheet.foot.append(el('button', { class: 'btn', onclick: () => sheet.close() }, '关闭'));
    try {
      if (old) {
        if (action !== 'refresh') {
          editMappings(sheet, old, old);
          return;
        }
        const source = await readGuestSource(old.sourceStoryId);
        if (source.status !== 'ready') throw new Error(SOURCE_STATUS[source.status]);
        editMappings(sheet, freezeGuest(source, old.sourceEntityId, old), old, source);
        return;
      }
      const stories = (await db.all('stories')).filter(row => row.id !== story.id);
      const sourceInput = el('select', { 'aria-label': '来源故事' },
        el('option', { value: '' }, '选择来源故事'),
        ...stories.map(row => el('option', { value: row.id }, row.title || '未命名故事')));
      const characterInput = el('select', { 'aria-label': '来源角色', disabled: true });
      sourceInput.addEventListener('change', () => {
        const selected = stories.find(row => row.id === sourceInput.value);
        characterInput.replaceChildren(el('option', { value: '' }, '选择来源角色'),
          ...guestEntities(selected).map(row => el('option', { value: row.id }, row.name)));
        characterInput.disabled = !selected;
      });
      const next = el('button', { class: 'btn primary', onclick: async () => {
        next.disabled = true;
        try {
          if (!sourceInput.value || !characterInput.value) throw new Error('请选择来源故事和角色');
          const source = await readGuestSource(sourceInput.value);
          if (source.status !== 'ready') throw new Error(SOURCE_STATUS[source.status]);
          if (packages.some(row => row.sourceStoryId === sourceInput.value && row.sourceEntityId === characterInput.value)) {
            throw new Error('该来源角色已在客串列表中');
          }
          const draft = freezeGuest(source, characterInput.value);
          for (const existing of packages.filter(row => row.sourceStoryId === draft.sourceStoryId)) {
            for (const entity of draft.entities) if (existing.mappings[entity.id]) draft.mappings[entity.id] = existing.mappings[entity.id];
          }
          editMappings(sheet, draft, null, source);
        } catch (error) { warning.textContent = error.message || '无法读取来源'; }
        finally { next.disabled = false; }
      } }, '查看冻结资料');
      sheet.body.prepend(el('label', { class: 'field' }, el('span', {}, '来源故事'), sourceInput),
        el('label', { class: 'field' }, el('span', {}, '来源角色'), characterInput));
      sheet.foot.append(next);
    } catch (error) {
      warning.textContent = error.message || '无法读取来源';
    }
  }

  for (const guest of packages) {
    const status = el('p', { class: 'hint' });
    if (!sources.has(guest.sourceStoryId)) {
      sources.set(guest.sourceStoryId, readGuestSource(guest.sourceStoryId).catch(() => ({ status: 'history_changed' })));
    }
    void sources.get(guest.sourceStoryId).then(source => {
      status.textContent = SOURCE_STATUS[guestPath(source, guest).status] || '';
    });
    const active = el('input', { type: 'checkbox', checked: guest.enabled, 'aria-label': '启用' + guestDisplayName(guest) });
    active.addEventListener('change', () => {
      active.disabled = true;
      void save(rows => rows.map(row => row.id === guest.id ? { ...row, enabled: active.checked } : row)).catch(error => {
        active.checked = !active.checked;
        active.disabled = false;
        toast(error.message || '保存失败');
      });
    });
    const mappings = guest.entities.filter(entity => guest.mappings[entity.id]?.name)
      .map(entity => entity.name + ' → ' + guest.mappings[entity.id].name).join(' · ');
    const remove = () => {
      const dialog = editor('移除客串');
      dialog.body.append(el('p', {}, '移除 ' + guestDisplayName(guest) + ' 的客串资料？已写入当前故事的剧情会保留。'));
      dialog.foot.append(el('button', { class: 'btn', onclick: () => dialog.close() }, '取消'),
        el('button', { class: 'btn', onclick: () => {
          void update(guest, null).then(() => dialog.close()).catch(error => toast(error.message || '移除失败'));
        } }, '移除'));
    };
    list.append(el('div', { class: 'npc-card' },
      el('div', { class: 'npc-head' }, el('span', { class: 'npc-name' }, guestDisplayName(guest)), active),
      el('p', { class: 'hint' }, guest.sourceTitle + ' · 截至第 ' + guest.sourceCutoffTurn + ' 章'),
      mappings && el('p', { class: 'hint' }, mappings),
      guestConflicts(story, guest).length ? el('p', { class: 'hint' }, '存在待处理名称冲突') : null,
      status,
      el('div', { class: 'row' },
        el('button', { class: 'btn small', onclick: () => void openGuest(guest, 'refresh') }, '刷新客串资料'),
        el('button', { class: 'btn small', onclick: () => void openGuest(guest, 'map') }, '名称映射'),
        el('button', { class: 'btn small', onclick: remove }, '移除'))));
  }
  return el('section', {}, el('div', { class: 'section-title' }, '客串角色'), list,
    el('button', { class: 'btn', onclick: () => void openGuest(null, 'add') }, '＋ 添加客串'),
    !story.recallConnectionId && packages.length ? el('p', { class: 'hint' }, '在记忆设置中选择回忆检索连接后可检索来源旧事。') : null);
}
