import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import 'fake-indexeddb/auto';
import { db } from '../js/db.js';
import { generateDeepTalk, readDeepTalkThread, saveDeepTalkSettings, selectedReply, setTurnExcluded } from '../js/deeptalk.js';
import { LONG_TERM_KEY, PENDING_MEMORY_KEY, MEMORY_TOMBSTONES_KEY, LEGACY_MEMORY_KEY } from '../js/long-term-memory-data.js';
import { changeLongTermMemory, readLongTermMemory } from '../js/long-term-memory.js';
import { eligibleLongTermText } from '../js/long-term-write-rules.js';

const conn = { id: 'write-flex', model: 'openai/gpt-5.6-sol:flex', format: 'openai', stream: true,
  apiKey: 'fixture', baseUrl: 'https://example.test/v1', maxTokens: 800, priceIn: 1, priceOut: 1, mt8000: true };
const userText = '以后我讲工作烦恼的时候，你先听我把话说完。';
const content = '用户希望谈到工作烦恼时先被完整地倾听。';
const sse = (delta, finish, usage = { prompt_tokens: 1900, completion_tokens: 22 }) => new Response(
  [JSON.stringify({ choices: [{ delta, finish_reason: finish }] }), JSON.stringify({ usage }), '[DONE]']
    .map(event => 'data: ' + event + '\n\n').join(''), { headers: { 'content-type': 'text/event-stream' } });
const reply = text => sse({ content: text }, 'stop');
const tool = (...args) => sse({ tool_calls: args.map((parameters, index) => ({ index, id: 'memory-' + index, type: 'function',
  function: { name: 'save_long_term_memory', arguments: JSON.stringify(parameters) } })) }, 'tool_calls');
const propose = (text = content, evidence = userText) => ({ content: text, evidence,
  tags: ['相处方式'], reason: '稳定的互动偏好', suggested_mode: 'normal' });
const decide = (operation, rest = {}) => ({ proposal_id: 'memory-0', operation, ...rest });
const sha256 = text => createHash('sha256').update(text.normalize('NFKC')).digest('hex');
const row = (id, text, patch = {}) => ({ id, content: text, status: 'active', tags: ['相处方式'],
  source_turn_ids: ['old-' + id], injection_mode: 'normal', ...patch });

async function setup({ entries = [], legacy = [], ...settings } = {}) {
  await db.put('connections', conn);
  await db.kvSet('deeptalk.v1.thread', []);
  await db.kvSet(LEGACY_MEMORY_KEY, { entries: legacy, processed: [], snapshot: [], omitted: [], timelineVersion: 1 });
  for (const [key, value] of [[LONG_TERM_KEY, entries], [PENDING_MEMORY_KEY, []], [MEMORY_TOMBSTONES_KEY, []]]) await db.kvSet(key, value);
  await saveDeepTalkSettings({ connectionId: conn.id, autoSearchMemory: false, autoWriteLongTermMemory: true,
    longTermWriteRequests: 4, longTermWriteInputTokens: 80_000, ...settings });
}

async function generate(text = userText) {
  if (!eligibleLongTermText(text)) throw new Error('选择会启动后台判断的测试语句');
  let resolve;
  const settled = new Promise(done => { resolve = done; });
  const response = await generateDeepTalk({ text, onMemoryUpdate: turn => {
    const report = selectedReply(turn).longTermWrite;
    if (report.status !== 'checking') resolve({ turn, report });
  } });
  return { response, settled };
}

test('先保存正文再独立提案和提交，只把最终条目写入库，诊断记录全部请求', async t => {
  await setup({ entries: [row('hidden', '仅手动暗号：靛色木马。', { injection_mode: 'manual_only' })] });
  const requests = [];
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const request = JSON.parse(init.body);
    requests.push(request);
    if (!request.tools) return reply('听你说完，我在。');
    if (!request.messages.some(entry => entry.role === 'tool')) {
      assert.equal(selectedReply((await readDeepTalkThread()).turns.at(-1)).status, 'done');
      await wait;
      return tool(propose());
    }
    return tool(decide('CREATE'));
  });
  const { response, settled } = await generate();
  assert.equal(selectedReply(response).text, '听你说完，我在。');
  assert.equal((await readLongTermMemory()).entries.length, 1);
  release();
  const { turn, report } = await settled;
  assert.equal(report.status, 'saved');
  assert.equal(report.requests, 2);
  assert.equal(report.totalRequests, 3);
  assert.equal(report.totalInput, 5700);
  assert.equal(report.totalOutput, 66);
  assert.equal(requests[1].tools[0].function.name, 'save_long_term_memory');
  assert.deepEqual(requests[2].messages.slice(0, 2), requests[1].messages);
  assert.match(requests[1].messages[1].content, /听你说完，我在/);
  assert.match(JSON.stringify(requests[0]), /<time_context>/);
  assert.doesNotMatch(JSON.stringify(requests.slice(1)), /<time_context>|距离用户上一条消息/);
  assert.doesNotMatch(JSON.stringify(await readLongTermMemory()), /<time_context>|距离用户上一条消息/);
  assert.doesNotMatch(JSON.stringify(requests.slice(1)), /靛色木马/);
  assert.doesNotMatch(JSON.stringify(turn), /tool_call_id|memory-0|稳定的互动偏好/);
  const saved = (await readLongTermMemory()).entries.find(entry => entry.id === report.changed[0].id);
  assert.equal(saved.content, content);
  assert.deepEqual(saved.source_turn_ids, [turn.id]);
  assert.ok(Number.isSafeInteger(saved.sources[0].capturedAt));
  assert.deepEqual(saved.sources, [{ turnId: turn.id, replyId: selectedReply(turn).id, evidence: userText,
    capturedAt: saved.sources[0].capturedAt, userTextHash: sha256(userText), replyTextHash: sha256('听你说完，我在。') }]);
  await generateDeepTalk({ text: '嗯。' });
  assert.ok(!requests.at(-1).messages.at(-1).content.includes(content));
  await generateDeepTalk({ text: '先被完整地倾听？' });
  assert.ok(requests.at(-1).messages.at(-1).content.includes(content));
});

test('连续两次 MERGE 保留各自证据和回复版本，截取新引文并完整保留旧引文', async t => {
  const legacy = { turnId: 'old-origin', quote: '旧引文'.repeat(65) };
  await setup({ entries: [row('origin', '用户整理项目节点。', { legacy })] });
  const evidence = ['以后只在' + '𠮷'.repeat(155) + '的表里记录项目进度。', '以后每周五更新同一份项目进度表。'];
  let index = 0;
  let target = 'origin';
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const request = JSON.parse(init.body);
    if (!request.tools) return reply('已收到约定 ' + index);
    return request.messages.some(entry => entry.role === 'tool')
      ? tool(decide('MERGE', { target_id: target, content: '项目进度记录习惯第 ' + index + ' 版。' }))
      : tool(propose('待核对的项目进度约定 ' + index, evidence[index]));
  });
  const sources = [];
  for (const text of evidence) {
    const { turn, report } = await (await generate(text)).settled;
    assert.equal(report.status, 'saved');
    target = report.changed[0].id;
    const { entries } = await readLongTermMemory();
    const saved = entries.find(item => item.id === target);
    const captured = saved.sources.at(-1);
    assert.deepEqual(saved.sources.slice(0, -1), sources);
    assert.equal(captured.turnId, turn.id);
    assert.equal(captured.replyId, selectedReply(turn).id);
    assert.equal(captured.evidence, Array.from(text).slice(0, 150).join(''));
    assert.ok(turn.text.includes(captured.evidence));
    assert.deepEqual(saved.legacy, legacy);
    sources.push(captured);
    if (index === 0) await db.kvSet(LONG_TERM_KEY, entries.map(item => item.id === target
      ? { ...item, sources: [...item.sources, { ...captured, capturedAt: captured.capturedAt + 1 }] } : item));
    index++;
  }
  assert.equal(sources.length, 2);
  assert.notEqual(sources[0].replyId, sources[1].replyId);
});

test('核验使用未经规范化的逐字证据，写入前捕获回复被改动时放弃提交', async t => {
  await setup();
  const text = '我以后都使用Ａ表追踪固定进度。';
  let validEvidence = false;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const request = JSON.parse(init.body);
    if (!request.tools) return reply('我知道了。');
    if (!request.messages.some(entry => entry.role === 'tool')) {
      return tool(propose('用户固定使用指定进度表。', validEvidence ? text : text.normalize('NFKC')));
    }
    const turn = (await readDeepTalkThread()).turns.at(-1);
    await db.kvSet('deeptalk.v1.turn.' + turn.id, { ...turn, replies: [{ ...selectedReply(turn), text: '已改动。' }] });
    return tool(decide('CREATE'));
  });
  assert.equal((await (await generate(text)).settled).report.status, 'no_change');
  validEvidence = true;
  assert.equal((await (await generate(text)).settled).report.status, 'skipped');
  assert.deepEqual((await readLongTermMemory()).entries, []);
});

test('合并和更正提交替代链，手改或锁定只进待确认', async t => {
  await setup({ entries: [row('merge', '用户希望先获得情绪上的倾听。'),
    row('locked', '用户偏好每周五同步项目。', { user_locked: true }),
    row('replace', '用户希望周四发送清单。')] });
  let status;
  let command;
  let replacement;
  const run = async (operation, target, fact) => {
    status = operation; command = target; replacement = fact;
    return (await generate()).settled;
  };
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const request = JSON.parse(init.body);
    if (!request.tools) return reply('我记得。');
    return request.messages.some(entry => entry.role === 'tool')
      ? tool(decide(status, { target_id: command, ...(replacement && { content: replacement }) })) : tool(propose('用户希望在工作中先得到倾听。'));
  });
  const merged = await run('MERGE', 'merge', content);
  const replaced = await run('SUPERSEDE', 'replace', '用户希望工作烦恼先得到倾听，清单改到周五发送。');
  const pending = await run('SUPERSEDE', 'locked', '用户偏好每周二同步项目。');
  const state = await readLongTermMemory();
  assert.deepEqual(state.entries.filter(item => item.status === 'superseded').map(item => [item.id, item.superseded_reason, item.replaced_by_id]),
    [['merge', 'merged', merged.report.changed[0].id], ['replace', 'outdated', replaced.report.changed[0].id]]);
  assert.deepEqual(state.entries.find(item => item.id === merged.report.changed[0].id).source_turn_ids, ['old-merge', merged.turn.id]);
  assert.equal(state.entries.find(item => item.id === 'locked').status, 'active');
  assert.equal(pending.report.changed.length, 0);
  assert.equal(state.pending[0].target_id, 'locked');
});

test('敏感轮次即使提案常驻也只以仅手动保存', async t => {
  await setup();
  const text = '以后我提起我和前任的事时，请先听我说完再给建议。';
  const materials = 'deeptalk.v1.materials';
  await db.kvSet(materials, {});
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const request = JSON.parse(init.body);
    if (!request.tools) return reply('收到。');
    return request.messages.some(entry => entry.role === 'tool') ? tool(decide('CREATE'))
      : tool({ ...propose('用户谈起前任时希望先被倾听，再听建议。', text), suggested_mode: 'always' });
  });
  const { turn, report } = await (await generate(text)).settled;
  assert.ok(turn.sensitiveTopics?.length);
  const saved = (await readLongTermMemory()).entries.find(item => item.id === report.changed[0].id);
  assert.equal(saved.injection_mode, 'manual_only');
});

test('删除后的近似提案不复活；请求失败和预算用尽都不影响正文，不重试', async t => {
  await setup({ entries: [row('forgotten', content)] });
  await changeLongTermMemory('forgotten', 'delete');
  let mode = 'similar';
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    requests++;
    const request = JSON.parse(init.body);
    if (!request.tools) return reply('正文照常结束。');
    if (mode === 'failed') return Response.json({ error: { message: 'busy' } }, { status: 503 });
    return tool(propose(mode === 'similar' ? '用户希望谈到工作烦恼时先被完整地倾听一下。' : '用户偏好先听完一段话。'));
  });
  assert.equal((await (await generate()).settled).report.status, 'no_change');
  assert.equal(requests, 2);
  mode = 'failed';
  const failed = await (await generate()).settled;
  assert.equal(selectedReply(failed.turn).text, '正文照常结束。');
  assert.equal(failed.report.status, 'failed');
  assert.equal(failed.report.requests, 1);
  await saveDeepTalkSettings({ longTermWriteRequests: 2 });
  mode = 'budget';
  const budget = await (await generate()).settled;
  assert.equal(budget.report.status, 'budget');
  assert.equal(budget.report.totalRequests, 2);
  assert.deepEqual((await readLongTermMemory()).entries, []);
});

test('琐碎、负面自评或关闭开关时不请求写入，发送中排除轮次不落库', async t => {
  await setup();
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const request = JSON.parse(init.body);
    requests.push(request);
    if (!request.tools) return reply('正文。');
    if (request.messages.some(entry => entry.role === 'tool')) {
      await setTurnExcluded((await readDeepTalkThread()).turns.at(-1).id, true);
      return tool(decide('CREATE'));
    }
    return tool(propose());
  });
  for (const text of ['今天午饭吃了牛肉面', '好累啊抱抱', '😭😭😭', '我以后一直都是个废物', '别记住这条，以后我都用暗号。']) {
    assert.equal(eligibleLongTermText(text), false, text);
    await generateDeepTalk({ text });
  }
  await saveDeepTalkSettings({ autoWriteLongTermMemory: false });
  await generateDeepTalk({ text: userText });
  assert.ok(requests.every(request => !request.tools));
  await saveDeepTalkSettings({ autoWriteLongTermMemory: true });
  const { report } = await (await generate()).settled;
  assert.equal(report.status, 'skipped');
  assert.deepEqual((await readLongTermMemory()).entries, []);
});

test('并行裁决最多两次变更，后续阶段参数不合法时整批不提交', async t => {
  await setup();
  const project = '以后项目清单固定周五发。';
  const text = userText + project;
  let invalid = true;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const request = JSON.parse(init.body);
    if (!request.tools) return reply('正文。');
    if (!request.messages.some(entry => entry.role === 'tool')) return tool(propose(), propose('用户把项目清单的固定发送日定为周五。', project));
    return tool(decide('CREATE'), { proposal_id: 'memory-1', operation: invalid ? 'UNKNOWN' : 'CREATE' });
  });
  const { report: failed } = await (await generate(text)).settled;
  assert.equal(failed.status, 'failed');
  assert.deepEqual((await readLongTermMemory()).entries, []);
  invalid = false;
  const { report } = await (await generate(text)).settled;
  assert.equal(report.status, 'saved');
  assert.equal(report.changed.length, 2);
  assert.equal(report.requests, 2);
});

test('联网轮次保留用户原话证据，当前及较早的网页回复不进 writer', async t => {
  const text = userText + '顺便帮我查东京花期。';
  await setup({ webSearchConnectionId: 'writer-sonar' });
  await db.put('connections', { ...conn, id: 'writer-sonar', model: 'perplexity/sonar', baseUrl: 'https://requesty.test/v1' });
  await db.kvSet('deeptalk.v1.thread', ['old-web']);
  await db.kvSet('deeptalk.v1.turn.old-web', { id: 'old-web', text: '以前我问过东京花期。', at: Date.now() - 60_000,
    replies: [{ id: 'r', text: '从网页来的旧资料。', status: 'done', webSearch: { status: 'failed' } }], selectedId: 'r' });
  const writer = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const request = JSON.parse(init.body);
    if (url.startsWith('https://requesty.test/')) {
      return sse({ content: 'Sonar 搜索原文。', annotations: [{ url_citation: { url: 'https://example.test/' } }] }, 'stop');
    }
    if (request.tools?.[0].function.name === 'save_long_term_memory') {
      writer.push(request);
      if (writer.length === 1) return tool(propose(), propose('将网页内容错误当作用户事实。', '当前网页生成的正文。'));
      return tool(decide('CREATE'));
    }
    if (request.tool_choice === 'auto') return sse({ tool_calls: [{ index: 0, id: 'web-0', type: 'function',
      function: { name: 'web_search', arguments: '{"query":"Tokyo cherry blossom forecast"}' } }] }, 'tool_calls');
    return reply('当前网页生成的正文。');
  });
  const { response, settled } = await generate(text);
  assert.equal(selectedReply(response).webSearch.status, 'hit');
  const { report } = await settled;
  assert.equal(report.status, 'saved');
  assert.equal(writer.length, 2);
  assert.match(writer[0].messages[1].content, /先听我把话说完/);
  assert.match(writer[0].messages[1].content, /以前我问过东京花期/);
  assert.doesNotMatch(JSON.stringify(writer[0]), /当前网页生成的正文|从网页来的旧资料|Sonar 搜索原文|time_context/);
  assert.equal(JSON.parse(writer[1].messages.at(-1).content).status, 'skip');
  const { entries } = await readLongTermMemory();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].content, content);
  assert.equal(entries[0].sources[0].evidence, userText);
});
