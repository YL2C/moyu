import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IDBFactory } from 'fake-indexeddb';
import { JSDOM } from 'jsdom';
import { db } from '../js/db.js';
import { deepTalkRequestPreview, generateDeepTalk, saveDeepTalkSettings, searchDeepTalkMessages, selectedReply, setTurnExcluded } from '../js/deeptalk.js';
import { findHistoryHits, formatHistoryHits, historyDates, planHistoryRecall, HISTORY_MISS } from '../js/deeptalk-history.js';

globalThis.indexedDB = new IDBFactory();
const friday = Date.UTC(2026, 10, 27, 17); // Local Saturday 01:00, still Friday for recall.
const response = content => Response.json({ choices: [{ message: { content }, finish_reason: 'stop' }] });
const turn = (id, text, props = {}) => ({ id, at: friday - 3600000, utcOffsetMinutes: 480, text,
  replies: [{ id: 'r1', status: 'done', text: '收到。' }], selectedId: 'r1', ...props });

async function setup(turns, settings = {}) {
  const conn = { format: 'openai', stream: false, apiKey: 'test-key', baseUrl: 'https://api.example.test/v1' };
  await db.putMany('connections', [{ ...conn, id: 'history-main', model: 'main-model' },
    { ...conn, id: 'history-helper', model: 'openai/gpt-5.6-sol:flex' }]);
  const keys = turns.map(item => 'deeptalk.v1.turn.' + item.id);
  await db.kvUpdate(['deeptalk.v1.thread', 'deeptalk.v1.memory', ...keys], () => ({
    values: { 'deeptalk.v1.thread': turns.map(item => item.id), 'deeptalk.v1.memory': {
      snapshot: [], entries: [], omitted: [], processed: [], mutedContexts: [],
    }, ...Object.fromEntries(turns.map((item, i) => [keys[i], item])) },
  }));
  await saveDeepTalkSettings({ connectionId: 'history-main', memoryConnectionId: 'history-helper',
    autoStoryRecall: false, autoTopics: false, ...settings });
}

test('本地周五双日、上一个自然周、未来日期和凌晨四点日界', () => {
  const dates = (text, at = friday) => historyDates(text, at, 480);
  assert.deepEqual(dates('周五').days, ['2026-11-27', '2026-11-20']);
  assert.deepEqual(dates('上周五').days, ['2026-11-20']);
  assert.deepEqual(dates('这周五'), { days: [], futureOnly: true });
  assert.deepEqual(dates('昨天和前天').days, ['2026-11-26', '2026-11-25']);
  assert.deepEqual(dates('周五', Date.UTC(2026, 10, 27, 15, 50)).days, ['2026-11-27', '2026-11-20']);
  assert.deepEqual(dates('周五', Date.UTC(2026, 10, 27, 16, 10)).days, ['2026-11-27', '2026-11-20']);
  assert.deepEqual(dates('周五', Date.UTC(2026, 10, 27, 20)).days, ['2026-11-27']);
  assert.deepEqual(dates('上周五', Date.UTC(2026, 10, 30, 9)).days, ['2026-11-27']);
});

test('寿司郎命中三处以内，翻旧账优先于跑团和专题，并保留用户原话', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(friday) });
  const original = turn('sushi-early', '想吃寿司郎，但好累，没力气去了。', { at: Date.UTC(2026, 10, 20, 15, 50) });
  const sameFriday = turn('sushi-late', '我又想吃寿司郎，但今天还是太累。', { at: Date.UTC(2026, 10, 27, 16, 10) });
  const turns = [original, ...Array.from({ length: 253 }, (_, index) => turn('padding-' + index, '别的话题。', {
    at: Date.UTC(2026, 10, 24, 9),
  })), sameFriday, turn('hidden', '寿司郎排除条目。', { excludeContext: true }), turn('other', '说一些别的。')];
  await setup(turns, { autoStoryRecall: true, autoTopics: true });
  await db.put('stories', { id: 'sushi-story', title: '海边日志', headId: '', cards: [
    { name: '寿司郎', initial: '跑团里的寿司郎是一位虚构侦探。' },
  ] });
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => { calls.push(JSON.parse(init.body)); return response('是那次太累了。'); });
  const ask = '你还记得我周五说的，想吃寿司郎但是累得没力气去吃吗';
  const preview = await deepTalkRequestPreview(ask);
  assert.equal(preview.historyRecall.status, 'on_send');
  const saved = selectedReply(await generateDeepTalk({ text: ask }));
  assert.equal(saved.historyRecall.status, 'hit');
  assert.deepEqual(saved.historyRecall.hits.map(hit => hit.day).sort(), ['2026-11-20', '2026-11-27']);
  assert.ok(saved.refs.every(ref => !ref.story && ref.topic !== 'automatic'));
  assert.deepEqual(calls.map(call => call.model), ['main-model']);
  const input = calls[0].messages.at(-1).content;
  assert.match(input, /以下是你们之前聊过的内容/u);
  assert.ok(input.includes(original.text));
  assert.ok(input.includes(sameFriday.text));
  assert.doesNotMatch(input, /排除条目|虚构侦探/u);
  assert.equal(saved.historyRecall.text, undefined);
});

test('本机零命中时只扩词一次，只给模型当前问句，仍无用户证据时固定回答', async t => {
  const source = turn('bakery', '想买海盐面包，店临时关门了没买到。');
  const assistantOnly = turn('assistant-only', '那你今晚忙什么？', {
    replies: [{ id: 'r1', status: 'done', text: '你可以试试驾驶潜水艇。' }],
  });
  await setup([source, assistantOnly]);
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    if (body.model === 'main-model') return response('那次店关门了。');
    return response('["海盐面包","盐面包","面包店"]');
  });
  const found = selectedReply(await generateDeepTalk({ text: '你还记得我上次说的那家烘焙坊吗？' }));
  assert.deepEqual(calls.map(call => call.model), ['openai/gpt-5.6-sol:flex', 'main-model']);
  assert.equal(calls[0].temperature, 0);
  assert.equal(calls[0].reasoning_effort, 'none');
  assert.doesNotMatch(JSON.stringify(calls[0]), /海盐面包|驾驶潜水艇/u);
  assert.match(calls[1].messages.at(-1).content, /你说：想买海盐面包/u);
  assert.equal(found.historyRecall.expanded, true);

  await setup([assistantOnly]);
  calls.length = 0;
  const untrue = selectedReply(await generateDeepTalk({ text: '还记得我之前说过的驾驶潜水艇吗？' }));
  assert.equal(untrue.historyRecall.status, 'miss');
  assert.equal(untrue.text, HISTORY_MISS);
  assert.deepEqual(calls.map(call => call.model), ['openai/gpt-5.6-sol:flex']);
});

test('未明确问起时排除敏感轮次、排除邻居原文，检索中改为不再联想也有效', async t => {
  const privateTurn = turn('private', '我爸送我的蓝色自行车叫玻璃珍珠。', { sensitiveTopics: ['parents'] });
  const omitted = turn('omitted', '不能带入的秘密。', { excludeContext: true });
  const normal = turn('regular', '前阵子绿洲画展闭馆了。');
  await setup([privateTurn, omitted, normal]);
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    if (body.model !== 'main-model') {
      if (/绿洲展览/u.test(body.messages.at(-1).content)) {
        await setTurnExcluded('regular', true);
        return response('["绿洲画展","绿洲艺术展","闭馆"]');
      }
      return response('[]');
    }
    return response('正常回复。');
  });
  const implicit = selectedReply(await generateDeepTalk({ text: '终于又提到玻璃珍珠了。' }));
  assert.notEqual(implicit.historyRecall?.status, 'hit');
  assert.doesNotMatch(JSON.stringify(calls.at(-1)), /我爸送我的/u);
  const explicit = selectedReply(await generateDeepTalk({ text: '你还记得我上次说过我爸的蓝色自行车吗？' }));
  assert.equal(explicit.historyRecall.status, 'hit');
  assert.match(calls.at(-1).messages.at(-1).content, /蓝色自行车/u);
  assert.doesNotMatch(calls.at(-1).messages.at(-1).content, /不能带入的秘密/u);
  assert.equal((await generateDeepTalk({ text: '还记得我上次说的绿洲展览吗？' })).replies.at(-1).text, HISTORY_MISS);
});

test('简短闲聊和已有近况不触发，仍可凭旧梗或特定人名承接', () => {
  for (const text of ['咖啡', '东京', '运动', '抱抱', '好累', '睡不着', '终于喝到咖啡了']) {
    assert.equal(planHistoryRecall({ text, at: friday, offset: 480 }), null, text);
  }
  const recent = [turn('recent', '上周提到了寿司郎。')];
  assert.equal(planHistoryRecall({ text: '终于吃上寿司郎啦', at: friday, offset: 480, recent }), null);
  const plan = planHistoryRecall({ text: '终于见到林舟了', at: friday, offset: 480 });
  assert.deepEqual(findHistoryHits([turn('old-one', '上个月我和林舟去了展览。')], plan, []).map(hit => hit.id), ['old-one']);
});

test('长记录截断优先保留三处用户原话，原文和上下文合计不超 800 字符', () => {
  const source = Array.from({ length: 16 }, (_, index) =>
    turn('t' + index, index % 5 === 0 ? '🫖'.repeat(600) + '魔术大赛终于开始了。' : '附近的原话，'.repeat(30), {
      replies: [{ id: 'r1', status: 'done', text: '助手长回复。'.repeat(300) }],
    }));
  const plan = { days: [], terms: ['魔术大赛'] };
  const hits = findHistoryHits(source, plan, []);
  assert.equal(hits.length, 3);
  const context = formatHistoryHits(source, hits, []);
  assert.ok(context.length <= 800);
  assert.equal([...context.matchAll(/魔术大赛/gu)].length, 3);
});

test('两级检索共用三十秒，辅助模型超时后无法写入迟到结果', async t => {
  await setup([turn('old', '走过无名街口。')]);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const started = Promise.withResolvers();
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    started.resolve();
    return new Promise((_resolve, reject) => init.signal.addEventListener('abort',
      () => reject(new DOMException('aborted', 'AbortError')), { once: true }));
  });
  const pending = generateDeepTalk({ text: '前几天我说过的蓝鸟咖啡馆叫什么？' });
  await started.promise;
  t.mock.timers.tick(30_000);
  const selected = selectedReply(await pending);
  assert.equal(selected.historyRecall.status, 'timeout');
  assert.equal(selected.text, HISTORY_MISS);
});

test('手动找原文跨过分页边界，按发言方分组，各自按消息时间倒序', async t => {
  const old = turn('old-origin', '以前收藏过 ｂｏｏｋＭＡＲＫ。', { at: friday - 1000,
    replies: [{ id: 'r1', status: 'done', text: '我看见了 bookmark。' }, { id: 'r0', status: 'partial', at: friday + 3000, text: '旧版本 bookmark' }] });
  const newer = turn('new-origin', '今天更新 bookmark。', { at: friday + 1000, excludeContext: true,
    replies: [{ id: 'r1', status: 'done', at: friday + 2000, text: '今天回复 bookmark。' }] });
  await setup([old, ...Array.from({ length: 260 }, (_, index) => turn('filler-' + index, '无关消息')), newer]);
  const fetch = t.mock.method(globalThis, 'fetch', async () => { assert.fail('手动查找原文不应发送请求'); });
  const { user, assistant } = await searchDeepTalkMessages('  BOOKmark ');
  assert.deepEqual(user.map(row => row.text), [newer.text, old.text]);
  assert.equal(user[0].excludeContext, true);
  assert.deepEqual(assistant.map(row => row.text), [old.replies[1].text, newer.replies[0].text, old.replies[0].text]);
  assert.equal(assistant[0].alternate, true);
  assert.equal(assistant[0].partial, true);
  assert.deepEqual(await searchDeepTalkMessages('无命中测试'), { user: [], assistant: [] });
  const aborted = new AbortController();
  aborted.abort();
  assert.deepEqual(await searchDeepTalkMessages('bookmark', { signal: aborted.signal }), { user: [], assistant: [] });
  assert.equal(fetch.mock.callCount(), 0);
});

test('聊天记忆页可分批浏览匹配消息并核对未截断原文', async t => {
  const dom = new JSDOM('<div id="toast"></div>', { url: 'https://moyu.example.test/#/chat', pretendToBeVisual: true });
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
  const original = '第一行\n' + '聊天原文。'.repeat(38) + '寿司郎\n末行原文';
  const turns = Array.from({ length: 21 }, (_, index) => turn('search-' + index, index === 20 ? original : '寿司郎' + index,
    { at: friday + index, replies: [{ id: 'r1', status: 'done', text: '助手谈到寿司郎。' }] }));
  await setup(turns);
  const { openDeepTalkLibrary } = await import('../js/views/deeptalk-library.js');
  const panel = openDeepTalkLibrary({ initialTab: 'memories' });
  const until = async predicate => {
    for (let i = 0; i < 50; i++) {
      const found = predicate();
      if (found) return found;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.fail('找不到聊天原文搜索框或结果');
  };
  const input = await until(() => panel.panel.querySelector('[aria-label="查找聊天原文"]'));
  const searchPanel = input.closest('details');
  searchPanel.open = true;
  input.value = '寿司郎';
  input.form.dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
  const headings = await until(() => searchPanel.querySelector('h4') && [...searchPanel.querySelectorAll('h4')]);
  assert.deepEqual(headings.map(node => node.textContent), ['你的发言 · 21 条', '助手回复 · 21 条']);
  const user = headings[0].parentElement;
  assert.equal(user.querySelectorAll('details').length, 20);
  const first = user.querySelector('details');
  first.open = true;
  assert.equal(first.lastElementChild.textContent, original);
  user.querySelector('button').click();
  assert.equal(user.querySelectorAll('details').length, 21);
  assert.equal(user.querySelector('button').hidden, true);
  panel.close();
});
