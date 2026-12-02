import { test } from 'node:test';
import assert from 'node:assert/strict';
import 'fake-indexeddb/auto';
import { replaceMigrationDatabase } from '../js/db.js';
import { captureVaultRecords, restoreVaultRecords } from '../js/vault-data.js';
import { changeLongTermMemory, readLongTermForRecall, readLongTermMemory } from '../js/long-term-memory.js';
import { LONG_TERM_KEY, MEMORY_TOMBSTONES_KEY, PENDING_MEMORY_KEY, memoryFingerprint } from '../js/long-term-memory-data.js';

const time = day => Date.UTC(2026, 10, day);
const entry = (id, content, patch = {}) => ({ id, content, tags: [content], injection_mode: 'normal', status: 'active',
  created_at: time(1), ...patch });
const archived = (entry, patch = {}) => ({ ...entry, status: 'superseded', replaced_by_id: 'v2',
  superseded_reason: 'outdated', ...patch });
const replace = ({ entries = [], pending = [], tombstones = [] }) => replaceMigrationDatabase({
  kv: [[LONG_TERM_KEY, entries], [PENDING_MEMORY_KEY, pending], [MEMORY_TOMBSTONES_KEY, tombstones]],
  stories: [], nodes: [], extras: [], connections: [],
});

async function restoreTwice(local, backup, scope = 'chat') {
  await replace(backup);
  const rows = await captureVaultRecords();
  await replace(local);
  await restoreVaultRecords(rows, scope);
  const first = await readLongTermMemory();
  await restoreVaultRecords(rows, scope);
  assert.deepEqual(await readLongTermMemory(), first);
  return first;
}

test('同 ID 来源独立合并、去重和补齐轮次，保留第 4 步正文与生命周期规则', async () => {
  const source = id => ({ turnId: id, replyId: 'reply-' + id, evidence: id, capturedAt: time(1),
    userTextHash: 'user-' + id, replyTextHash: 'reply-' + id });
  const [a, b, c] = ['A', 'B', 'C'].map(source);
  const aReplay = { ...a, capturedAt: time(2) };
  const backup = archived(entry('v1', '旧正文', { content_updated_at: time(2), sources: [aReplay, b], source_turn_ids: ['A'] }));
  for (const sources of [[a], [a, c]]) {
    const local = entry('v1', '本机新正文', { content_updated_at: time(8), user_edited: true,
      sources, source_turn_ids: ['A', 'legacy'] });
    const { entries: [restored] } = await restoreTwice({ entries: [local] }, { entries: [backup] });
    assert.equal(restored.content, local.content);
    assert.deepEqual(restored.tags, local.tags);
    assert.equal(restored.status, 'superseded');
    assert.equal(restored.replaced_by_id, 'v2');
    assert.deepEqual(restored.sources, [...sources, b]);
    assert.deepEqual(new Set(restored.source_turn_ids), new Set(['legacy', ...restored.sources.map(item => item.turnId)]));
  }
});

for (const scope of ['chat', 'all']) {
  test(`${scope} 恢复时 tombstone 在两个方向都压过 active、superseded 和同 ID 候选`, async () => {
    const active = entry('v1', '活动正文', { updated_at: time(20) });
    const rejected = entry('new-candidate', '拒绝过的旧偏好', { type: 'organizer_preference' });
    const tombstones = [
      { id: 'entry:v1', entry_id: 'v1', fingerprint: memoryFingerprint(active.content), disposition: 'deleted' },
      { id: 'entry:old-candidate', entry_id: 'old-candidate', fingerprint: memoryFingerprint(rejected.content), disposition: 'rejected' },
    ];
    const saved = { entries: [active], pending: [rejected, { ...rejected, id: 'v1' }] };
    const removed = { tombstones };
    for (const [local, backup] of [[saved, removed], [removed, saved],
      [{ entries: [archived(active)] }, removed], [removed, { entries: [archived(active)] }]]) {
      assert.deepEqual(await restoreTwice(local, backup, scope), { entries: [], pending: [], tombstones });
    }
  });
}

for (const direction of ['本机编辑', '备份编辑']) {
  test(`${direction}的正文较新时，保留正文与标签并传播另一侧的替代关系`, async () => {
    const edited = entry('v1', '后来手动修改的正文', { updated_at: time(8), user_edited: true });
    // Older writers used updated_at for a later lifecycle change without editing the old body.
    const superseded = archived(entry('v1', '原始正文'), { updated_at: time(10), user_edited: false });
    const replacement = entry('v2', '替代正文', { created_at: time(10), updated_at: time(10) });
    const activeSide = { entries: [edited] };
    const replacedSide = { entries: [superseded, replacement] };
    const [local, backup] = direction === '本机编辑' ? [activeSide, replacedSide] : [replacedSide, activeSide];
    const state = await restoreTwice(local, backup);
    const old = state.entries.find(row => row.id === 'v1');
    assert.equal(old.status, 'superseded');
    assert.equal(old.replaced_by_id, 'v2');
    assert.equal(old.superseded_reason, 'outdated');
    assert.equal(old.content, edited.content);
    assert.deepEqual(old.tags, edited.tags);
    assert.equal(old.user_edited, true);
    assert.deepEqual((await readLongTermForRecall({}, state)).longTerm.map(row => row.id), ['v2']);
  });
}

test('正文时间支持旧格式，按可信的时间比较，平局和无法判断时保留本机', async () => {
  const testCases = [
    ['prefer-update', { updated_at: time(4) }, { updated_at: '2026-11-05T03:00:00+08:00' }, '备份'],
    ['fallback-create', { updated_at: '无效时间', created_at: time(1) }, { updated_at: time(3) }, '备份'],
    ['invalid-calendar', { updated_at: '2026-02-30', created_at: undefined },
      { updated_at: time(8) }, '本机'],
    ['date-only', { updated_at: '2026-11-05' }, { updated_at: '2026-11-03' }, '本机'],
    ['old-wall-time', { updated_at: '2026-11-04 12:00:00.000' }, { updated_at: '2026-11-04T13:00:00.000' }, '备份'],
    ['same-time', { updated_at: time(4) }, { updated_at: '2026-11-04T00:00:00.000Z' }, '本机'],
    ['unknown-local', { created_at: undefined, updated_at: 'yesterday', user_edited: true }, { updated_at: time(8) }, '本机'],
    ['unknown-backup', { updated_at: time(4) }, { created_at: undefined, updated_at: null }, '本机'],
    ['undated-edit', { created_at: time(1), user_edited: true }, { updated_at: time(8) }, '本机'],
    ['body-clock', { updated_at: time(12), content_updated_at: time(2) },
      { updated_at: time(9), content_updated_at: time(6) }, '备份'],
  ];
  const local = testCases.map(([id, patch]) => entry(id, '本机', patch));
  const backup = testCases.map(([id, , patch]) => entry(id, '备份', patch));
  const state = await restoreTwice({ entries: local }, { entries: backup });
  for (const [id, , , expected] of testCases) {
    const row = state.entries.find(item => item.id === id);
    assert.deepEqual([row.content, row.tags], [expected, [expected]], id);
  }
});

test('两侧均为 superseded 时，完整替代关系优先于缺指针的旧记录', async () => {
  const legacy = entry('v1', '旧版替代记录', { status: 'superseded', updated_at: time(2) });
  const complete = archived(entry('v1', '已知替代来源'), { updated_at: time(3), superseded_reason: 'merged' });
  for (const [local, backup] of [[legacy, complete], [complete, legacy]]) {
    const { entries: [record] } = await restoreTwice({ entries: [local] }, { entries: [backup] });
    assert.equal(record.status, 'superseded');
    assert.equal(record.replaced_by_id, 'v2');
    assert.equal(record.superseded_reason, 'merged');
  }
});

test('历史 deleted 状态在恢复时形成墓碑，后续旧备份也无法复活', async () => {
  const active = entry('v1', '将删除的正文', { updated_at: time(8) });
  const deleted = { ...active, status: 'deleted' };
  for (const [local, backup] of [[active, deleted], [deleted, active]]) {
    const state = await restoreTwice({ entries: [local] }, { entries: [backup] });
    assert.deepEqual(state.entries, []);
    assert.equal(state.tombstones[0]?.entry_id, 'v1');
    assert.equal(state.tombstones[0]?.fingerprint, memoryFingerprint(deleted.content));
  }
});

test('锁定设置不会给旧正文刷新时间，之后可合并较新的备份正文和本机锁定', async () => {
  const now = Date.now();
  const local = entry('v1', '本机旧正文', { updated_at: now - 20_000 });
  const backup = entry('v1', '备份新正文', { updated_at: now - 10_000 });
  await replace({ entries: [local] });
  await changeLongTermMemory('v1', 'lock');
  const locked = (await readLongTermMemory()).entries[0];
  assert.equal(locked.user_locked, true);
  const { entries: [merged] } = await restoreTwice({ entries: [locked] }, { entries: [backup] });
  assert.equal(merged.content, backup.content);
  assert.deepEqual(merged.tags, backup.tags);
  assert.equal(merged.user_locked, true);
});

test('编辑已替代的条目后恢复旧备份，正文更新但不会重新进入召回', async () => {
  const stale = entry('v1', '旧备份正文', { updated_at: Date.now() - 10_000 });
  await replace({ entries: [archived(stale), entry('v2', '替代正文')] });
  await changeLongTermMemory('v1', 'edit', { content: '归档后补写的正文', tags: '补写' });
  const { entries } = await readLongTermMemory();
  assert.ok(entries.find(row => row.id === 'v1').content_updated_at > stale.updated_at);
  const state = await restoreTwice({ entries }, { entries: [stale] });
  const record = state.entries.find(row => row.id === 'v1');
  assert.equal(record.status, 'superseded');
  assert.equal(record.replaced_by_id, 'v2');
  assert.equal(record.content, '归档后补写的正文');
  assert.deepEqual(record.tags, ['补写']);
  assert.deepEqual((await readLongTermForRecall({}, state)).longTerm.map(row => row.id), ['v2']);
});
