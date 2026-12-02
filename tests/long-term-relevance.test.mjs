import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildDeepTalkContext, recallContextKey } from '../js/deeptalk-context.js';
import { selectLongTermMemory } from '../js/long-term-memory-recall.js';
import { evaluate } from './fixtures/long-term-relevance/evaluate.mjs';

const row = (id, content, patch = {}) => ({ id, content, status: 'active', injection_mode: 'normal', ...patch });
const keys = refs => refs.filter(ref => ref.longTerm).map(ref => ref.key);

test('开发集中的正负例都按预期进入日常聊天上下文', () => {
  const run = evaluate('development');
  assert.equal(run.rows.length, 20);
  for (const sample of run.rows) {
    assert.deepEqual([...sample.picked].sort(), [...sample.expected].sort(), sample.id);
  }
});

test('隐藏验收集达到冻结的误带入和漏召回合格线', () => {
  const run = evaluate('holdout');
  assert.equal(run.rows.length, 10);
  const errors = run.rows.filter(row => row.extra.length || row.missed.length)
    .map(({ id, extra, missed }) => ({ id, extra, missed }));
  assert.ok(run.passed, JSON.stringify({ falsePositiveRate: run.falsePositiveRate,
    falseNegativeRate: run.falseNegativeRate, zeroCarryFailures: run.zeroCarryFailures, errors }));
});

test('正文可以零条带入，常驻、手选、敏感、排除和禁用规则保持原状', () => {
  const text = '分贝计校准记录请帮我核对一下。';
  const rows = [
    row('regular', '分贝计校准记录放在抽屉里。'),
    row('muted', '分贝计校准记录不自动参考。'),
    row('private', '分贝计校准记录属于敏感对话。', { sensitiveTopics: ['sealed_letter'] }),
    row('legacy', '分贝计校准记录包含旧敏感标记。', { legacy: { sensitiveTopics: ['school_memory'] } }),
    row('excluded', '分贝计校准记录已经排除。', { legacy: { excludedSource: true } }),
    row('superseded', '分贝计校准记录已被替代。', { status: 'superseded' }),
    row('deleted', '分贝计校准记录已删除。', { status: 'deleted' }),
    row('manual', '分贝计校准记录需要手选。', { injection_mode: 'manual_only' }),
    row('always', '示例常驻条目。', { injection_mode: 'always' }),
    row('private-always', '示例敏感常驻条目。', { injection_mode: 'always', sensitiveTopics: ['sealed_letter'] }),
  ];
  const build = (text, manualKeys) => buildDeepTalkContext({ text, manualKeys, prepareOnly: true, memory: {
    longTerm: rows, mutedContexts: [{ context: recallContextKey(text), keys: ['memory/muted'] }],
  } });
  const relevant = build(text);
  assert.deepEqual(keys(relevant.used), ['memory/regular']);
  assert.deepEqual(keys(relevant.always), ['memory/always']);
  assert.match(relevant.messages.at(-1).content, /长期动态记忆 · 本轮参考/);
  assert.deepEqual(relevant.activeSensitive, []);

  const unrelatedText = '公交车什么时候到？';
  const unrelated = build(unrelatedText);
  assert.deepEqual(keys(unrelated.used), []);
  assert.equal(unrelated.messages.at(-1).content, unrelatedText);
  assert.equal(unrelated.cachePrefix, relevant.cachePrefix);
  assert.deepEqual(keys(build('扯远了，' + text).used), []);

  const manual = build(unrelatedText, ['memory/private', 'memory/manual']);
  assert.deepEqual(keys(manual.used), ['memory/private', 'memory/manual']);
  assert.deepEqual(manual.activeSensitive, ['sealed_letter']);
  assert.match(manual.messages.at(-1).content, /长期动态记忆 · 本轮手动带入/);
});

test('预算不足时优先选择更相关的旧条目，手选和常驻沿用原预算', () => {
  const rows = [
    row('strong', '彩铅画纸纹理存样在抽屉第二层。' + '甲'.repeat(780), { updated_at: 1 }),
    row('weak', '拼图已整理完毕。' + '乙'.repeat(780), { updated_at: 2, tags: ['拼图收纳袋'] }),
    row('newest', '最新的观影感想。' + '丙'.repeat(780), { updated_at: 3 }),
  ];
  const text = '彩铅画纸纹理放在抽屉第二层吗？还记得拼图收纳袋吗？';
  const selected = selectLongTermMemory(rows, { text });
  assert.deepEqual(selected.regular.picked.map(item => item.id), ['strong']);
  assert.ok(selected.regular.tokens <= 1500);

  const all = [...rows, row('manual', '丁'.repeat(1100), { injection_mode: 'manual_only' }),
    row('always', '乙'.repeat(890), { injection_mode: 'always' })];
  const options = { manualKeys: ['memory/manual'] };
  const relevant = selectLongTermMemory(all, { ...options, text });
  const unrelated = selectLongTermMemory(all, { ...options, text: '公交车到了。' });
  assert.equal(unrelated.manual.picked[0].clipped, true);
  assert.deepEqual(unrelated.manual, relevant.manual);
  assert.deepEqual(unrelated.always, relevant.always);
  assert.equal(unrelated.regular.tokens, 0);
  assert.equal(selectLongTermMemory(rows).regular.tokens, 0);
});

test('近似拼写、跨标点的碎片以及简短回应都不构成关联', () => {
  const rows = [row('latin', '默认使用代码工具。', { tags: ['Prettier'] }),
    row('punctuation', '纸制房屋模型的尺寸。'), row('ack', '收到', { tags: ['明白'] })];
  for (const text of ['还记得 prettierish 吗？', '纸制！房屋？模型？', '收到。', '明白。', '']) {
    assert.deepEqual(selectLongTermMemory(rows, { text }).regular.picked, [], text);
  }
  assert.deepEqual(selectLongTermMemory(rows, { text: '还记得 Ｐｒｅｔｔｉｅｒ 吗？' }).regular.picked.map(item => item.id), ['latin']);
});

test('偏好信号只加强出现在同一分句中的相关正文', () => {
  const rows = [row('board', '我用便携画板，只在周末整理画具。')];
  const picked = text => selectLongTermMemory(rows, { text }).regular.picked.map(item => item.id);
  assert.deepEqual(picked('便携画板的使用偏好是什么？'), ['board']);
  assert.deepEqual(picked('便携画板哪种尺寸好？再问一下我的睡眠习惯。'), []);
});
