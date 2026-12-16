import { createRequire } from 'node:module';
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { once, EventEmitter } from 'node:events';
import { mkdtemp, readdir, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { crc32 } from 'node:zlib';
import { createMediaServer } from '../server/phone-media.mjs';
import { MAX_EDGE, inspectImage, openMediaStore } from '../server/phone-media-files.mjs';
import { importMediaBytes, publicMediaAddress } from '../server/phone-media-fetch.mjs';

const token = 'a'.repeat(48);
const origin = 'https://pages.test';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ioAAAAASUVORK5CYII=', 'base64');
function form(bytes, mime = 'image/png') {
  const body = new FormData();
  body.append('file', new Blob([bytes], { type: mime }), '../../image.jpg');
  return body;
}
async function media(t, settings = {}) {
  const dir = await mkdtemp(tmpdir() + '/moyu-phone-media-');
  let server;
  let base;
  const stop = async () => {
    if (!server?.listening) return;
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  };
  const restart = async () => {
    await stop();
    server = await createMediaServer({ token, origins: [origin], directory: dir, ...settings });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = 'http://127.0.0.1:' + server.address().port;
  };
  t.after(async () => { await stop(); await rm(dir, { recursive: true, force: true }); });
  await restart();
  const call = (url, options = {}, auth = true) => fetch(base + url, { ...options, headers: {
    ...(auth && { Authorization: 'Bearer ' + token }), Origin: origin, ...options.headers,
  } });
  return { call, restart, dir };
}

test('PNG 数据块损坏时转码回退原图、读取、重启持久化、删除幂等与安全响应头', async t => {
  const { call, dir, restart } = await media(t);
  assert.equal((await (await call('/health', {}, false)).json()).ok, true);
  const response = await call('/media/assets', { method: 'POST', body: form(png, 'text/plain') });
  assert.equal(response.status, 201);
  const record = await response.json();
  assert.match(record.assetId, /^[a-f0-9]{48}$/);
  assert.deepEqual(record, { assetId: record.assetId, mime: 'image/png', width: 1, height: 1, bytes: png.length });
  assert.deepEqual(await readdir(dir), [record.assetId]);
  await restart();
  const path = '/media/assets/' + record.assetId;
  const get = await call(path);
  assert.equal(get.headers.get('content-type'), 'image/png');
  assert.match(get.headers.get('cache-control'), /no-store/);
  assert.equal(get.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await get.arrayBuffer()), png);
  for (let count = 0; count < 2; count++) assert.deepEqual(await (await call(path, { method: 'DELETE' })).json(), { ok: true });
  assert.equal((await call(path)).status, 404);
  assert.deepEqual(await readdir(dir), []);
});

test('鉴权、精确 CORS、伪 MIME、multipart、大小、路径与 symlink', async t => {
  const { call, dir } = await media(t, { maxBytes: 100 });
  assert.equal((await call('/media/assets', { method: 'POST', body: form(png) }, false)).status, 401);
  assert.equal((await call('/media/assets', { method: 'OPTIONS', headers: { Origin: 'https://pages.test.evil' } }, false)).status, 403);
  const cors = await call('/media/assets', { method: 'OPTIONS' }, false);
  assert.equal(cors.status, 204);
  assert.equal(cors.headers.get('access-control-allow-origin'), origin);
  assert.equal((await call('/media/assets', { method: 'POST', body: form('<html>伪图</html>') })).status, 415);
  assert.equal((await call('/media/assets', { method: 'POST', body: form(Buffer.alloc(200)) })).status, 413);
  const two = form(png);
  two.append('file', new Blob([png]), 'second.png');
  assert.equal((await call('/media/assets', { method: 'POST', body: two })).status, 400);
  assert.equal((await call('/media/assets', { method: 'POST', body: 'broken',
    headers: { 'Content-Type': 'multipart/form-data; boundary=missing' } })).status, 400);
  assert.equal((await call('/media/assets/%2e%2e%2fsecret')).status, 400);
  const fake = '1'.repeat(48);
  await symlink(new URL(import.meta.url), dir + '/' + fake);
  assert.equal((await call('/media/assets/' + fake)).status, 404);
  assert.equal((await call('/media/assets/' + fake, { method: 'DELETE' })).status, 404);
  assert.deepEqual(await readdir(dir), [fake]);
});

test('拒绝合法 PNG 容器携带的极端单边和总像素尺寸', async t => {
  const { call, dir } = await media(t);
  for (const [width, height] of [[MAX_EDGE + 1, 1], [8192, 8192]]) {
    const large = Buffer.from(png);
    large.writeUInt32BE(width, 16);
    large.writeUInt32BE(height, 20);
    large.writeUInt32BE(crc32(large.subarray(12, 29)), 29);
    const response = await call('/media/assets', { method: 'POST', body: form(large) });
    assert.equal(response.status, 413);
    assert.equal((await response.json()).code, 'dimensions_limit');
  }
  assert.deepEqual(await readdir(dir), []);
  const jpeg = await readFile(new URL('../assets/phone/wallpaper.jpg', import.meta.url));
  const end = jpeg.lastIndexOf(Buffer.from([0xff, 0xd9])) + 2;
  assert.equal(inspectImage(jpeg.subarray(0, end)).mime, 'image/jpeg');
});

test('媒体导入校验所有 DNS 结果，固定公网 IP，并拒绝重定向', async t => {
  for (const ip of ['0.0.0.0', '127.0.0.1', '100.64.1.1', '192.0.2.1', '169.254.1.1',
    '::1', 'fc00::1', 'fe80::1', '2002::1', '::ffff:127.0.0.1']) assert.equal(publicMediaAddress(ip), false, ip);
  for (const ip of ['8.8.8.8', '2606:4700:4700::1111']) assert.equal(publicMediaAddress(ip), true, ip);
  let requestCount = 0;
  let nextStatus = 200;
  const { call, dir } = await media(t, {
    resolve: async hostname => hostname === 'mixed.test'
      ? [{ address: '8.8.8.8', family: 4 }, { address: '127.0.0.1', family: 4 }]
      : [{ address: '8.8.8.8', family: 4 }],
    request(url, options, onResponse) {
      requestCount++;
      assert.equal(url.hostname, 'cdn.test');
      assert.ok(!options.headers.Authorization && !options.headers.Cookie);
      options.lookup('cdn.test', { all: true }, (error, addresses) => {
        assert.equal(error, null);
        assert.deepEqual(addresses, [{ address: '8.8.8.8', family: 4 }]);
      });
      const upstream = Readable.from([png]);
      upstream.statusCode = nextStatus;
      upstream.headers = { location: 'not-followed', 'content-type': 'text/plain' };
      queueMicrotask(() => onResponse(upstream));
      return new EventEmitter();
    },
  });
  const send = url => call('/media/import', { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url }) });
  for (const url of ['http://cdn.test/image', 'https://localhost/image', 'https://mixed.test/image', 'https://cdn.test:8899/image'])
    assert.equal((await send(url)).status, 422);
  assert.equal(requestCount, 0);
  nextStatus = 302;
  const refusal = await send('https://cdn.test/image?token=private');
  assert.equal(refusal.status, 422);
  assert.doesNotMatch(await refusal.text(), /private|not-followed/);
  assert.equal(requestCount, 1);
  nextStatus = 200;
  const response = await send('https://cdn.test/image?token=private');
  assert.equal(response.status, 201);
  assert.equal((await response.json()).mime, 'image/png');
  assert.equal(requestCount, 2);
  assert.equal((await readdir(dir)).length, 1);
});

test('过期暂存清理、失败写入无残留、DNS 卡住时响应取消', async t => {
  const { dir, restart } = await media(t);
  const orphan = dir + '/.upload-' + 'a'.repeat(48);
  await writeFile(orphan, png);
  const expired = new Date(Date.now() - 7200_000);
  await utimes(orphan, expired, expired);
  await restart();
  assert.deepEqual(await readdir(dir), []);
  const store = await openMediaStore(dir, png.length);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(store.put(png, controller.signal));
  const late = new AbortController();
  let checkpoints = 0;
  const throwIfAborted = late.signal.throwIfAborted.bind(late.signal);
  late.signal.throwIfAborted = () => { if (++checkpoints === 2) late.abort(); throwIfAborted(); };
  await assert.rejects(store.put(png, late.signal), { name: 'AbortError' });
  assert.equal(checkpoints, 2);
  await assert.rejects(store.put(Buffer.from('bad'), new AbortController().signal));
  assert.deepEqual(await readdir(dir), []);
  const dns = new AbortController();
  const operation = importMediaBytes('https://cdn.test/image', { maxBytes: 100, signal: dns.signal,
    resolve: () => new Promise(() => {}) });
  await delay(10);
  dns.abort();
  await assert.rejects(operation, { name: 'AbortError' });
});

test('媒体服务默认允许二十四个请求，环境变量可调整共享上限', async t => {
  const prior = process.env.MEDIA_MAX_CONCURRENT;
  t.after(() => {
    if (prior === undefined) delete process.env.MEDIA_MAX_CONCURRENT;
    else process.env.MEDIA_MAX_CONCURRENT = prior;
  });
  for (const limit of [24, 2]) {
    if (limit === 24) delete process.env.MEDIA_MAX_CONCURRENT;
    else process.env.MEDIA_MAX_CONCURRENT = String(limit);
    const gate = Promise.withResolvers();
    const pending = [];
    let active = 0;
    const { call } = await media(t, { resolve: async () => {
      active++;
      await gate.promise;
      return [{ address: '127.0.0.1', family: 4 }];
    } });
    try {
      for (let i = 0; i < limit; i++) pending.push(call('/media/import', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"url":"https://cdn.test/a"}',
      }));
      for (let i = 0; active < limit && i < 200; i++) await delay(10);
      assert.equal(active, limit);
      assert.equal((await call('/media/assets/' + 'a'.repeat(48))).status, 503);
    } finally { gate.resolve(); }
    for (const result of await Promise.all(pending)) assert.notEqual(result.status, 503);
  }
});

test('远程 768×1024 PNG 实际转成 WebP，重启可读可删，上传大图等比缩放', async t => {
  const sharp = createRequire(new URL('../server/package.json', import.meta.url))('sharp');
  const raw = { width: 768, height: 1024, channels: 3 };
  const original = await sharp(randomBytes(raw.width * raw.height * 3), { raw }).png().toBuffer();
  const { call, dir, restart } = await media(t, {
    resolve: async () => [{ address: '8.8.8.8', family: 4 }],
    request(url, options, respond) {
      const upstream = Readable.from([original]);
      upstream.statusCode = 200;
      upstream.headers = { 'content-type': 'image/png' };
      queueMicrotask(() => respond(upstream));
      return new EventEmitter();
    },
  });
  const imported = await call('/media/import', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'https://cdn.test/photo.png' }) });
  assert.equal(imported.status, 201);
  const record = await imported.json();
  const path = '/media/assets/' + record.assetId;
  const stored = await readFile(dir + '/' + record.assetId + '.webp');
  assert.deepEqual(record, { assetId: record.assetId, mime: 'image/webp', width: 768, height: 1024, bytes: stored.length });
  assert.ok(stored.length < original.length / 2);
  t.diagnostic('PNG ' + original.length + ' bytes → WebP ' + stored.length + ' bytes');
  assert.equal((await sharp(stored).metadata()).format, 'webp');
  await restart();
  const response = await call(path);
  assert.equal(response.headers.get('content-type'), 'image/webp');
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), stored);
  assert.equal((await call(path, { method: 'DELETE' })).status, 200);
  assert.deepEqual(await readdir(dir), []);
  for (const width of [1600, 320]) {
    const photo = await sharp(original).resize(width, width / 2, { fit: 'fill' }).png().toBuffer();
    const result = await (await call('/media/assets', { method: 'POST', body: form(photo) })).json();
    assert.equal(result.mime, 'image/webp');
    assert.equal(result.width, Math.min(width, 1024));
    assert.equal(result.height, result.width / 2);
  }
});

test('Vision 保留原始编码及 1536px，普通上传仍缩至 1024px', async t => {
  const sharp = createRequire(new URL('../server/package.json', import.meta.url))('sharp');
  const { call, restart } = await media(t);
  const image = width => sharp({ create: { width, height: 100, channels: 3, background: 'red' } }).jpeg().toBuffer();
  const jpeg = await image(1536);
  const upload = (path, bytes) => call(path, { method: 'POST', body: form(bytes, 'image/jpeg') });
  const vision = '/media/assets?profile=vision';
  assert.equal((await call(vision, { method: 'OPTIONS' }, false)).headers.get('Access-Control-Allow-Methods'), 'POST, OPTIONS');
  const uploaded = await upload(vision, jpeg);
  assert.equal(uploaded.status, 201);
  const { assetId, width, height, mime } = await uploaded.json();
  assert.deepEqual([width, height, mime], [1536, 100, 'image/jpeg']);
  await restart();
  assert.deepEqual(Buffer.from(await (await call('/media/assets/' + assetId)).arrayBuffer()), jpeg);
  const regular = await (await upload('/media/assets', jpeg)).json();
  assert.equal(regular.width, 1024);
  assert.equal(regular.mime, 'image/webp');
  assert.equal((await upload(vision, await image(1537))).status, 415);
  assert.equal((await upload(vision, png)).status, 415);
});
