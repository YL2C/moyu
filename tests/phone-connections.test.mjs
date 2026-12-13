import 'fake-indexeddb/auto';
import { JSDOM } from 'jsdom';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../js/db.js';
import { captureVaultRecords, restoreVaultRecords } from '../js/vault-data.js';
import { createPhoneStorageAdapter } from '../js/phone/storage-adapter.js';
import { createPhoneApiAdapter } from '../js/phone/api-adapter.js';
import { renderPhoneConnectionSettings } from '../js/phone/connection-settings.js';
import { identityKey } from '../js/phone/model.js';

const hostPolicy = { mode: 'host', connectionId: null };
const fixed = connectionId => ({ mode: 'fixed', connectionId });
const conn = (id, extra = {}) => ({
  id, name: id === 'carbon-a' ? 'Carbon A' : id, model: 'gemini-4-carbon', format: 'openai',
  baseUrl: 'https://fixture.example/v1', apiKey: 'fixture-secret-' + id, mt8000: true, ...extra,
});
async function fixture(t, storyId) {
  const storage = createPhoneStorageAdapter({ context: { readHost: async id => id ? { title: id, protagonist: { name: '主角' } } : null } });
  t.after(() => storage.dispose());
  if (storyId) await db.put('stories', { id: storyId, title: storyId, connectionId: 'host' });
  const spaceId = await storage.warmSpace({ hostStoryId: storyId });
  return { storage, spaceId, api: createPhoneApiAdapter() };
}

test('PhoneSpace v1 缺省策略按宿主动态解析，初始化和读取不复制宿主线路', async t => {
  for (const id of ['host', 'next-host', 'default']) await db.put('connections', conn(id));
  await db.kvSet('defaultConn', 'default');
  const { storage, spaceId, api } = await fixture(t, 'legacy-story');
  assert.deepEqual(storage.getSpace(spaceId).apiConnection, hostPolicy);
  const raw = await db.kvGet(identityKey(spaceId));
  delete raw.apiConnection;
  await db.kvSet(identityKey(spaceId), raw);
  await storage.warmSpace({ hostStoryId: 'legacy-story' });
  assert.equal(storage.getSpace(spaceId).schemaVersion, 1);
  assert.deepEqual(storage.getSpace(spaceId).apiConnection, hostPolicy);
  assert.equal((await api.resolveConnection({ spaceId })).connection.id, 'host');
  await db.put('stories', { id: 'legacy-story', connectionId: 'next-host' });
  assert.equal((await api.resolveConnection({ spaceId })).connection.id, 'next-host');
  assert.ok(!Object.hasOwn(await db.kvGet(identityKey(spaceId)), 'apiConnection'));

  const free = await fixture(t, null);
  const result = await free.api.resolveConnection({ spaceId: free.spaceId });
  assert.equal(result.source, 'default');
  assert.equal(result.connection.id, 'default');
});

test('私聊走会话→联系人→Phone→宿主→默认，群聊跳过联系人，失效记录保留', async t => {
  const { storage, spaceId, api } = await fixture(t, 'priority-story');
  for (const id of ['thread', 'contact', 'phone', 'host', 'default']) await db.put('connections', conn(id));
  await db.kvSet('defaultConn', 'default');
  await storage.updateSpace(spaceId, { apiConnection: fixed('phone') });
  const owner = storage.getSpace(spaceId).phoneIdentityId;
  await storage.put('contact', { schemaVersion: 1, id: 'role', spaceId, sourceType: 'custom', displayName: '角色', roleConnectionId: 'contact' });
  const thread = (id, type, roleConnectionId) => ({ schemaVersion: 1, id, type, spaceId,
    ownerIdentityId: owner, memberIds: [owner, 'role'], title: id, roleConnectionId });
  await storage.put('thread', thread('private', 'private', 'thread'));
  await storage.put('thread', thread('group', 'group', 'thread'));
  const choose = async (threadId, source, id) => {
    const result = await api.resolveConnection({ spaceId, threadId, contactId: 'role' });
    assert.equal(result.source, source);
    assert.equal(result.connection.id, id);
    return result;
  };
  await choose('private', 'thread', 'thread');
  await choose('group', 'thread', 'thread');
  assert.equal((await api.resolveConnection({ spaceId, contactId: 'role' })).source, 'phone');
  await db.del('connections', 'thread');
  await choose('private', 'contact', 'contact');
  await choose('group', 'phone', 'phone');
  await db.del('connections', 'contact');
  await choose('private', 'phone', 'phone');
  await db.put('connections', conn('phone', { format: 'vertex', apiKey: 'no-service-account' }));
  const result = await choose('group', 'host', 'host');
  assert.deepEqual(result.unavailable.map(row => row.source), ['thread', 'phone']);
  assert.deepEqual((await db.kvGet(identityKey(spaceId))).apiConnection, fixed('phone'));
  await db.put('connections', conn('host', { apiKey: ' ' }));
  await choose('private', 'default', 'default');
  assert.ok(!(await api.listConnections()).some(row => ['phone', 'host'].includes(row.id)));
  assert.ok(!JSON.stringify(await api.listConnections()).includes('fixture-secret'));
});

test('Phone 设置显示失效警告并保留原选择，只有保存才持久化，Vault 保留固定策略', async t => {
  const { storage, api, spaceId } = await fixture(t, 'settings-story');
  await db.put('connections', conn('host'));
  await db.put('connections', conn('carbon-a'));
  await storage.updateSpace(spaceId, { apiConnection: fixed('deleted') });
  const dom = new JSDOM('<main></main>');
  globalThis.document = dom.window.document;
  globalThis.Node = dom.window.Node;
  t.after(() => { dom.window.close(); delete globalThis.document; delete globalThis.Node; });
  const root = document.querySelector('main');
  await renderPhoneConnectionSettings(root, { api, storage, spaceId, signal: new AbortController().signal });
  const field = root.querySelector('select');
  const save = root.querySelector('button');
  const status = root.querySelector('[role=status]');
  assert.equal(field.options[0].text, '跟随宿主故事（默认）');
  assert.ok([...field.options].some(option => option.text === 'Carbon A · gemini-4-carbon'));
  assert.equal(field.value, 'deleted');
  assert.equal(save.disabled, true);
  assert.match(status.textContent, /原线路已不可用 · 当前跟随宿主故事/);
  assert.deepEqual((await db.kvGet(identityKey(spaceId))).apiConnection, fixed('deleted'));

  field.value = 'carbon-a';
  field.dispatchEvent(new dom.window.Event('change'));
  assert.deepEqual((await db.kvGet(identityKey(spaceId))).apiConnection, fixed('deleted'));
  save.click();
  for (let i = 0; save.disabled && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.match(status.textContent, /当前线路 · Carbon A · gemini-4-carbon/);
  const rows = await captureVaultRecords();
  await storage.updateSpace(spaceId, { apiConnection: hostPolicy });
  await restoreVaultRecords(rows, 'all');
  assert.deepEqual((await db.kvGet(identityKey(spaceId))).apiConnection, fixed('carbon-a'));
  assert.equal((await api.resolveConnection({ spaceId })).connection.id, 'carbon-a');
});
