import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { db } from '../js/db.js';
import { captureVaultRecords, restoreVaultRecords } from '../js/vault-data.js';
import { createPhoneContextAdapter } from '../js/phone/context-adapter.js';
import { createPhoneStorageAdapter } from '../js/phone/storage-adapter.js';
import { generatedJSON } from '../js/phone/generated-json.js';
import { parseCommunityBatch, refreshCommunity } from '../js/phone/community-service.js';

globalThis.document = { getElementById: () => null };

const world = '每年港口都有灯节';
const actor = { nickname: '港口报摊', title: '街坊', verified: true };
const fence = '\x60\x60\x60';
const controller = () => new AbortController();
const noAbort = () => controller().signal;

async function fixture(t, storyId) {
  const context = createPhoneContextAdapter();
  const storage = createPhoneStorageAdapter({ context });
  t.after(() => storage.dispose());
  await db.put('stories', { id: storyId, world, title: '港口', protagonist: { name: '你' },
    cards: [{ id: 'a', name: '阿蓝' }, { id: 'b', name: '阿茶' }] });
  const id = await storage.warmSpace({ hostStoryId: storyId });
  const space = await storage.readSpace(id);
  await storage.syncHostContacts(space, noAbort());
  const [a, b] = (await storage.list('contact', { spaceId: id })).items.filter(row => row.sourceType === 'card');
  return { storage, context, space, roles: [a.id, b.id] };
}
function batch(platform, roles, suffix = '') {
  const [a, b] = roles;
  const count = platform === 'weibo' ? 3 : platform === 'rednote' ? 4 : 2;
  const posts = Array.from({ length: count }, (_, i) => ({
    ...(i === 0 || platform === 'moments' ? { author: a } : { actor }),
    title: '笔记' + i, text: '灯节内容' + suffix + i, topics: ['灯市'],
    ...(platform !== 'moments' && { images: [{ description: '沿岸灯火', ratio: '3:4' }] }),
    likes: platform === 'moments' ? [b] : [],
    comments: platform === 'moments' ? [{ author: b, text: '等我一起去' }]
      : [{ author: b, text: '人多吗' }, { actor: { nickname: '港口路人' }, text: '已经开场了' }],
  }));
  const hot = Array.from({ length: 5 }, (_, i) => ({ title: '词条' + i, topic: '灯市', score: i === 0 ? '9000' : null }));
  return { posts, ...(platform === 'weibo' && { hot }) };
}

test('JSON 容错处理围栏与解释，非法核心结构不能从子对象挽救', () => {
  assert.deepEqual(generatedJSON('对象如下。\n' + fence + 'json\n{"text":"] 内嵌字符"}\n' + fence), { text: '] 内嵌字符' });
  assert.deepEqual(generatedJSON('以下是结果：\n[{"text":"嗯"}]\n解释。'), [{ text: '嗯' }]);
  assert.throws(() => generatedJSON('说明 {"posts":[{"text":"只是一部分"}]'), /格式异常/);
  assert.throws(() => generatedJSON(fence + 'json\n{"posts":[1,]}\n' + fence), /格式异常/);
  const platform = 'weibo';
  const roles = ['a', 'b'];
  const example = batch(platform, roles);
  const parsed = parseCommunityBatch(JSON.stringify(example), { platform, roleIds: roles, batchId: 'local' });
  assert.equal(parsed.hot[0].score, 9000);
  assert.equal(parsed.hot[0].badge, '爆');
  assert.equal(parsed.posts[1].actor.nickname, '港口报摊');
  assert.equal(parsed.posts[1].media[0].assetId, undefined);
  example.posts[1].comments[0].author = 'unknown';
  assert.throws(() => parseCommunityBatch(JSON.stringify(example), { platform, roleIds: roles, batchId: 'local' }), /作者编号/);
});

test('三端分别只发一次请求，作者快照、热搜、图槽、互评与 Vault 同批落盘', async t => {
  const { storage, space, roles, context } = await fixture(t, 'live-community');
  const inserted = [];
  storage.subscribeNewImageSlots(ref => inserted.push(ref));
  for (const platform of ['weibo', 'rednote', 'moments']) {
    let calls = 0;
    const api = { generateText: async (id, request, options) => {
      calls++;
      assert.ok(id);
      assert.equal(options.singleRequest, true);
      const prompt = JSON.parse(request.messages[0].content);
      assert.equal(prompt.world, world);
      assert.equal(prompt.platform, platform);
      return { text: '按你的要求：\n' + fence + 'json\n' + JSON.stringify(batch(platform, roles)) + '\n' + fence };
    } };
    const out = await refreshCommunity({ storage, adapters: { storage, api, context }, space, platform, signal: noAbort() });
    assert.equal(calls, 1);
    assert.equal(out.posts.length, { weibo: 3, rednote: 4, moments: 2 }[platform]);
    if (platform === 'weibo') assert.equal((await storage.readSpace(space.id)).weiboHot.batchId, out.batchId);
    if (platform === 'rednote') assert.equal(out.posts[1].gallery[0].ratio, 0.75);
    if (platform === 'moments') assert.deepEqual(out.posts[0].likes, [roles[1]]);
  }
  assert.equal((await storage.list('contact', { spaceId: space.id })).items.length, 3);
  assert.equal(inserted.length, 0);
  const snapshot = await captureVaultRecords();
  await restoreVaultRecords(snapshot, 'all');
  assert.equal((await storage.list('post', { spaceId: space.id })).items.length, 9);
  assert.equal((await storage.readSpace(space.id)).weiboHot.entries.length, 5);
  await storage.updateSpace(space.id, { prefs: { imageAuto: false, imageAutoApps: { rednote: true } } });
  for (const platform of ['weibo', 'rednote']) {
    const api = { generateText: async () => ({ text: JSON.stringify(batch(platform, roles)) }) };
    await refreshCommunity({ adapters: { storage, api, context }, space, platform, signal: noAbort() });
  }
  assert.equal(inserted.length, 4);
  assert.ok(inserted.every(ref => ref.platform === 'rednote'));
});

test('双触发合并，取消后迟到响应不会写入，索引碰撞与坏 JSON 均零部分写入', async t => {
  const { storage, space, roles, context } = await fixture(t, 'batch-races');
  let settle, started;
  const call = new Promise(resolve => { started = resolve; });
  let count = 0;
  const api = { generateText: async () => {
    count++;
    if (count === 1) return new Promise(resolve => { settle = resolve; started(); });
    return { text: JSON.stringify(batch('weibo', roles, '成功轮')) };
  } };
  const first = controller();
  const options = { adapters: { storage, context, api }, platform: 'weibo', space };
  const running = refreshCommunity({ ...options, signal: first.signal });
  await call;
  assert.equal(await refreshCommunity({ ...options, signal: noAbort() }), null);
  assert.equal(count, 1);
  first.abort();
  await assert.rejects(running, { name: 'AbortError' });
  const current = await refreshCommunity({ ...options, signal: noAbort() });
  settle({ text: JSON.stringify(batch('weibo', roles, '过期轮')) });
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.ok((await storage.list('post', { spaceId: space.id })).items.every(post => post.text.includes('成功轮')));
  assert.equal((await storage.readSpace(space.id)).weiboHot.batchId, current.batchId);
  const malformed = { generateText: async () => ({ text: '解释：{"hot":[],"posts":[{"text":"坏 JSON"}]' }) };
  await assert.rejects(refreshCommunity({ ...options, adapters: { storage, context, api: malformed }, signal: noAbort() }), /格式异常/);
  const existing = current.posts[0];
  await assert.rejects(storage.putCommunityBatch({ spaceId: space.id, identity: space.phoneIdentityId, platform: 'weibo',
    batchId: 'collision', posts: [{ ...existing, id: 'valid-first' }, existing], hot: current.hot, signal: noAbort() }), /已保存/);
  assert.equal((await storage.list('post', { spaceId: space.id })).items.length, 3);
  assert.equal((await storage.readSpace(space.id)).weiboHot.batchId, current.batchId);
});

test('角色同步幂等，保留个人字段与隐藏标记，可主动恢复', async t => {
  const { space, storage } = await fixture(t, 'roster');
  const contacts = () => storage.list('contact', { spaceId: space.id });
  const first = (await contacts()).items.find(row => row.sourceEntityId === 'card:a');
  assert.equal(first.sourceBinding.sourceCutoffNodeId, null);
  const updated = await storage.put('contact', { ...first, displayName: '我的别名', relationNote: '备注',
    roleConnectionId: '我的线路', avatarAssetId: 'a'.repeat(48) });
  await storage.setHostContactHidden(space.id, first.id, true);
  await db.updateStory('roster', story => ({ ...story, cards: [...story.cards.map(card => ({ ...card, name: '新名' })), { id: 'c', name: '新角色' }] }));
  await Promise.all([storage.syncHostContacts(space, noAbort()), storage.syncHostContacts(space, noAbort())]);
  assert.equal((await contacts()).items.length, 4);
  assert.deepEqual(await storage.read('contact', space.id, first.id), updated);
  assert.deepEqual((await storage.readSpace(space.id)).hiddenHostCards, ['card:a']);
  await restoreVaultRecords(await captureVaultRecords(), 'all');
  await storage.syncHostContacts(space, noAbort());
  assert.deepEqual((await storage.readSpace(space.id)).hiddenHostCards, ['card:a']);
  await storage.setHostContactHidden(space.id, first.id, false);
  assert.deepEqual((await storage.readSpace(space.id)).hiddenHostCards, []);
});
