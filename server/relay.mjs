// 墨游 · 临时内存转发器。请求内容及凭证不落盘、不写日志。
import http from 'node:http';
import https from 'node:https';
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP, BlockList } from 'node:net';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { createGunzip, createInflate, createBrotliDecompress } from 'node:zlib';
import { pathToFileURL } from 'node:url';

import { Readable } from 'node:stream';
import { setTimeout as pause } from 'node:timers/promises';
import { tryVertex, vertexEndpoint, limitInfo, MAX_ATTEMPTS } from './vertex-policy.mjs';

export const VERSION = '1.0.3';
const denied = new BlockList();
for (const [ip, mask] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
]) denied.addSubnet(ip, mask, 'ipv4');
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
for (const [ip, mask] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) denied.addSubnet(ip, mask, 'ipv6');

export function publicAddress(address) {
  const family = isIP(address);
  if (family === 4) return !denied.check(address, 'ipv4');
  return family === 6 && globalV6.check(address, 'ipv6') && !denied.check(address, 'ipv6');
}

function problem(status, message) { return Object.assign(new Error(message), { status }); }

export async function checkedTarget(value, lookup = dnsLookup) {
  let url;
  try { url = new URL(value); } catch { throw problem(400, '上游地址格式不对'); }
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (url.protocol !== 'https:' || url.username || url.password || !host || /(^|\.)(localhost|local|internal|home|lan)$/i.test(host)) {
    throw problem(400, '只允许不带账号密码的公网 HTTPS 地址');
  }
  let addresses;
  try { addresses = isIP(host) ? [{ address: host, family: isIP(host) }] : await lookup(host, { all: true }); }
  catch { throw problem(400, '上游域名解析失败'); }
  if (!addresses.length || addresses.some((a) => !publicAddress(a.address))) throw problem(400, '不能转发到内网或保留地址');
  url.hash = '';
  return { url, address: addresses[0] };
}

const allowedHeaders = new Set(['authorization', 'content-type', 'x-api-key', 'anthropic-version', 'anthropic-beta', 'anthropic-dangerous-direct-browser-access', 'x-goog-api-key', 'openai-organization', 'openai-project']);
function requestHeaders(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw problem(400, 'headers 必须是对象');
  const headers = { 'accept-encoding': 'identity' };
  for (const [key, value] of Object.entries(input)) {
    if (!allowedHeaders.has(key.toLowerCase()) || typeof value !== 'string' || /[\r\n\0]/.test(value)) throw problem(400, '请求头不受支持');
    headers[key.toLowerCase()] = value;
  }
  return headers;
}

// 固定本次解析出的公网 IP；TLS 仍验证原域名。禁止重定向，避免凭证泄漏和 DNS 重绑定。
function upstreamRequest(target, headers, body, signal) {
  return new Promise((resolve, reject) => {
    const { address, family } = target.address;
    const req = https.request(target.url, {
      method: 'POST', headers, signal, agent: false,
      lookup: (_host, options, cb) => options.all ? cb(null, [{ address, family }]) : cb(null, address, family),
    }, resolve);
    req.on('error', reject);
    req.end(body);
  });
}

function decoded(upstream) {
  const encoding = (upstream.headers['content-encoding'] || '').toLowerCase();
  const decode = { gzip: createGunzip, deflate: createInflate, br: createBrotliDecompress }[encoding];
  if (!encoding || encoding === 'identity') return upstream;
  if (!decode) { upstream.destroy(); throw new Error('encoding'); }
  const source = upstream.pipe(decode());
  upstream.on('error', (e) => source.destroy(e));
  return source;
}

// 暂存拒绝响应，直到确定要把哪次结果交给所有订阅者。
async function readLimit(upstream, maxBytes, onData) {
  const parts = [];
  let bytes = 0;
  for await (const part of decoded(upstream)) {
    onData();
    bytes += part.length;
    if (bytes > maxBytes) { upstream.destroy(); throw new Error('limit'); }
    parts.push(part);
  }
  const replay = Object.assign(Readable.from(parts), {
    statusCode: upstream.statusCode, headers: { 'content-type': upstream.headers['content-type'] },
  });
  return { raw: Buffer.concat(parts).toString(), retryAfter: upstream.headers['retry-after'], replay };
}

// 显式失败的请求可以安全换线路。成功响应一开始就交给原来的流读取器。
async function retryGeneration(routes, send, readFailure, {
  signal, report, now, deadline, backoff,
}) {
  const availableAt = new Map();
  const attempts = [];
  for (let count = 1, cursor = 0; ; count++) {
    signal.throwIfAborted();
    const route = routes[cursor];
    const attempt = { slot: route.slot, status: 0 };
    attempts.push(attempt);
    if (attempts.length > 8) attempts.shift();
    report({ attempts, count });

    const upstream = await send(route);
    attempt.status = upstream.statusCode;
    if (attempt.status !== 429 && (attempt.status < 500 || attempt.status > 599)) {
      report({ attempts, count });
      return upstream;
    }

    const { raw, retryAfter, replay } = await readFailure(upstream);
    const at = now();
    const { hard, delay } = limitInfo(raw, retryAfter, at);
    if (attempt.status === 429 && hard) {
      report({ attempts, count, hard: true });
      return replay;
    }
    availableAt.set(route, at + delay);
    const nextAt = Math.max(at + backoff[Math.min(count - 1, backoff.length - 1)],
      Math.min(...routes.map(candidate => availableAt.get(candidate) || 0)));
    if (nextAt >= deadline) {
      report({ attempts, count, exhausted: true, retryEnded: true });
      return replay;
    }
    report({ attempts, count, waitUntil: nextAt });
    // 等待不占用单次请求的计时器，取消任务可直接中断等待。
    await pause(nextAt - at, undefined, { signal });
    if (now() >= deadline) {
      report({ attempts, count, exhausted: true, retryEnded: true });
      return replay;
    }
    replay.destroy();
    do {
      cursor = (cursor + 1) % routes.length;
    } while ((availableAt.get(routes[cursor]) || 0) > nextAt);
  }
}

async function vertexRoutes(input, target, headers, lookup) {
  const { slot, backups, limit } = input.vertex;
  let body;
  try { body = JSON.parse(input.body); } catch { throw problem(400, 'Vertex 请求内容无效'); }
  if (!vertexEndpoint(input.url) || !/^Bearer [^\s]+$/.test(headers.authorization || '') ||
      !Array.isArray(backups) || backups.length > 3 || !Number.isInteger(limit) || limit < 1 || limit > MAX_ATTEMPTS ||
      typeof body?.model !== 'string' || !body.model || (backups.length && body.extra_body?.google?.cached_content)) {
    throw problem(400, 'Vertex 备用配置无效');
  }
  const routes = [{ target, headers, slot }];
  for (const backup of backups) {
    if (!vertexEndpoint(backup?.url) || typeof backup.token !== 'string' || !/^\S+$/.test(backup.token)) {
      throw problem(400, 'Vertex 备用连接无效');
    }
    const next = await checkedTarget(backup.url, lookup);
    routes.push({ slot: backup.slot, target: next, headers: requestHeaders({
      authorization: 'Bearer ' + backup.token, 'content-type': 'application/json',
    }) });
  }
  const slots = routes.map(r => r.slot);
  if (slots.some(n => !Number.isInteger(n) || n < 0 || n > 3) || new Set(slots).size !== slots.length ||
      new Set(routes.map(r => r.target.url.href)).size !== routes.length) throw problem(400, 'Vertex 备用连接重复或无效');
  for (const route of routes) route.key = route.target.url.href + '|' + body.model;
  return routes;
}

export function createRelayServer({
  token, origins = ['https://lishbuwe.github.io'], lookup = dnsLookup,
  requestUpstream = upstreamRequest, log = (entry) => console.info(JSON.stringify(entry)),
  now = Date.now, ttl = 24 * 60 * 60_000, failedTtl = Math.min(ttl, 30 * 60_000), maxJobs = 20, maxBytes = 5 * 1024 * 1024,
  maxBody = 2 * 1024 * 1024, maxRunMs = 30 * 60_000, attemptIdleMs = 5 * 60_000,
  retryWindowMs = 25 * 60_000, backoff = [15_000, 30_000, 60_000], retryMs = 10_000,
} = {}) {
  if (typeof token !== 'string' || token.length < 32) throw new Error('RELAY_TOKEN 必须是至少 32 位的随机口令');
  const jobs = new Map();
  const cooldown = new Map();
  function summary() {
    let running = 0;
    for (const job of jobs.values()) if (job.state === 'running') running++;
    return { version: VERSION, running, cached: jobs.size - running };
  }
  const expectedToken = Buffer.from('Bearer ' + token);
  const auth = (value = '') => {
    const received = Buffer.from(value);
    return received.length === expectedToken.length && timingSafeEqual(received, expectedToken);
  };
  const finish = (job, error = null) => {
    if (job.state !== 'running') return;
    job.state = error ? 'error' : 'done'; job.error = error; job.endedAt = now();
    clearTimeout(job.timer); job.readyResolve();
    for (const listener of job.listeners) void pump(job, listener);
    log({ id: job.id, host: job.host, status: job.upstreamStatus, bytes: job.bytes, ms: job.endedAt - job.createdAt });
  };
  const drained = (res) => new Promise((resolve) => {
    const end = (ok) => { res.off('drain', drain); res.off('close', close); res.off('error', close); resolve(ok); };
    const drain = () => end(true); const close = () => end(false);
    res.once('drain', drain); res.once('close', close); res.once('error', close);
  });
  const pump = async (job, listener) => {
    if (listener.pumping) return;
    listener.pumping = true;
    const { res } = listener;
    try {
      // 每个订阅只保留游标，共享同一份原始缓存；背压不会阻塞上游生成。
      while (!res.destroyed && listener.index < job.chunks.length) {
        const chunk = job.chunks[listener.index++].subarray(listener.skip);
        listener.skip = 0;
        if (!res.write(chunk) && !(await drained(res))) return;
      }
      if (!res.destroyed && job.state !== 'running') { job.listeners.delete(listener); res.end(); }
    } catch { res.destroy(); }
    finally { listener.pumping = false; }
  };
  const run = async (job, target, headers, body, routes, limit) => {
    job.timer = setTimeout(() => { finish(job, '后台任务超过 30 分钟，已停止'); job.abort.abort(); }, maxRunMs);
    job.timer.unref();
    let attemptTimer;
    const signal = job.abort.signal;
    const armAttempt = () => {
      clearTimeout(attemptTimer);
      attemptTimer = setTimeout(() => {
        finish(job, '单次上游请求超过 5 分钟无响应，已停止');
        job.abort.abort();
      }, attemptIdleMs);
      attemptTimer.unref();
    };
    try {
      const send = async route => {
        signal.throwIfAborted();
        job.host = route.target.url.hostname;
        armAttempt();
        return requestUpstream(route.target, route.headers, body, signal);
      };
      const readFailure = async res => {
        try { return await readLimit(res, maxBytes, armAttempt); }
        finally { clearTimeout(attemptTimer); }
      };
      const report = trace => {
        job.trace = trace;
        if (job.backgroundRetry) return;
        const last = trace.attempts.at(-1);
        const key = routes.find(r => r.slot === last.slot).key;
        if (last.coolUntil) cooldown.set(key, Math.max(cooldown.get(key) || 0, last.coolUntil));
        if (last.status >= 200 && last.status < 300 && trace.attempts.some(a =>
          a.slot === last.slot && a.coolUntil && a.coolUntil === cooldown.get(key))) cooldown.delete(key);
      };
      const primary = { target, headers, slot: 0 };
      const upstream = job.backgroundRetry
        ? await retryGeneration(routes || [primary], send, readFailure, {
          signal, report, now, deadline: job.createdAt + retryWindowMs, backoff,
        })
        : routes ? await tryVertex(routes, send, readFailure, { signal, report, now, retryMs, maxAttempts: limit })
          : await send(primary);
      if (job.state !== 'running') { upstream.destroy(); return; }
      job.upstreamStatus = upstream.statusCode;
      job.contentType = upstream.headers['content-type'] || 'application/octet-stream';
      if (upstream.statusCode >= 300 && upstream.statusCode < 400) {
        upstream.destroy(); finish(job, '上游要求重定向，请填写最终 API 地址'); return;
      }
      armAttempt();
      job.readyResolve();
      const source = decoded(upstream);
      for await (const data of source) {
        if (job.state !== 'running') break;
        armAttempt();
        const chunk = Buffer.from(data);
        if (job.bytes + chunk.length > maxBytes) {
          finish(job, '返回内容超过 5 MB，已停止'); job.abort.abort(); upstream.destroy(); return;
        }
        job.chunks.push(chunk); job.bytes += chunk.length;
        for (const listener of job.listeners) void pump(job, listener);
      }
      finish(job);
    } catch { finish(job, '上游连接失败或生成中途断开'); job.abort.abort(); }
    finally { clearTimeout(attemptTimer); }
  };
  const failed = job => job.state === 'error' || job.upstreamStatus >= 400;
  const remove = job => {
    if (job.state === 'running') {
      finish(job, '为新请求腾出位置，旧任务已停止');
      job.abort.abort();
    }
    for (const { res } of job.listeners) res.destroy();
    job.listeners.clear();
    jobs.delete(job.id);
  };
  const sweep = () => {
    const time = now();
    for (const job of jobs.values()) {
      if (job.endedAt != null && time - job.endedAt >= (failed(job) ? failedTtl : ttl)) remove(job);
    }
    for (const [key, until] of cooldown) if (time >= until) cooldown.delete(key);
  };
  function evictionRank(job) {
    if (job.state !== 'running') return failed(job) ? 0 : 1;
    return job.listeners.size || job.waiters ? 3 : 2;
  }
  function makeRoom() {
    if (jobs.size < maxJobs) return;
    const [oldest] = [...jobs.values()].sort((a, b) => evictionRank(a) - evictionRank(b) ||
      (a.endedAt ?? a.createdAt) - (b.endedAt ?? b.createdAt));
    remove(oldest);
  }
  const gc = setInterval(sweep, 60_000); gc.unref();
  const json = (res, status, data) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(data));
  };
  const server = http.createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Vary', 'Origin');
    const origin = req.headers.origin;
    if (origin && !origins.includes(origin)) { json(res, 403, { error: '不允许这个网页来源' }); return; }
    if (origin) res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.setHeader('Access-Control-Expose-Headers', 'X-Upstream-Status, X-Upstream-Content-Type, X-Job-State, X-Moyu-Relay');
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
    const path = new URL(req.url, 'http://relay.invalid');
    if (req.method === 'GET' && path.pathname === '/health') { json(res, 200, { ok: true, version: VERSION }); return; }
    if (!auth(req.headers.authorization)) { json(res, 401, { error: '转发口令不正确' }); return; }
    try {
      sweep();
      if (req.method === 'POST' && path.pathname === '/jobs') {
        if (Number(req.headers['content-length']) > maxBody) throw problem(413, '请求超过 2 MB');
        const buffers = []; let size = 0;
        for await (const data of req) {
          size += data.length;
          if (size > maxBody) throw problem(413, '请求超过 2 MB');
          buffers.push(data);
        }
        let input;
        try { input = JSON.parse(Buffer.concat(buffers).toString('utf8')); } catch { throw problem(400, '请求必须是 JSON'); }
        if (!input || input.method !== 'POST' || typeof input.body !== 'string') throw problem(400, '只接受 POST 和字符串 body');
        const headers = requestHeaders(input.headers);
        const target = await checkedTarget(input.url, lookup);
        const backgroundRetry = input.backgroundRetry === true;
        let routes;
        if (input.vertex) {
          routes = await vertexRoutes(input, target, headers, lookup);
          if (!backgroundRetry) routes = routes.filter(route => !(cooldown.get(route.key) > now()));
          if (!routes.length) throw problem(429, '备用连接均在冷却中');
        }
        // 校验包括所有备用目标，之后同步腾位并登记，避免并发请求挤占同一位置。
        makeRoom();
        const job = { id: randomUUID(), backgroundRetry, state: 'running', upstreamStatus: null, contentType: '', chunks: [], bytes: 0,
          createdAt: now(), endedAt: null, error: null, abort: new AbortController(), listeners: new Set(), waiters: 0, host: target.url.hostname };
        job.ready = new Promise((resolve) => { job.readyResolve = resolve; });
        jobs.set(job.id, job);
        // 启动上游不依赖订阅连接；手机断开不取消此任务。
        void run(job, target, headers, input.body, routes, input.vertex?.limit);
        json(res, 201, { id: job.id, relay: summary(), backgroundRetry }); return;
      }
      const match = /^\/jobs\/([a-zA-Z0-9-]+)(\/stream)?$/.exec(path.pathname);
      const job = match && jobs.get(match[1]);
      if (!job) throw problem(404, '转发任务不存在或已过期');
      if (req.method === 'GET' && !match[2]) {
        json(res, 200, { relay: summary(), trace: job.trace, backgroundRetry: job.backgroundRetry, state: job.state, upstreamStatus: job.upstreamStatus, contentType: job.contentType, bytes: job.bytes, error: job.error }); return;
      }
      if (req.method === 'DELETE' && !match[2]) {
        finish(job, '已取消'); job.abort.abort(); json(res, 200, { state: job.state }); return;
      }
      if (req.method === 'GET' && match[2]) {
        const value = path.searchParams.get('from') || '0';
        const from = Number(value);
        if (!/^\d+$/.test(value) || !Number.isSafeInteger(from) || from < 0) throw problem(400, 'from 必须是非负字节数');
        job.waiters++;
        const detach = () => { job.waiters--; };
        res.once('close', detach);
        await job.ready;
        if (res.destroyed) return;
        res.off('close', detach);
        detach();
        if (!jobs.has(job.id)) throw problem(404, '转发任务已被清理');
        res.setHeader('X-Moyu-Relay', JSON.stringify({ ...summary(), trace: job.trace }));
        if (from > job.bytes) throw problem(416, 'from 超出已有内容');
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'X-Upstream-Status': job.upstreamStatus || 502,
          'X-Upstream-Content-Type': job.contentType || 'application/octet-stream', 'X-Job-State': job.state, 'X-Accel-Buffering': 'no' });
        res.flushHeaders();
        let offset = 0; let index = 0;
        while (index < job.chunks.length && offset + job.chunks[index].length <= from) offset += job.chunks[index++].length;
        const listener = { res, index, skip: from - offset, pumping: false };
        job.listeners.add(listener);
        res.on('close', () => job.listeners.delete(listener));
        void pump(job, listener);
        return;
      }
      throw problem(405, '不支持这个方法');
    } catch (e) {
      if (!res.headersSent && !res.destroyed) json(res, e.status || 500, { relay: summary(), error: e.status ? e.message : '转发服务器处理失败' });
      else res.destroy();
    }
  });
  server.requestTimeout = 30_000;
  server.shutdown = () => {
    clearInterval(gc);
    for (const job of jobs.values()) { finish(job, '转发服务已停止'); job.abort.abort(); }
    server.close(); server.closeAllConnections();
  };
  server.on('close', () => clearInterval(gc));
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const origins = ['https://lishbuwe.github.io', ...(process.env.RELAY_ORIGINS || '').split(',').map((x) => x.trim()).filter(Boolean)];
  const server = createRelayServer({ token: process.env.RELAY_TOKEN, origins });
  server.listen(Number(process.env.PORT || 8787), process.env.HOST || '127.0.0.1');
  const stop = () => server.shutdown();
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
}
