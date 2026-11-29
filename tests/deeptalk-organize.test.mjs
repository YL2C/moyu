import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IDBFactory } from 'fake-indexeddb';
import { JSDOM } from 'jsdom';
import { CHAT_ORGANIZE_JOB, db, readMigrationDatabase } from '../js/db.js';
import { MEMORY_KEY, deepTalkMemory, generateDeepTalk, saveDeepTalkSettings, selectedReply, setTurnExcluded } from '../js/deeptalk.js';
import { organizeDeepTalk } from '../js/deeptalk-memory.js';
import { buildDeepTalkContext } from '../js/deeptalk-context.js';
import { memoryDay } from '../js/deeptalk-timeline.js';
import { changeLongTermMemory, readLongTermMemory } from '../js/long-term-memory.js';
import { LONG_TERM_KEYS } from '../js/long-term-memory-data.js';

globalThis.indexedDB = new IDBFactory();
const reply = { id: 'reply', status: 'done', text: '已完成的答复。' };
const at = Date.UTC(2026, 10, 27, 17);
const turn = (id, patch = {}) => ({ id, text: '原始发言记录 ' + id, at, selectedId: reply.id, replies: [reply], ...patch });
const empty = { snapshot: [], memories: [] };
const from = init => JSON.parse(JSON.parse(init.body).messages.at(-1).content);
const respond = content => Response.json({ choices: [{ message: { content }, finish_reason: 'stop' }] });
const valid = (row, category = '近期近况') => ({ category, turnId: row.turnId, quote: row.text, text: '找时间安排一件小事。' });
const deferred = () => Promise.withResolvers();

async function seed(turns, { processed = [], entries = [], omitted = [] } = {}) {
  const connection = { format: 'openai', stream: false, apiKey: 'fake-key', baseUrl: 'https://moyu.example.test/v1' };
  await db.putMany('connections', [{ ...connection, id: 'main', model: 'main' }, { ...connection, id: 'archive', model: 'archive' }]);
  await saveDeepTalkSettings({ connectionId: 'main', memoryConnectionId: 'archive', autoMemory: true, autoTopics: false, autoStoryRecall: false });
  await db.kvSet(CHAT_ORGANIZE_JOB, null);
  await db.kvUpdate(['deeptalk.v1.thread', MEMORY_KEY, ...LONG_TERM_KEYS, ...turns.map(row => 'deeptalk.v1.turn.' + row.id)], () => ({
    values: { 'deeptalk.v1.thread': turns.map(row => row.id),
      [MEMORY_KEY]: { entries, omitted, processed, snapshot: [], mutedContexts: [] },
      ...Object.fromEntries(LONG_TERM_KEYS.map(key => [key, []])),
      ...Object.fromEntries(turns.map(row => ['deeptalk.v1.turn.' + row.id, row])) },
  }));
}

test('超过 250 轮仍从最旧待整理消息开始，过滤既有来源、删除记录和排除项', async t => {
  const turns = Array.from({ length: 277 }, (_, index) => turn('old-' + index));
  turns[2].excludeContext = true;
  await seed(turns, {
    entries: [{ id: 'manual-row', turnId: 'old-0', text: '已有内容', status: 'active' }],
    omitted: [{ turnId: 'old-1', quote: '被删引文' }],
  });
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const rows = from(init);
    assert.equal(rows.length, 20);
    assert.equal(rows[0].turnId, 'old-3');
    assert.equal(rows.at(-1).turnId, 'old-22');
    assert.ok(!(await readMigrationDatabase()).kv.some(([key]) => key === CHAT_ORGANIZE_JOB));
    return respond(JSON.stringify(empty));
  });
  assert.deepEqual(await organizeDeepTalk({ automatic: true }), { added: 0, processed: 20, count: 20 });
  assert.equal((await deepTalkMemory()).processed.length, 20);
  assert.equal(await db.kvGet(CHAT_ORGANIZE_JOB), null);
});

test('小工使用选中的整理线路，20 轮整理后的偏好只进待确认，拒绝后不再重复提出', async t => {
  const turns = Array.from({ length: 23 }, (_, i) => turn('preference-' + i));
  turns[0].sensitiveTopics = ['past_relationship'];
  await seed(turns);
  await db.put('connections', { ...await db.get('connections', 'archive'), model: 'deepseek-chat' });
  let quotes;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const request = JSON.parse(init.body);
    assert.equal(request.model, 'deepseek-chat');
    assert.equal(!!request.stream, false);
    quotes = from(init);
    return respond(JSON.stringify({ ...empty, memories: quotes.slice(0, 2).map((source, i) => ({
      kind: 'preference', turnId: source.turnId, quote: source.text, text: i ? '希望用简短的句子回应。' : '先确认是否要谈敏感内容。',
    })) }));
  });
  assert.equal((await organizeDeepTalk({ automatic: true })).added, 2);
  assert.equal(quotes.length, 20);
  assert.deepEqual((await deepTalkMemory()).entries, []);
  const first = await readLongTermMemory();
  const [sensitive, ordinary] = first.pending;
  assert.equal(sensitive.type, 'organizer_preference');
  assert.equal(first.entries.length, 0);
  await changeLongTermMemory(sensitive.id, 'accept');
  await changeLongTermMemory(ordinary.id, 'reject');
  assert.equal((await readLongTermMemory()).entries.find(row => row.id === sensitive.id).injection_mode, 'manual_only');
  assert.equal((await organizeDeepTalk({ automatic: true })).added, 0);
  assert.equal((await readLongTermMemory()).pending.length, 0);
});

test('错误 JSON 和全部对不上都保持待整理，部分成功只处理通过校验的来源', async t => {
  await seed(['a', 'b', 'c', 'd'].map(id => turn(id)));
  let mode = 'malformed';
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    if (mode === 'malformed') return respond('这不是 JSON');
    const rows = from(init);
    return respond(JSON.stringify({ ...empty, snapshot: [
      { ...valid(rows[0]), ...(mode === 'bad-quotes' && { quote: '不存在的引文' }) },
      { ...valid(rows[1]), quote: '不存在的引文' },
    ] }));
  });
  await assert.rejects(organizeDeepTalk(), /无法|没有返回可读取/u);
  assert.deepEqual((await deepTalkMemory()).processed, []);
  mode = 'bad-quotes';
  await assert.rejects(organizeDeepTalk(), /原文校验/u);
  assert.deepEqual((await deepTalkMemory()).processed, []);
  mode = 'mixed';
  assert.deepEqual(await organizeDeepTalk(), { added: 0, processed: 1, count: 2 });
  const memory = await deepTalkMemory();
  assert.deepEqual(memory.processed, ['a']);
  assert.equal(memory.timeline[0].entry.turnId, 'a');
});

test('闲隔后处理新发言之前的旧轮次，敏感来源仅手动，来源变动时放弃写入', async t => {
  const source = turn('old-sensitive', { at, utcOffsetMinutes: 480, sensitiveTopics: ['past_relationship'] });
  const changing = turn('old-changing', { at: at + 1 });
  await seed([source, changing, turn('gap-trigger', { at: at + 7 * 3600000 })]);
  assert.equal(await organizeDeepTalk({ automatic: true }), null);
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const rows = from(init);
    assert.deepEqual(rows.map(row => row.turnId), [source.id, changing.id]);
    assert.equal(rows[0].date, '2026-11-27');
    await setTurnExcluded(changing.id, true);
    return respond(JSON.stringify({ snapshot: rows.map(row => valid(row)), memories: [
      { turnId: source.id, quote: rows[0].text, text: '带出处的长期候选' },
    ] }));
  });
  const result = await organizeDeepTalk({ automatic: true, beforeTurnId: 'gap-trigger' });
  assert.deepEqual(result, { added: 1, processed: 1, count: 2 });
  const memory = await deepTalkMemory();
  const [saved] = memory.timeline;
  assert.equal(saved.day, '2026-11-27');
  assert.ok(saved.entry.manualOnly);
  assert.ok(memory.entries[0].manualOnly);
  assert.deepEqual(memory.processed, [source.id]);
  const build = keys => buildDeepTalkContext({ text: '普通聊天', memory, manualKeys: keys }).messages.at(-1).content;
  assert.doesNotMatch(build([]), /找时间安排/u);
  assert.match(build(['timeline/' + saved.id]), /找时间安排/u);
  assert.equal(memoryDay(Date.UTC(2026, 10, 27, 20), 480, 4), '2026-11-28');
});

test('超时和取消保留来源，整理未完成时另一轮聊天可以正常回复', async t => {
  await seed(['one', 'two', 'three'].map(id => turn(id)));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let settled = deferred();
  let attempts = 0;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    if (JSON.parse(init.body).model === 'main') return respond('本轮聊天正常完成。');
    attempts++;
    settled.resolve();
    return new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
    });
  });
  const task = organizeDeepTalk();
  const expired = assert.rejects(task, /超过 60 秒/u);
  await settled.promise;
  // Separate module instance simulates a second tab, sharing IndexedDB but not the in-memory running flag.
  const other = await import('../js/deeptalk-memory.js?another-tab');
  assert.equal(await other.organizeDeepTalk(), null);
  assert.equal(attempts, 1);
  const live = await generateDeepTalk({ text: '整理时发一条聊天' });
  assert.equal(selectedReply(live).text, '本轮聊天正常完成。');
  t.mock.timers.tick(60_000);
  await expired;
  assert.deepEqual((await deepTalkMemory()).processed, []);
  assert.ok((await db.kvGet(CHAT_ORGANIZE_JOB)).pending);
  settled = deferred();
  const ctrl = new AbortController();
  const stopped = assert.rejects(organizeDeepTalk({ resumeOnly: true, signal: ctrl.signal }), /已停止/u);
  await settled.promise;
  ctrl.abort('stop');
  await stopped;
  assert.deepEqual((await deepTalkMemory()).processed, []);
});

test('重新打开可接回未完成的整理，页面 busy 只跟随聊天', async t => {
  const dom = new JSDOM('<main id="root"></main><div id="toast"></div>', { url: 'https://moyu.example.test/#/chat', pretendToBeVisual: true });
  const { window } = dom;
  const globals = { window, document: window.document, Node: window.Node, Event: window.Event,
    getComputedStyle: window.getComputedStyle.bind(window), requestAnimationFrame: window.requestAnimationFrame.bind(window) };
  const previous = Object.fromEntries(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true });
  t.after(() => {
    window.close();
    for (const [key, desc] of Object.entries(previous)) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete globalThis[key];
    }
  });
  await seed([turn('old-before-gap', { at: Date.now() - 7 * 3600000 })]);
  const started = deferred();
  const resumed = deferred();
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    if (JSON.parse(init.body).model === 'main') return respond('正常对话。');
    assert.deepEqual(from(init).map(row => row.turnId), ['old-before-gap']);
    if (++calls === 2) { resumed.resolve(); return respond(JSON.stringify(empty)); }
    started.resolve();
    return new Promise((_resolve, reject) => init.signal.addEventListener('abort',
      () => reject(new DOMException('aborted', 'AbortError')), { once: true }));
  });
  const { render } = await import('../js/views/deeptalk.js');
  const root = document.querySelector('#root');
  const first = await render(root);
  first.mounted();
  const input = root.querySelector('textarea');
  input.value = '隔了六小时的第一条';
  input.dispatchEvent(new window.Event('input'));
  root.querySelector('.deeptalk-send').click();
  await started.promise;
  assert.equal(first.busy(), false);
  assert.match(root.textContent, /正常对话。/u);
  assert.match(root.textContent, /正在整理记忆/u);
  window.dispatchEvent(new window.Event('pagehide'));
  for (let i = 0; i < 60 && (await db.kvGet(CHAT_ORGANIZE_JOB))?.owner; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok((await db.kvGet(CHAT_ORGANIZE_JOB)).pending);
  first();
  root.replaceChildren();
  const second = await render(root);
  t.after(second);
  second.mounted();
  await resumed.promise;
  for (let i = 0; i < 60 && !(await deepTalkMemory()).processed.length; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual((await deepTalkMemory()).processed, ['old-before-gap']);
});
