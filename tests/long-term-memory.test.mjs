import { test } from 'node:test';
import assert from 'node:assert/strict';
import 'fake-indexeddb/auto';
import { db, readMigrationDatabase, replaceMigrationDatabase } from '../js/db.js';
import { captureVaultRecords, restoreVaultRecords } from '../js/vault-data.js';
import { changeLongTermMemory, readLongTermForRecall, readLongTermMemory } from '../js/long-term-memory.js';
import { LEGACY_MEMORY_KEY, LONG_TERM_KEYS, LONG_TERM_KEY } from '../js/long-term-memory-data.js';
import { formatLongTermDate, selectLongTermMemory } from '../js/long-term-memory-recall.js';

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
  const initial = selectLongTermMemory((await readLongTermForRecall(legacy, first)).longTerm, { text: 'normal' });
  assert.deepEqual([...initial.always.picked, ...initial.regular.picked].map(item => item.id), ['pinned', 'normal']);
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
  const visible = (await readLongTermForRecall(legacy, after)).longTerm;
  assert.ok(!visible.some(item => item.id === 'pinned'));
  assert.ok(!selectLongTermMemory(visible, { text: 'candidate' }).regular.picked.some(item => item.id === 'candidate'));
  assert.equal(selectLongTermMemory(visible, { manualKeys: ['memory/candidate'] }).manual.picked[0]?.id, 'candidate');
  assert.deepEqual(await readLongTermMemory(), after);
});

test('长期记忆上下文按完整条目、额度和更新时间分配，手选也计入总量', () => {
  const entry = (id, mode, date, size) => ({ id, content: id + '字'.repeat(size), status: 'active',
    injection_mode: mode, updated_at: date, tags: ['青禾书局'] });
  const rows = [entry('old-always', 'always', '2026-11-01', 885),
    entry('overflow', 'always', '2026-11-02', 130),
    entry('older-normal', 'normal', '2026-11-03', 301),
    entry('newer-normal', 'normal', '2026-11-04', 450),
    entry('manual', 'manual_only', '2026-11-05', 400)];
  const selected = selectLongTermMemory(rows, { text: '青禾书局' });
  assert.deepEqual(selected.always.picked.map(row => row.id), ['old-always']);
  assert.deepEqual(selected.regular.picked.map(row => row.id), ['newer-normal']);
  assert.ok(selected.always.tokens <= 1000);
  assert.ok(selected.always.tokens + selected.regular.tokens <= 1500);
  const manual = selectLongTermMemory(rows, { text: '青禾书局', manualKeys: ['memory/manual'] });
  assert.equal(manual.manual.picked[0].id, 'manual');
  assert.equal(manual.regular.picked[0]?.id, 'newer-normal');
  assert.ok(manual.always.tokens + manual.regular.tokens + manual.manual.tokens <= 1500);
  assert.equal(selectLongTermMemory(rows, { text: '青禾书局', settings: { longTermAlwaysTokens: 0 } }).always.tokens, 0);
});

test('已存在的常驻条目不因尝试设新的常驻而被改动，日期统一到分钟', async () => {
  const always = { id: 'always', content: '甲'.repeat(950), status: 'active', injection_mode: 'always' };
  const normal = { id: 'normal', content: '乙'.repeat(90), status: 'active', injection_mode: 'normal' };
  await db.kvSet(LEGACY_MEMORY_KEY, { entries: [] });
  await db.kvSet(LONG_TERM_KEY, [always, normal]);
  await changeLongTermMemory('normal', 'mode', { mode: 'always' });
  const { entries } = await readLongTermMemory();
  assert.deepEqual(entries[0], always);
  assert.equal(entries[1].injection_mode, 'normal');
  assert.equal(formatLongTermDate('2026-11-29T17:21:21.566'), '2026年11月29日 17:21');
  assert.equal(formatLongTermDate(+new Date(2026, 0, 9, 3, 4)), '2026年1月9日 03:04');
  assert.equal(formatLongTermDate('2026-11-29'), '2026年11月29日');
  assert.equal(formatLongTermDate(null), '日期未知');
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
