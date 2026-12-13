import 'fake-indexeddb/auto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { once } from 'node:events';
import { createRelayServer } from '../server/relay.mjs';
import { generateKeyPairSync } from 'node:crypto';
import { streamWithRetry } from '../js/api.js';
import { db } from '../js/db.js';
import { prepareRoutes } from '../js/vertex-routes.js';
import { limitInfo } from '../server/vertex-policy.mjs';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
const options = { system: '写作', messages: [{ role: 'user', content: '出发' }] };
const answer = { choices: [{ message: { content: '完成' }, finish_reason: 'stop' }] };
const conn = (id, project, region = 'global') => ({
  format: 'vertex', model: 'gemini-4-carbon', id, region, priceMode: 'call', pricePerCall: id.charCodeAt(0) - 64,
  apiKey: JSON.stringify({ type: 'service_account', project_id: project, client_email: project + '@example.test', private_key: privateKey }),
});
const a = { ...conn('A', 'first'), vertexBackups: ['B', 'C', 'D'] };
const b = { ...conn('B', 'second'), model: 'google/gemini-4-carbon' };
const c = conn('C', 'first', 'europe-west2');
const d = conn('D', 'second', 'europe-west2');
const other = { ...conn('X', 'other'), model: 'gemini-4-argon' };

async function mock(t, handler) {
  const previous = globalThis.fetch;
  const storage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const values = new Map();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: k => values.get(k), setItem: (k, v) => values.set(k, v), removeItem: k => values.delete(k),
  } });
  t.after(() => {
    globalThis.fetch = previous;
    if (storage) Object.defineProperty(globalThis, 'localStorage', storage);
    else delete globalThis.localStorage;
  });
  for (const item of [a, b, c, d, other]) await db.put('connections', item);
  globalThis.fetch = async (url, init) => {
    if (url === 'https://oauth2.googleapis.com/token') {
      const assertion = new URLSearchParams(init.body).get('assertion');
      const email = JSON.parse(Buffer.from(assertion.split('.')[1], 'base64url')).iss;
      return Response.json({ access_token: 'short-' + email.split('@')[0] });
    }
    return handler(url, init);
  };
}

test('只选同模型、不同项目或地区，自动跳过删除和重复连接', async t => {
  await mock(t);
  const routes = await prepareRoutes({ ...a, vertexBackups: ['X', 'B', 'B'] });
  assert.deepEqual(routes.map(r => r.slot), [0, 2]);
  assert.deepEqual((await prepareRoutes({ ...a, vertexBackups: ['gone', 'A', 'D'] })).map(r => r.slot), [0, 3]);
});

test('直连按顺序秒切，第三次成功，下一轮跳过 A 和 B，路由和计费跟随实际连接', async t => {
  const sent = [];
  await mock(t, (url, init) => {
    sent.push([url, init.headers.get('authorization'), JSON.parse(init.body).model]);
    return sent.length <= 2 ? new Response('', { status: 429 }) : Response.json(answer);
  });
  const r = await streamWithRetry(a, options);
  assert.equal(r.text, '完成');
  assert.equal(r.route.id, 'C');
  assert.equal(r.route.pricePerCall, 3);
  assert.deepEqual(sent.map(s => s[1]), ['Bearer short-first', 'Bearer short-second', 'Bearer short-first']);
  assert.ok(sent.every(s => s[2] === 'google/gemini-4-carbon'));
  assert.match(sent[2][0], /europe-west2-aiplatform/);
  assert.equal((await streamWithRetry(a, options)).route.slot, 2);
  assert.equal(sent.length, 4);
});

test('转发只创建一次，备用凭证仅含临时令牌，接回不发生成请求也不需要密钥', async t => {
  let posts = 0, snapshot;
  const trace = { attempts: [{ slot: 0, status: 429 }, { slot: 1, status: 200 }] };
  await db.kvSet('relay', { on: true, token: 'local', url: 'https://relay.test' });
  await mock(t, (url, init) => {
    if (init.method === 'POST') {
      posts++;
      const body = JSON.parse(init.body);
      assert.doesNotMatch(init.body, /private_key|PRIVATE KEY|client_email/);
      assert.deepEqual(body.vertex.backups.map(r => r.token), ['short-second', 'short-first', 'short-second']);
      assert.equal(body.vertex.limit, 3);
      return Response.json({ id: 'one' }, { status: 201 });
    }
    if (url.endsWith('/stream?from=0')) return new Response(JSON.stringify(answer), {
      headers: { 'X-Upstream-Status': '200', 'X-Upstream-Content-Type': 'application/json' } });
    return Response.json({ state: 'done', trace });
  });
  const result = await streamWithRetry({ ...a, viaRelay: true }, { ...options,
    onJob: (id, server, routes) => { snapshot = routes; } });
  assert.equal(result.route.id, 'B');
  assert.doesNotMatch(JSON.stringify(snapshot), /short-|private_key|PRIVATE KEY|client_email|first|second/);
  const replay = await streamWithRetry({ model: a.model, format: 'vertex' }, { resumeJob: 'one', routeSnapshot: snapshot });
  assert.equal(replay.route.id, 'B');
  assert.equal(posts, 1);
});

test('三次 429 提供脱敏轨迹，D 留到下一轮补位', async t => {
  let sent = 0;
  await mock(t, () => { sent++; return new Response('HTTP 429', { status: 429 }); });
  await assert.rejects(streamWithRetry(a, options), err => {
    assert.ok(err.exhausted);
    assert.match(err.diagnostic, /A 429 → B 429 → C 429/);
    assert.doesNotMatch(err.diagnostic, /first|second|projects|short-|example.test/);
    return true;
  });
  assert.equal(sent, 3);
  assert.deepEqual((await prepareRoutes(a)).map(r => r.slot), [3]);
});

test('网络异常、硬配额、503、已出字的流中断均不重发', async t => {
  let sent = 0;
  const cases = [
    () => { throw new TypeError('offline'); },
    () => new Response('daily quota', { status: 429 }),
    () => new Response('busy', { status: 503 }),
    () => new Response('data: {"choices":[{"delta":{"content":"半段"}}]}\n\ndata: {"error":{"code":429,"message":"busy"}}\n\n', { headers: { 'content-type': 'text/event-stream' } }),
  ];
  await mock(t, () => cases[sent++]());
  for (let i = 0; i < cases.length; i++) {
    await assert.rejects(streamWithRetry(a, options), e => {
      assert.ok(!e.exhausted);
      if (i === 3) assert.equal(e.partial, '半段');
      return true;
    });
    assert.equal(sent, i + 1);
  }
});

test('Google 返回的等待时长取较大值', () => {
  assert.equal(limitInfo('{"retryDelay":"14.5s"}', '11', 0).delay, 14500);
  assert.equal(limitInfo('{}', new Date(24000).toUTCString(), 1000).delay, 23000);
});

test('真实本地 relay 对接前端，离开后后台换线路，重新订阅不重复生成，失败附带脱敏状态', async t => {
  const token = 'v'.repeat(40);
  let calls = 0;
  const relay = createRelayServer({ token, log: () => {},
    lookup: async () => [{ address: '8.8.8.8', family: 4 }],
    requestUpstream: async () => {
      calls++;
      const stream = new PassThrough();
      stream.statusCode = 429;
      stream.headers = { 'content-type': 'application/json' };
      stream.end('{"error":"capacity"}');
      return stream;
    },
  });
  relay.listen(0, '127.0.0.1');
  await once(relay, 'listening');
  t.after(() => relay.shutdown());
  const local = 'http://127.0.0.1:' + relay.address().port;
  const real = globalThis.fetch;
  const config = { on: true, url: 'https://relay.test', token };
  await db.kvSet('relay', config);
  let posts = 0;
  await mock(t, (url, init) => {
    if (init.method === 'POST') posts++;
    assert.ok(url.startsWith(config.url));
    return real(url.replace(config.url, local), init);
  });
  const ctrl = new AbortController();
  let recovery;
  await assert.rejects(streamWithRetry({ ...a, viaRelay: true }, {
    ...options, signal: ctrl.signal,
    onJob: (resumeJob, relayServer, routeSnapshot) => {
      recovery = { resumeJob, relayServer, routeSnapshot };
      ctrl.abort('leave');
    },
  }), e => e.kind === 'aborted');
  await assert.rejects(streamWithRetry({ model: a.model, format: 'vertex' }, recovery), e => {
    assert.equal(e.status, 429);
    assert.ok(e.exhausted);
    assert.match(e.diagnostic, /personal.74.*Relay 1.0.2.*carbon.*A 429 → B 429 → C 429.*运行 0.*缓存 1/);
    assert.doesNotMatch(e.diagnostic, /first|second|projects|short-|example.test/);
    return true;
  });
  assert.equal(posts, 1);
  assert.equal(calls, 3);
});
