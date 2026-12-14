import 'fake-indexeddb/auto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../js/db.js';
import { createPhoneContextAdapter } from '../js/phone/context-adapter.js';
import { createPhoneApiAdapter } from '../js/phone/api-adapter.js';
import { createPhoneMediaAdapter } from '../js/phone/media-adapter.js';

test('Context 区分无 id 主角和角色卡，绑定稳定节点且只保留引用', async () => {
  const story = { id: 'source', title: '来源', headId: 'draft', protagonist: { name: '主角' }, cards: [{ id: 'c', name: '客人' }] };
  await db.put('stories', story);
  await db.put('nodes', { id: 'stable', storyId: 'source', role: 'assistant', text: '来源正文', status: 'done' });
  await db.put('nodes', { id: 'draft', storyId: 'source', parentId: 'stable', role: 'assistant', status: 'streaming' });
  const context = createPhoneContextAdapter();
  const host = await context.readHost('source');
  assert.equal(host.nodeId, 'stable');
  assert.equal(host.protagonist.name, '主角');
  const protagonist = await context.bindSource({ storyId: 'source', sourceType: 'protagonist' });
  const card = await context.bindSource({ storyId: 'source', sourceType: 'card', entityId: 'c' });
  assert.equal(protagonist.sourceEntityId, 'protagonist');
  assert.equal(card.sourceEntityId, 'card:c');
  assert.equal(card.sourceCutoffNodeId, 'stable');
  assert.ok(!JSON.stringify(card).includes('来源正文'));
  assert.deepEqual(await db.get('stories', 'source'), story);
  assert.equal((await context.resolveContact({ host, contact: { displayName: '客人', sourceBinding: card } })).status, 'ready');
});

test('API Adapter 未配置连接时不创建请求或后台任务', async () => {
  const api = createPhoneApiAdapter();
  const request = { spaceId: 'free', hostStoryId: null, messages: [{ role: 'user', content: '你好' }] };
  await assert.rejects(api.streamText(request), /配置墨游 API/);
  await assert.rejects(api.startTextTask('free.1', request), /配置墨游 API/);
  assert.equal(await api.getTextTask('free.1'), null);
});

test('Media 仅带头认证，页面对象 URL 共享，并在释放/退出/晚到时回收', async t => {
  const previous = { fetch: globalThis.fetch, create: URL.createObjectURL, revoke: URL.revokeObjectURL };
  t.after(() => {
    globalThis.fetch = previous.fetch;
    URL.createObjectURL = previous.create;
    URL.revokeObjectURL = previous.revoke;
  });
  const id = '1'.repeat(48);
  let finish;
  let requests = 0;
  let created = 0;
  const revoked = [];
  URL.createObjectURL = () => 'blob:phone-' + ++created;
  URL.revokeObjectURL = value => revoked.push(value);
  const token = 'K'.repeat(40);
  globalThis.fetch = (url, init) => {
    assert.equal(url, 'https://media.test/media/assets/' + id);
    assert.equal(init.headers.Authorization, 'Bearer ' + token);
    assert.equal(init.credentials, 'omit');
    requests++;
    return new Promise(resolve => { finish = () => resolve(new Response('fixture', { headers: { 'Content-Type': 'image/png' } })); });
  };
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const media = createPhoneMediaAdapter();
  await media.saveSettings({ url: 'https://media.test', token });
  const one = media.acquireImage(id);
  const two = media.acquireImage(id);
  while (!finish) await flush();
  finish();
  const [a, b] = await Promise.all([one, two]);
  assert.equal(requests, 1);
  a.release();
  b.release();
  assert.deepEqual(revoked, []);
  assert.equal(a.url, b.url);
  const remounted = media.acquireCachedImage(id);
  assert.equal(remounted?.url, a.url);
  remounted.release();
  assert.equal(requests, 1);
  media.dispose();
  assert.deepEqual(revoked, [a.url]);
  assert.equal(media.acquireCachedImage(id), null);

  finish = null;
  const newView = createPhoneMediaAdapter();
  const pending = newView.acquireImage(id);
  while (!finish) await flush();
  newView.dispose();
  finish();
  await assert.rejects(pending);
  assert.equal(created, 1);
});

test('会话缓存最多 80 张，命中更新顺序，释放最久未使用的 URL', async t => {
  const media = createPhoneMediaAdapter();
  await media.saveSettings({ url: 'https://media.test', token: 'm'.repeat(40) });
  const id = i => i.toString(16).padStart(48, '0');
  const revoke = t.mock.method(URL, 'revokeObjectURL');
  t.mock.method(globalThis, 'fetch', async () => new Response('image', { headers: { 'Content-Type': 'image/png' } }));
  const urls = [];
  for (let i = 0; i < 80; i++) {
    const handle = await media.acquireImage(id(i));
    urls.push(handle.url);
    handle.release();
  }
  media.acquireCachedImage(id(0)).release();
  (await media.acquireImage(id(80))).release();
  assert.deepEqual(revoke.mock.calls.map(call => call.arguments[0]), [urls[1]]);
  assert.equal(media.acquireCachedImage(id(1)), null);
  assert.equal(media.acquireCachedImage(id(0)).url, urls[0]);
  media.dispose();
  assert.equal(revoke.mock.callCount(), 81);
});

test('媒体导入超时与 502 可恢复，主动取消后停止重试', async t => {
  const media = createPhoneMediaAdapter();
  await media.saveSettings({ url: 'https://media.test', token: 'm'.repeat(40) });
  const controller = new AbortController();
  let attempts = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    attempts++;
    if (attempts === 1) throw new DOMException('Timeout', 'TimeoutError');
    if (attempts === 2) return new Response('', { status: 502 });
    if (attempts === 3) return Response.json({ assetId: 'b'.repeat(48) });
    controller.abort();
    throw controller.signal.reason;
  });
  const url = 'https://cdn.test/photo';
  assert.equal((await media.importUrl(url)).assetId, 'b'.repeat(48));
  await assert.rejects(media.importUrl(url, { signal: controller.signal }), { name: 'AbortError' });
  assert.equal(attempts, 4);
  media.dispose();
});

test('全部缓存均有引用时延迟淘汰，直到最后一个引用释放', async t => {
  const media = createPhoneMediaAdapter();
  await media.saveSettings({ url: 'https://media.test', token: 'm'.repeat(40) });
  const revoke = t.mock.method(URL, 'revokeObjectURL');
  t.mock.method(globalThis, 'fetch', async () => new Response('image', { headers: { 'Content-Type': 'image/png' } }));
  const handles = await Promise.all(Array.from({ length: 81 }, (_, i) => media.acquireImage(String(i).padStart(48, '0'))));
  const extra = media.acquireCachedImage('0'.repeat(48));
  handles[0].release();
  assert.equal(revoke.mock.callCount(), 0);
  extra.release();
  assert.deepEqual(revoke.mock.calls.map(call => call.arguments[0]), [handles[0].url]);
  media.dispose();
});

test('三次重试耗尽后保留最后一次网络错误并隐藏临时链接及口令', async t => {
  const media = createPhoneMediaAdapter();
  const token = 'm'.repeat(40);
  await media.saveSettings({ url: 'https://media.test', token });
  let attempts = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    if (++attempts < 4) return new Response('', { status: 503 });
    throw new TypeError('Network connection lost https://cdn.test/?secret=1 ' + token);
  });
  await assert.rejects(media.importUrl('https://cdn.test/photo'), error => {
    assert.match(error.message, /TypeError.*Network connection lost/);
    assert.ok(!error.message.includes(token) && !error.message.includes('secret'));
    return true;
  });
  assert.equal(attempts, 4);
  media.dispose();
});
