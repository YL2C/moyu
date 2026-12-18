// 墨游 · 酒馆导入的界面：选文件 → 导入 → 结果

import { el, sheet, toast, pickRawFile } from '../util.js';
import { go } from '../state.js';
import { readTavernFile, importGlobal, importToStory, KIND_LABEL } from '../tavern.js';

const ACCEPT = '.json,.png,.zip,application/json,image/png,application/zip';

/** 选文件并导入。story 为空 = 导入到全局。返回 true 表示有改动 */
export async function importFlow(story = null) {
  const f = await pickRawFile(ACCEPT);
  if (!f) return false;
  toast('正在读取…', 1500);
  let read;
  try { read = await readTavernFile(f); }
  catch (e) { toast('读不了这个文件：' + (e?.message || e), 4000); return false; }
  return importTavernResult(read, story);
}

export async function importTavernResult(read, story = null) {
  if (!read.items.length) {
    showResult([], read.skipped, [], story);
    return false;
  }
  let lines = [];
  let newStories = [];
  try {
    if (story) lines = importToStory(story, read.items);
    else ({ lines, newStories } = await importGlobal(read.items));
  } catch (e) { toast('导入失败：' + (e?.message || e), 4000); return false; }
  showResult(lines, read.skipped, newStories, story);
  return true;
}

function showResult(lines, skipped, newStories, story) {
  const s = sheet({ title: '导入结果' });
  if (lines.length) s.body.append(el('div', { class: 'card' }, ...lines.map((l) => el('div', { style: { padding: '3px 0', fontSize: '14px' }, text: '· ' + l }))));
  if (skipped.length) {
    s.body.append(el('details', { class: 'card', style: { padding: '10px 14px' } },
      el('summary', { style: { cursor: 'pointer', fontSize: '14px', color: 'var(--text2)' }, text: `跳过了 ${skipped.length} 个文件` }),
      ...skipped.slice(0, 60).map((x) => el('div', { class: 'hint', text: `${x.file}：${x.why}` }))));
  }
  if (!lines.length && !skipped.length) s.body.append(el('div', { class: 'hint', text: '文件里没有能用的内容。' }));
  s.body.append(el('div', { class: 'hint' }, story
    ? '预设和世界书的条目变成这个故事自己的规则模块，在“规则”里可以整包或逐条开关。每开一条，每轮都会多发这些字。'
    : '预设和世界书的条目进了规则模块库，每个故事在“⋯ → 世界设定与规则 → 规则”里自己决定开哪些。'));
  for (const st of newStories) s.foot.append(el('button', { class: 'btn', onclick: () => { s.close(); go('play/' + encodeURIComponent(st.id)); } }, `去玩「${st.title}」`));
  s.foot.append(el('button', { class: 'btn primary', onclick: () => s.close() }, '好'));
}
