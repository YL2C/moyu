import { test } from 'node:test';
import assert from 'node:assert/strict';
import 'fake-indexeddb/auto';
import { db, readMigrationDatabase, replaceMigrationDatabase } from '../js/db.js';
import { captureVaultRecords, restoreVaultRecords } from '../js/vault-data.js';
import { changeLongTermMemory, memoryForExistingPrompt, readLongTermMemory } from '../js/long-term-memory.js';
import { LEGACY_MEMORY_KEY, LONG_TERM_KEYS, LONG_TERM_KEY } from '../js/long-term-memory-data.js';

const row = (id, patch = {}) => ({ id, text: id, quote: id + '原话', origin: 'organized', status: 'active', turnId: 'turn-' + id,
  day: '2026-11-27', at: 1795744500000, ...patch });

test('旧记忆一次迁移，完整保留原记录，候选、仅手动和删除状态按要求分流', async () => {
  const legacy = { entries: [row('pinned', { pinned: true }), row('manual', { pinned: true, manualOnly: true }),
    row('sensitive', { pinned: true, sensitiveTopics: ['past_relationship'] }), row('normal'), row('old', { status: 'superseded' }),
    row('candidate', { status: 'candidate', kind: 'preference', sensitiveTopics: ['past_relationship'] }),
    row('removed', { status: 'deleted' }), row('ignored', { status: 'ignored' })],
    omitted: [{ turnId: 'turn-forgotten', quote: '原有忽略原话', fingerprint: '93a9c143' }] };
  await db.kvSet(LEGACY_MEMORY_KEY, legacy);
  const [first, simultaneous] = await Promise.all([readLongTermMemory(), readLongTermMemory()]);
  assert.deepEqual(first, simultaneous);
  assert.deepEqual(await db.kvGet(LEGACY_MEMORY_KEY), legacy);
  assert.deepEqual(first.entries.map(entry => [entry.id, entry.injection_mode]), [
    ['pinned', 'always'], ['manual', 'manual_only'], ['sensitive', 'manual_only'], ['normal', 'normal'], ['old', 'normal'],
  ]);
  for (const entry of [...first.entries, ...first.pending]) {
    const original = legacy.entries.find(item => item.id === entry.id);
    assert.deepEqual(entry.legacy, original);
    assert.equal(entry.created_at, original.at);
    assert.deepEqual(entry.source_turn_ids, [original.turnId]);
    assert.equal(entry.replaced_by_id, undefined);
  }
  assert.equal(first.entries[4].status, 'superseded');
  assert.deepEqual(first.tombstones.map(item => item.entry_id), ['removed', 'ignored', undefined]);
  assert.deepEqual(memoryForExistingPrompt(legacy, first, []).entries.map(item => item.id), ['pinned', 'normal']);
  await changeLongTermMemory('candidate', 'accept');
  await changeLongTermMemory('normal', 'edit', { content: '我后来手动补充的正文', tags: '标签一，标签二' });
  await changeLongTermMemory('normal', 'lock');
  await changeLongTermMemory('pinned', 'delete');
  const after = await readLongTermMemory();
  const confirmed = after.entries.find(item => item.id === 'candidate');
  assert.equal(confirmed.injection_mode, 'manual_only');
  assert.equal(confirmed.legacy.quote, 'candidate原话');
  assert.equal(after.pending.length, 0);
  assert.equal(after.entries.find(item => item.id === 'normal').user_locked, true);
  assert.ok(!memoryForExistingPrompt(legacy, after, []).entries.some(item => ['pinned', 'candidate'].includes(item.id)));
  assert.ok(memoryForExistingPrompt(legacy, after, ['memory/candidate']).entries.some(item => item.id === 'candidate'));
  assert.deepEqual(await readLongTermMemory(), after);
});

test('三条存储随聊天备份恢复，另一设备恢复时保留本机修改及删除', async () => {
  await db.kvSet(LEGACY_MEMORY_KEY, { entries: [row('shared'), row('old-pending', { status: 'candidate' }),
    row('old-deleted', { status: 'deleted' })] });
  const original = await readMigrationDatabase();
  await replaceMigrationDatabase({ ...original, kv: [[LEGACY_MEMORY_KEY, await db.kvGet(LEGACY_MEMORY_KEY)]] });
  const firstDevice = await readLongTermMemory();
  const rows = await captureVaultRecords();
  assert.ok(LONG_TERM_KEYS.every(key => rows.some(item => item.store === 'kv' && item.key === key)));
  const blank = { kv: [], stories: [], nodes: [], extras: [], connections: [] };
  await replaceMigrationDatabase(blank);
  await restoreVaultRecords(rows, 'chat');
  assert.deepEqual(await readLongTermMemory(), firstDevice);
  await changeLongTermMemory('shared', 'edit', { content: '第二台设备写下的不同版本', tags: '本机' });
  await changeLongTermMemory('old-pending', 'reject');
  await changeLongTermMemory(undefined, 'add', { content: '第二台设备新增', tags: '新增' });
  const secondDevice = await readLongTermMemory();
  await restoreVaultRecords(rows, 'chat');
  await restoreVaultRecords(rows, 'chat');
  assert.deepEqual(await readLongTermMemory(), secondDevice);
  await replaceMigrationDatabase(blank);
  await db.kvSet(LONG_TERM_KEY, firstDevice.entries);
  await restoreVaultRecords(rows, 'all');
  assert.deepEqual(await readLongTermMemory(), firstDevice);
});
