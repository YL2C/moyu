import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { JSDOM } from 'jsdom';
import { db } from '../js/db.js';
import { changeMemoryTimeline, deepTalkMemory, MEMORY_KEY, saveOrganizedDeepTalk, showLegacyMemory } from '../js/deeptalk.js';
import { memoryDay, shortMemoryDay, snapshotText, timelineGroups } from '../js/deeptalk-timeline.js';

globalThis.indexedDB = new IDBFactory();
const backupKey = 'deeptalk.v1.memoryBeforeTimeline';
const at = +new Date(2026, 10, 27, 12);
const legacy = {
  snapshot: [
    { label: '近期近况', at, quote: '原话含换行\n和尾随空格  ', turnId: 'old-one', replyId: 'r1', sourceMeta: { archive: 'local' } },
    { label: '新梗', quote: '保留这个梗', turnId: 'old-two', replyId: 'r2' },
  ],
  processed: ['old-one', 'old-two'],
  entries: [{ id: 'long', status: 'active', text: '已有长期记忆' }],
  omitted: [], mutedContexts: [],
};

test('旧版迁移一次保留全部字段、原记录和已整理标记，切回再启用不会重复', async () => {
  await db.kvSet(MEMORY_KEY, legacy);
  const [first, concurrent] = await Promise.all([deepTalkMemory(), deepTalkMemory()]);
  assert.deepEqual(first, concurrent);
  assert.deepEqual(first.timeline.map(row => row.entry), legacy.snapshot);
  assert.deepEqual(first.entries, legacy.entries);
  assert.deepEqual(first.processed, legacy.processed);
  assert.deepEqual((await db.kvGet(backupKey)).memory, legacy);
  assert.equal(first.migratedTimelineCount, 2);
  assert.equal(first.timeline[0].day, '2026-11-27');
  assert.equal(shortMemoryDay(first.timeline[1].day), '日期未知');
  await showLegacyMemory(true);
  assert.match(snapshotText(await deepTalkMemory()), /近期近况：原话含换行/u);
  await showLegacyMemory(false);
  assert.deepEqual((await deepTalkMemory()).timeline, first.timeline);
  assert.deepEqual(memoryDay(at), '2026-11-27');
});

test('迁移的第二次写入失败时，整笔事务回滚并可重新迁移', async t => {
  const previous = { ...legacy, snapshot: [legacy.snapshot[0]] };
  await db.kvSet(MEMORY_KEY, previous);
  await db.kvSet(backupKey, null);
  const put = IDBObjectStore.prototype.put;
  t.mock.method(console, 'error', () => {});
  const injected = t.mock.method(IDBObjectStore.prototype, 'put', function(value, key) {
    if (key === backupKey) throw new Error('测试用写入失败');
    return put.call(this, value, key);
  });
  const failed = await deepTalkMemory();
  assert.equal(failed.timelineMigrationFailed, true);
  assert.equal(failed.timelineVersion, undefined);
  assert.deepEqual(failed.snapshot, previous.snapshot);
  assert.deepEqual(await db.kvGet(MEMORY_KEY), previous);
  assert.equal(await db.kvGet(backupKey), null);
  injected.mock.restore();
  assert.equal((await deepTalkMemory()).timeline.length, 1);
  assert.deepEqual((await db.kvGet(backupKey)).memory, previous);
});

test('多批追加保留历史、置顶优先、注入限长，删除不触碰聊天原文', async () => {
  await db.kvSet(MEMORY_KEY, legacy);
  await deepTalkMemory();
  const batch = Array.from({ length: 14 }, (_, index) => ({
    id: 'new-' + index, selectedId: 'reply', replies: [{ id: 'reply', status: 'done', text: '助手原文' }],
    at: at + (index + 1) * 60_000, text: '发言原文 ' + index,
  }));
  for (const turn of batch) {
    await db.kvSet('deeptalk.v1.turn.' + turn.id, turn);
    const rows = ['近期近况', '新梗'].map(label => ({ label, turnId: turn.id, replyId: 'reply', at: turn.at,
      quote: turn.text, text: (label + turn.id + '。').repeat(12), ...(label === '新梗' && { meaning: '梗的释义' }) }));
    await saveOrganizedDeepTalk([turn], rows, []);
    await saveOrganizedDeepTalk([turn], rows, []);
  }
  const memory = await deepTalkMemory();
  assert.equal(memory.timeline.length, 30);
  const { recent, history } = timelineGroups(memory.timeline);
  assert.equal(recent.length, 24);
  assert.equal(history.length, 6);
  assert.ok(history.some(row => row.entry.turnId === 'old-one'));
  assert.ok(!snapshotText(memory).includes('原话含换行'));
  const row = history.find(({ entry }) => entry.turnId === 'new-0' && entry.label === '近期近况');
  await changeMemoryTimeline(row.id, 'pin');
  const pinned = await deepTalkMemory();
  assert.equal(timelineGroups(pinned.timeline).recent[0].id, row.id);
  assert.ok(snapshotText(pinned).includes('近期近况new-0'));
  assert.ok(snapshotText(pinned).length <= 640);
  await showLegacyMemory(true);
  assert.match(snapshotText(await deepTalkMemory()), /发言原文 13/u);
  await showLegacyMemory(false);
  await changeMemoryTimeline(row.id, 'delete');
  const saved = await deepTalkMemory();
  assert.equal(saved.timeline.length, 29);
  assert.ok(saved.timeline.some(({ entry }) => entry.turnId === 'new-0' && entry.label === '新梗'));
  assert.deepEqual(await db.kvGet('deeptalk.v1.turn.new-0'), batch[0]);
  const marker = saved.omitted.at(-1);
  assert.equal(marker.turnId, 'new-0');
  assert.equal(marker.quote, batch[0].text);
  assert.match(marker.fingerprint, /^[a-f0-9]{8}$/u);
});

test('聊天记忆可以搜到历史条目，切换视图保留全部记录', async t => {
  const dom = new JSDOM('<div id="toast"></div>', { url: 'https://moyu.example.test/#/chat' });
  const globals = { window: dom.window, document: dom.window.document, Node: dom.window.Node };
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true });
  t.after(() => {
    dom.window.close();
    for (const key of Object.keys(globals)) delete globalThis[key];
  });
  const rows = Array.from({ length: 13 }, (_, index) => ({
    label: '近期近况', quote: index === 0 ? '历史中的寿司郎' : '新的近况 ' + index, at: at + index,
  }));
  await db.kvSet(MEMORY_KEY, { ...legacy, snapshot: rows });
  const { openDeepTalkLibrary } = await import('../js/views/deeptalk-library.js');
  const library = openDeepTalkLibrary({ initialTab: 'memories' });
  const find = label => [...library.panel.querySelectorAll('button')].find(node => node.textContent === label);
  async function until(check) {
    for (let i = 0; i < 50; i++) {
      const result = check();
      if (result) return result;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.fail('聊天记忆未显示');
  }
  await until(() => find('切回旧版显示'));
  const search = library.panel.querySelector('[aria-label="搜索近期和历史记忆"]');
  const past = [...library.panel.querySelectorAll('summary')]
    .find(summary => summary.textContent.startsWith('历史近况')).parentElement;
  assert.match(past.textContent, /历史近况 · 1 条/u);
  assert.equal(past.open, false);
  search.value = '寿司郎';
  search.dispatchEvent(new dom.window.Event('input'));
  assert.match(library.panel.querySelector('details[open]').textContent, /历史中的寿司郎/u);
  find('切回旧版显示').click();
  (await until(() => find('启用追加列表'))).click();
  await until(() => find('切回旧版显示'));
  assert.equal((await deepTalkMemory()).timeline.length, 13);
  library.close();
});
