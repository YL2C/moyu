import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IDBFactory } from 'fake-indexeddb';
import { JSDOM } from 'jsdom';
import { CHAT_ORGANIZE_JOB, db } from '../js/db.js';
import { MEMORY_KEY, changeMemoryTimeline, deepTalkMemory, saveDeepTalkSettings, setTurnExcluded } from '../js/deeptalk.js';
import { backfillDeepTalkMemory, estimateMemoryBackfill, organizeDeepTalk } from '../js/deeptalk-memory.js';
import { openDeepTalkLibrary } from '../js/views/deeptalk-library.js';

globalThis.indexedDB = new IDBFactory();
const empty = { snapshot: [], memories: [] };
const connection = { format: 'openai', stream: false, model: 'archive', id: 'backfill-archive',
  apiKey: 'fake-key', baseUrl: 'https://moyu.example.test/v1' };
const at = Date.UTC(2026, 10, 27, 17);
const readInput = init => JSON.parse(JSON.parse(init.body).messages.at(-1).content);
const response = result => Response.json({ choices: [{ message: { content: JSON.stringify(result) }, finish_reason: 'stop' }] });
const turn = (id, options = {}) => ({ id, text: '原始发言：' + id, at, utcOffsetMinutes: 480,
  replies: [{ id: 'r', text: '助手历史原文', status: 'done' }], selectedId: 'r', ...options });

async function seed(turns, memory = {}) {
  await db.put('connections', connection);
  await saveDeepTalkSettings({ memoryConnectionId: connection.id, autoMemory: false });
  await db.kvSet(CHAT_ORGANIZE_JOB, null);
  const rows = turns.map(row => ['deeptalk.v1.turn.' + row.id, row]);
  await db.kvUpdate([MEMORY_KEY, 'deeptalk.v1.thread', ...rows.map(([key]) => key)], () => ({
    values: { [MEMORY_KEY]: { entries: [], snapshot: [], processed: [], omitted: [], mutedContexts: [], ...memory },
      'deeptalk.v1.thread': turns.map(row => row.id), ...Object.fromEntries(rows) },
  }));
}

test('预估只读本机，回补旧已处理但无条目的来源，保留原有条目和删除标记', async t => {
  const user = turn('sushi', { text: '周五本来想吃寿司郎，可那天实在太累就没去。' });
  const stored = { label: '近期近况', quote: '之前已有的近况', turnId: 'preserved', replyId: 'r', at };
  const removed = { label: '新梗', quote: '之前手动删除的梗', turnId: 'deleted', replyId: 'r', at };
  const turns = [user, turn('preserved'), turn('deleted'), turn('legacy-deleted'), turn('excluded', { excludeContext: true }),
    turn('partial', { replies: [{ id: 'r', status: 'partial' }] }),
    ...Array.from({ length: 21 }, (_, i) => turn('source-' + i))];
  await seed(turns, { snapshot: [stored, removed], processed: [user.id],
    entries: [{ id: 'legacy-deletion', turnId: 'legacy-deleted', status: 'deleted', excludedSource: true, text: '旧版删除痕迹' }] });
  const deleted = (await deepTalkMemory()).timeline.find(row => row.entry.turnId === 'deleted');
  await changeMemoryTimeline(deleted.id, 'delete');
  const seen = [];
  const fetch = t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const batch = readInput(init);
    assert.ok(batch.length <= 20);
    seen.push(...batch.map(row => row.turnId));
    const sushi = batch.find(row => row.turnId === 'sushi');
    if (!sushi) return response(empty);
    return response({ ...empty, snapshot: [{ category: '近期近况', turnId: sushi.turnId, quote: sushi.text, text: '想去吃寿司郎，但那天太累没去成。' }] });
  });
  const plan = await estimateMemoryBackfill(connection.id);
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(plan.ids.length, 22);
  assert.equal(plan.requestCount, 2);
  assert.equal(plan.ids[0], 'sushi');
  // The confirmed plan does not include later arrivals, and rows excluded after confirmation are rechecked.
  await setTurnExcluded('source-20', true);
  await db.kvSet('deeptalk.v1.turn.newer', turn('newer'));
  await db.kvSet('deeptalk.v1.thread', [...turns.map(row => row.id), 'newer']);
  const first = await backfillDeepTalkMemory(plan);
  assert.equal(first.requests, 2);
  assert.equal(first.processed, 2);
  assert.equal(first.pending, 19);
  assert.ok(!seen.some(id => ['preserved', 'deleted', 'legacy-deleted', 'excluded', 'partial', 'source-20', 'newer'].includes(id)));
  const saved = await deepTalkMemory();
  assert.deepEqual(saved.snapshot, [stored]);
  assert.deepEqual(saved.timeline.map(row => row.entry.text || row.entry.quote), ['之前已有的近况', '想去吃寿司郎，但那天太累没去成。']);
  assert.equal(saved.timeline.at(-1).day, '2026-11-27');
  assert.equal(await db.kvGet('deeptalk.v1.turn.sushi').then(value => value.text), user.text);
  const remaining = await estimateMemoryBackfill(connection.id);
  assert.equal(remaining.ids.length, 20);
  assert.ok(!remaining.ids.includes('sushi'));
  await backfillDeepTalkMemory(remaining);
  assert.equal((await estimateMemoryBackfill(connection.id)).requestCount, 0);
  assert.equal((await deepTalkMemory()).timeline.length, 2);
});

test('正在回补时停止保留已完成的批次，也取消在途请求与后续批次', async t => {
  await seed(Array.from({ length: 43 }, (_, i) => turn('stop-' + i)));
  const plan = await estimateMemoryBackfill(connection.id);
  const reached = Promise.withResolvers();
  let callCount = 0;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    if (++callCount === 1) return response(empty);
    reached.resolve();
    return new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
    });
  });
  const controller = new AbortController();
  const progress = [];
  const running = backfillDeepTalkMemory(plan, { signal: controller.signal, onProgress: update => progress.push(update) });
  await reached.promise;
  controller.abort('stop');
  const saved = await running;
  assert.equal(saved.stopped, true);
  assert.equal(saved.processed, 20);
  assert.equal(saved.requests, 2);
  assert.deepEqual(progress.map(item => [item.batch, item.processed]), [[1, 0], [2, 20]]);
  assert.equal((await estimateMemoryBackfill(connection.id)).ids.length, 23);
  assert.equal(await organizeDeepTalk({ resumeOnly: true }), null);
  assert.equal(callCount, 2);
});

test('确认入口先显示预计请求数，拒绝时不给整理模型发送原文', async t => {
  const dom = new JSDOM('<div id="toast"></div>', { url: 'https://moyu.example.test/', pretendToBeVisual: true });
  const globals = { window: dom.window, document: dom.window.document, Node: dom.window.Node };
  const previous = Object.fromEntries(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true });
  t.after(() => {
    dom.window.close();
    for (const [key, descriptor] of Object.entries(previous)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
  await seed([turn('one')]);
  const fetch = t.mock.method(globalThis, 'fetch', async () => { assert.fail('预估不应发送网络请求'); });
  let allowed = false;
  const confirmations = [];
  dom.window.confirm = message => { confirmations.push(message); return allowed; };
  let confirmed;
  const panel = openDeepTalkLibrary({ initialTab: 'settings', onBackfill: plan => { confirmed = plan; } });
  const button = () => [...panel.panel.querySelectorAll('button')].find(node => node.textContent === '回补整理');
  const wait = async predicate => {
    for (let i = 0; i < 50; i++) {
      const value = predicate();
      if (value) return value;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.fail('回补确认界面未更新');
  };
  (await wait(button)).click();
  await wait(() => confirmations.length && !button().disabled);
  assert.match(confirmations[0], /1 轮.*1 次请求/u);
  assert.equal(confirmed, undefined);
  assert.equal(fetch.mock.callCount(), 0);
  allowed = true;
  button().click();
  await wait(() => confirmed);
  assert.deepEqual(confirmed.ids, ['one']);
  assert.equal(fetch.mock.callCount(), 0);
});
