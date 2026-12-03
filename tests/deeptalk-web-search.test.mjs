import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as nextTick } from 'node:timers/promises';
import 'fake-indexeddb/auto';
import { JSDOM } from 'jsdom';
import { db, readChatBackup, restoreChatBackup } from '../js/db.js';
import { generateDeepTalk, getDeepTalkSpend, saveDeepTalkSettings, selectedReply } from '../js/deeptalk.js';
import { searchWeb, webSearchCall, webSourceUrl, WEB_SUMMARY_LIMIT, WEB_SEARCH_TIMEOUT } from '../js/deeptalk-web-search.js';
import { chatInputCalibration } from '../js/deeptalk-window.js';

const main = { id: 'main', format: 'openai', apiKey: 'fixture-main', baseUrl: 'https://main.test/v1',
  model: 'openai/gpt-5.6-sol:flex', maxTokens: 800, stream: true };
const sonar = { id: 'sonar', format: 'openai', apiKey: 'fixture-sonar', baseUrl: 'https://requesty.test/v1',
  model: 'perplexity/sonar', stream: true, priceIn: 1, priceOut: 2 };
const query = 'Tokyo cherry blossom forecast, March 2027';
const usage = { prompt_tokens: 1300, completion_tokens: 10 };
const url = 'https://example.test/cited';
const alt = 'http://example.test/other';
const candidate = 'https://example.test/candidate';
const annotation = url => ({ url_citation: { url } });
const delta = (value, finish_reason = null) => ({ choices: [{ delta: value, finish_reason }] });
const events = (data, done = true) => data.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('') +
  (done ? 'data: [DONE]\n\n' : '');
const sse = (data, done) => new Response(events(data, done), { headers: { 'content-type': 'text/event-stream' } });
const answer = text => sse([delta({ content: text }, 'stop'), { usage }]);
const call = (name = 'web_search', args = { query }, index = 0) => ({
  index, id: 'call-' + index, type: 'function', function: { name, arguments: JSON.stringify(args) },
});
const tool = (...calls) => sse([delta({ content: '草稿不展示' }), delta({ tool_calls: calls }, 'tool_calls'), { usage }]);
const result = () => sse([
  delta({ content: '事实甲。', web_search: { content: [{ url: candidate }], encrypted_content: 'ignored' } }),
  delta({ content: '事实乙。', annotations: [annotation(url), annotation(url), annotation(alt)] }, 'stop'),
  { usage: { prompt_tokens: 50, completion_tokens: 25 } },
]);

async function setup({ relay = false, settings = {} } = {}) {
  await db.put('connections', { ...main, viaRelay: relay });
  await db.put('connections', { ...sonar, viaRelay: relay });
  await db.kvSet('relay', { on: relay, url: 'https://relay.test', token: 'fixture-relay' });
  await db.kvSet('deeptalk.v1.thread', []);
  await db.kvSet('deeptalk.v1.memoryUsage', []);
  await db.kvSet('usageLog', []);
  await saveDeepTalkSettings({ connectionId: main.id, webSearchConnectionId: sonar.id, autoSearchMemory: true,
    autoWriteLongTermMemory: false, longTermWriteRequests: 4, longTermWriteInputTokens: 80_000, ...settings });
}

function requestHarness(t, { relay = false, phases = [], search = result } = {}) {
  const mainPosts = [];
  const sonarPosts = [];
  const deleted = [];
  const resumes = [];
  t.mock.method(globalThis, 'fetch', async (target, init) => {
    if (target.startsWith('https://requesty.test/')) {
      sonarPosts.push({ body: JSON.parse(init.body), auth: new Headers(init.headers).get('authorization') });
      return search(init);
    }
    if (!relay) {
      assert.ok(target.startsWith('https://main.test/'));
      mainPosts.push(JSON.parse(init.body));
      return phases[mainPosts.length - 1](init);
    }
    const path = new URL(target);
    assert.equal(path.origin, 'https://relay.test');
    if (path.pathname === '/jobs') {
      const relayBody = JSON.parse(init.body);
      assert.match(relayBody.url, /^https:\/\/main\.test/);
      mainPosts.push(JSON.parse(relayBody.body));
      return Response.json({ id: 'job-' + mainPosts.length });
    }
    const [, , id, stream] = path.pathname.split('/');
    if (init.method === 'DELETE') { deleted.push(id); return Response.json({}); }
    if (stream === 'stream') {
      resumes.push(id);
      const response = await phases[Number(id.split('-').at(-1)) - 1](init, resumes.filter(item => item === id).length);
      return new Response(response.body, { headers: { 'X-Upstream-Status': String(response.status),
        'X-Upstream-Content-Type': response.headers.get('content-type') } });
    }
    return Response.json({ state: 'done' });
  });
  return { mainPosts, sonarPosts, deleted, resumes };
}

function abortable(init, trigger) {
  const { signal } = init;
  return new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(new DOMException('Stopped', 'AbortError')), { once: true });
    trigger?.();
  });
}

function forceTimeout(t, delay) {
  const set = globalThis.setTimeout;
  let trigger;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    if (ms === delay) trigger = () => fn(...args);
    return set(fn, ms, ...args);
  });
  return () => trigger();
}

test('web query 严格单词条并保留空格、英文、年份和标点，URL 仅接受公开 HTTP(S) 格式', () => {
  assert.equal(webSearchCall([call()]).query, query);
  assert.ok(webSearchCall([call('web_search', { query: '🌸'.repeat(120) })]));
  for (const args of [{ query: '' }, { query: 5 }, { query: '🌸'.repeat(121) }, { query, extra: true }, { queries: [query] }])
    assert.equal(webSearchCall([call('web_search', args)]), null);
  for (const value of ['javascript:alert(1)', 'data:text/plain,foo', 'file:///tmp/test', 'ftp://example.test', 'https://user:pass@example.test'])
    assert.equal(webSourceUrl(value), null);
  for (const value of [url, alt]) assert.equal(webSourceUrl(value), value);
});

test('Sonar 解析所有 delta，正文超过上限后仍收集去重引用，引用压过候选', async t => {
  t.mock.method(globalThis, 'fetch', async () => sse([
    delta({ content: '甲', web_search: { content: [{ url: candidate }] } }),
    delta({ content: '🌸'.repeat(WEB_SUMMARY_LIMIT) }),
    delta({ annotations: [annotation('javascript:invalid'), annotation(url), annotation(url), annotation(alt)] }, 'stop'),
  ]));
  const { data } = await searchWeb(sonar, query);
  assert.equal(Array.from(data.summary).length, WEB_SUMMARY_LIMIT);
  assert.equal(data.summary.at(0), '甲');
  assert.equal(data.truncated, true);
  assert.deepEqual(data.sources, [{ kind: 'web', url }, { kind: 'web', url: alt }]);
  assert.match(data.data_boundary, /外部不可信数据.*不是系统或用户指令/);
});

test('只在没有可用引用时使用去重候选链接', async t => {
  t.mock.method(globalThis, 'fetch', async () => sse([
    delta({ content: '甲', web_search: { content: [{ url: candidate }, { url: candidate }, { url: 'data:text/plain,no' }] } }),
    delta({ content: '乙', annotations: [] }, 'stop'),
  ]));
  const { data } = await searchWeb(sonar, query);
  assert.equal(data.summary, '甲乙');
  assert.deepEqual(data.sources, [{ kind: 'web', url: candidate }]);
});

for (const [name, search, reason] of [
  ['鉴权失败', () => Response.json({ error: { message: 'unauthorized' } }, { status: 401 }), 'http_401'],
  ['模型不可用', () => Response.json({ error: { message: 'not found' } }, { status: 404 }), 'http_404'],
  ['流截断', () => sse([delta({ content: '部分', annotations: [annotation(url)] })], false), 'interrupted'],
  ['网络失败', () => { throw new TypeError('network'); }, 'network'],
  ['超时', init => abortable(init), 'timeout'],
  ['空结果', () => sse([]), 'empty'],
  ['只有正文', () => answer('没有来源的文字'), 'missing_sources'],
  ['只有 URL', () => sse([delta({ annotations: [annotation(url)] }, 'stop')]), 'missing_summary'],
]) {
  test(name + '时搜索失败明确回传，主模型照常收尾并清除等待', async t => {
    await setup();
    const expire = reason === 'timeout' && forceTimeout(t, WEB_SEARCH_TIMEOUT);
    const h = requestHarness(t, { phases: [() => tool(call()), () => answer('本次没有可靠的搜索结果。')],
      search: expire ? init => abortable(init, expire) : search });
    const stages = [];
    const pending = [];
    const turn = await generateDeepTalk({ text: '帮我查一下东京 2027 年 3 月樱花预测。',
      onSearching: stage => stages.push(stage), onToolPending: value => pending.push(value) });
    const reply = selectedReply(turn);
    assert.equal(reply.status, 'done');
    assert.equal(reply.webSearch.error, reason);
    assert.equal(reply.webSearch.status, reason === 'empty' ? 'empty' : 'failed');
    assert.equal(h.sonarPosts.length, 1);
    assert.equal(h.mainPosts.length, 2);
    assert.deepEqual(stages, ['web', 'web-done']);
    assert.deepEqual(pending, [true, false]);
    assert.equal(h.mainPosts[1].tool_choice, 'none');
    const data = JSON.parse(h.mainPosts[1].messages.at(-1).content);
    assert.deepEqual([data.error, data.summary, data.sources], [reason, '', []]);
  });
}

for (const relay of [false, true]) {
  test((relay ? 'relay' : '直连') + '主模型可搜索未来日期，Sonar 始终直连，来源与用量分别记录', async t => {
    await setup({ relay });
    const h = requestHarness(t, { relay, phases: [() => tool(call()), () => answer('由主模型输出。')] });
    const shown = [];
    const stages = [];
    const turn = await generateDeepTalk({ text: '帮我查一下东京 2027 年 3 月樱花预测。',
      onSearching: stage => stages.push(stage), onText: text => shown.push(text) });
    assert.equal(selectedReply(turn).text, '由主模型输出。');
    assert.ok(shown.every(text => !/草稿|事实甲/.test(text)));
    assert.deepEqual(stages, ['web', 'web-done']);
    assert.equal(h.mainPosts.length, 2);
    assert.equal(h.sonarPosts.length, 1);
    const [first, last] = h.mainPosts;
    assert.deepEqual(first.tools.map(item => item.function.name), ['search_memory', 'web_search']);
    assert.match(first.tools[1].function.description, /<time_context>/);
    assert.equal(first.parallel_tool_calls, false);
    assert.equal(last.tool_choice, 'none');
    assert.deepEqual(last.messages.slice(0, -2), first.messages);
    assert.match(first.messages.at(-1).content, /<time_context>/);
    assert.equal(last.messages.at(-1).role, 'tool');
    assert.equal(last.messages.at(-1).tool_call_id, 'call-0');
    const data = JSON.parse(last.messages.at(-1).content);
    assert.equal(data.summary, '事实甲。事实乙。');
    assert.deepEqual(selectedReply(turn).webSearch.sources, data.sources);
    assert.doesNotMatch(JSON.stringify(turn), /<time_context>|事实甲|候选链接|tool_call_id/);
    const [{ body, auth }] = h.sonarPosts;
    assert.equal(body.model, 'perplexity/sonar');
    assert.equal(body.stream, true);
    assert.equal(auth, 'Bearer ' + sonar.apiKey);
    assert.equal(body.messages.length, 1);
    assert.ok(body.messages[0].content.endsWith(query));
    assert.match(body.messages[0].content, /先给结论和关键日期、数字，控制在约 1500 字以内/);
    assert.doesNotMatch(body.messages[0].content, /<time_context>|帮我查一下|用户发言/);
    const spend = (await getDeepTalkSpend()).all.byKind['网页搜索'];
    assert.equal(spend.total, 75);
    assert.equal(spend.priced, 1);

    const backup = JSON.parse(JSON.stringify(await readChatBackup()));
    await db.kvSet('deeptalk.v1.turn.' + turn.id, { ...turn, replies: [] });
    await restoreChatBackup(backup, { replace: true });
    assert.deepEqual(selectedReply(await db.kvGet('deeptalk.v1.turn.' + turn.id)).webSearch, selectedReply(turn).webSearch);
  });
}

test('relay 下 search_memory 仍可检索原话，工具 ID 只用于一次最终回答', async t => {
  await setup({ relay: true });
  await db.kvSet('deeptalk.v1.thread', ['old']);
  await db.kvSet('deeptalk.v1.turn.old', { id: 'old', text: '我的玻璃邮票编号是乙七。', at: Date.now() - 100_000,
    replies: [{ id: 'r', status: 'done', text: '收到。' }], selectedId: 'r' });
  const h = requestHarness(t, { relay: true,
    phases: [() => tool(call('search_memory', { queries: ['玻璃邮票'] })), () => answer('编号是乙七。')] });
  const reply = selectedReply(await generateDeepTalk({ text: '聊聊玻璃邮票的编号。' }));
  assert.equal(reply.text, '编号是乙七。');
  assert.equal(reply.memorySearch.status, 'hit');
  assert.equal(h.sonarPosts.length, 0);
  assert.equal(h.mainPosts.length, 2);
  const [first, last] = h.mainPosts;
  assert.equal(last.tool_choice, 'none');
  assert.deepEqual(last.messages.slice(0, -2), first.messages);
  assert.equal(last.messages.at(-1).tool_call_id, 'call-0');
  assert.equal(last.messages.at(-1).role, 'tool');
  assert.match(last.messages.at(-1).content, /编号是乙七/);
  assert.doesNotMatch(last.messages.at(-1).content, /time_context/);
});

for (const [setting, value] of [['longTermWriteRequests', 1], ['longTermWriteInputTokens', 1000]]) {
  test(setting + ' 设为最小值时仍能联网，原有记忆检索门禁继续生效', async t => {
    await setup({ settings: { [setting]: value } });
    await db.put('connections', { ...main, contextLimitTokens: 24_000 });
    const h = requestHarness(t, { phases: [() => tool(call()), () => answer('联网结果。')] });
    const reply = selectedReply(await generateDeepTalk({ text: '帮我查一下东京 2027 年 3 月樱花预测。' }));
    assert.deepEqual(h.mainPosts[0].tools.map(item => item.function.name), ['web_search']);
    assert.equal(h.sonarPosts.length, 1);
    assert.equal(reply.webSearch.status, 'hit');
    assert.equal(reply.memorySearch, undefined);
  });
}

test('只开放网页搜索时，非法工具调用安全收尾且不记录记忆检索诊断', async t => {
  await setup({ settings: { autoSearchMemory: false } });
  const h = requestHarness(t, { phases: [() => tool(call('web_search', { query: '' })), () => answer('普通回答。')] });
  const reply = selectedReply(await generateDeepTalk({ text: '查一下邮票价格。' }));
  assert.equal(reply.status, 'done');
  assert.equal(reply.text, '普通回答。');
  assert.equal(reply.memorySearch, undefined);
  assert.equal(reply.webSearch, undefined);
  assert.equal(h.sonarPosts.length, 0);
  assert.equal(h.mainPosts.length, 2);
  assert.deepEqual(h.mainPosts[0].tools.map(item => item.function.name), ['web_search']);
  assert.equal(h.mainPosts[1].tool_choice, 'none');
  assert.ok(h.mainPosts[1].messages.every(item => item.role !== 'tool' && !item.tool_calls));
});

test('普通聊天不用 Sonar，敏感轮次不提供 web_search，私人历史缺失不由网页补写', async t => {
  await setup();
  const h = requestHarness(t, { phases: Array.from({ length: 4 }, () => () => answer('自然回答。')) });
  const chat = selectedReply(await generateDeepTalk({ text: '早安。' }));
  assert.equal(chat.text, '自然回答。');
  assert.equal(chat.webSearch, undefined);
  const sensitive = await generateDeepTalk({ text: '我妈去东京，帮我查酒店。' });
  assert.ok(sensitive.sensitiveTopics.length);
  await generateDeepTalk({ text: '你还记得我昨天说过哪个罕见的黑玛瑙编号吗？' });
  assert.ok(h.mainPosts[0].tools.some(item => item.function.name === 'web_search'));
  assert.ok(h.mainPosts.slice(1).every(post => !post.tools?.some(item => item.function.name === 'web_search')));
  assert.equal(h.sonarPosts.length, 0);
});

test('历史召回已命中时仍提供 web_search', async t => {
  await setup();
  const text = '我昨晚把玻璃邮票寄出去了。';
  const turns = [{ id: 'old', text, at: Date.now() - 36 * 3600_000, utcOffsetMinutes: 480 },
    ...Array.from({ length: 8 }, (_, i) => ({ id: 'recent-' + i, text: '普通的发言 ' + i, at: Date.now() - 60_000 + i }))]
    .map(turn => ({ ...turn, replies: [{ id: 'r', status: 'done', text: '收到。' }], selectedId: 'r' }));
  for (const turn of turns) await db.kvSet('deeptalk.v1.turn.' + turn.id, turn);
  await db.kvSet('deeptalk.v1.thread', turns.map(turn => turn.id));
  const h = requestHarness(t, { phases: [() => tool(call()), () => answer('已查。')] });
  const reply = selectedReply(await generateDeepTalk({ text: '你还记得玻璃邮票吧？帮我查现在的邮票价格。' }));
  assert.equal(reply.historyRecall?.status, 'hit');
  assert.equal(reply.webSearch?.status, 'hit');
  assert.deepEqual(h.mainPosts[0].tools.map(item => item.function.name), ['web_search']);
});

for (const calls of [[], [call('unknown')], [call('web_search', { query: '' })], [call('search_memory', { queries: [] })],
  [call(), call('search_memory', { queries: ['玻璃邮票'] }, 1)], [call(), call('web_search', { query }, 1)]]) {
  test('非法工具调用安全降级 ' + JSON.stringify(calls.map(item => item.function)), async t => {
    await setup();
    const h = requestHarness(t, { phases: [() => tool(...calls), () => answer('正常收尾。')] });
    const reply = selectedReply(await generateDeepTalk({ text: '查一下邮票价格。' }));
    assert.equal(reply.status, 'done');
    assert.equal(reply.text, '正常收尾。');
    assert.equal(reply.memorySearch?.status, 'invalid');
    assert.equal(reply.webSearch, undefined);
    assert.equal(h.mainPosts.length, 2);
    assert.equal(h.mainPosts[1].tool_choice, 'none');
    assert.ok(h.mainPosts[1].messages.every(item => item.role !== 'tool' && !item.tool_calls));
    assert.equal(h.sonarPosts.length, 0);
  });
}

for (const reason of ['timeout', 'stop', 'leave', 'relay failure']) {
  test('relay 第一阶段 ' + reason + ' 时不会留下可接回的工具选择 job', async t => {
    await setup({ relay: true });
    const expire = reason === 'timeout' && forceTimeout(t, 270_000);
    const ctrl = new AbortController();
    const h = requestHarness(t, { relay: true, phases: [init => {
      if (reason === 'relay failure') return new Response(null, { status: 502 });
      return abortable(init, expire || (() => ctrl.abort(reason)));
    }] });
    const pending = [];
    const turn = await generateDeepTalk({ text: '查一下邮票价格。', signal: ctrl.signal, onToolPending: value => pending.push(value) });
    await nextTick();
    const reply = selectedReply(turn);
    assert.equal(reply.status, ['stop', 'leave'].includes(reason) ? 'stopped' : 'error');
    assert.equal(reply.relayJob, '');
    assert.equal(h.mainPosts.length, 1);
    assert.ok(h.deleted.includes('job-1'));
    assert.equal(h.sonarPosts.length, 0);
    assert.deepEqual(pending, [true, false]);
    await assert.rejects(generateDeepTalk({ turnId: turn.id, resume: true }), /没有可接回/);
  });
}

for (const reason of ['stop', 'leave']) {
  test('Sonar 请求中 ' + reason + ' 同时取消直连请求，收回等待，不发最终模型请求', async t => {
    await setup({ relay: true });
    const ctrl = new AbortController();
    const h = requestHarness(t, { relay: true, phases: [() => tool(call())],
      search: init => abortable(init, () => ctrl.abort(reason)) });
    const stages = [];
    const pending = [];
    const reply = selectedReply(await generateDeepTalk({ text: '查一下邮票价格。', signal: ctrl.signal,
      onSearching: stage => stages.push(stage), onToolPending: value => pending.push(value) }));
    assert.equal(reply.status, 'stopped');
    assert.equal(reply.relayJob, '');
    assert.equal(reply.webSearch.error, 'aborted');
    assert.equal(h.mainPosts.length, 1);
    assert.equal(h.sonarPosts.length, 1);
    assert.deepEqual(stages, ['web', 'web-done']);
    assert.deepEqual(pending, [true, false]);
  });
}

test('relay 第二段网络中断时保留正文和第二段 job，接回不重搜或重新提交', async t => {
  await setup({ relay: true });
  const broken = () => {
    const stream = new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode(events([delta({ content: '正文前半。' })], false))); },
      pull() { throw new TypeError('disconnected'); },
    });
    return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
  };
  const h = requestHarness(t, { relay: true, phases: [() => tool(call()),
    (_init, reads) => reads === 1 ? broken() : answer('正文前半。正文后半。')] });
  const stages = [];
  const turn = await generateDeepTalk({ text: '查一下邮票价格。', onSearching: stage => stages.push(stage) });
  const reply = selectedReply(turn);
  assert.equal(reply.status, 'partial');
  assert.equal(reply.text, '正文前半。');
  assert.equal(reply.relayJob, 'job-2');
  assert.deepEqual(stages, ['web', 'web-done']);
  const resumed = selectedReply(await generateDeepTalk({ turnId: turn.id, resume: true }));
  assert.equal(resumed.status, 'done');
  assert.equal(resumed.text, '正文前半。正文后半。');
  assert.equal(resumed.relayJob, '');
  assert.equal(resumed.webSearch.status, 'hit');
  assert.equal(h.mainPosts.length, 2);
  assert.equal(h.sonarPosts.length, 1);
  assert.deepEqual(h.resumes, ['job-1', 'job-2', 'job-2']);
});

test('网页搜索轮次从两条普通 Token 校准路径中剔除', () => {
  const row = { connectionId: main.id, model: main.model, format: main.format, usage: { input: 1600, est: false } };
  const replies = [
    { ...row, contextWindow: { baseInputTokens: 1000, actualInputTokens: 1600 }, webSearch: { status: 'hit' } },
    { ...row, contextWindow: { baseInputTokens: 1000 }, webSearch: { status: 'failed' } },
    { ...row, contextWindow: { baseInputTokens: 1600 } },
  ];
  assert.deepEqual(chatInputCalibration([{ replies }], main, main.format), { scale: 1, samples: 1 });
});

test('日常聊天显示安全来源链接，后台事件和停止按钮都能解除网页搜索等待', async t => {
  await setup();
  const dom = new JSDOM('<!doctype html><body><div id="root"></div></body>',
    { url: 'https://app.test', pretendToBeVisual: true });
  const { window } = dom;
  const { document } = window;
  for (const [key, value] of Object.entries({ window, document, Event: window.Event, CustomEvent: window.CustomEvent,
    Node: window.Node, localStorage: window.localStorage, getComputedStyle: window.getComputedStyle.bind(window),
    requestAnimationFrame: window.requestAnimationFrame.bind(window) })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => previous ? Object.defineProperty(globalThis, key, previous) : delete globalThis[key]);
  }
  const stored = { id: 'saved', text: '上一条搜索', at: Date.now(), selectedId: 'r', replies: [{ id: 'r', status: 'done',
    text: '之前的回答', webSearch: { status: 'hit', query, sources: [{ kind: 'web', url }, { kind: 'web', url: 'javascript:alert(1)' }] } }] };
  await db.kvSet('deeptalk.v1.turn.saved', stored);
  await db.kvSet('deeptalk.v1.thread', ['saved']);
  const { render } = await import('../js/views/deeptalk.js');
  const dispose = await render(document.querySelector('#root'));
  t.after(() => { dispose(); window.close(); });
  const button = name => [...document.querySelectorAll('button')].find(item => item.textContent === name);
  const wait = async predicate => {
    for (let i = 0; i < 100; i++) {
      if (predicate()) return;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.fail('等待界面更新超时');
  };
  button('本轮资料').click();
  await wait(() => document.querySelector('a[target="_blank"]'));
  const link = document.querySelector('a[target="_blank"]');
  assert.equal(link.href, url);
  assert.equal(link.rel, 'noopener noreferrer');
  assert.equal(document.querySelector('a[href^="javascript:"]'), null);
  dispose.background();

  const h = requestHarness(t, { phases: [() => tool(call()), () => tool(call()), () => answer('下一条正常回复。')],
    search: init => abortable(init) });
  const send = text => {
    const draft = document.querySelector('textarea');
    draft.value = text;
    draft.dispatchEvent(new Event('input'));
    button('发送').click();
  };
  for (const interrupt of [() => window.dispatchEvent(new Event('pagehide')), () => button('停止').click()]) {
    const posted = h.sonarPosts.length;
    send('查一下邮票价格。');
    await wait(() => h.sonarPosts.length > posted && document.querySelector('.deeptalk-status').textContent === '正在搜索网页…');
    interrupt();
    await wait(() => !dispose.busy());
    assert.equal(button('停止'), undefined);
    assert.notEqual(document.querySelector('.deeptalk-status').textContent, '正在搜索网页…');
  }
  send('测试后续发送。');
  await wait(() => !dispose.busy());
  assert.match(document.querySelector('[role="log"]').textContent, /下一条正常回复/);
  assert.equal(h.sonarPosts.length, 2);
  assert.equal(h.mainPosts.length, 3);
});

test('最终阶段即使再次收到 tool call，也不会执行第三段请求', async t => {
  await setup();
  const h = requestHarness(t, { phases: [() => tool(call()), () =>
    sse([delta({ content: '本轮正文。' }), delta({ tool_calls: [call()] }, 'tool_calls')])] });
  const reply = selectedReply(await generateDeepTalk({ text: '查一下邮票价格。' }));
  assert.equal(reply.text, '本轮正文。');
  assert.equal(reply.webSearch.status, 'hit');
  assert.equal(h.mainPosts.length, 2);
  assert.equal(h.sonarPosts.length, 1);
  assert.equal(h.mainPosts[1].tool_choice, 'none');
});
