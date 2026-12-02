import assert from 'node:assert/strict';
import { test } from 'node:test';
import 'fake-indexeddb/auto';
import { db, replaceMigrationDatabase } from '../js/db.js';
import { chooseDeepTalkReply, deepTalkRequestPreview, generateDeepTalk, saveDeepTalkSettings, selectedReply } from '../js/deeptalk.js';
import { buildDeepTalkContext, recallContextKey } from '../js/deeptalk-context.js';
import { CHAT_IDLE_GAP } from '../js/deeptalk-window.js';
import { LONG_TERM_KEY } from '../js/long-term-memory-data.js';
import { selectLongTermMemory } from '../js/long-term-memory-recall.js';

const at = Date.UTC(2026, 11, 2);
const row = (id, content, patch) => ({ id, content, status: 'active', injection_mode: 'normal', ...patch });
const a = row('A', '陶瓷滤杯使用锥形滤纸。');
const b = row('B', '旅行相机收在绿色防水包里。');
const query = '陶瓷滤杯使用锥形滤纸吗？';
const build = ({ text = '然后呢？', turns = [], rows = [a, b], time = at, manualKeys, mutedContexts } = {}) =>
  buildDeepTalkContext({ text, turns, at: time, manualKeys, prepareOnly: true, memory: { longTerm: rows, mutedContexts } });

const reply = (id, refs, patch) => ({ id, text: '收到，我来说明。', status: 'done', refs, ...patch });
const turn = (id, refs, patch) => ({ id, text: query, selectedId: id, at: at - 1,
  replies: [reply(id, refs)], ...patch });
const newRef = id => ({ key: 'memory/' + id, longTerm: true, memoryRecall: 'normal_new' });
const prior = turn('prior', [newRef('A')]);
const modes = ['normal_new', 'normal_continued', 'manual'];
function hits(refs) {
  const actual = refs.filter(ref => ref.longTerm).map(ref => [ref.key.slice('memory/'.length), ref.memoryRecall]);
  return [...modes.map(mode => actual.filter(([, type]) => type === mode).map(([id]) => id)), actual.map(([id]) => id)];
}
const none = [[], [], [], []];
const continued = [[], ['A'], [], ['A']];

test('连续对话逐轮验收，只有新命中可以把资格续给下一轮', () => {
  const history = [];
  const steps = [
    [query, [['A'], [], [], ['A']]],
    ['对，就是这个。', continued],
    ['那帮我列个表。', none],
    ['如果换成陶瓷滤杯使用锥形滤纸呢？', [['A'], [], [], ['A']]],
    ['那预算够吗？', continued],
    ['然后呢？', none],
  ];
  for (const [index, [text, expected]] of steps.entries()) {
    const context = build({ text, turns: history, time: at + index });
    assert.deepEqual(hits(context.used), expected, text);
    history.push(turn('turn-' + index, context.used, { text, at: at + index }));
  }
  // When both rules are satisfied, the item counts as a new hit and appears once.
  const both = build({ text: steps[3][0], turns: [prior] });
  assert.deepEqual(hits(both.used), steps[3][1]);
});

test('短句须有明确承接、指代或微调，纯应答、日常状态和切题都不延续', () => {
  for (const text of ['然后呢？', '那后来呢？', '对，就是这个。', '嗯，那继续。', '那这样呢？', '如果换成三月呢？',
    '那预算够吗？', '改成别家呢？', '如果换一个呢？', '那帮我列个表。']) {
    assert.deepEqual(hits(build({ text, turns: [prior] }).used), continued, text);
  }
  for (const text of ['嗯', '好', '哈哈', '笑死', '今天好累', '我刚到家', '去吃饭了', '那天气怎么样？',
    '那股票怎么投资？', '换个话题，聊聊电影。', '然后呢？顺便聊聊宠物。', '那继续说。'.repeat(10)]) {
    assert.deepEqual(hits(build({ text, turns: [prior] }).used), none, text);
  }
});

test('只使用可见范围最近有效轮的当前选中回复，旧引用和手动引用不给资格', () => {
  for (const patch of [
    { status: 'error' }, { status: 'partial' }, { status: 'running' }, { status: 'stopped' },
    { error: '连接断开' }, { flagged: true }, { text: '' },
  ]) {
    const invalid = turn('invalid', [], { replies: [reply('invalid', [newRef('B')], patch)] });
    assert.deepEqual(hits(build({ turns: [prior, invalid] }).used), continued, JSON.stringify(patch));
    assert.deepEqual(hits(build({ turns: [invalid] }).used), none, JSON.stringify(patch));
  }
  const excluded = turn('excluded', [newRef('B')], { excludeContext: true });
  assert.deepEqual(hits(build({ turns: [prior, excluded] }).used), continued);
  const later = turn('later', [], { selectedId: 'chosen', replies: [
    reply('discarded', [newRef('B')]), reply('chosen', [{ longTerm: true, key: 'memory/A', memoryRecall: 'manual' }]),
  ] });
  assert.deepEqual(hits(build({ turns: [prior, later] }).used), none);
  assert.deepEqual(hits(build({ turns: [prior, turn('old', [{ longTerm: true, key: 'memory/A' }])] }).used), none);
  const anchorB = { ...later, selectedId: 'discarded' };
  assert.deepEqual(hits(build({ turns: [prior, anchorB] }).used), [[], ['B'], [], ['B']]);
});

test('6 小时边界以有效轮次为准，过期不会阻止真正的新命中', () => {
  assert.deepEqual(hits(build({ turns: [prior], time: prior.at + CHAT_IDLE_GAP }).used), continued);
  const time = prior.at + CHAT_IDLE_GAP + 1;
  assert.deepEqual(hits(build({ turns: [prior], time }).used), none);
  assert.deepEqual(hits(build({ text: query, turns: [prior], time }).used), [['A'], [], [], ['A']]);
});

test('当轮禁用、过期状态和预算仍限制延续，新命中优先，手动只记录为手动', () => {
  for (const patch of [{ status: 'superseded' }, { status: 'deleted' }, { injection_mode: 'always' },
    { injection_mode: 'manual_only' }, { sensitiveTopics: ['past_relationship'] }, { legacy: { excludedSource: true } }]) {
    assert.deepEqual(hits(build({ turns: [prior], rows: [{ ...a, ...patch }] }).used), none);
  }
  const mutedContexts = [{ context: recallContextKey('然后呢？'), keys: ['memory/A'] }];
  assert.deepEqual(hits(build({ turns: [prior], mutedContexts }).used), none);
  const manual = build({ text: query, turns: [prior], manualKeys: ['memory/A'] });
  assert.deepEqual(hits(manual.used), [[], [], ['A'], ['A']]);
  assert.deepEqual(hits(build({ turns: [turn('manual', manual.used)] }).used), none);
  const longA = { ...a, content: a.content + '甲'.repeat(980) };
  const longB = { ...b, content: b.content + '乙'.repeat(980) };
  const selected = selectLongTermMemory([longA, longB], { text: b.content, priorNormalKeys: ['memory/A'] });
  assert.deepEqual(selected.regular.picked.map(item => item.id), ['B']);
  assert.ok(selected.regular.tokens <= 1500);
});

test('正式发送和资料预览使用已保存的选中版本并记录实际带入类别', async t => {
  await replaceMigrationDatabase({ kv: [[LONG_TERM_KEY, [a, b]]], stories: [], nodes: [], extras: [], connections: [] });
  const conn = { id: 'continuity-test', apiKey: 'test', model: 'test', format: 'openai',
    baseUrl: 'https://example.test/v1', stream: false, maxTokens: 800 };
  await db.put('connections', conn);
  await saveDeepTalkSettings({ connectionId: conn.id, autoSearchMemory: false, autoWriteLongTermMemory: false,
    autoTopics: false, autoStoryRecall: false });
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    requests.push(JSON.parse(options.body));
    return Response.json({ choices: [{ message: { content: '已回答。' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 600, completion_tokens: 4 } });
  });
  const send = async text => generateDeepTalk({ text });
  const first = await send(query);
  const fresh = selectedReply(first);
  assert.deepEqual(hits(fresh.refs), [['A'], [], [], ['A']]);
  await db.kvSet('deeptalk.v1.turn.' + first.id, { ...first, replies: [...first.replies,
    reply('alternate', [{ key: 'memory/B', longTerm: true, memoryRecall: 'manual' }])] });
  await chooseDeepTalkReply(first.id, 'alternate');
  assert.deepEqual(hits((await deepTalkRequestPreview('然后呢？')).used), none);
  await chooseDeepTalkReply(first.id, fresh.id);
  assert.deepEqual(hits((await deepTalkRequestPreview('然后呢？')).used), continued);
  const second = await send('对，就是这个。');
  assert.deepEqual(hits(selectedReply(second).refs), continued);
  assert.match(requests[1].messages.at(-1).content, /陶瓷滤杯使用锥形滤纸/);
  const third = await send('那帮我列个表。');
  assert.deepEqual(hits(selectedReply(third).refs), none);
  assert.doesNotMatch(requests[2].messages.at(-1).content, /陶瓷滤杯使用锥形滤纸/);
  assert.equal(requests.length, 3);
});
