import 'fake-indexeddb/auto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db, phoneMediaLocal, readMigrationDatabase } from '../js/db.js';
import { captureVaultRecords, restoreVaultRecords, matchesVaultScope } from '../js/vault-data.js';
import { createPhoneStorageAdapter } from '../js/phone/storage-adapter.js';
import { PHONE_META, isPhoneKey, recordKey, hostKey } from '../js/phone/model.js';
import { jsonBytes } from '../js/vault-crypto.js';

globalThis.document = { getElementById: () => null };

const context = { readHost: async storyId => storyId ? { title: '故事', protagonist: { name: '主角' } } : null };
const contact = (spaceId, id) => ({ schemaVersion: 1, spaceId, id, sourceType: 'custom', displayName: id });
const thread = (space, second) => ({ schemaVersion: 1, id: 'thread', spaceId: space.id, type: 'private',
  ownerIdentityId: space.phoneIdentityId, memberIds: [space.phoneIdentityId, second] });
const message = (spaceId, senderId, id, createdAt) => ({ schemaVersion: 1, spaceId, senderId, id,
  createdAt, threadId: 'thread', direction: 'incoming', origin: 'reply', type: 'text', text: '你好', status: 'done' });
const raw = (key, value) => ({ store: 'kv', key, bytes: jsonBytes({ type: 'json', value }) });

test('启动预热、单一宿主映射、同空间身份和消息有序键分页', async () => {
  const storage = createPhoneStorageAdapter({ context });
  const mirror = createPhoneStorageAdapter({ context });
  try {
    const [a, duplicate] = await Promise.all([
      storage.warmSpace({ hostStoryId: '宿主.a' }), mirror.warmSpace({ hostStoryId: '宿主.a' }),
    ]);
    const b = await storage.warmSpace({ hostStoryId: null });
    assert.equal(a, duplicate);
    assert.notEqual(a, b);
    assert.match(hostKey('宿主.a'), /%2E/);
    const space = storage.getSpace(a);
    assert.equal((await db.kvGet(recordKey('contact', { spaceId: a, id: space.phoneIdentityId }))).sourceType, 'protagonist');
    const free = storage.getSpace(b);
    const owner = await db.kvGet(recordKey('contact', { spaceId: b, id: free.phoneIdentityId }));
    assert.equal(owner.sourceType, 'custom');
    assert.equal(owner.sourceStoryId, null);
    assert.equal(owner.sourceEntityId, null);
    await storage.put('contact', contact(a, 'second'));
    await storage.put('thread', thread(space, 'second'));
    for (const [id, at] of [['z', 2], ['later', 100], ['a', 2]]) await storage.appendMessage(message(a, 'second', id, at), { incrementUnread: true });
    await storage.appendMessage(message(a, 'second', 'z', 2), { incrementUnread: true });
    assert.match(recordKey('message', message(a, 'second', 'z', 2)), /\.0000000000000002\.z$/);
    const query = { spaceId: a, threadId: 'thread', limit: 2 };
    await storage.warmPage('message', query);
    const first = storage.getPage('message', query);
    assert.ok(Object.isFrozen(first.items[0]));
    assert.deepEqual(first.items.map(row => row.id), ['a', 'z']);
    await storage.warmPage('message', { ...query, cursor: first.nextCursor });
    assert.deepEqual(storage.getPage('message', { ...query, cursor: first.nextCursor }).items.map(row => row.id), ['later']);
    const stored = await db.kvGet(recordKey('thread', { spaceId: a, id: 'thread' }));
    assert.equal(stored.unreadCount, 3);
    assert.equal(stored.lastMessageId, 'later');
  } finally { storage.dispose(); mirror.dispose(); }
});

test('非法群成员或跨空间引用导致事务回滚', async () => {
  const storage = createPhoneStorageAdapter({ context });
  try {
    const a = await storage.warmSpace({ hostStoryId: '隔离' });
    const b = await storage.warmSpace({ hostStoryId: null });
    await storage.put('contact', contact(b, 'unrelated'));
    const space = storage.getSpace(a);
    await assert.rejects(storage.put('thread', { ...thread(space, 'unrelated'), memberIds: [space.phoneIdentityId] }), /成员/);
    await assert.rejects(storage.put('thread', thread(space, 'unrelated')), /找不到/);
    await storage.put('contact', contact(a, 'own'));
    await storage.put('thread', thread(space, 'own'));
    const before = await readMigrationDatabase();
    await assert.rejects(storage.appendMessage(message(a, 'unrelated', 'bad', 2), { incrementUnread: true }), /找不到/);
    assert.deepEqual(await readMigrationDatabase(), before);
    const goodKey = recordKey('message', message(a, 'own', 'rolled-back', 9));
    await assert.rejects(db.kvUpdate([goodKey], () => ({ values: {
      [goodKey]: message(a, 'own', 'rolled-back', 9),
      [goodKey + '.bad']: () => {},
    } })), { name: 'DataCloneError' });
    assert.equal(await db.kvGet(goodKey), undefined);
    const page = { spaceId: b, threadId: 'thread' };
    await storage.warmPage('message', page);
    assert.deepEqual(storage.getPage('message', page).items, []);
  } finally { storage.dispose(); }
});

test('Vault 权威全量、旧快照和局部恢复，媒体设置隔离', async () => {
  const storage = createPhoneStorageAdapter({ context });
  try {
    const id = await storage.warmSpace({ hostStoryId: 'Vault' });
    await storage.updateSpace(id, { wallpaperAssetId: '1'.repeat(48) });
    const media = { url: 'https://media.example', token: 'D'.repeat(40) };
    await phoneMediaLocal.put(media);
    await db.kvSet('background.phone.test', { job: 'excluded' });
    const captured = await captureVaultRecords();
    const phone = captured.filter(row => isPhoneKey(row.key));
    assert.ok(phone.some(row => row.key === PHONE_META));
    assert.ok(!captured.some(row => row.key === 'background.phone.test' || row.key === 'phoneMediaConfig'));
    for (const scope of ['story', 'chat']) {
      assert.ok(!matchesVaultScope(phone[0], scope));
      await restoreVaultRecords([raw(PHONE_META, { schemaVersion: 1 })], scope);
      assert.equal((await db.kvGet(recordKey('space', { id }))).wallpaperAssetId, '1'.repeat(48));
    }
    await restoreVaultRecords([raw('prefs', { test: true })], 'all');
    assert.ok(await db.kvGet(recordKey('space', { id })));
    const exists = await readMigrationDatabase();
    await assert.rejects(restoreVaultRecords([raw(PHONE_META, { schemaVersion: 2 })], 'all'), /版本/);
    assert.deepEqual(await readMigrationDatabase(), exists);
    await restoreVaultRecords([raw(PHONE_META, { schemaVersion: 1 })], 'all');
    assert.deepEqual((await readMigrationDatabase()).kv.filter(([key]) => isPhoneKey(key)), [[PHONE_META, { schemaVersion: 1 }]]);
    assert.deepEqual(await phoneMediaLocal.get(), media);
    await restoreVaultRecords(phone, 'all');
    assert.equal((await db.kvGet(recordKey('space', { id }))).wallpaperAssetId, '1'.repeat(48));
    assert.deepEqual(await phoneMediaLocal.get(), media);
  } finally { storage.dispose(); }
});
