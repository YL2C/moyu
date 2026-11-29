import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkFlexTools } from '../js/flex-tool-check.js';

const conn = { format: 'openai', model: 'openai/gpt-5.6-sol:flex', baseUrl: 'https://example.test/v1',
  apiKey: 'fixture-only', stream: true };
const call = { id: 'test-call', type: 'function', function: { name: 'search_memory', arguments: '{"queries":["蓝色纸鹤"]}' } };
const sse = deltas => new Response(deltas.map(delta => 'data: ' + JSON.stringify({ choices: [{ delta }] })).join('\n\n') +
  '\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });

test('Flex 检测拼接流式参数，并以同一个 ID 回传模拟结果', async t => {
  const posts = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, 'https://example.test/v1/chat/completions');
    const body = JSON.parse(init.body);
    posts.push(body);
    if (posts.length === 1) {
      assert.equal(body.tool_choice, 'auto');
      assert.equal(body.messages.length, 1);
      return sse([{ tool_calls: [{ index: 0, ...call, function: { name: 'search_memory', arguments: '{"queries":[' } }] },
        { tool_calls: [{ index: 0, function: { arguments: '"蓝色纸鹤"]}' } }] }]);
    }
    assert.equal(body.tool_choice, 'none');
    assert.deepEqual(body.messages[1].tool_calls, [call]);
    assert.equal(body.messages[2].role, 'tool');
    assert.equal(body.messages[2].tool_call_id, call.id);
    const code = JSON.parse(body.messages[2].content).code;
    assert.match(code, /^moyu-[0-9a-f]{8}$/);
    return sse([{ content: code.slice(0, 5) }, { content: code.slice(5) }]);
  });
  const phases = [];
  assert.deepEqual(await checkFlexTools(conn, { onPhase: value => phases.push(value) }), { viaRelay: false, stream: true });
  assert.deepEqual(phases, ['call', 'result']);
  assert.equal(posts.length, 2);
});

test('只回普通文字时停在第一步，工具结果未被使用时也不报通过', async t => {
  let count = 0;
  let sendCall = false;
  t.mock.method(globalThis, 'fetch', async () => {
    count++;
    return Response.json({ choices: [{ message: sendCall && count === 2 ? { content: null, tool_calls: [call] } : { content: '普通回复' } }] });
  });
  await assert.rejects(checkFlexTools({ ...conn, stream: false }), /没有收到可用的工具调用/);
  assert.equal(count, 1);
  sendCall = true;
  await assert.rejects(checkFlexTools({ ...conn, stream: false }), /没有收到基于工具结果的回复/);
  assert.equal(count, 3);
});

test('模型不符时不发请求，连接返回的错误正文不会出现在检测结果', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('模拟上游敏感错误正文', { status: 400 }));
  await assert.rejects(checkFlexTools({ ...conn, model: 'other' }), /请在 5.6 Flex/);
  assert.equal(fetch.mock.callCount(), 0);
  await assert.rejects(checkFlexTools(conn), { message: '接口返回 HTTP 400' });
  assert.equal(fetch.mock.callCount(), 1);
});
