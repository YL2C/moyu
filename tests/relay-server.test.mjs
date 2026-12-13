import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createRelayServer, checkedTarget, publicAddress } from '../server/relay.mjs';

const token = 'x'.repeat(40);
const payload = { url: 'https://api.example.com/v1/chat/completions', method: 'POST', headers: { Authorization: 'Bearer private-key', 'Content-Type': 'application/json' }, body: '{"model":"test"}' };

async function fixture(t, options = {}) {
  const calls = []; const logs = [];
  const requestUpstream = async (target, headers, body, signal) => {
    const stream = new PassThrough(); stream.statusCode = 200; stream.headers = { 'content-type': 'text/event-stream' };
    calls.push({ target, headers, body, signal, stream });
    signal.addEventListener('abort', () => stream.destroy(new Error('aborted')), { once: true });
    return stream;
  };
  const server = createRelayServer({ token, lookup: async () => [{ address: '8.8.8.8', family: 4 }], requestUpstream, log: (entry) => logs.push(entry), ...options });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => server.shutdown());
  const base = 'http://127.0.0.1:' + server.address().port;
  const req = (path, init = {}) => fetch(base + path, { ...init, headers: { Authorization: 'Bearer ' + token, ...init.headers } });
  const create = async () => { const res = await req('/jobs', { method: 'POST', body: JSON.stringify(payload) }); assert.equal(res.status, 201); return (await res.json()).id; };
  return { req, create, calls, logs, base };
}

test('拒绝内网、保留地址、IPv6 映射、十进制 IP 和 DNS 重绑定目标', async () => {
  for (const ip of ['127.0.0.1', '10.1.1.1', '100.64.0.1', '169.254.169.254', '172.31.1.1', '192.168.0.1', '224.0.0.1', '::1', 'fc00::1', 'fe80::1', '::ffff:8.8.8.8', '2002:7f00:1::', '2001:db8::1']) assert.equal(publicAddress(ip), false, ip);
  for (const ip of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111']) assert.equal(publicAddress(ip), true, ip);
  for (const url of ['http://example.com', 'https://localhost.', 'https://user:pass@example.com', 'https://2130706433', 'https://[::1]']) await assert.rejects(checkedTarget(url));
  await assert.rejects(checkedTarget('https://example.com', async () => [{ address: '8.8.8.8', family: 4 }, { address: '127.0.0.1', family: 4 }]));
});

test('健康检查无需口令；鉴权、CORS 和预检', async (t) => {
  const { base, req } = await fixture(t);
  assert.equal((await fetch(base + '/health')).status, 200);
  assert.equal((await fetch(base + '/jobs/nope')).status, 401);
  assert.equal((await req('/jobs/nope')).status, 404);
  assert.equal((await req('/health', { headers: { Origin: 'https://evil.example' } })).status, 403);
  const preflight = await fetch(base + '/jobs', { method: 'OPTIONS', headers: { Origin: 'https://lishbuwe.github.io', 'Access-Control-Request-Headers': 'Authorization, Content-Type' } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), 'https://lishbuwe.github.io');
});

test('无人订阅也生成；手机断线后可从 0 或 UTF-8 字节偏移重放，不另发上游请求', async (t) => {
  const { create, req, calls, logs } = await fixture(t);
  const id = await create();
  const text = Buffer.from('你好，世界\n');
  calls[0].stream.write(text.subarray(0, 5)); await delay(10);
  assert.equal((await (await req('/jobs/' + id)).json()).bytes, 5);
  const ctrl = new AbortController();
  const live = await req('/jobs/' + id + '/stream?from=0', { signal: ctrl.signal });
  assert.equal(live.headers.get('X-Upstream-Status'), '200');
  const reader = live.body.getReader(); assert.deepEqual(Buffer.from((await reader.read()).value), text.subarray(0, 5));
  ctrl.abort(); await reader.cancel().catch(() => {});
  assert.equal(calls[0].signal.aborted, false);
  calls[0].stream.end(text.subarray(5)); await delay(10);
  assert.equal(await (await req('/jobs/' + id + '/stream?from=0')).text(), text.toString());
  assert.deepEqual(Buffer.from(await (await req('/jobs/' + id + '/stream?from=5')).arrayBuffer()), text.subarray(5));
  assert.equal(calls.length, 1);
  assert.deepEqual(Object.keys(logs[0]).sort(), ['bytes', 'host', 'id', 'ms', 'status']);
  assert.ok(!JSON.stringify(logs).includes('private-key'));
});

test('同时订阅、上游错误原文与状态码保留', async (t) => {
  const { create, req, calls } = await fixture(t);
  const id = await create();
  const a = await req('/jobs/' + id + '/stream'); const b = await req('/jobs/' + id + '/stream');
  const first = a.text(); const second = b.text(); calls[0].stream.end('data: 一章\n\n');
  assert.equal(await first, await second);
  const other = await fixture(t, { requestUpstream: async () => {
    const res = new PassThrough(); res.statusCode = 429; res.headers = { 'content-type': 'application/json' };
    queueMicrotask(() => res.end('{"error":"slow down"}')); return res;
  } });
  const errorId = await other.create();
  const err = await other.req('/jobs/' + errorId + '/stream');
  assert.equal(err.status, 200); assert.equal(err.headers.get('X-Upstream-Status'), '429');
  assert.equal(await err.text(), '{"error":"slow down"}');
});

test('大于 1 MB 的已完成结果可以完整重放，慢订阅不阻塞其他订阅', async (t) => {
  const { create, req, calls } = await fixture(t);
  const id = await create();
  const data = Buffer.alloc(2 * 1024 * 1024, '文');
  calls[0].stream.end(data);
  await delay(10);
  const a = await req('/jobs/' + id + '/stream');
  const b = await req('/jobs/' + id + '/stream');
  assert.deepEqual(Buffer.from(await b.arrayBuffer()), data);
  assert.deepEqual(Buffer.from(await a.arrayBuffer()), data);
});

test('主动停止中断上游，失败状态可查询', async (t) => {
  const { create, req, calls } = await fixture(t);
  const id = await create();
  assert.equal((await req('/jobs/' + id, { method: 'DELETE' })).status, 200);
  assert.equal(calls[0].signal.aborted, true);
  assert.equal((await (await req('/jobs/' + id)).json()).state, 'error');
});

test('限制请求、返回大小、任务数及完成后的保留时间', async (t) => {
  let time = 0;
  const { create, req, calls } = await fixture(t, { maxJobs: 1, maxBytes: 5, maxBody: 1024, ttl: 100, now: () => time });
  assert.equal((await req('/jobs', { method: 'POST', body: 'x'.repeat(1025) })).status, 413);
  const evicted = await create();
  const id = await create();
  assert.equal(calls[0].signal.aborted, true);
  assert.equal((await req('/jobs/' + evicted)).status, 404);
  calls[1].stream.write('123456'); await delay(10);
  assert.equal((await (await req('/jobs/' + id)).json()).state, 'error');
  assert.equal(calls[1].signal.aborted, true);
  time = 99; assert.equal((await req('/jobs/' + id)).status, 200);
  time = 100; assert.equal((await req('/jobs/' + id)).status, 404);
});

test('缓存占满时清理最早结束的任务，保留新结果和正在生成的任务', async (t) => {
  let time = 0;
  const { create, req, calls } = await fixture(t, { maxJobs: 3, now: () => time });
  const active = await create();
  const oldest = await create();
  const recent = await create();
  calls[1].stream.end('旧结果');
  assert.equal(await (await req('/jobs/' + oldest + '/stream')).text(), '旧结果');
  time = 1;
  calls[2].stream.end('新结果');
  assert.equal(await (await req('/jobs/' + recent + '/stream')).text(), '新结果');

  const invalid = await req('/jobs', { method: 'POST', body: '{}' });
  assert.equal(invalid.status, 400);
  assert.equal((await req('/jobs/' + oldest)).status, 200);
  const next = await create();

  assert.equal((await req('/jobs/' + oldest)).status, 404);
  assert.equal((await (await req('/jobs/' + active)).json()).state, 'running');
  assert.equal((await (await req('/jobs/' + next)).json()).state, 'running');
  assert.equal(await (await req('/jobs/' + recent + '/stream')).text(), '新结果');
});

test('from 范围校验，拒绝重定向和敏感的代理请求头', async (t) => {
  const { create, req, calls } = await fixture(t);
  assert.equal((await req('/jobs', { method: 'POST', body: JSON.stringify({ ...payload, headers: { Host: 'localhost' } }) })).status, 400);
  const id = await create();
  calls[0].stream.end('test'); await delay(10);
  assert.equal((await req('/jobs/' + id + '/stream?from=-1')).status, 400);
  assert.equal((await req('/jobs/' + id + '/stream?from=5')).status, 416);
  const redirect = await fixture(t, { requestUpstream: async () => {
    const res = new PassThrough(); res.statusCode = 302; res.headers = { location: 'https://127.0.0.1' }; return res;
  } });
  const rid = await redirect.create();
  const state = await (await redirect.req('/jobs/' + rid)).json(); assert.equal(state.state, 'error');
});

const vertexUrl = (project, region = 'global') =>
  'https://' + (region === 'global' ? '' : region + '-') + 'aiplatform.googleapis.com/v1/projects/' +
  project + '/locations/' + region + '/endpoints/openapi/chat/completions';

function vertexPayload(count) {
  const urls = [vertexUrl('two'), vertexUrl('one', 'europe-west2'), vertexUrl('two', 'europe-west2')];
  return { ...payload, url: vertexUrl('one'), vertex: { slot: 0, limit: 3,
    backups: urls.slice(0, count).map((url, i) => ({ url, slot: i + 1, token: 'secret-' + (i + 1) })) } };
}

async function vertexFixture(t, statuses, options = {}) {
  const sent = [];
  const f = await fixture(t, { retryMs: 10, requestUpstream: async (target, headers, body, signal) => {
    sent.push({ url: target.url.href, token: headers.authorization, body, signal });
    const stream = new PassThrough();
    stream.statusCode = statuses.shift() || 200;
    stream.headers = { 'content-type': 'application/json' };
    stream.end(stream.statusCode === 429 ? '{"error":"busy"}' : '成功');
    return stream;
  }, ...options });
  const post = data => f.req('/jobs', { method: 'POST', body: JSON.stringify(data) });
  const start = async count => {
    const res = await post(vertexPayload(count));
    assert.equal(res.status, 201);
    return '/jobs/' + (await res.json()).id;
  };
  return { ...f, sent, start, post };
}

test('Vertex 每个任务最多三次，失败结果可重放，第四条只在冷却时补位', async t => {
  let time = 100;
  const { start, req, sent, logs } = await vertexFixture(t, [429, 429, 429], { now: () => time });
  const path = await start(3);
  for (let i = 0; i < 2; i++) {
    const res = await req(path + '/stream');
    assert.equal(res.headers.get('X-Upstream-Status'), '429');
    assert.equal(await res.text(), '{"error":"busy"}');
  }
  const meta = await (await req(path)).json();
  assert.deepEqual(meta.relay, { version: '1.0.3', running: 0, cached: 1 });
  assert.equal(meta.trace.exhausted, true);
  assert.deepEqual(meta.trace.attempts.map(a => a.slot), [0, 1, 2]);
  assert.deepEqual(sent.map(r => r.token), ['Bearer private-key', 'Bearer secret-1', 'Bearer secret-2']);
  assert.ok(sent.every(r => r.body === payload.body));
  assert.doesNotMatch(JSON.stringify([logs, meta]), /private-key|secret-|projects\//);
  time += 119999;
  assert.equal(await (await req(await start(3) + '/stream')).text(), '成功');
  assert.equal(sent.at(-1).token, 'Bearer secret-3');
  time++;
  await start(3);
  assert.equal(sent.at(-1).token, 'Bearer private-key');
});

test('Vertex 后台等待后重试 B，手机重新订阅同一任务，成功即解除 B 的冷却', async t => {
  const { start, req, sent } = await vertexFixture(t, [429, 429, 200]);
  const job = await start(1);
  assert.equal(await (await req(job + '/stream')).text(), '成功');
  assert.equal(await (await req(job + '/stream')).text(), '成功');
  assert.deepEqual(sent.map(r => r.url), [vertexUrl('one'), vertexUrl('two'), vertexUrl('two')]);
  const second = await start(1);
  assert.equal(await (await req(second + '/stream')).text(), '成功');
  assert.equal(sent[3].url, vertexUrl('two'));
});

test('Vertex 等待中停止或超时，取消后不会再发送', async t => {
  for (const stop of [true, false]) {
    const { start, req, sent } = await vertexFixture(t, [429, 429], { retryMs: 100, maxRunMs: stop ? 5000 : 30 });
    const job = await start(1);
    if (stop) {
      assert.ok((await (await req(job)).json()).trace.waitUntil);
      await req(job, { method: 'DELETE' });
    }
    await delay(130);
    const state = await (await req(job)).json();
    assert.equal(state.state, 'error');
    assert.match(state.error, stop ? /取消/ : /超过/);
    assert.equal(sent.length, 2);
    assert.ok(sent.every(r => r.signal.aborted));
  }
});

test('满额时先清理失败，再清理成功、无订阅和有订阅任务，拒绝无效候选不挤占名额', async t => {
  const { create, req, calls } = await fixture(t, { maxJobs: 3 });
  const active = await create();
  const live = await req('/jobs/' + active + '/stream');
  const completed = await create();
  calls[1].stream.end('ok');
  await (await req('/jobs/' + completed + '/stream')).text();
  const failed = await create();
  await req('/jobs/' + failed, { method: 'DELETE' });
  const bad = vertexPayload(1);
  bad.vertex.backups[0].url = payload.url;
  assert.equal((await req('/jobs', { method: 'POST', body: JSON.stringify(bad) })).status, 400);
  assert.equal((await req('/jobs/' + failed)).status, 200);
  const idle = await create();
  assert.equal((await req('/jobs/' + failed)).status, 404);
  const watching = await create();
  assert.equal((await req('/jobs/' + completed)).status, 404);
  const alsoLive = await req('/jobs/' + watching + '/stream');
  const third = await create();
  assert.equal((await req('/jobs/' + idle)).status, 404);
  assert.equal(calls[0].signal.aborted, false);
  const alsoWatching = await req('/jobs/' + third + '/stream');
  await create();
  assert.equal(calls[0].signal.aborted, true);
  assert.equal((await req('/jobs/' + active)).status, 404);
  for (const res of [live, alsoLive, alsoWatching]) await res.body.cancel().catch(() => {});
});

test('默认成功结果保留 24 小时，失败和取消保留 30 分钟', async t => {
  let time = 0;
  const { create, req, calls } = await fixture(t, { now: () => time });
  const job = await create();
  calls[0].stream.end('ok');
  await (await req('/jobs/' + job + '/stream')).text();
  const stopped = await create();
  await req('/jobs/' + stopped, { method: 'DELETE' });
  time = 30 * 60_000;
  assert.equal((await req('/jobs/' + stopped)).status, 404);
  time = 24 * 60 * 60_000 - 1;
  assert.equal((await req('/jobs/' + job)).status, 200);
  time++;
  assert.equal((await req('/jobs/' + job)).status, 404);
});

async function startBackground(post, count = 1) {
  const res = await post({ ...vertexPayload(count), backgroundRetry: true });
  assert.equal(res.status, 201);
  const data = await res.json();
  assert.equal(data.backgroundRetry, true);
  return '/jobs/' + data.id;
}

test('后台轮换处理 429 和 5xx，等待期间不触发单次无响应超时，成功后仍从原任务接回', async t => {
  const { post, req, sent } = await vertexFixture(t, [429, 503, 502, 429, 200], {
    backoff: [25, 35, 55], attemptIdleMs: 20, retryWindowMs: 1000,
  });
  const job = await startBackground(post);
  const state = await (await req(job)).json();
  assert.ok(state.backgroundRetry);
  assert.equal(state.state, 'running');
  assert.equal(state.upstreamStatus, null);
  assert.ok(state.trace.waitUntil);
  assert.equal(await (await req(job + '/stream')).text(), '成功');
  assert.equal(await (await req(job + '/stream')).text(), '成功');
  assert.deepEqual(sent.map(s => s.url), ['one', 'two', 'one', 'two', 'one'].map(p => vertexUrl(p)));
  const done = await (await req(job)).json();
  assert.equal(done.trace.count, 5);
  assert.deepEqual(done.trace.attempts.map(a => a.status), [429, 503, 502, 429, 200]);
});

test('后台重试窗口结束保留最后 HTTP 错误，遇到 403 立即结束', async t => {
  for (const [statuses, expected, exhausted] of [[[503], '503', true], [[403, 200], '403', false]]) {
    const { post, req, sent } = await vertexFixture(t, statuses, { retryWindowMs: 10, backoff: [30] });
    const job = await startBackground(post);
    const res = await req(job + '/stream');
    assert.equal(res.headers.get('X-Upstream-Status'), expected);
    await res.text();
    assert.equal(sent.length, 1);
    assert.equal(!!(await (await req(job)).json()).trace.exhausted, exhausted);
  }
});

test('后台任务的独立总超时可以中止退避，单次无响应有单独的错误', async t => {
  const backoff = [150];
  const { post, req, sent } = await vertexFixture(t, [503], { backoff, maxRunMs: 35 });
  const job = await startBackground(post);
  assert.match((await (await req(job + '/stream')).text()) || (await (await req(job)).json()).error, /后台任务超过/);
  assert.equal(sent.length, 1);

  const { create, req: second, calls } = await fixture(t, { attemptIdleMs: 25, maxRunMs: 2000 });
  const id = await create();
  await (await second('/jobs/' + id + '/stream')).text();
  assert.match((await (await second('/jobs/' + id)).json()).error, /单次上游请求/);
  assert.ok(calls[0].signal.aborted);
});
