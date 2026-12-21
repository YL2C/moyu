// 墨游 · 故事设定：世界设定 / 规则（角色在底部菜单的“角色”里）

import { db } from '../db.js';
import { el, sheet, toast, uid } from '../util.js';
import { getConnections, connLabel, getModules, go, setCurrentStory, watchStory, PLAY_KEYS } from '../state.js';
import { DEFAULT_RULES, worldEntries, worldEntryTriggers } from '../prompt.js';
import { getPacks, deleteStoryPack, KIND_LABEL } from '../tavern.js';
import { importFlow } from './packs-ui.js';
import { rulePanel } from './rules-ui.js';
import { openWordImport } from './word-import.js';
import { copyRulesToStory, deleteStoryRules, restoreRuleOrder, undoWordImport } from '../rules.js';
import { readStoryIndex, saveStoryIndexNotes, STORY_INDEX_LIMIT, STORY_INDEX_FIELDS, STORY_INDEX_FIELD_LIMIT } from '../deeptalk-story-index.js';

function sw(checked, onchange) {
  const input = el('input', { type: 'checkbox', onchange: () => onchange(input.checked) });
  input.checked = !!checked;
  return el('label', { class: 'switch' }, input, el('span'));
}

export async function render(root, { id, tab = 'setting' }) {
  const story = await db.get('stories', id);
  if (!story) { toast('找不到这个故事'); setCurrentStory(null); go(''); return; }
  story.cards = story.cards || [];
  story.modules = story.modules || {};

  let saveTimer = 0;
  let entryEditor, copyDialog;
  const savedHint = el('span', { class: 'muted', style: { fontSize: '12px' } });
  // 详情编辑器单独提交规则。自动保存只写本页实际改过的字段，避免旧快照覆盖新正文。
  const dirty = new Set();
  let saving = Promise.resolve(true);
  const saveNow = (...keys) => {
    clearTimeout(saveTimer);
    keys.forEach(key => dirty.add(key));
    if (!dirty.size) return saving;
    const fields = [...dirty];
    dirty.clear();
    const patch = structuredClone(Object.fromEntries(fields.map(key => [key, story[key]])));
    saving = saving.then(async () => {
      try {
        await db.updateStory(id, current => {
          if (!current) throw new Error('故事已删除');
          const next = { ...current, ...patch, updatedAt: Date.now() };
          if ('moduleDeleteUndo' in patch && !patch.moduleDeleteUndo) delete next.moduleDeleteUndo;
          return next;
        });
        savedHint.textContent = '已保存';
        setTimeout(() => { savedHint.textContent = ''; }, 1500);
        return true;
      } catch (error) {
        fields.forEach(key => dirty.add(key));
        toast(error.message || '保存失败，请重试');
        return false;
      }
    });
    return saving;
  };
  const saveSoon = key => {
    dirty.add(key);
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => saveNow(), 500);
  };
  const navigate = async path => { if (await saveNow()) go(path); };

  const body = el('div', { class: 'wrap' });
  const tabs = el('nav', { class: 'seg story-tabs', 'aria-label': '故事设定分页' });
  const TABS = [['setting', '世界设定'], ['rules', '规则']];
  for (const [k, label] of TABS) {
    tabs.append(el('button', { class: k === tab ? 'on' : '', 'aria-current': k === tab ? 'page' : null, onclick: () => navigate(`story/${encodeURIComponent(id)}/${k}`) }, label));
  }

  root.append(el('div', { class: 'view story-settings' },
    el('div', { class: 'topbar' },
      el('button', { class: 'icon-btn', 'aria-label': '返回', onclick: () => navigate('play/' + encodeURIComponent(id)) }, '‹'),
      el('div', { class: 'title' }, '故事设定', el('div', { class: 'sub', text: story.title || '未命名故事' })),
      savedHint
    ),
    el('div', { class: 'wrap story-navigation' }, tabs), el('div', { class: 'scroll' }, body)
  ));

  // ───── 设定 ─────
  async function drawSetting() {
    const conns = await getConnections();
    const title = el('input', { type: 'text', oninput: () => { story.title = title.value.trim() || '未命名故事'; saveSoon('title'); } });
    title.value = story.title || '';
    const connSel = el('select', { onchange: () => { story.connectionId = connSel.value || null; saveSoon('connectionId'); } });
    connSel.append(el('option', { value: '' }, '跟随默认连接'));
    for (const c of conns) connSel.append(el('option', { value: c.id }, `${connLabel(c)}（${c.model || '未填模型'}）`));
    connSel.value = story.connectionId || '';
    const world = el('textarea', { class: 'tall', placeholder: '世界观、主角是谁、开局处境……角色的详细人设建议写进底部“角色”里的角色卡。', oninput: () => { story.world = world.value; saveSoon('world'); } });
    world.value = story.world || '';
    world.style.minHeight = '40vh';
    const opening = el('textarea', { placeholder: '可以不填。描述开场的时间、地点和正在发生的事。', oninput: () => { story.opening = opening.value; saveSoon('opening'); } });
    opening.value = story.opening || '';
    body.append(
      el('div', { class: 'field' }, el('label', { text: '故事名' }), title),
      el('div', { class: 'field' }, el('label', { text: '使用的连接' }), connSel),
      el('div', { class: 'field' }, el('label', { text: '世界设定' }), world,
        el('div', { class: 'hint' }, '这里的设定每轮发送。按话题调用的内容可以放进下方的「按需设定」。')),
      drawWorldEntries(),
      el('div', { class: 'field' }, el('button', { type: 'button', class: 'btn small', onclick: async () => {
        clearTimeout(saveTimer);
        await saveNow();
        await openStoryIndex();
      } }, '查看聊天检索索引')),
      el('div', { class: 'field' }, el('label', { text: '开场（可选）' }), opening),
      el('div', { class: 'card' },
        el('div', { class: 'switch-row' }, el('div', { class: 'lbl' }, '弹幕', el('small', { text: '读者实况评论，显示在正文下面' })), sw(story.danmu !== false, (v) => { story.danmu = v; saveSoon('danmu'); })),
        el('div', { class: 'switch-row' }, el('div', { class: 'lbl' }, '参考选项', el('small', { text: '每轮给 A/B/C/D 四个方向不同的行动建议' })), sw(story.options !== false, (v) => { story.options = v; saveSoon('options'); }))),
      el('div', { class: 'hint', text: '改动会自动保存，下一轮生效。' })
    );
  }

  async function openStoryIndex() {
    try {
      const index = await readStoryIndex(story);
      const panel = sheet({ title: '聊天检索索引' });
      const notes = el('textarea', { 'aria-label': '补充检索词', readonly: index.mode === 'thin', placeholder: '例如某个称号、外号或旧剧情关键词' });
      notes.value = index.manual;
      const edits = {};
      const fields = Object.entries(STORY_INDEX_FIELDS).map(([key, title]) => {
        const manual = el('input', { type: 'checkbox', checked: Object.hasOwn(index.manualFields, key) });
        const input = el('textarea', { 'aria-label': title, maxlength: STORY_INDEX_FIELD_LIMIT,
          oninput: () => { manual.checked = true; } });
        input.value = index.fields[key] || '';
        manual.addEventListener('change', () => { if (!manual.checked) input.value = index.automaticFields[key] || ''; });
        edits[key] = { manual, input };
        return el('div', { class: 'field' }, el('label', {}, title), input,
          el('label', {}, manual, ' 保留手动内容'));
      });
      panel.body.append(el('p', { class: 'hint' }, index.mode === 'thin' ? '当前使用备份薄卡'
        : index.state === 'ready' ? '当前使用五栏厚卡' : '厚卡待生成 · 暂用薄卡'),
        index.error && el('p', { class: 'hint', text: index.error }),
        ...(index.mode === 'thin' ? [el('p', { text: index.text })] : fields),
        el('div', { class: 'field' }, el('label', {}, '补充检索词'), notes));
      const save = el('button', { class: 'btn primary', onclick: async () => {
        if (Array.from(notes.value.trim()).length > STORY_INDEX_LIMIT) {
          toast(`补充检索词最多 ${STORY_INDEX_LIMIT} 字`);
          return;
        }
        save.disabled = true;
        try {
          const manualFields = Object.fromEntries(Object.entries(edits)
            .filter(([, item]) => item.manual.checked).map(([key, item]) => [key, item.input.value]));
          await saveStoryIndexNotes(id, notes.value, manualFields);
          panel.close();
          toast('已保存');
        } catch (error) {
          toast(error.message || '无法保存索引');
          save.disabled = false;
        }
      } }, '保存');
      panel.foot.append(el('button', { class: 'btn ghost', onclick: panel.close }, '关闭'));
      if (index.mode !== 'thin') panel.foot.append(save);
    } catch (error) {
      toast(error.message || '无法读取索引');
    }
  }

  function drawWorldEntries() {
    const list = el('div');
    const section = el('section', { class: 'card', 'aria-label': '按需设定' },
      el('div', { class: 'row' }, el('strong', {}, '按需设定'), el('div', { class: 'spacer' }),
        el('button', { type: 'button', class: 'btn small', onclick: () => edit() }, '添加按需设定')),
      el('p', { class: 'hint' }, '本轮发言、导演指令或最近两次回复提到条目名称或关键词时，才把它发给主持模型。'),
      list);
    function refresh() {
      list.replaceChildren(...worldEntries(story).map(entry => {
        const label = entry.name || '未命名设定';
        return el('div', { class: 'switch-row' },
          el('button', { type: 'button', class: 'lbl rule-content', onclick: () => edit(entry) }, label,
            el('small', {}, entry.enabled === false ? '已停用' : worldEntryTriggers(entry).join('、'))),
          el('button', { type: 'button', class: 'btn small', 'aria-label': '编辑 ' + label, onclick: () => edit(entry) }, '编辑'));
      }));
      if (!list.firstChild) list.append(el('p', { class: 'hint' }, '可以添加赫林顿、某条 AU 或其他需要时再读的设定。'));
    }

    async function save(change) {
      const latest = await db.updateStory(id, current => {
        if (!current) throw new Error('故事已删除');
        return { ...current, worldEntries: change(worldEntries(current)), updatedAt: Date.now() };
      });
      story.worldEntries = latest.worldEntries;
      refresh();
    }

    function edit(entry) {
      if (entryEditor) return;
      const dialog = sheet({ title: entry ? '编辑按需设定' : '添加按需设定', onClose: () => { entryEditor = null; } });
      entryEditor = dialog;
      const name = el('input', { type: 'text', 'aria-label': '条目名称', placeholder: '例如赫林顿' });
      const keywords = el('input', { type: 'text', 'aria-label': '补充关键词', placeholder: '例如赫林顿学院、Herrington' });
      const text = el('textarea', { class: 'tall', 'aria-label': '设定正文' });
      const enabled = el('input', { type: 'checkbox', checked: entry?.enabled !== false });
      name.value = entry?.name || '';
      keywords.value = entry?.keywords || '';
      text.value = entry?.text || '';
      let busy = false;
      const commit = work => async () => {
        if (busy) return;
        busy = true;
        try { await work(); dialog.close(); }
        catch (error) { toast(error.message, 4000); }
        finally { busy = false; }
      };
      const field = (label, input) => el('label', { class: 'field', style: { display: 'block' } }, label, input);
      dialog.body.append(field('条目名称', name), field('补充关键词（可选）', keywords),
        el('p', { class: 'hint' }, '条目名称也会触发。多个关键词可以用顿号或逗号隔开。'),
        field('设定正文', text), el('label', { class: 'row' }, enabled, '启用这条设定'));
      dialog.foot.append(
        entry ? el('button', { type: 'button', class: 'btn danger', onclick: () => {
          if (confirm('删除「' + entry.name + '」？')) void commit(() => save(items => items.filter(item => item.id !== entry.id)))();
        } }, '删除') : null,
        el('button', { type: 'button', class: 'btn', onclick: dialog.close }, '取消'),
        el('button', { type: 'button', class: 'btn primary', onclick: commit(() => {
          if (!name.value.trim() || !text.value.trim()) throw new Error('请填写条目名称和设定正文');
          const next = { id: entry?.id || uid(), name: name.value.trim(), keywords: keywords.value.trim(),
            text: text.value.trim(), enabled: enabled.checked };
          return save(items => entry ? items.map(item => item.id === entry.id ? next : item) : [...items, next]);
        }) }, '保存条目'));
    }

    refresh();
    return section;
  }

  // ───── 规则 ─────
  async function drawRules() {
    const [all, globalPacks] = await Promise.all([getModules(), getPacks()]);
    story.localModules ||= [];
    story.packs ||= [];
    const rules = el('textarea', { class: 'tall', 'aria-label': '这个故事自己的规则', oninput: () => {
      story.rules = rules.value;
      length.textContent = rules.value.length + ' 字';
      saveSoon('rules');
    } });
    rules.value = story.rules ?? '';
    const length = el('small', { text: rules.value.length + ' 字' });
    const custom = el('details', { class: 'rule-pack story-custom-rules', open: !all.length && !story.localModules.length },
      el('summary', {}, el('span', { class: 'rule-pack-name' }, '这个故事自己的规则', length)),
      el('div', { class: 'field' }, rules),
      el('div', { class: 'row' }, el('span', { class: 'hint' }, '只对这个故事生效，自动保存。'),
        el('button', { class: 'btn small ghost', onclick: () => {
          if (!confirm('用内置的通用规则替换当前内容？')) return;
          rules.value = DEFAULT_RULES;
          rules.dispatchEvent(new Event('input'));
        } }, '恢复内置规则')));
    const common = {
      enabled: story.modules, onChange: () => saveSoon('modules'), onOpen: editor => { entryEditor = editor; },
    };
    function copyToStory(rules, pack, editor) {
      if (copyDialog) return;
      let busy = false;
      const dialog = copyDialog = sheet({ title: '复制到本故事', canDismiss: () => !busy,
        onClose: () => { copyDialog = null; } });
      const source = rules.length === 1 ? rules[0].name : pack?.name || '未分组模块';
      const base = source + ' · 副本';
      let suggested = base;
      const names = new Set(story.packs.map(p => p.name));
      for (let n = 2; names.has(suggested); n++) suggested = base + ' ' + n;
      const name = el('input', { type: 'text', 'aria-label': '副本组名', value: suggested });
      const count = rules.filter(rule => story.modules[rule.id]).length;
      const hint = el('div', { class: 'hint' });
      const explain = useCopy => {
        hint.textContent = useCopy
          ? '只在本故事关闭对应原规则，改用副本。副本按本地规则的顺序发送。'
          : '副本先关闭，原开关不变。' + (count ? '稍后手动启用副本时，请关闭对应原规则，避免重复发送。' : '');
      };
      explain(false);
      const replace = sw(false, explain);
      replace.firstChild.setAttribute('aria-label', '改用副本');
      dialog.body.append(
        el('div', { class: 'field' }, el('label', {}, '副本组名'), name,
          el('div', { class: 'hint' }, '共 ' + rules.length + ' 条，放入「这个故事自己导入的」。' +
            (editor ? '包含当前编辑内容，' : '') + '修改副本不会影响共用规则或其他故事。')),
        count ? el('div', { class: 'switch-row' },
          el('div', { class: 'lbl' }, '改用副本', el('small', {}, '开启后，仅将本故事已启用的 ' + count + ' 条换成副本。其余仍关闭。')), replace) : null,
        hint);
      const confirm = el('button', { class: 'btn primary', onclick: async () => {
        if (busy) return;
        const options = { name: name.value, kind: pack?.kind, replaceEnabled: replace.firstChild.checked };
        busy = confirm.disabled = cancel.disabled = true;
        try {
          if (!await saveNow()) return;
          const { saved, copies } = await copyRulesToStory(id, rules, options);
          Object.assign(story, saved);
          dialog.close();
          editor?.close();
          await redraw();
          const row = body.querySelector('[data-rule-id="' + copies[0].id + '"]');
          const group = row.closest('details');
          group.open = true;
          group.scrollIntoView({ block: 'start' });
          if (copies.length === 1) row.querySelector('.rule-content').click();
          toast(options.replaceEnabled ? '已复制，当前故事改用副本' : '已复制到本故事，副本暂未启用');
        } catch (error) { toast(error.message || '复制失败'); }
        finally { busy = confirm.disabled = cancel.disabled = false; }
      } }, '确认复制');
      const cancel = el('button', { class: 'btn ghost', onclick: dialog.close }, '取消');
      dialog.foot.append(cancel, confirm);
    }
    const shared = rulePanel({ ...common, mods: all, packs: globalPacks, onDeleted: redraw, onCopy: copyToStory });
    body.append(custom,
      el('div', { class: 'story-rule-heading' }, el('h2', {}, '预设规则组'),
        el('button', { class: 'btn small ghost', onclick: async () => {
          if (await saveNow()) go('settings/modules');
        } }, '管理分组和批量删除')),
      el('p', { class: 'hint' }, '展开可复制整组，勾选后可只复制本组所选。点文字查看或编辑，情境规则还需在游玩页打开。'),
      shared);

    const removePack = async (pack, members) => {
      const cards = (pack.cardIds || []).map(cid => story.cards.find(c => c.id === cid)?.name).filter(Boolean);
      if (!confirm(`删除「${pack.name}」？会删掉它带来的 ${members.length} 条规则${cards.length ? '和角色卡：' + cards.join('、') : ''}。`)) return;
      if (!await saveNow()) return;
      try {
        const next = await db.updateStory(id, current => {
          if (!current) throw new Error('故事已经删除。');
          deleteStoryPack(current, pack.id);
          return { ...current, updatedAt: Date.now() };
        });
        Object.assign(story, next);
        await redraw();
        toast('已删除');
      } catch (error) { toast(error.message); }
    };
    const imported = el('section', { class: 'story-imports' },
      el('div', { class: 'story-rule-heading' }, el('h2', {}, '这个故事自己导入的')));
    if (!story.packs.length) imported.append(el('div', { class: 'hint' }, '导入预设、世界书或角色卡，仅用于这个故事。'));
    imported.append(el('div', { class: 'row story-import-actions' },
      el('button', { class: 'btn small primary', onclick: async () => {
        if (await importFlow(story)) {
          if (await saveNow('cards', 'modules', 'localModules', 'packs')) await redraw();
        }
      } }, '导入酒馆文件'),
      el('button', { class: 'btn small', onclick: async () => {
        if (await saveNow()) openWordImport({ story, onImported: redraw });
      } }, '导入 Word（.docx）'),
      story.wordImportUndo && el('button', { class: 'btn small ghost', onclick: async () => {
        if (await saveNow() && await undoWordImport(story)) { await redraw(); toast('已撤销上次 Word 导入'); }
      } }, '撤销上次 Word 导入')));
    for (const pack of story.packs) {
      if (story.localModules.some(m => m.pack === pack.id) || /\.docx$/i.test(pack.file || '')) continue;
      imported.append(el('div', { class: 'switch-row' },
        el('div', { class: 'lbl' }, pack.name, el('small', { text: `${KIND_LABEL[pack.kind] || '导入'}${pack.cardIds?.length ? ' · 加了角色卡' : ''}` })),
        el('button', { class: 'btn small ghost danger-text', onclick: () => removePack(pack, []) }, '删除')));
    }
    const beforeDelete = async () => {
      if (!await saveNow()) throw new Error('请先保存故事改动。');
    };
    const afterDelete = async saved => {
      Object.assign(story, saved);
      await redraw();
    };
    if (story.localModules.length || story.moduleDeleteUndo?.mods.length) imported.append(rulePanel({
      ...common, storyId: id, mods: story.localModules, packs: story.packs,
      onDeletePack: removePack, beforeDelete, onDeleted: afterDelete,
      onDelete: async ids => {
        if (!confirm(`删除本故事所选 ${ids.length} 条局部规则？角色卡保留。`)) return;
        await beforeDelete();
        await afterDelete(await deleteStoryRules(id, ids));
      },
      onUndo: async () => {
        const undo = story.moduleDeleteUndo;
        if (!undo?.mods.length) { toast('没有可以撤销的删除'); return; }
        story.localModules = restoreRuleOrder(story.localModules, undo);
        Object.assign(story.modules, undo.enabled);
        delete story.moduleDeleteUndo;
        if (await saveNow('localModules', 'modules', 'moduleDeleteUndo')) await redraw();
      },
    }));
    body.append(imported);
  }

  function redraw() {
    body.replaceChildren();
    return tab === 'rules' ? drawRules() : drawSetting();
  }
  await redraw();
  const unwatch = watchStory(story, null, PLAY_KEYS);
  return () => { copyDialog?.close(); entryEditor?.close(); unwatch(); void saveNow(); };
}
