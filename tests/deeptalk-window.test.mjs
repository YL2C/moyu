import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IDBFactory } from 'fake-indexeddb';
import { JSDOM } from 'jsdom';
import { db } from '../js/db.js';
import { buildDeepTalkContext } from '../js/deeptalk-context.js';
import { deepTalkMemory, generateDeepTalk, saveDeepTalkSettings, searchDeepTalkMessages, selectedReply } from '../js/deeptalk.js';
import { CHAT_IDLE_GAP } from '../js/deeptalk-window.js';
import { organizeDeepTalk } from '../js/deeptalk-memory.js';

globalThis.indexedDB = new IDBFactory();
const stamp = Date.UTC(2026, 10, 29, 5);
const turn = (number, length = 8, props = {}) => ({
  id: 'test-' + number, at: stamp - 90_000 + number * 1000,
  text: `问句 ${number}。` + '海'.repeat(length),
  replies: [{ id: 'chosen', status: 'done', text: `回答 ${number}。` + '岸'.repeat(length) }],
  selectedId: 'chosen', ...props,
});
const makeTurns = (count, length) => Array.from({ length: count }, (_, i) => turn(i + 1, length));
const model = 'openai/gpt-5.6-sol:flex';
const connection = { id: 'daily', model, format: 'openai', stream: false, mt8000: true, maxTokens: 800,
  apiKey: 'fixture-only', baseUrl: 'https://example.test/v1' };
const answer = (content, input) => Response.json({ choices: [{ message: { content }, finish_reason: 'stop' }],
  ...(input && { usage: { prompt_tokens: input, completion_tokens: 30 } }) });

async function seed(turns, { processed = [], settings = {}, conn = connection } = {}) {
  await db.putMany('connections', [conn, { ...connection, id: 'organizer', model: 'test-organizer' }]);
  const entries = Object.fromEntries(turns.map(row => ['deeptalk.v1.turn.' + row.id, row]));
  const memory = { entries: [], snapshot: [], processed, omitted: [], mutedContexts: [] };
  await db.kvUpdate(['deeptalk.v1.thread', 'deeptalk.v1.memory', 'deeptalk.v1.settings', ...Object.keys(entries)], () => ({
    values: { 'deeptalk.v1.thread': turns.map(row => row.id), 'deeptalk.v1.memory': memory,
      'deeptalk.v1.settings': { connectionId: conn.id, ...settings }, ...entries },
  }));
}

test('30 轮均为完整问答，敏感及排除轮次不凑数，常驻和联想占总预算', () => {
  const turns = makeTurns(35, 225);
  turns[32] = { ...turns[32], excludeContext: true };
  turns[33] = { ...turns[33], sensitiveTopics: ['past_relationship'] };
  const context = buildDeepTalkContext({ text: '接着说。', turns });
  const { messages, contextWindow: stats } = context;
  assert.equal(stats.rounds, 30);
  assert.equal(stats.oldestAt, turns[3].at);
  assert.equal(messages.length, 61);
  assert.deepEqual(messages.slice(-3, -1).map(row => row.content), [turns[34].text, turns[34].replies[0].text]);
  assert.ok(!messages.some(message => [turns[32].text, turns[33].text].includes(message.content)));
  assert.ok(stats.estimatedInputTokens > stats.historyTokens);
  const longBackground = buildDeepTalkContext({ text: '接着说。', turns,
    historyRecall: { text: '旧记录。'.repeat(1500) } });
  assert.ok(longBackground.contextWindow.rounds < stats.rounds);
  assert.ok(longBackground.contextWindow.estimatedInputTokens <= 20_000);
});

test('长消息保底不截断，只有已知硬上限才缩过保底', () => {
  const turns = makeTurns(15, 1250);
  const build = windowOptions => buildDeepTalkContext({ text: '继续。', turns, windowOptions });
  const soft = build({});
  assert.equal(soft.contextWindow.rounds, 10);
  assert.equal(soft.contextWindow.overTarget, true);
  assert.equal(soft.messages[0].content, turns[5].text);
  assert.equal(soft.messages[1].content, turns[5].replies[0].text);
  assert.equal(soft.messages.at(-2).content, turns.at(-1).replies[0].text);
  assert.equal(soft.contextWindow.hardLimited, false);
  const hard = build({ hardLimit: 9000, outputLimit: 800 });
  assert.equal(hard.contextWindow.hardLimited, true);
  assert.ok(hard.contextWindow.rounds > 0 && hard.contextWindow.rounds < 10);
  assert.ok(hard.contextWindow.estimatedInputTokens + 800 <= 9000);
  assert.equal(hard.messages.at(-2).content, turns.at(-1).replies[0].text);
  const blocked = buildDeepTalkContext({ text: '好'.repeat(9000), turns, windowOptions: { hardLimit: 9000, outputLimit: 800 } });
  assert.equal(blocked.contextWindow.hardBlocked, true);
});

test('整理完成后日常窗口不缩，跨 6 小时时只在更早轮次均处理后缩窗', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(stamp) });
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    requests.push(JSON.parse(init.body));
    return answer('连贯回复。');
  });
  const turns = makeTurns(45, 30);
  turns[43].excludeContext = true;
  turns[41].replies[0].status = 'partial';
  const processed = turns.slice(0, -11).map(row => row.id);
  await seed(turns, { processed });
  let result = await generateDeepTalk({ text: '和刚刚一样，继续。' });
  let stats = selectedReply(result).contextWindow;
  assert.equal(stats.rounds, 30);
  assert.equal(stats.oldestAt, turns[13].at);
  assert.equal(requests.at(-1).messages.length, 62);
  assert.equal(stats.pendingOutside, 0);
  result = await generateDeepTalk({ turnId: result.id });
  assert.equal(selectedReply(result).contextWindow.rounds, 30);
  turns.forEach(row => { row.at -= CHAT_IDLE_GAP + 1000; });
  await seed(turns, { processed: processed.filter(id => id !== turns[1].id) });
  result = await generateDeepTalk({ text: '现在接着聊。' });
  stats = selectedReply(result).contextWindow;
  assert.equal(stats.rounds, 30);
  assert.equal(stats.pendingOutside, 1);
  await seed(turns, { processed });
  result = await generateDeepTalk({ text: '现在接着聊。' });
  stats = selectedReply(result).contextWindow;
  assert.equal(stats.rounds, 10);
  assert.equal(stats.idleReduced, true);
  assert.equal(stats.pendingOutside, 0);
});

test('预算压力可启动后台整理，失败后滑出的用户原文仍存在，实报输入用于下一轮估算', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(stamp) });
  const turns = makeTurns(32, 480);
  turns[0].text = '湖边黑天鹅是早期原话。' + turns[0].text;
  await seed(turns, { settings: { autoMemory: true, memoryConnectionId: 'organizer', inputTokenBudget: 14_000 } });
  let failOrganizer;
  let task;
  let releaseOrganizer;
  const started = new Promise(resolve => { releaseOrganizer = resolve; });
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    if (JSON.parse(init.body).model === 'test-organizer') {
      return new Promise(resolve => { failOrganizer = () => resolve(answer('坏格式')); releaseOrganizer(); });
    }
    return answer('正常完成本轮聊天。', 11_000);
  });
  const first = await generateDeepTalk({ text: '我们就继续说。', onWindowPressure: id => {
    assert.ok(turns.some(row => row.id === id));
    task = organizeDeepTalk({ automatic: true, beforeTurnId: id });
  } });
  assert.equal(selectedReply(first).status, 'done');
  assert.ok(selectedReply(first).contextWindow.pendingOutside > 0);
  await started;
  failOrganizer();
  await assert.rejects(task, /没有返回可读取/);
  assert.deepEqual((await deepTalkMemory()).processed, []);
  assert.equal((await searchDeepTalkMessages('湖边黑天鹅')).user[0].text, turns[0].text);
  const next = await generateDeepTalk({ text: '下一句继续。' });
  const info = selectedReply(next).contextWindow;
  assert.equal(info.samples, 1);
  assert.notEqual(info.baseInputTokens, info.estimatedInputTokens);
  const recalled = await generateDeepTalk({ text: '你还记得我之前说的湖边黑天鹅吗？' });
  assert.equal(selectedReply(recalled).historyRecall.status, 'hit');
  assert.ok(selectedReply(recalled).refs.some(ref => ref.key === 'chat-history/' + turns[0].id));
  await seed(turns, { conn: { ...connection, contextLimitTokens: 2000 } });
  await assert.rejects(generateDeepTalk({ text: '变'.repeat(3000) }), /上下文硬上限/);
});

test('本轮资料显示窗口起点、待整理数、实报值和红色超预算提示', async t => {
  const turns = makeTurns(16, 1300);
  await seed(turns);
  t.mock.timers.enable({ apis: ['Date'], now: new Date(stamp) });
  t.mock.method(globalThis, 'fetch', async () => answer('正常回复。', 25_000));
  await generateDeepTalk({ text: '说下一句。' });
  const dom = new JSDOM('<main id="root"></main><div id="toast"></div>', {
    url: 'https://moyu.example.test/#/chat', pretendToBeVisual: true,
  });
  const { window } = dom;
  for (const [key, value] of Object.entries({ window, document: window.document, Node: window.Node, Event: window.Event,
    getComputedStyle: window.getComputedStyle.bind(window) })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => original ? Object.defineProperty(globalThis, key, original) : delete globalThis[key]);
  }
  t.after(() => window.close());
  const { render } = await import('../js/views/deeptalk.js');
  const unmount = await render(document.getElementById('root'));
  t.after(unmount);
  [...document.querySelectorAll('button')].find(button => button.textContent === '本轮资料').click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.doesNotMatch(document.querySelector('[role="dialog"] .sb').textContent, /false/);
  assert.match(document.body.textContent, /带入 10 轮完整问答 · 窗口外 6 轮待整理/);
  assert.match(document.body.textContent, /窗口起点 · 2026/);
  assert.match(document.body.textContent, /接口回报输入 25,000 Token/);
  assert.ok([...document.querySelectorAll('.deeptalk-reply-status')].some(node => node.textContent.includes('超过目标预算')));
});
