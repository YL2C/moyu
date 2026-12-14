import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { db } from '../js/db.js';
import { captureVaultRecords, restoreVaultRecords } from '../js/vault-data.js';
import { createPhoneContextAdapter } from '../js/phone/context-adapter.js';
import { createPhoneStorageAdapter } from '../js/phone/storage-adapter.js';
import { isPhoneKey } from '../js/phone/model.js';
import { generateChatReply, listProactiveContacts, makeOutgoing, syncSelection, triggerMomentsReaction, triggerProactiveCheck } from '../js/phone/wechat-service.js';

globalThis.document = { getElementById: () => null };
const user = (id, storyId, parentId = null) => ({ id, storyId, parentId, role: 'user', text: '刚谈到这次的聚会' });
const chapter = (id, storyId, parentId) => ({ id, storyId, parentId, role: 'assistant', status: 'done',
  text: '剧情 ' + id, checkpoint: { upTo: 1, early: '此前已有约定' } });

async function prepareSpace(t, name, cards) {
  const storyId = 'wechat-' + name;
  const nodes = [user(name + '-u', storyId), chapter(name + '-a', storyId, name + '-u'), chapter(name + '-b', storyId, name + '-u')];
  for (const node of nodes) await db.put('nodes', node);
  await db.put('stories', { id: storyId, title: name, headId: nodes[1].id, protagonist: { name: '我' }, cards });
  const context = createPhoneContextAdapter();
  const storage = createPhoneStorageAdapter({ context });
  t.after(() => storage.dispose());
  const spaceId = await storage.warmSpace({ hostStoryId: storyId });
  const space = storage.getSpace(spaceId);
  return { storage, context, spaceId, space, storyId, nodes };
}

async function setup(t, name) {
  const env = await prepareSpace(t, name, [{ id: 'card1', name: '小林', voice: '嗨，说重点。' }]);
  const { storage, context, spaceId, storyId } = env;
  for (const [id, displayName] of [['one', '小林'], ['two', '小宋']]) {
    const sourceBinding = id === 'one' ? await context.bindSource({ storyId, sourceType: 'card', entityId: 'card:card1', hostStoryId: storyId }) : null;
    await storage.put('contact', { schemaVersion: 1, id, spaceId, displayName,
      sourceType: sourceBinding ? 'card' : 'custom', sourceStoryId: sourceBinding?.sourceStoryId,
      sourceEntityId: sourceBinding?.sourceEntityId, sourceBinding });
  }
  return env;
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

test('手动重新生成独立记账并可接回，保留原始回复，丢弃不可接回的无效 relay 结果', async t => {
  const env = await setup(t, 'manual-reply');
  const { storage, spaceId, space } = env;
  const thread = await storage.ensurePrivateThread(spaceId, 'one');
  const reference = makeOutgoing({ space, thread, body: '几点到？' });
  await storage.appendMessage(reference);
  const calls = [], cleared = [];
  let malformed = false;
  const api = {
    async generateText(key, request, { resume }) {
      const { previousReply } = JSON.parse(request.messages[0].content);
      calls.push({ key, resume, previousReply });
      assert.equal(request.requestId, key);
      return { fromRelay: true, text: malformed ? '{坏' : JSON.stringify([
        { senderId: 'one', text: previousReply ? '大概九点。' : '八点。', replyToId: reference.id },
      ]) };
    },
    async clearTextTask(key) { cleared.push(key); },
  };
  const input = { adapters: { ...env, api }, space, thread, reference, isReading: () => true };
  const [first] = await generateChatReply(input);
  const next = { ...input, afterReplyAt: first.createdAt };
  malformed = true;
  await assert.rejects(generateChatReply(next), { code: 'phone_format' });
  assert.deepEqual(cleared, [calls[1].key]);
  assert.equal((await storage.list('message', { spaceId, threadId: thread.id })).items.length, 2);
  malformed = false;
  const [variant] = await generateChatReply(next);
  await generateChatReply({ ...next, resume: true });
  assert.notEqual(calls[0].key, calls[2].key);
  assert.deepEqual(calls[2].previousReply, ['八点。']);
  assert.equal(calls[2].key, calls[3].key);
  assert.equal(calls[3].resume, true);
  assert.equal(variant.replyToId, reference.id);
  assert.deepEqual((await storage.list('message', { spaceId, threadId: thread.id })).items.map(row => row.text),
    ['几点到？', '八点。', '大概九点。']);
  assert.equal((await storage.read('thread', spaceId, thread.id)).lastMessageId, variant.id);
});

test('零线程、三个同步宿主角色：先选一位再请求一次，原子创建私聊并写入未读', async t => {
  const env = await prepareSpace(t, 'proactive', [{ id: 'x', name: '我' }, { id: 'y', name: '小林' }, { id: 'z', name: '小宋' }]);
  const { storage, space, spaceId, nodes } = env;
  await storage.syncHostContacts(space);
  const eligible = await listProactiveContacts(storage, space);
  assert.equal(eligible.length, 3);
  assert.equal(eligible.filter(contact => contact.displayName === '我').length, 1);
  assert.ok(eligible.every(contact => contact.sourceType === 'card' && contact.sourceStoryId === env.storyId && contact.sourceBinding));
  let calls = 0, sender;
  const reads = [];
  const context = { ...env.context, async resolveContact(details) {
    reads.push(details.contact.id);
    return env.context.resolveContact(details);
  } };
  const api = { async generateText(key, request, options) {
    calls++;
    assert.match(key, /\.proactive\./);
    assert.equal(request.threadId, undefined);
    const prompt = JSON.parse(request.messages[0].content);
    assert.match(prompt.recent.at(-1).text, /proactive-a/);
    assert.equal(prompt.checkpoint, '此前已有约定');
    assert.equal(options.singleRequest, true);
    sender = prompt.role.id;
    assert.equal(prompt.cast, undefined);
    assert.ok(eligible.some(contact => contact.id === sender));
    const wrongSender = eligible.find(contact => contact.id !== sender).id;
    return { text: JSON.stringify({ senderId: wrongSender, messages: [
      { senderId: wrongSender, text: '聚会前联系一下。' }, { text: '你几点到？' },
    ] }) };
  } };
  const options = { adapters: { storage, context, api }, space, triggerId: 'action-1', now: 1000 };
  assert.equal((await storage.list('thread', { spaceId })).items.length, 0);
  const rows = await triggerProactiveCheck(options);
  assert.equal(calls, 1);
  assert.deepEqual(reads, [sender]);
  assert.equal(rows.length, 2);
  assert.ok(rows.every(row => row.senderId === sender));
  const [row, next] = rows;
  assert.deepEqual((await storage.read('message', spaceId, row.id)).triggerMeta,
    { triggerId: 'action-1', anchorNodeId: nodes[1].id });
  const { items: [thread, ...duplicates] } = await storage.list('thread', { spaceId });
  assert.equal(duplicates.length, 0);
  assert.equal(thread.type, 'private');
  assert.equal(thread.ownerIdentityId, space.phoneIdentityId);
  assert.deepEqual(thread.memberIds, [space.phoneIdentityId, sender]);
  assert.equal(thread.unreadCount, 2);
  assert.equal(thread.lastMessageId, next.id);
  assert.equal(thread.lastMessageAt, next.createdAt);
  assert.equal((await storage.list('message', { spaceId, threadId: thread.id })).items.length, 2);
});

const shortMessages = '{"messages":[{"text":"打个招呼。"},{"text":"你今天怎么样？"}]}';

test('唯一一位手动联系人可主动来信，重放同一批次不重复写入', async t => {
  const env = await prepareSpace(t, 'proactive-manual', []);
  const { storage, space, spaceId } = env;
  await storage.put('contact', { schemaVersion: 1, id: 'manual', spaceId, displayName: '手动角色', sourceType: 'custom' });
  const api = { async generateText(_key, request) {
    assert.equal(JSON.parse(request.messages[0].content).role.id, 'manual');
    return { text: shortMessages };
  } };
  const input = { adapters: { ...env, api }, space, triggerId: 'manual-trigger', now: 1000 };
  const [first] = await triggerProactiveCheck(input);
  await triggerProactiveCheck(input);
  assert.equal(first.senderId, 'manual');
  assert.equal((await storage.read('thread', spaceId, first.threadId)).unreadCount, 2);
});

test('跨世界主角来源失效后，有本地昵称仍可以主动来信', async t => {
  const env = await prepareSpace(t, 'proactive-cross', []);
  const { storage, space, spaceId, context } = env;
  const remote = await prepareSpace(t, 'proactive-remote', []);
  const binding = await context.bindSource({ storyId: remote.storyId, sourceType: 'protagonist' });
  delete binding.profileAtFreeze; // An older cross-world record may have only its local nickname.
  const contact = await storage.put('contact', { schemaVersion: 1, id: 'remote', spaceId, displayName: '外地客',
    ...binding, sourceType: 'protagonist', sourceBinding: binding, relationMode: 'stranger' });
  const api = { async generateText(_key, request) {
    const { role } = JSON.parse(request.messages[0].content);
    assert.equal(role.id, contact.id);
    assert.equal(role.name, '外地客');
    assert.equal(role.relationMode, 'stranger');
    return { text: shortMessages };
  } };
  const input = { adapters: { ...env, api }, space };
  assert.equal((await triggerProactiveCheck(input))[0].senderId, contact.id);
  await db.delStory(remote.storyId);
  const resolved = await context.resolveContact({ host: await context.readHost(env.storyId), contact });
  assert.equal(resolved.status, 'unavailable');
  assert.equal(resolved.profile, undefined);
  assert.equal((await triggerProactiveCheck(input))[0].senderId, contact.id);
});

test('没有其他可见联系人时才返回无人联系，且完全不请求模型', async t => {
  const env = await prepareSpace(t, 'proactive-none', [{ id: 's', name: '已隐藏' }]);
  const { storage, space, spaceId } = env;
  const input = { adapters: { ...env, api: { generateText() { assert.fail('不应请求模型'); } } }, space };
  assert.equal(await triggerProactiveCheck(input), null);
  await storage.syncHostContacts(space);
  const [contact] = await listProactiveContacts(storage, space);
  await storage.setHostContactHidden(spaceId, contact.id, true);
  assert.equal(await triggerProactiveCheck(input), null);
  assert.equal((await storage.list('thread', { spaceId })).items.length, 0);
});

test('主动来信与正常回复保留超过 300 字的正文，兼容 messages 和 content', async t => {
  const env = await setup(t, 'long-bubbles');
  const { storage, space, spaceId } = env;
  const body = '写给你的长消息。'.repeat(45);
  const api = { generateText: async () => ({ text: JSON.stringify({ messages: [
    { text: ' ', content: body, senderId: 'one' }, { text: '晚安', senderId: 'one' },
  ] }) }) };
  const adapters = { ...env, api };
  const [first] = await triggerProactiveCheck({ adapters, space });
  assert.equal(first.text, body);
  const thread = await storage.ensurePrivateThread(spaceId, 'one');
  const reference = makeOutgoing({ space, thread, body: '在吗' });
  await storage.appendMessage(reference);
  const [reply] = await generateChatReply({ adapters, space, thread, reference });
  assert.equal((await storage.read('message', spaceId, reply.id)).text, body);
});

test('主动来信失败、取消或事务冲突均不创建空会话', async t => {
  const env = await setup(t, 'proactive-failure');
  const { storage, space, spaceId } = env;
  const run = (generateText, signal) => triggerProactiveCheck({
    adapters: { ...env, api: { generateText } }, space, triggerId: 'rollback', signal,
  });
  await assert.rejects(run(async () => { throw new Error('线路不可用'); }), /线路不可用/);
  for (const text of ['null', '[]', '{"messages":[]}', '{"messages":', '{"messages":[{"text":"有效"},{"text":"  "}]}' ]) {
    await assert.rejects(run(async () => ({ text })), /模型返回格式异常/);
  }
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
