import assert from 'node:assert/strict';
import { test } from 'node:test';
import 'fake-indexeddb/auto';
import { extraChapterBoundary, runExtraRecall, buildExtraRecallCandidates, EXTRA_RECALL_LIMITS, EXTRA_RECALL_KIND } from '../js/extra-recall.js';
import { buildExtraContext, fixedExtraChapters } from '../js/fanwai.js';
import { db } from '../js/db.js';
import { longExtraStory, recallQuestions } from './fixtures/extra-recall-story.mjs';

const conn = { id: 'helper', model: 'helper', format: 'openai', baseUrl: 'https://helper.test/v1', apiKey: 'test', stream: false };
const response = data => Response.json({ choices: [{ message: { content: JSON.stringify(data) }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 1200, completion_tokens: 40 } });
const pick = (input, marker) => input.candidates.flatMap(c => c.segments.flatMap(segment =>
  segment.text.includes(marker) ? [{ id: c.id, start: segment.n, end: segment.n, reason: '诊断信息不能进入写作请求' }] : [])).slice(0, 1);

function setup(story, nodes, options = {}) {
  const extra = { request: '以前送给她、后来一直留着的东西。', story, recentN: 6, pinned: [],
    cast: { owner: { kind: 'named', name: '许秋' } }, scope: 'public', template: { name: '论坛体' }, ...options };
  const boundary = extraChapterBoundary(story, nodes, { anchorId: extra.anchorId || 'a110' });
  const opts = { ...extra, anchorNo: boundary.anchorNo };
  return { ...boundary, options: opts, fixed: fixedExtraChapters(boundary.chapters, opts) };
}

test('锚点 ID 截断并保留旧章号，所有素材排除失败、未来、离线旧分支和其他故事', () => {
  const { story, nodes } = longExtraStory();
  for (const [n, invalid] of [
    [60, { status: 'streaming' }], [61, { status: 'error' }], [62, { flagged: true }],
    [64, { relayJob: 'job' }], [65, { status: 'partial' }], [66, { error: {} }],
    [67, { kind: 'ooc' }],
  ]) Object.assign(nodes.get('a' + n), invalid, { text: '# 非法\n\n不得传入的正文 ' + n + '，其中还有星形钥匙。' });
  const boundary = extraChapterBoundary(story, nodes, { anchorId: 'a70', anchorNo: 1 });
  // The OOC row was never a numbered chapter. The failed rows still keep their original numbers.
  assert.equal(boundary.anchorNo, 69);
  assert.equal(boundary.chapters.find(c => c.id === 'a68').no, 67);
  assert.equal(boundary.chapters.find(c => c.id === 'a60').eligible, false);
  const spec = setup(story, nodes, { anchorId: 'a70', pinned: [17, 60, 91] });
  const candidates = buildExtraRecallCandidates(spec.chapters, spec.options, spec.fixed);
  assert.ok(candidates.candidates.length);
  assert.doesNotMatch(candidates.input, /不得传入|旧分支独有|未来隔离|晨星印记|当前角色状态|存在于设定字段/);
  const ctx = buildExtraContext(story, { ...spec.options, ...boundary });
  assert.deepEqual(ctx.info.pinnedChapters, [17]);
  assert.deepEqual(ctx.info.recentChapters, [58, 59, 63, 67, 68, 69]);
  assert.doesNotMatch(ctx.system, /不得传入|晨星印记|旧分支独有/);
  assert.equal(extraChapterBoundary(story, nodes, { anchorId: 'old-branch', anchorNo: 17 }), null);
  assert.equal(extraChapterBoundary(story, nodes, { anchorId: 'a60' }), null);
  assert.equal(extraChapterBoundary(story, nodes, { anchorNo: 17 }), null);
  assert.deepEqual(extraChapterBoundary(story, nodes, { anchorNo: 0 }), { chapters: [], anchorNo: 0 });
  const wrong = new Map(nodes);
  wrong.set('u70', { ...wrong.get('u70'), storyId: 'other' });
  assert.equal(extraChapterBoundary(story, wrong, { anchorId: 'a70' }), null);
});

test('114 章与 20 条标注，分别统计本地候选和模拟选择后的最终上下文', async t => {
  const { story, nodes } = longExtraStory();
  let expected;
  let candidateRecall = 0;
  let finalRecall = 0;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const messages = JSON.parse(init.body).messages;
    const input = JSON.parse(messages.at(-1).content);
    assert.ok(messages.reduce((count, message) => count + message.content.length, 0) <= EXTRA_RECALL_LIMITS.inputChars);
    const selected = pick(input, expected.target);
    candidateRecall += Number(!!selected.length);
    return response({ selected, gaps: [] });
  });
  for (expected of recallQuestions) {
    const spec = setup(story, nodes, { request: expected.request });
    const recall = await runExtraRecall({ ...spec, conn });
    const ctx = buildExtraContext(story, { ...spec.options, chapters: spec.chapters, recall });
    const section = ctx.info.parts.find(part => part.label === '自动检索旧剧情');
    finalRecall += Number(section?.text.includes(expected.target) === true);
    assert.deepEqual(recall.evidence.map(row => row.chapter), [expected.chapter], expected.request);
    assert.doesNotMatch(ctx.system, /诊断信息不能进入写作请求|旧分支独有/);
  }
  t.diagnostic(`Candidate Recall ${candidateRecall}/20; Final Context Recall ${finalRecall}/20 (mock selector)`);
});

test('首轮遗漏触发一次补查；忽略重叠、伪引文和过界句段，最终 2 个独立证据', async t => {
  const { story, nodes } = longExtraStory();
  const spec = setup(story, nodes, { request: '回想「星形钥匙」和指环来源。', anchorId: 'a70' });
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const input = JSON.parse(JSON.parse(init.body).messages.at(-1).content);
    calls.push(input);
    assert.doesNotMatch(JSON.stringify(input), /旧分支独有|未来隔离|晨星印记|当前角色状态/);
    const selected = pick(input, calls.length === 1 ? '星形钥匙' : '月银指环');
    assert.ok(selected.length);
    return response({ selected: [...selected, ...selected, { ...selected[0], end: 80 }, { id: 300, start: 1, end: 1, quote: '伪造原文' }],
      gaps: calls.length === 1 ? ['月银指环'] : ['再次要求补查'] });
  });
  const result = await runExtraRecall({ ...spec, conn });
  assert.equal(calls.length, 2);
  assert.equal(result.selected, 1);
  assert.equal(result.coverage, 1);
  assert.deepEqual(result.evidence.map(row => row.chapter), [17, 28]);
  assert.ok(result.evidence.every(row => spec.chapters.find(c => c.id === row.nodeId).body.slice(row.start, row.end) === row.text));
  assert.doesNotMatch(JSON.stringify(result.evidence), /伪造原文/);
  await new Promise(resolve => setImmediate(resolve));
  const usage = await db.kvGet('usageLog', []);
  assert.ok(usage.some(row => row.kind === EXTRA_RECALL_KIND));
});

test('模板快照、recent 和 pin 优先并去重，当前设定只沿用到写作模型', async t => {
  const { story, nodes } = longExtraStory();
  const spec = setup(story, nodes, { request: '星形钥匙、旧戏院铜铃、近况隔离专用标记。', pinned: [17, 98] });
  let n = 0;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    n++;
    assert.doesNotMatch(init.body, /星形钥匙送给|旧戏院铜铃被|近况隔离专用标记。|当前世界设定写着|当前角色状态标记/);
    return response({ selected: [], gaps: [] });
  });
  const recall = await runExtraRecall({ ...spec, conn });
  assert.ok(n > 0);
  const ctx = buildExtraContext(story, { ...spec.options, chapters: spec.chapters, recall });
  assert.deepEqual(ctx.info.pinnedChapters, [17, 98]);
  assert.deepEqual(ctx.info.recentChapters, [105, 106, 107, 108, 109, 110]);
  assert.deepEqual(ctx.info.snapshotChapters, [108, 109, 110]);
  assert.equal((ctx.system.match(/星形钥匙送给/g) || []).length, 1);
  assert.equal(recall.evidence.length, 0);
});

test('首轮异常降级，补检异常保留首轮证据，取消或超时不会等待未完成的请求', async t => {
  const { story, nodes } = longExtraStory();
  const spec = setup(story, nodes, { request: '回想「星形钥匙」和指环来源。' });
  let mode = 'fail';
  let count = 0;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    count++;
    if (mode === 'hang') return new Promise(() => {});
    if (mode === 'fail' || count === 2) return Response.json({ error: { message: 'bad request' } }, { status: 500 });
    const input = JSON.parse(JSON.parse(init.body).messages.at(-1).content);
    return response({ selected: pick(input, '星形钥匙'), gaps: ['月银指环'] });
  });
  assert.equal((await runExtraRecall({ ...spec, conn })).status, 'fallback');
  mode = 'coverage'; count = 0;
  const result = await runExtraRecall({ ...spec, conn });
  assert.equal(count, 2);
  assert.deepEqual(result.evidence.map(row => row.chapter), [17]);
  assert.deepEqual(result.missing, ['月银指环']);
  mode = 'hang'; count = 0;
  const limits = { ...EXTRA_RECALL_LIMITS, timeoutMs: 50 };
  assert.equal((await runExtraRecall({ ...spec, conn, limits })).status, 'fallback');
  const controller = new AbortController();
  const operation = runExtraRecall({ ...spec, conn, signal: controller.signal, limits });
  controller.abort();
  assert.equal((await operation).status, 'fallback');
  assert.equal((await runExtraRecall({ ...spec, conn: null })).status, 'skipped');
  count = 0;
  assert.equal((await runExtraRecall({ ...spec, conn, stillCurrent: async () => false })).status, 'fallback');
  assert.equal(count, 0);
});

test('候选和证据预算有界，普通同章不超过两段，明确点名可保留第三段', () => {
  const { story, nodes } = longExtraStory();
  const long = ('林舟在海边找到了羽毛邮签，许秋检查了它的编号。 ' + '甲'.repeat(220) + '。').repeat(12);
  for (let n = 1; n <= 55; n++) nodes.get('a' + n).text = '# 港口\n\n' + long;
  const count = batch => batch.candidates.filter(row => row.chapter.no === 21).length;
  const spec = setup(story, nodes, { request: '许秋如何保存羽毛邮签？', recentN: 0, template: { name: '小说体' } });
  const ordinary = buildExtraRecallCandidates(spec.chapters, spec.options, spec.fixed);
  assert.ok(count(ordinary) <= 2);
  const explicit = buildExtraRecallCandidates(spec.chapters, { ...spec.options, request: '第 21 章的羽毛邮签' }, spec.fixed);
  assert.equal(count(explicit), 3);
  assert.ok(explicit.candidates.length <= 24);
  assert.ok(explicit.input.length <= 8000);
});
