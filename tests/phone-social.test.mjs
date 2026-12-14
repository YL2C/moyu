import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { db } from '../js/db.js';
import { captureVaultRecords, restoreVaultRecords } from '../js/vault-data.js';
import { createPhoneContextAdapter } from '../js/phone/context-adapter.js';
import { createPhoneStorageAdapter } from '../js/phone/storage-adapter.js';
import { createPhoneImageAdapter } from '../js/phone/image-adapter.js';
import { listSocialPosts, publishSocialPost, triggerSocialRole, weiboTrends } from '../js/phone/social-service.js';

globalThis.document = { getElementById: () => null };
const image = description => ({ type: 'image', description, generationStatus: 'idle' });
const aset = 'a'.repeat(48);
async function spaceFixture(t, key) {
  const context = createPhoneContextAdapter();
  const storage = createPhoneStorageAdapter({ context });
  t.after(() => storage.dispose());
  const storyId = key + '-story';
  const headId = key + '-head';
  await db.put('stories', { id: storyId, title: key, headId, protagonist: { name: '阿真' } });
  await db.put('nodes', { id: headId, storyId, role: 'assistant', status: 'done', text: '今夜有灯会' });
  const spaceId = await storage.warmSpace({ hostStoryId: storyId });
  await storage.put('contact', { schemaVersion: 1, id: 'friend', spaceId, sourceType: 'custom', displayName: '好友' });
  const space = await storage.readSpace(spaceId);
  return { context, storage, storyId, spaceId, space };
}

test('微博话题与热搜、转发的原子计数、互动和前缀倒序分页', async t => {
  const { storage, spaceId, space } = await spaceFixture(t, '微博');
  const publish = (input, time) => publishSocialPost(storage, { space, platform: 'weibo', text: '来看 #灯会#', ...input }, time);
  const original = await publish({ topics: '灯会，夜景', verified: true, hotRank: 2 }, 1);
  await publish({ text: '另一条大消息', topics: ['大事'], hotRank: 1 }, 2);
  await publishSocialPost(storage, { space, platform: 'rednote', text: '笔记', title: '插在微博中间' }, 3);
  const repost = { id: 'post-forward', text: '转给大家', author: space.phoneIdentityId, createdAt: 4 };
  await Promise.all([storage.repostWeibo(original, repost), storage.repostWeibo(original, repost)]);
  await storage.interactWithPost(original, { author: 'friend', like: true,
    comment: { id: 'comment', text: '下次一起去', createdAt: 5 } });
  const latest = await storage.read('post', spaceId, original.id);
  assert.equal(latest.reposts, 1);
  assert.deepEqual(latest.topics, ['灯会', '夜景']);
  assert.equal(latest.verified, true);
  assert.deepEqual(latest.likes, ['friend']);
  assert.equal(latest.comments[0].text, '下次一起去');
  const first = await listSocialPosts(storage, { spaceId, platform: 'weibo', limit: 2 });
  assert.deepEqual(first.items.map(row => row.repostOf), [original.id]);
  const rest = await listSocialPosts(storage, { spaceId, platform: 'weibo', cursor: first.nextCursor });
  assert.deepEqual(rest.items.map(row => row.createdAt), [2, 1]);
  assert.deepEqual(weiboTrends(rest.items).map(row => row.topic), ['大事', '灯会', '夜景']);
});

test('跨世界主角和角色卡冻结，路人关系保留且来源失效可降级', async t => {
  const { storage, context, storyId, spaceId } = await spaceFixture(t, '宿主');
  const hostBefore = await db.get('stories', storyId);
  const origin = { id: '異世界', title: '远方', headId: 'origin-a',
    protagonist: { name: '客人', note: '说话简练' }, cards: [{ id: 'guide', name: '向导', base: '熟悉港口' }] };
  await db.put('stories', origin);
  await db.put('nodes', { id: origin.headId, storyId: origin.id, role: 'assistant', text: '船离港', status: 'done' });
  assert.ok((await context.listStories(storyId)).some(row => row.id === origin.id));
  for (const entity of await context.listEntities(origin.id)) {
    const binding = await context.bindSource({ storyId: origin.id, sourceType: entity.sourceType, entityId: entity.id, hostStoryId: storyId });
    const contact = await storage.put('contact', { schemaVersion: 1, id: entity.id, spaceId, sourceType: entity.sourceType,
      sourceStoryId: origin.id, sourceEntityId: entity.id, displayName: entity.name, sourceBinding: binding,
      relationMode: 'stranger', relationNote: '码头偶遇' });
    assert.equal(contact.sourceBinding.sourceCutoffNodeId, origin.headId);
    assert.equal((await context.resolveContact({ contact })).status, 'ready');
    assert.ok(contact.sourceBinding.profileAtFreeze);
  }
  await db.delStory(origin.id);
  const contact = await storage.read('contact', spaceId, 'protagonist');
  const degraded = await context.resolveContact({ host: { storyId }, contact });
  assert.equal(degraded.status, 'unavailable');
  assert.equal(degraded.relationMode, 'stranger');
  assert.equal(degraded.relationNote, '码头偶遇');
  assert.match(degraded.profile, /说话简练/);
  assert.equal(degraded.frozenText, undefined);
  assert.deepEqual(await db.get('stories', storyId), hostBefore);
});

test('切换马甲后会话仍归原身份，互动由当前身份单独计数', async t => {
  const { storage, spaceId, space } = await spaceFixture(t, '隔离');
  const oldThread = await storage.ensurePrivateThread(spaceId, 'friend');
  const old = await publishSocialPost(storage, { space, platform: 'rednote', title: '原身份笔记', text: '留档' });
  await storage.interactWithPost(old, { author: space.phoneIdentityId, collect: true, like: true });
  const newSpace = await storage.createIdentity(spaceId, '小号');
  const newThread = await storage.ensurePrivateThread(spaceId, 'friend');
  assert.notEqual(newThread.id, oldThread.id);
  assert.equal((await storage.read('thread', spaceId, oldThread.id)).ownerIdentityId, space.phoneIdentityId);
  const stale = { schemaVersion: 1, id: 'stale-msg', spaceId, threadId: oldThread.id, senderId: space.phoneIdentityId,
    direction: 'outgoing', origin: 'user', status: 'done', type: 'text', text: '不能串入旧会话', createdAt: 2 };
  await assert.rejects(storage.appendMessage(stale), /身份已切换/);
  await assert.rejects(storage.interactWithPost(old, { author: space.phoneIdentityId, expectedIdentity: space.phoneIdentityId, like: false }),
    /身份已切换/);
  await storage.interactWithPost(old, { author: newSpace.phoneIdentityId, collect: true, like: true });
  await storage.interactWithPost(old, { author: newSpace.phoneIdentityId, collect: false });
  const post = await storage.read('post', spaceId, old.id);
  assert.deepEqual(post.collectedBy, [space.phoneIdentityId]);
  assert.deepEqual(post.likes, [space.phoneIdentityId, newSpace.phoneIdentityId]);
  assert.equal(post.collectCount, 1);
  const newPost = await publishSocialPost(storage, { space: newSpace, platform: 'weibo', text: '小号微博' });
  assert.equal(newPost.author, newThread.ownerIdentityId);
  await storage.switchIdentity(spaceId, space.phoneIdentityId);
  assert.equal((await storage.ensurePrivateThread(spaceId, 'friend')).id, oldThread.id);
});

test('角色帖子和小红书画廊沿用生图、嵌套评论及 Vault 全量恢复', async t => {
  const { storage, context, spaceId, space } = await spaceFixture(t, '画廊');
  const prompts = [];
  const api = { generateText: async (_, request) => {
    assert.equal(request.spaceId, spaceId);
    const data = JSON.parse(request.messages[0].content);
    prompts.push(data);
    if (data.action === 'like') return { text: '{"like":true}' };
    if (data.action === 'comment') return { text: '{"text":"好看"}' };
    return { text: JSON.stringify({ title: '角色笔记', text: '一起看花', topics: ['花市'], images: ['一簇花', '插花'] }) };
  } };
  const example = { adapters: { api, storage, context }, space, platform: 'rednote', contactId: 'friend' };
  await triggerSocialRole({ ...example, action: 'post' });
  const feed = await listSocialPosts(storage, { spaceId, platform: 'rednote' });
  const post = feed.items[0];
  assert.deepEqual(post.media, []);
  assert.deepEqual(post.gallery.map(slot => slot.description), ['一簇花', '插花']);
  await triggerSocialRole({ ...example, action: 'comment', post });
  const reply = (await storage.read('post', spaceId, post.id)).comments[0];
  await storage.interactWithPost(post, { author: space.phoneIdentityId, collect: true,
    comment: { id: 'reply', replyToId: reply.id, text: '多谢', createdAt: Date.now() } });
  assert.equal(prompts[0].platform, 'rednote');

  const imported = [];
  const controller = new AbortController();
  t.after(() => controller.abort());
  const media = { getSettings: async () => ({}), importUrl: async url => { imported.push(url); return { assetId: aset }; } };
  const images = createPhoneImageAdapter({ storage, media, spaceId, signal: controller.signal });
  await images.saveSettings({ provider: 'siliconflow', baseUrl: 'https://fake.fixture.test', model: 'Kwai-Kolors/Kolors', apiKey: 'fixture' });
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    assert.equal(JSON.parse(init.body).prompt, '插花');
    return Response.json({ images: [{ url: 'https://fake.fixture.test/signed-only' }] });
  });
  await images.start({ kind: 'post', platform: 'rednote', spaceId, id: post.id, createdAt: post.createdAt, index: 1 });
  assert.equal(imported.length, 1);
  const weibo = await publishSocialPost(storage, { space, platform: 'weibo', text: '微博配图', media: [image('灯会')] });
  const records = await captureVaultRecords();
  const serialized = records.map(row => new TextDecoder().decode(row.bytes)).join('\n');
  assert.ok(!serialized.includes('signed-only'));
  await restoreVaultRecords(records, 'all');
  const restored = await storage.read('post', spaceId, post.id);
  assert.equal(restored.gallery[1].assetId, aset);
  assert.equal(restored.gallery[0].generationStatus, 'idle');
  assert.equal(restored.collectCount, 1);
  assert.equal(restored.comments[1].replyToId, reply.id);
  assert.deepEqual((await storage.read('post', spaceId, weibo.id)).topics, []);
});
