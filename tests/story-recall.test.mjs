import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildStoryRecall, runStoryRecall, selectStoryExcerpts, withStoryRecall } from '../js/story-recall.js';
import { db } from '../js/db.js';

const chest = '伊莱恩收下了银色胸针，答应代你保管到冬至。';
const story = { id: 'story', recallEnabled: true, cards: [{ name: '伊莱恩' }] };
const context = { system: '遵守当前设定。', messages: [{ role: 'assistant', content: '伊莱恩回到了大厅。' }], info: { parts: [] } };
const path = [
  { role: 'assistant', status: 'done', text: '# 信物\n' + chest + '\n\n【选项】\nA. 银色胸针被扔进了河里。\nB. 离开' },
  { role: 'assistant', kind: 'ooc', text: '场外提案：伊莱恩把银色胸针退还。' },
  { role: 'assistant', status: 'partial', text: '伊莱恩意外弄丢了银色胸针。' },
  { role: 'user', text: '我问伊莱恩银色胸针还在不在。' },
];
const answer = quote => JSON.stringify([{ id: 1, quote }]);

test('只从传入的当前分支取已完成的正文，过滤场外内容、选项和半章', () => {
  const selection = buildStoryRecall(story, path, context);
  assert.deepEqual(selection.choices, [{ id: 1, chapter: 1, text: chest }]);
  assert.equal(buildStoryRecall({ ...story, recallEnabled: false }, path, context), null);
  assert.equal(buildStoryRecall(story, path.slice(1), context), null);
  assert.equal(buildStoryRecall(story, [...path.slice(0, -1), { role: 'user', kind: 'ooc', text: path.at(-1).text }], context), null);
  assert.equal(buildStoryRecall(story, [...path.slice(0, -1), { role: 'user', text: '继续' }], context), null);
  assert.equal(buildStoryRecall(story, path, { ...context, messages: [{ role: 'assistant', content: chest }] }), null);
});

test('只接受逐字匹配的引文，去掉重复并限制整个补充段落的大小', () => {
  const selection = buildStoryRecall(story, path, context);
  assert.match(selectStoryExcerpts(answer(chest), selection), /银色胸针/);
  assert.equal(selectStoryExcerpts(answer('伊莱恩把胸针丢进河里了。'), selection), '');
  assert.equal(selectStoryExcerpts(answer(chest), { ...selection, visible: ['伊莱恩收下了银色胸针答应代你保管到冬至'] }), '');
  assert.equal(selectStoryExcerpts('想另外加一句', selection), '');
  const oversized = '过长的剧情内容不会被逐字硬切。'.repeat(60);
  const clipped = selectStoryExcerpts(answer(oversized), { choices: [{ id: 1, chapter: 1, text: oversized }], visible: [] });
  assert.ok(clipped.includes('硬切。') && !clipped.includes(oversized));
  assert.ok(Buffer.byteLength(clipped + '\n\n') <= 2400);
  const text = '伊莱恩收下的胸针在冬至才会交还。'.repeat(7);
  const block = selectStoryExcerpts(JSON.stringify([1, 2, 3].map(id => ({ id, quote: text }))),
    { choices: [1, 2, 3].map(id => ({ id, chapter: id, text })), visible: [] });
  assert.ok(block);
  assert.equal(block.split(text).length, 2);
});

test('启用后至多选一次，关闭不发请求，请求失败或取消时可以照常续写', async t => {
  t.mock.method(db, 'kvGet', async (_key, fallback) => fallback);
  t.mock.method(db, 'kvUpdate', async () => null);
  let requests = 0;
  let fail = false;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    requests++;
    const body = JSON.parse(init.body);
    assert.equal(body.model, 'helper');
    assert.match(body.messages[0].content, /最多5条/);
    assert.ok(body.max_tokens >= 1200);
    if (fail) return new Response('server busy', { status: 503 });
    return Response.json({ choices: [{ message: { content: answer(chest) }, finish_reason: 'stop' }] });
  });
  const args = { story, path, context, stillCurrent: () => true, getConnection: () => helper };
  assert.equal((await runStoryRecall({ ...args, story: { ...story, recallEnabled: false } })).status, '未触发');
  assert.equal(requests, 0);
  assert.match((await runStoryRecall(args)).text, /胸针/);
  assert.equal(requests, 1);
  fail = true;
  assert.equal((await runStoryRecall(args)).status, '检索失败跳过');
  assert.equal(requests, 2);
  assert.equal((await runStoryRecall({ ...args, signal: AbortSignal.abort() })).status, '已取消');
  assert.equal(requests, 2);
  assert.equal(context.system, '遵守当前设定。');
});

const helper = { apiKey: 'fixture', model: 'helper', baseUrl: 'https://example.test/v1' };
const unpack = text => JSON.parse(text.split('\n')[1]);
const pick = quotes => {
  const choices = quotes.map((text, i) => ({ id: i + 1, chapter: 30 - i, text }));
  return selectStoryExcerpts(JSON.stringify(choices.map(({ id, text }) => ({ id, quote: text }))), { choices, visible: [] });
};

test('普通与明确回忆分别取 10 和 12 章，保持原排序，最多五条有效引文', () => {
  const old = Array.from({ length: 17 }, (_, i) => ({ role: 'assistant', text: '银色胸针的线索编号' + i }));
  const query = text => buildStoryRecall(story, [...old, { role:'user', text }], context).choices;
  assert.equal(query('我想寻找银色胸针').length, 10);
  assert.equal(query('我们之前说过的银色胸针呢？').length, 12);
  const rows = unpack(pick(old.map(n => n.text)));
  assert.deepEqual(rows.map(r => r.章), [30,29,28,27,26]);
  assert.deepEqual(rows.map(r => r.原文), old.slice(0,5).map(n => n.text));
});

test('精确按含包装和间隔的 UTF-8 预算，保留完整句子和 emoji，超限停止加入下一条', () => {
  const first = '💍冬至之前，胸针留在这里。'.repeat(19);
  const second = '翌日商队抵达驿站。';
  const remaining = 2400 - Buffer.byteLength(pick([first, second]) + '\n\n');
  const exact = second + 'a'.repeat(remaining);
  assert.equal(Buffer.byteLength(pick([first, exact]) + '\n\n'), 2400);
  assert.deepEqual(unpack(pick([first, exact + 'b', chest])), [{ 章:30, 原文:first }]);
  const sentence = '银色胸针💍藏在木盒里。';
  const shortened = pick([sentence.repeat(120)]);
  const quote = unpack(shortened)[0].原文;
  assert.ok(quote && quote.endsWith('。') && quote.isWellFormed() && !quote.includes('�'));
  assert.ok(Buffer.byteLength(shortened + '\n\n') <= 2400);
  assert.equal(pick(['无标点'.repeat(900)]), '');
});

test('跨章相同、同一来源重叠和伪造资料不占有效名额', () => {
  const other = '次日清晨，商队已经撤离。';
  const selection = { visible: [], choices: [
    {id:1,chapter:7,text:chest}, {id:2,chapter:8,text:chest}, {id:3,chapter:1,text:other}, {id:5,chapter:7,text:chest.slice(1)},
  ] };
  const rows = [{id:1,quote:chest}, {id:2,quote:chest}, {id:1,quote:chest.slice(1)}, {id:5,quote:chest.slice(1)}, {id:4,quote:other}, {id:3,quote:other}];
  assert.deepEqual(unpack(selectStoryExcerpts(JSON.stringify(rows), selection)), [{章:7,原文:chest},{章:1,原文:other}]);
});

test('只有最终用户副本增加文本 part，原图文顺序不变，检索内容不含图片', () => {
  const parts = [{type:'text',text:'银色胸针在哪里？'}, {type:'image_url',image_url:{url:'data:image/jpeg;base64,AAAA'}}];
  const messages = [...context.messages, { role:'user',content:parts }];
  const original = structuredClone(messages);
  const selection = buildStoryRecall(story, path, { ...context, messages });
  assert.doesNotMatch(JSON.stringify(selection), /base64|AAAA/);
  const block = selectStoryExcerpts(answer(chest), selection);
  const copy = withStoryRecall(messages, block);
  assert.deepEqual(copy.at(-1).content, [{ type:'text', text:block+'\n\n' }, ...parts]);
  assert.deepEqual(messages, original);
  assert.equal(copy.length, messages.length);
  assert.equal(copy[0], messages[0]);
  assert.equal(withStoryRecall(messages, ''), messages);
});

test('12 秒覆盖连接与网络，取消会中止，旧轮即使晚到也无法交给新一轮', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  t.mock.method(db, 'kvGet', async (_key, fallback) => fallback);
  t.mock.method(db, 'kvUpdate', async () => null);
  const args = { story, path, context, getConnection: () => helper, stillCurrent: () => true };
  let pending = Promise.withResolvers();
  let started = Promise.withResolvers();
  t.mock.method(globalThis,'fetch', async (_,init) => {
    started.resolve(init.signal);
    return pending.promise;
  });
  const response = () => Response.json({ choices:[{message:{content:answer(chest)}, finish_reason:'stop'}] });
  const first = runStoryRecall(args);
  const signal = await started.promise;
  t.mock.timers.tick(11999);
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(1);
  assert.deepEqual(await first, { status:'超时跳过' });
  assert.ok(signal.aborted);
  const late = pending;
  pending = Promise.withResolvers();
  started = Promise.withResolvers();
  const second = runStoryRecall(args);
  await started.promise;
  late.resolve(response());
  pending.resolve(Response.json({ choices:[{message:{content:'[]'}, finish_reason:'stop'}] }));
  assert.deepEqual(await second, {status:'无有效命中', candidates:1});
  const conn = Promise.withResolvers();
  const slow = runStoryRecall({ ...args, getConnection: () => conn.promise });
  t.mock.timers.tick(12000);
  assert.equal((await slow).status, '超时跳过');
  conn.resolve(helper);
  const ctrl = new AbortController();
  started = Promise.withResolvers();
  pending = Promise.withResolvers();
  const cancelled = runStoryRecall({ ...args, signal:ctrl.signal });
  const aborted = await started.promise;
  ctrl.abort();
  assert.equal((await cancelled).status, '已取消');
  assert.ok(aborted.aborted);
  pending.resolve(response());
  let active = true;
  started = Promise.withResolvers();
  pending = Promise.withResolvers();
  const stale = runStoryRecall({ ...args, stillCurrent: () => active });
  await started.promise;
  active = false;
  pending.resolve(response());
  assert.deepEqual(await stale, {status:'已取消'});
});
