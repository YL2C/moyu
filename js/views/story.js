// 墨游 · 故事设定：世界设定 / 规则（角色在底部菜单的“角色”里）

import { db } from '../db.js';
import { el, sheet, toast, uid } from '../util.js';
import { getConnections, connLabel, getModules, go, setCurrentStory, watchStory, PLAY_KEYS } from '../state.js';
import { DEFAULT_RULES, worldEntries, worldEntryTriggers } from '../prompt.js';
import { getPacks, deleteStoryPack, KIND_LABEL } from '../tavern.js';
import { packToggle, importFlow } from './packs-ui.js';
import { rulePanel, editRuleModule } from './rules-ui.js';
import { openWordImport } from './word-import.js';
import { undoWordImport } from '../rules.js';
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
  let entryEditor;
  const savedHint = el('span', { class: 'muted', style: { fontSize: '12px' } });
  const saveNow = async () => {
    story.updatedAt = Date.now();
    try {
      await db.updateStory(id, current => {
        if (!current) throw new Error('故事已删除');
        return { ...story, ...Object.fromEntries(PLAY_KEYS.filter(key => key !== 'updatedAt' && Object.hasOwn(current, key))
          .map(key => [key, current[key]])), worldEntries: current.worldEntries };
      });
      savedHint.textContent = '已保存';
      setTimeout(() => { savedHint.textContent = ''; }, 1500);
    } catch {}
  };
  const saveSoon = () => { clearTimeout(saveTimer); saveTimer = setTimeout(saveNow, 500); };

  const body = el('div', { class: 'wrap' });
  const tabs = el('div', { class: 'seg', style: { display: 'flex', margin: '4px 0 14px' } });
  const TABS = [['setting', '世界设定'], ['rules', '规则']];
  for (const [k, label] of TABS) {
    tabs.append(el('button', { class: k === tab ? 'on' : '', style: { flex: 1 }, onclick: () => go(`story/${encodeURIComponent(id)}/${k}`) }, label));
  }

  root.append(el('div', { class: 'view' },
    el('div', { class: 'topbar' },
      el('button', { class: 'icon-btn', 'aria-label': '返回', onclick: async () => { clearTimeout(saveTimer); await saveNow(); go('play/' + encodeURIComponent(id)); } }, '‹'),
      el('div', { class: 'title' }, '故事设定', el('div', { class: 'sub', text: story.title || '未命名故事' })),
      savedHint
    ),
    el('div', { class: 'scroll' }, el('div', { class: 'wrap', style: { paddingBottom: 0 } }, tabs), body)
  ));

  // ───── 设定 ─────
  async function drawSetting() {
    const conns = await getConnections();
    const title = el('input', { type: 'text', oninput: () => { story.title = title.value.trim() || '未命名故事'; saveSoon(); } });
    title.value = story.title || '';
    const connSel = el('select', { onchange: () => { story.connectionId = connSel.value || null; saveSoon(); } });
    connSel.append(el('option', { value: '' }, '跟随默认连接'));
    for (const c of conns) connSel.append(el('option', { value: c.id }, `${connLabel(c)}（${c.model || '未填模型'}）`));
    connSel.value = story.connectionId || '';
    const world = el('textarea', { class: 'tall', placeholder: '世界观、主角是谁、开局处境……角色的详细人设建议写进底部“角色”里的角色卡。', oninput: () => { story.world = world.value; saveSoon(); } });
    world.value = story.world || '';
    world.style.minHeight = '40vh';
    const opening = el('textarea', { placeholder: '可以不填。描述开场的时间、地点和正在发生的事。', oninput: () => { story.opening = opening.value; saveSoon(); } });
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
        el('div', { class: 'switch-row' }, el('div', { class: 'lbl' }, '弹幕', el('small', { text: '读者实况评论，显示在正文下面' })), sw(story.danmu !== false, (v) => { story.danmu = v; saveSoon(); })),
        el('div', { class: 'switch-row' }, el('div', { class: 'lbl' }, '参考选项', el('small', { text: '每轮给 A/B/C/D 四个方向不同的行动建议' })), sw(story.options !== false, (v) => { story.options = v; saveSoon(); }))),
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
          el('div', { class: 'lbl', style: { minWidth: 0, overflowWrap: 'anywhere' } }, label,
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
    const rules = el('textarea', { class: 'tall', oninput: () => { story.rules = rules.value; saveSoon(); } });
    rules.value = story.rules ?? '';
    rules.style.minHeight = '36vh';
    body.append(
      el('div', { class: 'field' }, el('label', { text: '这个故事自己的规则' }), rules,
        el('div', { class: 'hint' }, '只对这个故事生效。',
          el('a', { href: 'javascript:void 0', onclick: () => { if (confirm('用内置的通用规则替换当前内容？')) { rules.value = DEFAULT_RULES; story.rules = DEFAULT_RULES; saveSoon(); } } }, '恢复内置规则'))),
    );
    const all = await getModules();
    const globalPacks = (await getPacks()).filter((p) => all.some((m) => m.pack === p.id));
    story.localModules = story.localModules || [];
    story.packs = story.packs || [];
    body.append(el('div', { class: 'section-title', text: '启用的规则模块' }));
    const globalBox = rulePanel({ mods: all, packs: globalPacks, enabled: story.modules, onChange: saveSoon });
    body.append(globalBox,
      el('div', { class: 'hint', text: '开关只对当前故事生效。情境模块仍需在游玩页菜单中打开。' }),
      el('button', { class: 'btn small', onclick: () => go('settings/modules') }, '管理分组和批量删除'));

    // 只给这个故事导入的（酒馆预设、世界书、角色卡）
    body.append(el('div', { class: 'section-title', text: '这个故事自己导入的' }));
    const own = el('div', { class: 'card' });
    if (!story.packs.length) own.append(el('div', { class: 'hint', style: { marginTop: 0 } }, '可以导入酒馆的预设、世界书、角色卡（JSON、PNG 角色卡，或者打包的 ZIP），只对这个故事生效。'));
    for (const p of story.packs.filter(p => !/\.docx$/i.test(p.file || ''))) {
      const pm = story.localModules.filter((m) => m.pack === p.id);
      const del = () => {
        const cards = (p.cardIds || []).map((cid) => story.cards.find((c) => c.id === cid)?.name).filter(Boolean);
        if (!confirm(`删除「${p.name}」？会删掉它带来的 ${pm.length} 条规则${cards.length ? '和角色卡：' + cards.join('、') : ''}。`)) return;
        deleteStoryPack(story, p.id);
        saveNow().then(() => { body.replaceChildren(); drawRules(); });
        toast('已删除');
      };
      if (pm.length) own.append(packToggle(p, pm, story.modules, saveSoon, del));
      else own.append(el('div', { class: 'switch-row' },
        el('div', { class: 'lbl' }, '📦 ' + p.name, el('small', { text: `${KIND_LABEL[p.kind] || '导入'}${p.cardIds?.length ? ' · 加了角色卡' : ''}` })),
        el('button', { class: 'btn small ghost danger-text', onclick: del }, '删除')));
    }
    const removeLocal = async ids => {
      story.moduleDeleteUndo = { mods: story.localModules.filter(m => ids.includes(m.id)), enabled: Object.fromEntries(ids.map(id => [id, story.modules[id]])) };
      story.localModules = story.localModules.filter(m => !ids.includes(m.id));
      ids.forEach(id => delete story.modules[id]); await saveNow(); redraw();
    };
    own.append(el('div', { class: 'row', style: { marginTop: '8px' } },
      el('button', { class: 'btn small primary', onclick: async () => { if (await importFlow(story)) { await saveNow(); redraw(); } } }, '导入酒馆文件'),
      el('button', { class: 'btn small', onclick: () => openWordImport({ story, onImported: redraw }) }, '导入 Word（.docx）'),
      story.wordImportUndo ? el('button', { class: 'btn small ghost', onclick: async () => {
        if (await undoWordImport(story)) { redraw(); toast('已撤销上次 Word 导入'); }
      } }, '撤销上次 Word 导入') : null));
    body.append(own);
    if (story.localModules.length) body.append(rulePanel({ mods: story.localModules, packs: story.packs, enabled: story.modules, onChange: saveSoon,
      onEdit: mod => editRuleModule(mod, {
        onSave: async updated => {
          const next = { ...story, localModules: story.localModules.map(m => m.id === updated.id ? updated : m), updatedAt: Date.now() };
          await db.put('stories', next);
          Object.assign(story, next);
          redraw(); toast('模块已保存');
        },
        onDelete: () => removeLocal([mod.id]),
      }),
      onDelete: async ids => {
        if (confirm(`删除本故事所选 ${ids.length} 条局部规则？角色卡保留。`)) await removeLocal(ids);
      },
      onUndo: async () => {
        const undo = story.moduleDeleteUndo; if (!undo?.mods.length) { toast('没有可以撤销的删除'); return; }
        story.localModules.push(...undo.mods.filter(m => !story.localModules.some(x => x.id === m.id)));
        Object.assign(story.modules, undo.enabled); delete story.moduleDeleteUndo; await saveNow(); redraw();
      },
    }));
  }

  function redraw() {
    body.replaceChildren();
    if (tab === 'rules') drawRules();
    else drawSetting();
  }
  redraw();
  const unwatch = watchStory(story, null, PLAY_KEYS);
  return () => { entryEditor?.close(); unwatch(); clearTimeout(saveTimer); saveNow(); };
}
