import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { db } from '../js/db.js';
import { captureVaultRecords, restoreVaultRecords } from '../js/vault-data.js';
import { createPhoneContextAdapter } from '../js/phone/context-adapter.js';
import { createPhoneStorageAdapter } from '../js/phone/storage-adapter.js';
import { isPhoneKey } from '../js/phone/model.js';
import { generateChatReply, makeOutgoing, syncSelection, triggerMomentsReaction, triggerProactiveCheck } from '../js/phone/wechat-service.js';

globalThis.document = { getElementById: () => null };
const user = (id, storyId, parentId = null) => ({ id, storyId, parentId, role: 'user', text: '刚谈到这次的聚会' });
const chapter = (id, storyId, parentId) => ({ id, storyId, parentId, role: 'assistant', status: 'done',
  text: '剧情 ' + id, checkpoint: { upTo: 1, early: '此前已有约定' } });

async function setup(t, name) {
  const storyId = 'wechat-' + name;
  const nodes = [user(name + '-u', storyId), chapter(name + '-a', storyId, name + '-u'), chapter(name + '-b', storyId, name + '-u')];
  for (const node of nodes) await db.put('nodes', node);
  await db.put('stories', { id: storyId, title: name, headId: nodes[1].id, protagonist: { name: '我' },
    cards: [{ id: 'card1', name: '小林', voice: '嗨，说重点。' }] });
  const context = createPhoneContextAdapter();
  const storage = createPhoneStorageAdapter({ context });
  t.after(() => storage.dispose());
  const spaceId = await storage.warmSpace({ hostStoryId: storyId });
  const space = storage.getSpace(spaceId);
  for (const [id, displayName] of [['one', '小林'], ['two', '小宋']]) {
    const sourceBinding = id === 'one' ? await context.bindSource({ storyId, sourceType: 'card', entityId: 'card:card1', hostStoryId: storyId }) : null;
    await storage.put('contact', { schemaVersion: 1, id, spaceId, displayName,
      sourceType: sourceBinding ? 'card' : 'custom', sourceStoryId: sourceBinding?.sourceStoryId,
      sourceEntityId: sourceBinding?.sourceEntityId, sourceBinding });
  }
  return { storage, context, spaceId, space, storyId, nodes };
}

test('私聊和群聊 AI 消息、引用、未读、重放去重与倒序分页', async t => {
  const env = await setup(t, 'chat');
  const { storage, spaceId, space } = env;
  const [thread, duplicate] = await Promise.all([
    storage.ensurePrivateThread(spaceId, 'one'), storage.ensurePrivateThread(spaceId, 'one'),
  ]);
  assert.equal(thread.id, duplicate.id);
  assert.deepEqual(thread.memberIds, [space.phoneIdentityId, 'one']);
  const group = await storage.put('thread', { schemaVersion: 1, type: 'group', title: '聚会群', id: 'party',
    spaceId, ownerIdentityId: space.phoneIdentityId, memberIds: [space.phoneIdentityId, 'one', 'two'], pinnedAt: 12 });
  assert.equal(group.pinnedAt, 12);
  for (const chat of [thread, group]) {
    const outgoing = makeOutgoing({ space, thread: chat, body: '什么时候出发？' });
    await storage.appendMessage(outgoing);
    let calls = 0;
    const api = { async generateText(key, request) {
      calls++;
      assert.match(key, /\.reply\./);
      assert.equal(request.threadId, chat.id);
      const prompt = JSON.parse(request.messages[0].content);
      assert.equal(prompt.group, chat.type === 'group');
      assert.equal(prompt.identity.id, chat.ownerIdentityId);
      assert.match(prompt.cast[0].profile, /嗨，说重点/);
      assert.ok(prompt.recent.length);
      return { text: JSON.stringify([
        { senderId: chat.type === 'group' ? 'two' : 'one', text: '晚上！', replyToId: outgoing.id, type: 'voice', durationSeconds: 7 },
        { senderId: 'one', type: 'image', description: '车站月台' },
      ]) };
    } };
    const args = { adapters: { ...env, api }, space, thread: chat, reference: outgoing };
    if (chat.type === 'group') {
      const malformed = { async generateText() { return { text: '[{"senderId":"one","text":"这条也不能写"},{"senderId":"unknown","text":"未知 ID"}]' }; } };
      await assert.rejects(generateChatReply({ ...args, adapters: { ...env, api: malformed } }), /发信人不属于当前会话/);
      assert.equal((await storage.list('message', { spaceId, threadId: chat.id, limit: 20 })).items.length, 1);
    }
    const [quoted, image] = await generateChatReply(args);
    assert.equal(quoted.replyToId, outgoing.id);
    assert.equal(quoted.durationSeconds, 7);
    assert.equal(image.media[0].assetId, null);
    assert.equal(image.media[0].description, '车站月台');
    await generateChatReply({ ...args, resume: true });
    assert.equal(calls, 2); // Adapter is stubbed here. Replayed output must be idempotent in storage.
    assert.equal((await storage.read('thread', spaceId, chat.id)).unreadCount, 2);
    const page = await storage.list('message', { spaceId, threadId: chat.id, limit: 1, reverse: true });
    assert.deepEqual(page.items.map(row => row.id), [image.id]);
    const older = await storage.list('message', { spaceId, threadId: chat.id, limit: 3, reverse: true, cursor: page.nextCursor });
    assert.deepEqual(older.items.map(row => row.id), [quoted.id, outgoing.id]);
    assert.equal(older.nextCursor, null);
    await storage.markRead(spaceId, chat.id);
    assert.equal((await storage.read('thread', spaceId, chat.id)).unreadCount, 0);
  }
});

test('主动来信使用近期剧情和前情，写入同一私聊并累加未读', async t => {
  const env = await setup(t, 'proactive');
  const { storage, space, spaceId, nodes } = env;
  const api = { async generateText(key, request, options) {
    assert.match(key, /\.proactive\./);
    assert.equal(request.threadId, undefined);
    const prompt = JSON.parse(request.messages[0].content);
    assert.match(prompt.recent.at(-1).text, /proactive-a/);
    assert.equal(prompt.checkpoint, '此前已有约定');
    assert.equal(options.singleRequest, true);
    return { text: '{"senderId":"one","messages":[{"text":"聚会前联系一下。"},{"text":"你几点到？"}]}' };
  } };
  const options = { adapters: { ...env, api }, space, triggerId: 'action-1', now: 1000 };
  assert.equal((await storage.list('thread', { spaceId })).items.length, 0);
  const [row, next] = await triggerProactiveCheck(options);
  await triggerProactiveCheck(options);
  assert.deepEqual((await storage.read('message', spaceId, row.id)).triggerMeta,
    { triggerId: 'action-1', anchorNodeId: nodes[1].id });
  const thread = await storage.read('thread', spaceId, row.threadId);
  assert.deepEqual(thread.memberIds, [space.phoneIdentityId, 'one']);
  assert.equal(thread.unreadCount, 2);
  assert.equal(thread.lastMessageId, next.id);
  const nil = await triggerProactiveCheck({ ...options, adapters: { ...env, api: { generateText: async () => ({ text: 'null' }) } } });
  assert.equal(nil, null);
});

test('主动来信失败、取消或事务冲突均不创建空会话', async t => {
  const env = await setup(t, 'proactive-failure');
  const { storage, space, spaceId } = env;
  const run = (generateText, signal) => triggerProactiveCheck({
    adapters: { ...env, api: { generateText } }, space, triggerId: 'rollback', signal,
  });
  await assert.rejects(run(async () => { throw new Error('线路不可用'); }), /线路不可用/);
  await assert.rejects(run(async () => ({ text: '{"messages":' })), /格式异常/);
  const controller = new AbortController();
  const started = Promise.withResolvers();
  const waiting = run(() => { started.resolve(); return new Promise(() => {}); }, controller.signal);
  await started.promise;
  controller.abort();
  await assert.rejects(waiting, { name: 'AbortError' });
  await db.kvSet('phone.v1.index.message.' + spaceId + '.proactive-rollback-1', 'wrong-key');
  await assert.rejects(run(async () => ({ text: '{"senderId":"one","messages":[{"text":"前一条"},{"text":"冲突的一条"}]}' })), /已用于其他记录/);
  assert.equal((await storage.list('thread', { spaceId })).items.length, 0);
});

test('朋友圈可见性、角色点赞/评论/发帖和 Vault 全量还原', async t => {
  const env = await setup(t, 'moments');
  const { storage, space, spaceId } = env;
  const post = await storage.put('post', { schemaVersion: 1, id: 'first', spaceId, author: space.phoneIdentityId,
    platform: 'moments', createdAt: 1, text: '周五夜市', visibility: 'selected', visibleContactIds: ['one'], location: '市中心' });
  const api = { async generateText(_, request) {
    const { action } = JSON.parse(request.messages[0].content);
    return { text: JSON.stringify({ like: true, text: action + '角色内容', description: '夜市照片' }) };
  } };
  const args = { adapters: { ...env, api }, space, post, contactId: 'one' };
  await assert.rejects(triggerMomentsReaction({ ...args, contactId: 'two', action: 'comment' }), /看不到/);
  await triggerMomentsReaction({ ...args, action: 'like' });
  await triggerMomentsReaction({ ...args, action: 'comment' });
  const current = await storage.read('post', spaceId, post.id);
  assert.deepEqual(current.likes, ['one']);
  assert.equal(current.comments[0].author, 'one');
  await storage.interactWithPost(post, { author: space.phoneIdentityId, comment: {
    id: 'nested', text: '下次一起去', createdAt: 2, replyToId: current.comments[0].id,
  } });
  await assert.rejects(storage.interactWithPost(post, { author: 'two', like: true }), /不可互动/);
  await triggerMomentsReaction({ ...args, post: null, action: 'post' });
  const first = await storage.list('post', { spaceId, reverse: true, limit: 1 });
  assert.equal(first.items[0].media[0].description, '夜市照片');
  const full = await captureVaultRecords();
  await restoreVaultRecords(full.filter(row => isPhoneKey(row.key)), 'all');
  const second = await storage.list('post', { spaceId, reverse: true, cursor: first.nextCursor });
  assert.equal(second.items[0].location, '市中心');
  assert.equal(second.items[0].comments[1].replyToId, current.comments[0].id);
  assert.deepEqual(second.items[0].likes, ['one']);
});

test('同步对话与朋友圈只写入确认时仍在主线的节点，不改正文、树和 7A', async t => {
  const env = await setup(t, 'sync');
  const { context, nodes, storyId } = env;
  const host = await context.readHost(storyId);
  const original = await db.get('stories', storyId);
  const record = { context, host, kind: 'chat', rows: [{ id: 'message-id' }], id: 'sync-first', text: '对话摘要' };
  const moved = { ...original, headId: nodes[2].id };
  await db.put('stories', moved);
  await assert.rejects(syncSelection(record), /主线已变化/);
  assert.deepEqual(await db.get('nodes', nodes[1].id), nodes[1]);
  const confirmed = { ...record, host: await context.readHost(storyId) };
  await syncSelection(confirmed);
  await syncSelection(confirmed);
  await syncSelection({ ...confirmed, id: 'sync-second', rows: [{ id: 'post-id' }], kind: 'moments', text: '朋友圈摘要' });
  const { sideEvents, ...unchanged } = await db.get('nodes', nodes[2].id);
  assert.deepEqual(sideEvents.map(row => [row.kind, row.text, row.sourceIds]), [
    ['chat', '对话摘要', ['message-id']], ['moments', '朋友圈摘要', ['post-id']],
  ]);
  assert.deepEqual(unchanged, nodes[2]);
  assert.deepEqual(await db.get('stories', storyId), moved);
  assert.deepEqual(await db.get('nodes', nodes[1].id), nodes[1]);
  assert.ok((await captureVaultRecords()).some(row => row.store === 'nodes' && row.key === nodes[2].id));
});
