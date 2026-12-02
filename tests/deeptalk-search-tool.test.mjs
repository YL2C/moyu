import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IDBFactory } from 'fake-indexeddb';
import { db } from '../js/db.js';
import { LONG_TERM_KEY, MEMORY_TOMBSTONES_KEY, PENDING_MEMORY_KEY } from '../js/long-term-memory-data.js';
import { generateDeepTalk, getDeepTalkSpend, readDeepTalkThread, saveDeepTalkSettings, selectedReply } from '../js/deeptalk.js';

globalThis.indexedDB = new IDBFactory();
const conn = { id: 'flex-tool-test', model: 'openai/gpt-5.6-sol:flex', format: 'openai', stream: true,
  apiKey: 'fixture-only', baseUrl: 'https://example.test/v1', maxTokens: 800, priceIn: 1, priceOut: 1, mt8000: true };
const messages = [{ text: '我的玻璃邮票编号是乙七。', answer: '原来编号是乙七。' },
  { text: '玻璃邮票隐藏秘密：排除证据。', excludeContext: true },
  { text: '玻璃邮票隐藏秘密：敏感证据。', sensitiveTopics: ['past_relationship'] },
  { text: '玻璃邮票隐藏秘密：手选证据。', manualOnly: true },
  ...Array.from({ length: 32 }, (_, i) => ({ text: '普通的近期例句 ' + i + '。' }))];
const makeTurn = ({ text, answer, ...flags }, index) => ({ id: 'saved-' + index, text, at: Date.now() - 100_000 + index,
  replies: [{ id: 'stored-reply', text: answer || '普通回复。', status: 'done' }], selectedId: 'stored-reply', ...flags });
const sse = events => new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('') + 'data: [DONE]\n\n',
  { headers: { 'content-type': 'text/event-stream' } });
const delta = (value, finish_reason = null) => ({ choices: [{ delta: value, finish_reason }] });
const reply = (text, input = 1600) => sse([delta({ content: text }, 'stop'), { usage: { prompt_tokens: input, completion_tokens: 10 } }]);
const toolCall = query => sse([delta({ content: '这段临时文字不进入聊天' }),
  delta({ tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: 'search_memory', arguments: '{"queries":[' } }] }),
  delta({ tool_calls: [{ index: 0, function: { arguments: JSON.stringify(query) + ']}' } }] }, 'tool_calls'),
  { usage: { prompt_tokens: 1300, completion_tokens: 20 } }]);

async function setup() {
  await db.put('connections', conn);
  const turns = messages.map(makeTurn);
  const ids = turns.map(turn => turn.id);
  const entries = Object.fromEntries(turns.map(turn => ['deeptalk.v1.turn.' + turn.id, turn]));
  await db.kvUpdate(['deeptalk.v1.thread', 'deeptalk.v1.memory', ...Object.keys(entries)], () => ({
    values: { ...entries, 'deeptalk.v1.thread': ids, 'deeptalk.v1.memory': { entries: [], processed: [], snapshot: [], omitted: [],
      mutedContexts: [], timelineVersion: 1, timeline: [] } },
  }));
  await saveDeepTalkSettings({ connectionId: conn.id, autoSearchMemory: true });
}

test('主模型一次自主查旧聊天，原话临时回传，排除项不外发，两次实报分开计入', async t => {
  await setup();
  const requests = [];
  const published = [];
  const stages = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const request = JSON.parse(init.body);
    requests.push(request);
    if (requests.length === 1) return toolCall('玻璃邮票');
    return reply(requests.length === 2 ? '找到了，编号是乙七。' : '嗯。');
  });
  const turn = await generateDeepTalk({ text: '聊聊玻璃邮票的编号吧。', onSearching: stage => stages.push(stage), onText: text => published.push(text) });
  assert.equal(requests.length, 2);
  assert.equal(requests[0].tools[0].function.name, 'search_memory');
  assert.match(requests[0].messages.at(-1).content, /<time_context>/);
  assert.doesNotMatch(JSON.stringify(requests[0].messages), /编号是乙七|排除证据|敏感证据|手选证据/);
  assert.equal(requests[1].tool_choice, 'none');
  assert.deepEqual(requests[1].messages.slice(0, -2), requests[0].messages);
  assert.equal(requests[1].messages.at(-1).tool_call_id, 'call-1');
  const data = JSON.parse(requests[1].messages.at(-1).content);
  assert.match(data.excerpts, /编号是乙七/);
  assert.doesNotMatch(data.excerpts, /排除证据|敏感证据|手选证据|临时文字|<time_context>/);
  assert.ok(data.excerpts.length <= 800);
  assert.deepEqual(stages, ['memory-tool']);
  assert.ok(published.length && published.every(text => !text.includes('临时')));
  assert.doesNotMatch(JSON.stringify(turn), /call-1|工具结果|我的玻璃邮票编号是乙七|临时文字/);
  assert.deepEqual(selectedReply(turn).memorySearch, { status: 'hit', count: 1 });
  assert.equal(selectedReply(turn).usage.input, 2900);
  assert.equal(selectedReply(turn).contextWindow.actualInputTokens, 1300);
  assert.equal((await getDeepTalkSpend()).all.total.input, 2900);
  await generateDeepTalk({ text: '嗯。' });
  assert.equal(requests.length, 3);
  assert.equal(requests[2].tools, undefined);
  assert.ok(requests[2].messages.every(message => message.role !== 'tool' && !message.tool_calls));
});

test('未命中回传空结果，用户拒绝联想或关闭开关时没有自主调用', async t => {
  await setup();
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const request = JSON.parse(init.body);
    requests.push(request);
    return requests.length === 1 ? toolCall('不存在的金鲸码') : reply('没有找到。');
  });
  const turn = await generateDeepTalk({ text: '把金鲸码这个点接下去。' });
  assert.deepEqual(selectedReply(turn).memorySearch, { status: 'miss', count: 0 });
  assert.deepEqual(JSON.parse(requests[1].messages.at(-1).content), { status: 'miss', excerpts: '' });
  await generateDeepTalk({ text: '别翻旧账，聊聊玻璃邮票。' });
  await saveDeepTalkSettings({ autoSearchMemory: false });
  await generateDeepTalk({ text: '聊聊玻璃邮票的编号吧。' });
  assert.equal(requests.length, 4);
  assert.ok(requests.slice(2).every(request => !request.tools));
});

test('线路明确拒绝工具才回到普通请求，限流保持单次提交', async t => {
  await setup();
  const requests = [];
  let status = 400;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const request = JSON.parse(init.body);
    requests.push(request);
    return request.tools ? Response.json({ error: { message: 'tools are unsupported' } }, { status }) : reply('正常回复。');
  });
  let turn = await generateDeepTalk({ text: '聊聊玻璃邮票。' });
  assert.equal(selectedReply(turn).status, 'done');
  assert.equal(selectedReply(turn).memorySearch.status, 'unavailable');
  assert.equal(requests.length, 2);
  assert.equal(requests[1].tools, undefined);
  status = 429;
  turn = await generateDeepTalk({ text: '试试别的展馆。' });
  assert.equal(selectedReply(turn).status, 'error');
  assert.equal(requests.length, 3);
  assert.equal((await readDeepTalkThread()).turns.at(-1).text, '试试别的展馆。');
});

test('模型不调用时只发一次，搜索开始后停止不会发送旧聊天', async t => {
  await setup();
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    requests.push(JSON.parse(init.body));
    return requests.length === 1 ? reply('今天天气很好。') : toolCall('玻璃邮票');
  });
  const normal = await generateDeepTalk({ text: '天气真不错。' });
  assert.equal(selectedReply(normal).text, '今天天气很好。');
  assert.equal(selectedReply(normal).memorySearch.status, 'not_used');
  assert.equal(requests.length, 1);

  const controller = new AbortController();
  const stopped = await generateDeepTalk({
    text: '聊聊玻璃邮票的编号吧。', signal: controller.signal,
    onSearching: stage => { if (stage === 'memory-tool') controller.abort('stop'); },
  });
  assert.equal(selectedReply(stopped).status, 'stopped');
  assert.equal(selectedReply(stopped).text, '');
  assert.equal(requests.length, 2);
  assert.ok(requests.every(({ messages }) => messages.every(message => message.role !== 'tool')));
});

test('search_memory 找到超额条目与旧聊天，但不回传失效、隐藏或已排除的长期记忆', async t => {
  await setup();
  const row = (id, content, extra = {}) => ({ id, content, tags: ['玻璃邮票'],
    injection_mode: 'normal', status: 'active', ...extra });
  await db.kvSet(LONG_TERM_KEY, [
    row('long', '很长的存档正文。'.repeat(230) + '玻璃邮票采用乙七编号。'),
    row('old', '玻璃邮票旧编号', { status: 'superseded', auto_superseded: true }),
    row('manual', '玻璃邮票手选条目的正文', { injection_mode: 'manual_only' }),
    row('private', '玻璃邮票敏感条目的正文', { sensitiveTopics: ['past_relationship'] }),
    row('outside', '玻璃邮票排除来源的正文', { source_turn_ids: ['saved-1'] }),
    row('deleted', '玻璃邮票已删除的正文'),
  ]);
  await db.kvSet(PENDING_MEMORY_KEY, [row('pending', '玻璃邮票待审核的正文')]);
  await db.kvSet(MEMORY_TOMBSTONES_KEY, [{ id: 'removed', entry_id: 'deleted' }]);
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    requests.push(JSON.parse(init.body));
    return requests.length === 1 ? toolCall('玻璃邮票') : reply('找到了。');
  });
  const turn = await generateDeepTalk({ text: '聊聊玻璃邮票。' });
  const payload = JSON.parse(requests[1].messages.at(-1).content);
  assert.match(payload.excerpts, /已保存的长期动态记忆/);
  assert.match(payload.excerpts, /玻璃邮票采用乙七编号/);
  assert.match(payload.excerpts, /我的玻璃邮票编号是乙七/);
  assert.doesNotMatch(JSON.stringify(requests), /旧编号|手选条目|敏感条目|排除来源|已删除的正文|待审核/);
  assert.doesNotMatch(JSON.stringify(requests[0]), /很长的存档正文/);
  assert.ok(payload.excerpts.length <= 800);
  assert.deepEqual(selectedReply(turn).memorySearch, { status: 'hit', count: 1, longTermCount: 1 });
});
