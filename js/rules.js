import { db } from './db.js';
import { uid } from './util.js';
import { getModules, saveModules, modulesFromMarkdown } from './state.js';

export const WORD_IMPORT_UNDO = 'modules.wordImportUndo';

export function markdownPack(text, filename, { groupName, verbatim = false } = {}) {
  const name = groupName || filename.replace(/\.(md|markdown|txt|docx)$/i, '');
  return rulePack(modulesFromMarkdown(text, name, { verbatim }), filename, name);
}

function rulePack(entries, filename, name) {
  const pack = { id: uid(), name, kind: 'preset', file: filename, importedAt: Date.now() };
  const mods = entries.map(m => ({ ...m, id: uid(), pack: pack.id, note: '来自预设「' + name + '」', mode: 'always', keywords: '', defaultOn: true }));
  pack.count = mods.length;
  return { pack, mods };
}

export async function importMarkdownPack(text, filename, { story, undo = false, ...options } = {}) {
  return saveRulePack(markdownPack(text, filename, options), { story, undo });
}

export function ruleJsonEntries(json, fallbackName) {
  const entries = Array.isArray(json) ? json : Array.isArray(json?.modules) ? json.modules : [json];
  if (!entries.length || !entries.every(entry => typeof entry?.text === 'string' && entry.text.trim())) {
    throw new Error('规则 JSON 需要包含正文 text。可使用单条规则、规则数组或带 modules 数组的对象。');
  }
  return entries.map((entry, i) => ({
    name: typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : entries.length === 1 ? fallbackName : `规则 ${i + 1}`,
    text: entry.text,
  }));
}

export function importRuleJsonPack(json, filename, entries) {
  const name = typeof json.name === 'string' && json.name.trim() ? json.name.trim() : filename.replace(/\.json$/i, '');
  return saveRulePack(rulePack(entries, filename, name));
}

async function saveRulePack({ pack, mods }, { story, undo = false } = {}) {
  if (!mods.length) throw new Error('文件里没有内容');
  if (story) {
    const next = {
      ...story, updatedAt: Date.now(),
      localModules: [...(story.localModules || []), ...mods], packs: [...(story.packs || []), pack],
      modules: { ...story.modules, ...Object.fromEntries(mods.map(m => [m.id, m.defaultOn])) },
      ...(undo ? { wordImportUndo: pack.id } : {}),
    };
    await db.put('stories', next);
    Object.assign(story, next);
    return { pack, mods };
  }
  return db.kvUpdate(['modules', 'packs', WORD_IMPORT_UNDO], ({ modules, packs }) => ({
    values: {
      modules: [...(Array.isArray(modules) ? modules : []), ...mods], packs: [...(packs || []), pack],
      ...(undo ? { [WORD_IMPORT_UNDO]: pack.id } : {}),
    },
    result: { pack, mods },
  }));
}

export async function undoWordImport(story) {
  if (story) {
    const packId = story.wordImportUndo;
    if (!packId) return false;
    const gone = new Set((story.localModules || []).filter(m => m.pack === packId).map(m => m.id));
    const next = {
      ...story, updatedAt: Date.now(), wordImportUndo: null,
      localModules: (story.localModules || []).filter(m => m.pack !== packId),
      packs: (story.packs || []).filter(p => p.id !== packId),
      modules: Object.fromEntries(Object.entries(story.modules || {}).filter(([id]) => !gone.has(id))),
    };
    const undo = story.moduleDeleteUndo;
    if (undo?.mods.some(m => m.pack === packId)) {
      next.moduleDeleteUndo = { ...undo, mods: undo.mods.filter(m => m.pack !== packId), enabled: { ...undo.enabled } };
      undo.mods.filter(m => m.pack === packId).forEach(m => delete next.moduleDeleteUndo.enabled[m.id]);
    }
    await db.put('stories', next);
    Object.assign(story, next);
    return true;
  }
  return db.kvUpdate(['modules', 'packs', WORD_IMPORT_UNDO, 'modules.undo'], values => {
    const id = values[WORD_IMPORT_UNDO];
    if (!id) return { values: {}, result: false };
    const undo = values['modules.undo'];
    return {
      values: {
        [WORD_IMPORT_UNDO]: null,
        modules: (values.modules || []).filter(m => m.pack !== id), packs: (values.packs || []).filter(p => p.id !== id),
        ...(undo ? { 'modules.undo': { ...undo, mods: undo.mods.filter(m => m.pack !== id), packs: undo.packs.filter(p => p.id !== id) } } : {}),
      },
      result: true,
    };
  });
}

export async function groupModules(ids, name) {
  const selected = new Set(ids), mods = await getModules();
  const found = mods.filter(m => selected.has(m.id));
  if (!found.length) return;
  if (found.some(row => !canEditRule(row))) throw new Error('所选规则中有只读条目。');
  const pack = { id: uid(), name: name.trim() || '我的预设', kind: 'preset', count: found.length, importedAt: Date.now() };
  for (const m of found) m.pack = pack.id;
  await saveModules(mods);
  const packs = ((await db.kvGet('packs', null)) || []).filter(p => mods.some(m => m.pack === p.id));
  await db.kvSet('packs', [...packs, pack]);
}

// 只复制规则，不携带原包的角色卡、导入文件或撤销记录。开关和副本在同一事务内写入。
export async function copyRulesToStory(storyId, rules, { name, kind, replaceEnabled = false }) {
  if (!name.trim() || !rules.length) throw new Error('请填写组名并选择规则。');
  const pack = { id: uid(), name: name.trim(), kind: kind || 'preset', importedAt: Date.now(), count: rules.length };
  const sourcePack = rules[0].pack;
  const sourceGroup = replaceEnabled && sourcePack
    ? (await getModules()).filter(m => m.pack === sourcePack) : [];
  const copies = structuredClone(rules);
  for (const copy of copies) {
    copy.id = uid();
    copy.pack = pack.id;
    delete copy.readOnly;
    delete copy.readonly;
    delete copy.editable;
  }
  const saved = await db.updateStory(storyId, current => {
    if (!current) throw new Error('故事已经删除。');
    if (current.packs?.some(p => p.name === pack.name)) throw new Error('这个故事已有同名规则组，请换个名字。');
    const modules = { ...current.modules };
    const manualOn = { ...current.manualOn };
    const active = [];
    copies.forEach((copy, i) => {
      const from = rules[i].id;
      const useCopy = replaceEnabled && !!modules[from];
      modules[copy.id] = useCopy;
      if (!useCopy) return;
      modules[from] = false;
      active.push(copy.id);
      if (copy.mode === 'manual' && manualOn[from]) manualOn[copy.id] = true;
    });
    const next = { ...current, updatedAt: Date.now(), modules,
      localModules: [...(current.localModules || []), ...copies], packs: [...(current.packs || []), pack] };
    if (active.length) {
      next.manualOn = manualOn;
      if (pack.kind === 'preset') {
        next.styleSelections = { ...current.styleSelections, [pack.id]: active };
        if (sourcePack && !sourceGroup.some(m => modules[m.id])) {
          next.styleSelections[sourcePack] = sourceGroup.filter(m => current.modules[m.id]).map(m => m.id);
          if (current.stylePreset === sourcePack) next.stylePreset = pack.id;
        }
      }
    }
    return next;
  });
  return { saved, copies };
}

export async function deleteModules(ids) {
  const selected = new Set(ids), mods = await getModules();
  const removed = mods.filter(m => selected.has(m.id));
  if (!removed.length) return 0;
  if (removed.some(row => !canEditRule(row))) throw new Error('所选规则中有只读条目。');
  const packs = (await db.kvGet('packs', null)) || [];
  const remaining = mods.filter(m => !selected.has(m.id));
  const removedPacks = packs.filter(p => removed.some(m => m.pack === p.id) && !remaining.some(m => m.pack === p.id));
  await db.kvSet('modules.undo', { mods: removed, packs: removedPacks, order: mods.map(row => row.id), at: Date.now() });
  await saveModules(remaining);
  await db.kvSet('packs', packs.filter(p => !removedPacks.some(x => x.id === p.id)));
  return removed.length;
}

export function restoreRuleOrder(modules, undo) {
  const rows = new Map(modules.map(row => [row.id, row]));
  for (const row of undo.mods) if (!rows.has(row.id)) rows.set(row.id, row);
  const order = [...new Set([...(undo.order || []), ...rows.keys()])];
  return order.map(id => rows.get(id)).filter(Boolean);
}

export async function undoModuleDelete() {
  const undo = await db.kvGet('modules.undo', null);
  if (!undo) return 0;
  const mods = await getModules(), packs = (await db.kvGet('packs', null)) || [];
  await saveModules(restoreRuleOrder(mods, undo));
  await db.kvSet('packs', [...packs, ...undo.packs.filter(p => !packs.some(x => x.id === p.id))]);
  await db.del('kv', 'modules.undo');
  return undo.mods.length;
}

export const canEditRule = rule => rule?.readOnly !== true && rule?.readonly !== true && rule?.editable !== false;

// 只把用户改过的字段写回最新记录。来源由调用者手中的集合决定，不能按包名推断。
export async function saveRule(existing, changes, storyId) {
  const update = list => {
    if (!existing) return [...list, changes];
    const index = list.findIndex(row => row.id === existing.id);
    if (index < 0) throw new Error('这条规则已经删除，请重新打开列表。');
    if (!canEditRule(list[index])) throw new Error('这条规则只可查看。');
    const next = list.slice();
    next[index] = { ...list[index], ...changes };
    return next;
  };
  if (storyId) {
    const saved = await db.updateStory(storyId, current => {
      if (!current) throw new Error('故事已经删除。');
      return { ...current, localModules: update(current.localModules || []), updatedAt: Date.now() };
    });
    return saved.localModules.find(row => row.id === existing.id);
  }
  return db.kvUpdate(['modules'], values => {
    const modules = update(values.modules || []);
    return { values: { modules }, result: modules.find(row => row.id === (existing || changes).id) };
  });
}

export async function deleteStoryRules(storyId, ids) {
  const selected = new Set(ids);
  return db.updateStory(storyId, current => {
    if (!current) throw new Error('故事已经删除。');
    const list = current.localModules || [];
    const mods = list.filter(row => selected.has(row.id));
    if (!mods.length) throw new Error('找不到要删除的规则。');
    if (mods.some(row => !canEditRule(row))) throw new Error('所选规则中有只读条目。');
    const modules = { ...current.modules };
    const enabled = {};
    for (const { id } of mods) {
      if (Object.hasOwn(modules, id)) enabled[id] = modules[id];
      delete modules[id];
    }
    return { ...current, updatedAt: Date.now(), modules,
      localModules: list.filter(row => !selected.has(row.id)),
      moduleDeleteUndo: { mods, enabled, order: list.map(row => row.id) } };
  });
}
