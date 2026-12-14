import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { db, phoneImageLocal, readMigrationDatabase } from '../js/db.js';
import { exportMigration, openMigration } from '../js/migration.js';
import { captureVaultRecords, restoreVaultRecords } from '../js/vault-data.js';
import { createPhoneStorageAdapter } from '../js/phone/storage-adapter.js';
import { createPhoneImageAdapter } from '../js/phone/image-adapter.js';
import { createPhoneMediaAdapter } from '../js/phone/media-adapter.js';
import { recordKey } from '../js/phone/model.js';

globalThis.document = { getElementById: () => null };

const upstream = 'https://upstream.fixture.test/v1';
const temporary = 'https://cdn.fixture.test/signed-preview.png?sig=fixture';
const key = 'fixture-secret-image-api-key';
const base64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aQ9kAAAAASUVORK5CYII=';
const assetId = 'a'.repeat(48);
const lateAsset = 'b'.repeat(48);
const localConfig = { provider: 'openai', baseUrl: upstream, apiKey: key, model: 'gpt-image-1' };
const idle = { type: 'image', description: '风中的灯笼', generationStatus: 'idle' };
const flush = () => new Promise(resolve => setTimeout(resolve, 5));
async function until(check) {
  for (let i = 0; i < 140; i++) {
    const value = await check();
    if (value) return value;
    await flush();
  }
  assert.fail('状态未如期更新');
}
function wait() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

async function fixture(t, storyId, media) {
  const life = new AbortController();
  const context = { readHost: async () => ({ title: storyId }) };
  const storage = createPhoneStorageAdapter({ context });
  await db.put('stories', { id: storyId, title: storyId });
  const spaceId = await storage.warmSpace({ hostStoryId: storyId });
  const owner = storage.getSpace(spaceId).phoneIdentityId;
  await storage.put('contact', { schemaVersion: 1, id: 'friend', spaceId, sourceType: 'custom', displayName: '友人' });
  const thread = await storage.ensurePrivateThread(spaceId, 'friend');
  const images = createPhoneImageAdapter({ storage, media, spaceId, signal: life.signal });
  t.after(() => { life.abort(); storage.dispose(); media.dispose?.(); });
  await images.saveSettings(localConfig);
  async function write(id, kind = 'message', image = idle) {
    const row = { schemaVersion: 1, id, spaceId, createdAt: Date.now(), media: [image] };
    if (kind === 'message') {
      Object.assign(row, { threadId: thread.id, senderId: 'friend', direction: 'incoming', status: 'done', type: 'image', origin: 'reply' });
      await storage.appendMessage(row);
    } else {
      Object.assign(row, { author: owner, platform: 'moments' });
      await storage.put(kind, row);
    }
    return { ...row, kind, index: 0 };
  }
  return { images, storage, spaceId, write, life };
}

test('永久媒体 ID 才可进入 KV / Vault / 迁移包，本机生图地址与 API Key 隔离', async t => {
  const media = createPhoneMediaAdapter();
  const { storage, images, write, spaceId } = await fixture(t, 'secure-images', media);
  await media.saveSettings({ url: 'https://media.fixture.test', token: 'm'.repeat(40) });
  const events = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    events.push(url);
    if (url === upstream + '/images/generations') {
      assert.equal(init.headers.Authorization, 'Bearer ' + key);
      return Response.json({ data: [{ ...(events.length === 1 ? { url: temporary } : { b64_json: base64 }) }] });
    }
    if (url.endsWith('/media/import')) assert.deepEqual(JSON.parse(init.body), { url: temporary });
    else {
      assert.ok(url.endsWith('/media/assets'));
      const file = init.body.get('file');
      assert.equal(file.type, 'image/png');
      assert.equal(Buffer.from(await file.arrayBuffer()).toString('base64'), base64);
    }
    return Response.json({ assetId, width: 10, height: 20 });
  });
  await storage.updateSpace(spaceId, { prefs: { imageStyles: { wechat: { prefix: '灯光', suffix: '' } } } });
  const first = await write('url-1');
  const second = await write('b64-2', 'post');
  await images.start(first);
  await images.start(second);
  assert.deepEqual(events, [upstream + '/images/generations', 'https://media.fixture.test/media/import',
    upstream + '/images/generations', 'https://media.fixture.test/media/assets']);
  for (const ref of [first, second]) {
    const slot = await storage.readImageSlot(ref);
    assert.equal(slot.generationStatus, 'ready');
    assert.equal(slot.assetId, assetId);
    assert.equal(slot.ratio, 0.5);
    assert.match(slot.generationAttemptId, /^[0-9a-f-]{36}$/);
    assert.ok(slot.generationStartedAt > 0);
  }
  const password = 'fixture-migration-password';
  const vault = await captureVaultRecords();
  const migration = await openMigration(await exportMigration(password), password);
  for (const values of [JSON.stringify(await readMigrationDatabase()), JSON.stringify(migration),
    vault.map(row => new TextDecoder().decode(row.bytes)).join('\n')]) {
    for (const secret of [key, upstream, temporary, base64]) assert.ok(!values.includes(secret));
    assert.ok(values.includes(assetId) && values.includes('灯光'));
  }
  await restoreVaultRecords(vault, 'all');
  assert.deepEqual(await phoneImageLocal.get(), localConfig);
  assert.equal((await storage.readImageSlot(first)).assetId, assetId);
  assert.deepEqual(await images.getSettings(), { provider: 'openai', model: 'gpt-image-1', baseUrl: upstream, hasKey: true });
  await assert.rejects(images.saveSettings({ ...localConfig, baseUrl: 'https://other.fixture.test', apiKey: '' }), /重新输入/);
});

test('同槽并发只发一次，取消和重试后迟到的媒体转存结果被清理', async t => {
  const transferWaiting = wait();
  const transferStarted = wait();
  const deleted = [];
  let transfers = 0;
  const media = {
    getSettings: async () => ({}),
    async importUrl() {
      if (++transfers === 1) { transferStarted.resolve(); return transferWaiting.promise; }
      return { assetId };
    },
    async delete(id) { deleted.push(id); },
  };
  const { images, storage, write } = await fixture(t, 'racing-images', media);
  t.mock.method(globalThis, 'fetch', async () => Response.json({ data: [{ url: temporary }] }));
  const ref = await write('racing');
  const first = images.start(ref);
  await transferStarted.promise;
  const old = await storage.readImageSlot(ref);
  assert.equal(old.generationStatus, 'generating');
  await images.start(ref);
  assert.equal(globalThis.fetch.mock.callCount(), 1);
  await images.cancel(ref, old.generationAttemptId);
  assert.equal((await storage.readImageSlot(ref)).generationError, 'cancelled');
  await images.start(ref, { aspectRatio: '3:4' });
  const current = await storage.readImageSlot(ref);
  assert.notEqual(current.generationAttemptId, old.generationAttemptId);
  assert.equal(current.assetId, assetId);
  assert.equal(current.generationAspectRatio, '3:4');
  transferWaiting.resolve({ assetId: lateAsset });
  await first;
  assert.deepEqual(await storage.readImageSlot(ref), current);
  assert.deepEqual(deleted, [lateAsset]);
});

test('未配置媒体时持久化指引，转存失败后允许手动重试', async t => {
  let configured = false;
  let transferOk = false;
  const media = { getSettings: async () => configured ? {} : null,
    async importUrl() { if (!transferOk) throw new Error(temporary); return { assetId }; } };
  const { images, storage, write } = await fixture(t, 'retry-images', media);
  const ref = await write('retry');
  t.mock.method(globalThis, 'fetch', async () => Response.json({ data: [{ url: temporary }] }));
  await images.start(ref);
  assert.equal(globalThis.fetch.mock.callCount(), 0);
  assert.equal((await storage.readImageSlot(ref)).generationError, 'media_not_configured');
  configured = true;
  await images.start(ref);
  const failed = await storage.readImageSlot(ref);
  assert.equal(failed.generationError, 'media_transfer_failed');
  assert.equal(failed.assetId, null);
  assert.ok(!JSON.stringify(failed).includes(temporary));
  transferOk = true;
  await images.start(ref);
  assert.equal((await storage.readImageSlot(ref)).assetId, assetId);
  assert.equal(globalThis.fetch.mock.callCount(), 2);
});

test('自动生图只订阅新插入有效槽位，失败不重跑，恢复和预热不触发历史', async t => {
  const media = { getSettings: async () => ({}), importUrl: async () => { throw new Error('fixture'); } };
  const { images, storage, write, spaceId, life } = await fixture(t, 'auto-images', media);
  t.mock.method(globalThis, 'fetch', async () => Response.json({ data: [{ url: temporary }] }));
  const old = await write('history');
  const orphan = await write('orphan');
  await storage.beginImageGeneration(orphan, { attemptId: 'restore-orphan', startedAt: Date.now(), automatic: false });
  assert.equal((await storage.readImageSlot(old)).generationStatus, 'idle');
  await storage.updateSpace(spaceId, { prefs: { imageAuto: true } });
  await storage.warmPage('message', { spaceId, threadId: old.threadId });
  const backup = await captureVaultRecords();
  await restoreVaultRecords(backup, 'all');
  images.watch(old, { signal: life.signal, onChange: () => {}, onError: assert.fail });
  images.watch(orphan, { signal: life.signal, onChange: () => {}, onError: assert.fail });
  await until(async () => (await storage.readImageSlot(orphan)).generationError === 'interrupted');
  assert.equal(globalThis.fetch.mock.callCount(), 0);
  const next = await write('new');
  await until(async () => (await storage.readImageSlot(next)).generationError === 'media_transfer_failed');
  const { kind, index, ...message } = next;
  await storage.appendMessage(message); // Relay replay of exactly the same insertion.
  await write('empty', 'post', { ...idle, description: '  ' });
  await storage.warmPage('message', { spaceId, threadId: old.threadId });
  await flush();
  assert.equal(globalThis.fetch.mock.callCount(), 1);
  assert.equal((await db.kvGet(recordKey('message', old))).media[0].generationStatus, 'idle');
});

test('503 重试仅重放媒体请求，URL 与二进制转存后正常落盘，读图也可恢复', async t => {
  const media = createPhoneMediaAdapter();
  const { storage, images, write } = await fixture(t, 'busy-media', media);
  await media.saveSettings({ url: 'https://media.fixture.test', token: 'm'.repeat(40) });
  let generations = 0;
  const hits = new Map();
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url.startsWith(upstream)) return Response.json({ data: [++generations === 1 ? { url: temporary } : { b64_json: base64 }] });
    const count = (hits.get(url) ?? 0) + 1;
    hits.set(url, count);
    if (count <= (url.endsWith('import') ? 2 : 1)) return new Response('', { status: 503 });
    if (init.method === 'GET') return new Response(Buffer.from(base64, 'base64'), { headers: { 'Content-Type': 'image/png' } });
    return Response.json({ assetId }, { status: 201 });
  });
  for (const id of ['busy-url', 'busy-upload']) {
    const ref = await write(id);
    await images.start(ref);
    assert.equal((await storage.readImageSlot(ref)).assetId, assetId);
  }
  (await media.acquireImage(assetId)).release();
  assert.equal(generations, 2);
  assert.deepEqual([...hits.values()], [3, 2, 2]);
});

test('自动生图与转存共用两个并发名额，队列中取消不请求供应商', async t => {
  const gate = wait();
  let started = 0, active = 0, peak = 0;
  const media = { getSettings: async () => ({}), async importUrl() {
    await gate.promise;
    active--;
    return { assetId };
  } };
  const { storage, images, write, spaceId } = await fixture(t, 'auto-queue', media);
  t.mock.method(globalThis, 'fetch', async () => {
    started++;
    peak = Math.max(peak, ++active);
    return Response.json({ data: [{ url: temporary }] });
  });
  await storage.updateSpace(spaceId, { prefs: { imageAuto: true } });
  const refs = [];
  for (let i = 0; i < 6; i++) refs.push(await write('queued-' + i));
  try {
    const slot = await until(async () => {
      const item = await storage.readImageSlot(refs[5]);
      return started >= 2 && item.generationStatus === 'generating' && item;
    });
    assert.equal(started, 2);
    await images.cancel(refs[5], slot.generationAttemptId);
  } finally { gate.resolve(); }
  for (const ref of refs.slice(0, 5)) await until(async () => (await storage.readImageSlot(ref)).assetId);
  assert.equal(started, 5);
  assert.equal(peak, 2);
});

test('上传遇断网、非用户中断和网关超时复用同一文件，不再次生图', async t => {
  const media = createPhoneMediaAdapter();
  const { storage, images, write } = await fixture(t, 'mobile-transfer', media);
  await media.saveSettings({ url: 'https://media.fixture.test', token: 'm'.repeat(40) });
  let generations = 0;
  const files = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url.startsWith(upstream)) {
      generations++;
      return Response.json({ data: [{ b64_json: base64 }] });
    }
    files.push(init.body.get('file'));
    if (files.length === 1) throw new TypeError('Failed to fetch');
    if (files.length === 2) throw new DOMException('Interrupted', 'AbortError');
    if (files.length === 3) return new Response('', { status: 504 });
    return Response.json({ assetId }, { status: 201 });
  });
  const ref = await write('mobile-upload');
  await images.start(ref);
  assert.equal((await storage.readImageSlot(ref)).assetId, assetId);
  assert.equal(generations, 1);
  assert.equal(files.length, 4);
  assert.ok(files[0] instanceof Blob && files.every(file => file === files[0]));
});
