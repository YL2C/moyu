import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import 'fake-indexeddb/auto';
import { db, replaceMigrationDatabase } from '../js/db.js';
import { chooseDeepTalkReply, setTurnExcluded } from '../js/deeptalk.js';
import { buildDeepTalkContext } from '../js/deeptalk-context.js';
import { LONG_TERM_KEY } from '../js/long-term-memory-data.js';
import { changeLongTermMemory, memorySourceHash, readLongTermForRecall, readLongTermMemory, readLongTermSources } from '../js/long-term-memory.js';
import { captureVaultRecords, restoreVaultRecords } from '../js/vault-data.js';
import { restoreMigration } from '../js/migration.js';
import { longTermMemoryPanel } from '../js/views/long-term-memory.js';

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://test.example/' });
for (const key of ['document', 'Node']) globalThis[key] = dom.window[key];
const key = id => 'deeptalk.v1.turn.' + id;
const at = Date.UTC(2026, 11, 2, 1);
const turn = id => ({ id, at, text: 'Ａ表\r\n固定记录进度。', selectedId: 'original', replies: [
  { id: 'original', at: at + 2000, text: '收到\r\n按约定执行。' },
  { id: 'alternate', at: at + 3000, text: '这是后来选择的回复。' },
] });
const row = (id, patch) => ({ id, content: '每次使用指定进度表。', status: 'active', injection_mode: 'always', updated_at: at, ...patch });
async function fixture(id) {
  const saved = turn(id);
  const source = { turnId: id, replyId: 'original', evidence: '固定记录进度。', capturedAt: at + 4000,
    userTextHash: await memorySourceHash(saved.text), replyTextHash: await memorySourceHash(saved.replies[0].text) };
  await db.kvSet(key(id), saved);
  return { saved, source, record: row(id, { source_turn_ids: [id], sources: [source] }) };
}

async function openSource(record) {
  document.body.replaceChildren(longTermMemoryPanel({ entries: [record], pending: [] }, { settings: {} }));
  [...document.querySelectorAll('button')].find(button => button.textContent === '来源').click();
  const dialog = document.querySelector('[role=dialog] .sb');
  if (dialog.querySelector('[role=status]')?.textContent === '正在核对来源…') {
    await new Promise(resolve => {
      const observer = new dom.window.MutationObserver(() => {
        observer.disconnect();
        resolve();
      });
      observer.observe(dialog, { childList: true, subtree: true, characterData: true });
    });
  }
  return dialog;
}

test('规范化只用于哈希，切换到其他版本后仍展示捕获时的具体回复', async () => {
  const { saved, record } = await fixture('version');
  await chooseDeepTalkReply(saved.id, 'alternate');
  const afterSwitch = await db.kvGet(key(saved.id));
  await db.kvSet(key(saved.id), { ...afterSwitch, text: ' A表\n固定记录进度。\n',
    replies: [{ ...afterSwitch.replies[0], text: '\n收到\r按约定执行。 ' }, afterSwitch.replies[1]] });
  const [state] = await readLongTermSources(record);
  assert.equal(state.replyId, 'original');
  assert.equal(state.userStatus, 'match');
  assert.equal(state.replyStatus, 'match');
  assert.match(state.replyText, /按约定执行/);
  const dialog = await openSource(record);
  assert.match(dialog.textContent, /来源 1.*固定记录进度。.*校验一致/s);
  assert.equal(dialog.querySelector('details').open, false);
  assert.equal(dialog.querySelector('summary').textContent, '查看当时原话与回复');
  assert.match(dialog.querySelector('details').textContent, /捕获时的回复版本 original.*按约定执行/s);
  assert.doesNotMatch(dialog.textContent, /后来选择的回复/);
});

test('分别报告用户原文变更和捕获回复变更，保留写入时的证据', async () => {
  const { saved, record } = await fixture('changed');
  await db.kvSet(key(saved.id), { ...saved, text: '换成了新表。' });
  let [state] = await readLongTermSources(record);
  assert.equal(state.userStatus, 'changed');
  assert.equal(state.replyStatus, 'match');
  await db.kvSet(key(saved.id), { ...saved, text: '换成了新表。', replies: [{ ...saved.replies[0], text: '修改过的回复。' }, saved.replies[1]] });
  [state] = await readLongTermSources(record);
  assert.equal(state.replyStatus, 'changed');
  const dialog = await openSource(record);
  assert.match(dialog.textContent, /原始用户发言在记忆写入后发生过修改/);
  assert.match(dialog.textContent, /捕获时的回复版本在记忆写入后发生过修改/);
  assert.match(dialog.textContent, /写入时保存的核验短句.*固定记录进度。.*当前保存内容.*换成了新表/s);
});

test('捕获回复或轮次缺失时保留 evidence，不借用当前回复', async () => {
  const { saved, source, record } = await fixture('missing');
  await db.kvSet(key(saved.id), { ...saved, selectedId: 'alternate', replies: [saved.replies[1]] });
  let [state] = await readLongTermSources(record);
  assert.equal(state.userStatus, 'match');
  assert.equal(state.replyStatus, 'missing');
  assert.equal(state.replyText, undefined);
  let dialog = await openSource(record);
  assert.match(dialog.textContent, /捕获时的回复版本已不可用/);
  assert.doesNotMatch(dialog.textContent, /后来选择的回复/);
  await db.del('kv', key(saved.id));
  [state] = await readLongTermSources(record);
  assert.equal(state.userStatus, 'missing');
  assert.equal(state.replyStatus, 'missing');
  assert.equal(state.evidence, source.evidence);
  dialog = await openSource(record);
  assert.match(dialog.textContent, /原始聊天记录已不可用/);
  assert.match(dialog.textContent, /固定记录进度。/);
  assert.equal(dialog.querySelector('details'), null);
});

test('旧轮次 ID、旧引文和手动记录按已有数据展示', async () => {
  const saved = turn('old-turn');
  await db.kvSet(key(saved.id), saved);
  const old = row('old-entry', { source_turn_ids: [saved.id] });
  const [state] = await readLongTermSources(old);
  assert.equal(state.turnText, saved.text);
  assert.equal(state.userStatus, 'unverified');
  for (const field of ['evidence', 'replyId', 'replyText', 'userTextHash', 'replyTextHash']) assert.equal(state[field], undefined);

  const legacyQuote = '旧引文'.repeat(65);
  const dialog = await openSource({ ...old, source_turn_ids: [saved.id, 'old-missing'], legacy: { turnId: saved.id, quote: legacyQuote } });
  assert.deepEqual([...dialog.querySelectorAll('h3')].map(node => node.textContent), ['来源 1', '来源 2']);
  assert.match(dialog.textContent, /旧版保存的引文/);
  assert.ok(dialog.textContent.includes(legacyQuote));
  assert.match(dialog.textContent, /旧记录未保存核验短句/);
  assert.match(dialog.textContent, /原始聊天记录已不可用/);
  assert.doesNotMatch(dialog.textContent, /按约定执行/);

  await changeLongTermMemory(undefined, 'add', { content: '手动笔记来源测试。', tags: '手动' });
  const manual = (await readLongTermMemory()).entries.find(entry => entry.content === '手动笔记来源测试。');
  assert.match((await openSource(manual)).textContent, /手动添加，无聊天来源/);
});

test('来源查看对条目只读，已排除来源仍可核验且仍无法自动召回', async () => {
  const { saved, record } = await fixture('excluded');
  await db.kvSet(LONG_TERM_KEY, [record]);
  const build = async () => buildDeepTalkContext({ text: record.content,
    memory: await readLongTermForRecall({}, await readLongTermMemory()), prepareOnly: true });
  assert.ok((await build()).always.some(ref => ref.key === 'memory/' + record.id));
  await setTurnExcluded(saved.id, true);
  const before = await readLongTermMemory();
  assert.deepEqual(await readLongTermForRecall({}, before), { entries: [], longTerm: [] });
  assert.match((await openSource(record)).textContent, /此来源已设为不再联想/);
  assert.deepEqual(await readLongTermMemory(), before);
  assert.ok(!(await build()).always.some(ref => ref.key === 'memory/' + record.id));
});

test('同一条记忆多来源各自显示，证据随备份保留且不依赖原轮次', async () => {
  const first = await fixture('backup-first');
  const second = await fixture('backup-second');
  const otherEvidence = { ...second.source, evidence: 'Ａ表' };
  const record = { ...first.record, source_turn_ids: [first.saved.id, second.saved.id], sources: [first.source, otherEvidence] };
  await db.kvSet(LONG_TERM_KEY, [record]);
  const backup = (await captureVaultRecords()).filter(item => item.key === LONG_TERM_KEY);
  await replaceMigrationDatabase({ kv: [], stories: [], nodes: [], extras: [], connections: [] });
  await restoreVaultRecords(backup, 'chat');
  const restored = (await readLongTermMemory()).entries[0];
  assert.deepEqual(restored.sources, record.sources);
  const dialog = await openSource(restored);
  const sources = dialog.querySelectorAll('section');
  assert.equal(sources.length, 2);
  assert.match(sources[0].textContent, /固定记录进度。/);
  assert.match(sources[1].textContent, /Ａ表/);
  assert.ok([...sources].every(source => source.textContent.includes('原始聊天记录已不可用')));
});

test('重复导入补齐逐来源轮次并去重，召回使用所有来源的日期、敏感和排除状态', async () => {
  const first = await fixture('import-first');
  const second = await fixture('import-second');
  const later = { ...second.saved, at: at + 86_400_000, utcOffsetMinutes: 480, manualOnly: true };
  const record = { ...first.record, sources: [first.source, second.source, { ...second.source, capturedAt: at + 1000 }] };
  const stores = { kv: [[LONG_TERM_KEY, [record]], [key(first.saved.id), { ...first.saved, utcOffsetMinutes: 480 }],
    [key(second.saved.id), later]], stories: [], nodes: [], extras: [], connections: [] };
  const importData = { stores, local: [], files: [] };
  await restoreMigration(importData);
  const before = await readLongTermMemory();
  await restoreMigration(importData);
  assert.deepEqual(await readLongTermMemory(), before);
  assert.deepEqual(before.entries[0].sources, [first.source, second.source]);
  assert.deepEqual(before.entries[0].source_turn_ids, [first.saved.id, second.saved.id]);
  const recall = async entry => (await readLongTermForRecall({}, { ...before, entries: [entry] })).longTerm;
  const [manual] = await recall(before.entries[0]);
  assert.equal(manual.injection_mode, 'manual_only');
  assert.deepEqual(manual.sourceDays, ['2026-12-02', '2026-12-03']);
  await db.kvSet(key(second.saved.id), { ...later, manualOnly: false, sensitiveTopics: ['private'] });
  const [sensitive] = await recall(record); // The compatibility ID is missing in this preexisting copy.
  assert.equal(sensitive.injection_mode, 'manual_only');
  assert.deepEqual(sensitive.sensitiveTopics, ['private']);
  await setTurnExcluded(second.saved.id, true);
  assert.deepEqual(await recall(record), []);
});

test('手动编辑正文和标签后，来源面板说明证据属于历史写入', async () => {
  const { record } = await fixture('edited-sources');
  await db.kvSet(LONG_TERM_KEY, [record]);
  await changeLongTermMemory(record.id, 'edit', { content: '手动改后的正文。', tags: '新标签' });
  const [edited] = (await readLongTermMemory()).entries;
  assert.equal(edited.user_edited, true);
  assert.deepEqual(edited.sources, record.sources);
  const dialog = await openSource(edited);
  assert.match(dialog.textContent, /当前记忆后来经过手动编辑，以下来源为历史写入依据。/);
  assert.match(dialog.textContent, /固定记录进度。/);
});
