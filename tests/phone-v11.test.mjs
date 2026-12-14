import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { db } from '../js/db.js';
import { captureVaultRecords, restoreVaultRecords } from '../js/vault-data.js';
import { createPhoneContextAdapter } from '../js/phone/context-adapter.js';
import { createPhoneStorageAdapter } from '../js/phone/storage-adapter.js';
import { createPhoneApiAdapter } from '../js/phone/api-adapter.js';
import { generatedJSON } from '../js/phone/generated-json.js';
import { communityRefreshJob, observeCommunityRefresh, parseCommunityBatch, refreshCommunity, startCommunityRefresh } from '../js/phone/community-service.js';
import { communityRefreshCount, communityRefreshDefaults } from '../js/phone/model.js';
import { normalizeSocialTopic, readWeiboHotPosts, socialTopics, weiboTrends } from '../js/phone/social-service.js';

globalThis.document = { getElementById: () => null };

const world = '每年港口都有灯节';
const actor = { nickname: '港口报摊', title: '街坊', verified: true };
const fence = '\x60\x60\x60';
const controller = () => new AbortController();
const noAbort = () => controller().signal;
const directory = ids => ids.map(id => ({ id }));

async function fixture(t, storyId) {
  const context = createPhoneContextAdapter();
  const storage = createPhoneStorageAdapter({ context });
  t.after(() => storage.dispose());
  await db.put('stories', { id: storyId, world, title: '港口', protagonist: { name: '你' },
    cards: [{ id: 'a', name: '阿蓝' }, { id: 'b', name: '阿茶' }] });
  const id = await storage.warmSpace({ hostStoryId: storyId });
  const space = await storage.readSpace(id);
  await storage.syncHostContacts(space, noAbort());
  const [a, b] = (await storage.list('contact', { spaceId: id })).items.filter(row => row.sourceType === 'card');
  return { storage, context, space, roles: [a.id, b.id] };
}
function batch(platform, roles, suffix = '', count = communityRefreshDefaults[platform]) {
  const [a, b] = roles;
  const hotTopics = ['灯市', '港口人流', '夜航班次', '灯塔施工', '本地天气'];
  const posts = Array.from({ length: count }, (_, i) => ({
    ...(i === 0 || platform === 'moments' ? { author: a } : { actor: i === 2 && platform === 'weibo'
      ? { nickname: '码头散步者', verified: false } : actor }),
    title: '笔记' + i, text: '灯节内容' + suffix + i,
    topics: platform === 'weibo' ? [...new Set([hotTopics[i % 3], ...hotTopics.slice(0, 3).filter((_, j) => j % count === i)])] : ['灯市'],
    ...(platform !== 'moments' && { images: [{ description: '沿岸灯火', ratio: '3:4' }] }),
    likes: platform === 'moments' ? [b] : [],
    comments: platform === 'moments' ? [{ author: b, text: '等我一起去' }]
      : [{ author: b, text: '人多吗' }, { actor: { nickname: '港口路人' }, text: '已经开场了' },
        ...(platform === 'rednote' ? [{ actor: { nickname: '小吃摊主' }, text: '今天人多' }] : [])],
  }));
  const hot = hotTopics.map((topic, i) => ({ title: '##词条' + i + '##', topic: '##' + topic + '##', score: i === 0 ? '9000' : null }));
  return { posts, ...(platform === 'weibo' && { hot }) };
}

test('JSON 容错处理围栏与解释，非法核心结构不能从子对象挽救', () => {
  assert.deepEqual(generatedJSON('对象如下。\n' + fence + 'json\n{"text":"] 内嵌字符"}\n' + fence), { text: '] 内嵌字符' });
  assert.deepEqual(generatedJSON('以下是结果：\n[{"text":"嗯"}]\n解释。'), [{ text: '嗯' }]);
  assert.throws(() => generatedJSON('说明 {"posts":[{"text":"只是一部分"}]'), /格式异常/);
  assert.throws(() => generatedJSON(fence + 'json\n{"posts":[1,]}\n' + fence), /格式异常/);
  const platform = 'weibo';
  const roles = ['a', 'b'];
  const example = batch(platform, roles);
  const parse = input => parseCommunityBatch(JSON.stringify(input), { platform, contacts: directory(roles), batchId: 'local' });
  const parsed = parse(example);
  assert.equal(parsed.hot[0].score, 9000);
  assert.equal(parsed.hot[0].badge, '爆');
  assert.equal(parsed.posts[1].actor.nickname, '港口报摊');
  assert.equal(parsed.posts[1].media[0].assetId, undefined);
  assert.equal(parsed.posts[2].actor.verified, false);
  example.posts[1].comments[0].author = '路过的海鸥';
  assert.equal(parse(example).posts[1].comments[0].actor.nickname, '路过的海鸥');
  assert.throws(() => parse([]), /缺少社区对象/);
  assert.throws(() => parse({}), /缺少帖子列表/);
  assert.throws(() => parse({ posts: [null, { text: ' ' }, { images: ['https://cdn.invalid/image'] }] }), /没有有效内容/);
});

test('五帖八热搜二十热评，通过真实 Phone 请求链区分完整、限长、断流和异常结束', async t => {
  const { storage, space, roles, context } = await fixture(t, 'community-output-pressure');
  const connectionId = 'community-pressure-fixture';
  await db.put('connections', { id: connectionId, format: 'openai', stream: true, model: 'fixture',
    apiKey: 'test-only', baseUrl: 'https://pressure.fixture/v1' });
  await db.updateStory(space.hostStoryId, story => ({ ...story, connectionId }));
  await storage.updateSpace(space.id, { prefs: { communityRefreshCounts: { weibo: 5 } } });
  const result = batch('weibo', roles, '', 5);
  result.hot.push(...['停靠变更', '海边集市', '今日放映'].map(topic => ({ title: topic, topic })));
  result.hot.forEach((row, i) => { row.title = '潮'.repeat(31) + i; });
  for (const row of result.posts) {
    row.text = '灯'.repeat(115) + ' } ]"';
    row.images = Array.from({ length: 2 }, () => ({ description: '景'.repeat(40), ratio: '3:4' }));
    row.comments = Array.from({ length: 4 }, (_, i) => ({ text: '评'.repeat(30),
      actor: { nickname: '客'.repeat(23) + i, title: '本'.repeat(24), avatar: '像'.repeat(40) } }));
  }
  const complete = JSON.stringify(result);
  const partial = complete.slice(0, 4647);
  assert.ok(complete.length > 5000);
  assert.equal(partial.length, 4647);
  let reply, calls = 0;
  const limit = 9728;
  const reportedTokens = 7900;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls++;
    assert.equal(String(url), 'https://pressure.fixture/v1/chat/completions');
    const request = JSON.parse(options.body);
    assert.equal(request.max_tokens, limit);
    assert.match(request.messages[0].content, /恰好有 5 条/);
    assert.match(request.messages[0].content, /每条初始评论 10–30 字/);
    const { text, finish, sse, broken } = reply;
    const usage = { prompt_tokens: 150, completion_tokens: reportedTokens };
    if (!sse) return Response.json({ choices: [{ message: { content: text }, finish_reason: finish }], usage });
    const encoder = new TextEncoder();
    const chunks = [text.slice(0, 2300), text.slice(2300)].map((content, i) => encoder.encode(
      'data: ' + JSON.stringify({ choices: [{ delta: { content }, finish_reason: i ? finish : null }],
        ...(i && finish && { usage }) }) + '\n\n'));
    return new Response(new ReadableStream({ pull(controller) {
      if (chunks.length) controller.enqueue(chunks.shift());
      else if (broken) controller.error(new Error('模拟连接中途丢失'));
      else controller.close();
    } }), { headers: { 'content-type': 'text/event-stream' } });
  });
  const run = () => refreshCommunity({ adapters: { storage, context, api: createPhoneApiAdapter() },
    space, platform: 'weibo', signal: noAbort() });
  for (const response of [{ text: complete }, { text: complete, sse: true },
    { text: fence + 'json\n' + complete + '\n' + fence }, { text: '按你的要求：' + complete + '\n请查收' }]) {
    reply = { ...response, finish: 'stop' };
    const batch = await run();
    assert.equal(batch.hot.length, 8);
    assert.equal(batch.posts.length, 5);
    assert.equal(batch.posts.reduce((sum, post) => sum + post.comments.length, 0), 20);
  }
  const retained = (await storage.list('post', { spaceId: space.id })).items;
  const board = (await storage.readSpace(space.id)).weiboHot;
  for (const [response, code, message, reason] of [
    [{ text: partial, finish: 'stop' }, 'phone_format', /JSON 内容未完整返回/, 'stop'],
    [{ text: partial, finish: 'length' }, 'phone_output_limit', /生成内容过长被截断，请调小单次刷新条数或重试/, 'length'],
    [{ text: partial, finish: 'max_tokens', sse: true }, 'phone_output_limit', /生成内容过长被截断，请调小单次刷新条数或重试/, 'max_tokens'],
    [{ text: partial, sse: true }, 'phone_stream_interrupted', /返回中途断开/, null],
    [{ text: partial, sse: true, broken: true }, 'phone_stream_interrupted', /返回中途断开/, null],
    [{ text: complete, finish: 'content_filter' }, 'phone_provider_finish', /异常状态结束/, 'content_filter'],
  ]) {
    const before = calls;
    reply = response;
    await assert.rejects(run(), error => {
      assert.equal(error.code, code);
      assert.match(error.message, message);
      assert.equal(error.completion.reason, reason);
      assert.equal(error.completion.textChars, response.text.length);
      assert.equal(error.completion.maxTokens, limit);
      assert.equal(error.completion.outputTokens, response.finish ? reportedTokens : null);
      return true;
    });
    assert.equal(calls, before + 1);
    assert.deepEqual((await storage.list('post', { spaceId: space.id })).items, retained);
    assert.deepEqual((await storage.readSpace(space.id)).weiboHot, board);
  }
  assert.equal(calls, 10);
  console.log('社区压力样本：完整 ' + complete.length + ' 字符，截断 ' + partial.length + ' 字符');
});

test('三端正常 stop 后完整落盘超出提示词建议的正文、评论、配图与资料', async t => {
  const { storage, space, roles, context } = await fixture(t, 'community-long-fields');
  const connectionId = 'community-long-fields-model';
  await db.put('connections', { id: connectionId, format: 'openai', stream: false, model: 'fixture',
    baseUrl: 'https://long-fields.fixture/v1', apiKey: 'test-only' });
  await db.updateStory(space.hostStoryId, story => ({ ...story, connectionId }));
  const adapters = { storage, context, api: createPhoneApiAdapter() };
  const text = '夜里码头人潮渐渐散去。'.repeat(20);
  const comment = '我等下也去岸边看看灯亮了没有。'.repeat(3);
  const description = '夜色下的港口，灯影倒映在水中，木船沿着岸边慢慢驶过。'.repeat(3);
  const topic = '港口灯节和夜航消息'.repeat(8);
  const title = '灯节夜航与街坊见闻'.repeat(30);
  const profile = { nickname: '港口灯节夜航观察员'.repeat(8), title: '负责记录港口和夜航变化'.repeat(8),
    avatar: '头戴旧帽子在夜航码头记录见闻的观察员'.repeat(8), verified: false };
  let reply;
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ choices: [{ message: { content: JSON.stringify(reply) }, finish_reason: 'stop' }] }));

  for (const platform of ['weibo', 'rednote', 'moments']) {
    reply = batch(platform, roles);
    const first = reply.posts[0];
    Object.assign(first, { text, title, images: [{ description, ratio: '3:4' }] });
    first.comments[0].text = comment;
    if (platform !== 'moments') first.comments[1].actor = profile;
    if (platform === 'rednote') first.topics = [topic];
    if (platform === 'weibo') {
      Object.assign(reply.hot[0], { title, topic });
      for (const post of reply.posts) post.topics = post.topics.map(tag => tag === '灯市' ? topic : tag);
    }

    const result = await refreshCommunity({ adapters, space, platform, signal: noAbort() });
    const saved = (await storage.list('post', { spaceId: space.id, reverse: true })).items.filter(row => row.batchId === result.batchId);
    assert.deepEqual(saved, result.posts);
    assert.equal(saved.length, communityRefreshDefaults[platform]);
    const post = saved.find(row => row.id === result.batchId + '-0');
    assert.equal(post.text, text);
    assert.equal(post.comments[0].text, comment);
    assert.equal((platform === 'rednote' ? post.gallery : post.media)[0].description, description);
    if (platform !== 'moments') assert.deepEqual(post.comments[1].actor, profile);
    if (platform === 'rednote') {
      assert.equal(post.title, title);
      assert.deepEqual(post.tags, [topic]);
    }
    if (platform === 'weibo') {
      const { weiboHot } = await storage.readSpace(space.id);
      assert.equal(weiboHot.batchId, result.batchId);
      assert.equal(weiboHot.entries[0].title, title);
      assert.equal(weiboHot.entries[0].topic, topic);
      assert.deepEqual(post.topics, [topic]);
    }
  }
});

test('三端按实际条数提高线上输出参数，并发送短篇幅要求', async t => {
  const { storage, space, context } = await fixture(t, 'community-output-scale');
  const cases = [
    { platform: 'weibo', tokens: [8192, 9344, 10880], body: 120 },
    { platform: 'rednote', tokens: [8704, 9856, 11392], body: 160 },
    { platform: 'moments', tokens: [5632, 6400, 7424], body: 120 },
  ];
  const connectionId = 'community-output-scale-model';
  await db.put('connections', { id: connectionId, format: 'openai', stream: false, model: 'fixture',
    baseUrl: 'https://scale.fixture/v1', apiKey: 'test-only' });
  await db.updateStory(space.hostStoryId, story => ({ ...story, connectionId }));
  const sent = [];
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    sent.push(JSON.parse(options.body));
    return Response.json({ choices: [{ message: { content: '{"posts":[' }, finish_reason: 'length' }] });
  });
  const adapters = { storage, context, api: createPhoneApiAdapter() };
  for (const { platform, tokens, body } of cases) {
    for (const [i, count] of [1, 4, 8].entries()) {
      await storage.updateSpace(space.id, { prefs: { communityRefreshCounts: { [platform]: count } } });
      const before = sent.length;
      await assert.rejects(refreshCommunity({ adapters, space, platform, signal: noAbort() }), {
        code: 'phone_output_limit', message: '生成内容过长被截断，请调小单次刷新条数或重试',
      });
      assert.equal(sent.length, before + 1);
      const request = sent.at(-1);
      assert.equal(request.max_tokens, tokens[i]);
      const prompt = request.messages[0].content;
      assert.ok(prompt.includes('恰好有 ' + count + ' 条') && prompt.includes('每条正文 40–' + body + ' 字'));
      assert.match(prompt, /路人帖子和每条路人评论.*actor.nickname.*禁止使用“匿名用户”/);
      assert.match(prompt, /每条初始评论 10–30 字/);
      assert.match(prompt, /配图描述 description 20–40 字/);
      assert.match(prompt, /禁止 Markdown 代码围栏/);
    }
  }
  assert.equal((await storage.list('post', { spaceId: space.id })).items.length, 0);
});

test('完整 stop 响应中的无效作者、名字和备注及可选字段偏差在三端整批落盘', async t => {
  const { storage, space, roles, context } = await fixture(t, 'community-tolerant');
  const [first, second] = roles;
  const contact = await storage.read('contact', space.id, second);
  await storage.put('contact', { ...contact, relationNote: '小时候的邻居' });
  const connectionId = 'community-tolerant-model';
  await db.put('connections', { id: connectionId, format: 'openai', stream: false, model: 'fixture',
    baseUrl: 'https://tolerant.fixture/v1', apiKey: 'test-only' });
  await db.updateStory(space.hostStoryId, story => ({ ...story, connectionId }));
  const payload = { unknown: true, hot: [null, { title: '##夜航##', score: '8123' }, { topic: '夜航' }],
    posts: [null, { text: ' ' }, {
      authorId: 'npc_99', authorName: '盐灯摊主', text: '港口夜里也很热闹。', likeCount: '19', repostCount: '4', commentCount: '8',
      topics: [null, '##夜航##', '#夜航#', 99, {}], images: [null, { description: '街角的灯' }, 'https://cdn.invalid/fake.png'],
      likes: [first, second, 'npc_99', second], ignored: { authorId: 'never-save-this' },
      comments: [{ authorId: first, authorName: '阿茶', text: '按编号识别' },
        { authorId: '小时候的邻居', text: '按备注识别' }, { authorId: 'npc_42', authorName: '沿岸旅客', text: '路人评论' },
        { text: '匿名评论' }, { authorId: second, text: ' ' }],
    }, { authorId: '阿蓝', text: '名字形式的编号。', topics: {}, comments: { text: '单个评论对象' } },
    { authorId: 'gone', authorName: '阿茶', text: '失效编号回落到名字。' },
    { authorId: '', text: '空作者照常展示。' }] };
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    return Response.json({ choices: [{ message: { content: JSON.stringify(payload) }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 180, completion_tokens: 1129 } });
  });
  const adapters = { storage, context, api: createPhoneApiAdapter() };
  for (const platform of ['weibo', 'rednote', 'moments']) {
    const before = await storage.list('contact', { spaceId: space.id });
    const { batchId, posts } = await refreshCommunity({ adapters, space, platform, signal: noAbort() });
    const saved = (await storage.list('post', { spaceId: space.id, reverse: true })).items.filter(row => row.batchId === batchId);
    assert.deepEqual(saved, posts);
    assert.equal(saved.length, 4);
    const [npc, byName, byFallback, anonymous] = saved;
    assert.deepEqual(saved.map(row => row.author), [null, first, second, null]);
    assert.equal(npc.actor.nickname, '盐灯摊主');
    assert.equal(npc.likeCount, 19);
    assert.equal(npc.commentCount, 8);
    assert.equal(npc.ignored, undefined);
    assert.deepEqual(npc.comments.map(comment => [comment.author, comment.actor?.nickname]),
      [[first, undefined], [second, undefined], [null, '沿岸旅客'], [null, '匿名用户']]);
    assert.equal(byName.comments[0].actor.nickname, '匿名用户');
    assert.equal(byFallback.likeCount, 0);
    assert.equal(anonymous.actor.nickname, '匿名用户');
    assert.deepEqual((platform === 'rednote' ? npc.gallery : npc.media).map(img => [img.description, img.ratio]), [['街角的灯', 0.75]]);
    if (platform === 'rednote') {
      assert.equal(npc.title, npc.text);
      assert.deepEqual(npc.tags, ['夜航']);
    }
    if (platform === 'weibo') {
      assert.equal(npc.reposts, 4);
      assert.deepEqual(npc.topics, ['夜航']);
      assert.deepEqual((await storage.readSpace(space.id)).weiboHot.entries.map(row => row.topic), ['夜航']);
    }
    if (platform === 'moments') assert.deepEqual(npc.likes, roles);
    assert.deepEqual(await storage.list('contact', { spaceId: space.id }), before);
  }
  assert.equal(calls, 3);
  await restoreVaultRecords(await captureVaultRecords(), 'all');
  const restored = (await storage.list('post', { spaceId: space.id })).items.find(row => row.platform === 'moments' && row.actor?.nickname === '盐灯摊主');
  assert.equal(restored.comments[2].actor.nickname, '沿岸旅客');
});

test('三端路人多种网名字段、回复关系和时间经过真实落盘和 Vault 往返保留', async t => {
  const { storage, space, context } = await fixture(t, 'nicknames');
  const fields = [
    { authorName: '沿岸旅客' }, { author: '小渔船' }, { nickname: '港口阿叔' }, { name: '骑行社' },
    { userName: '流浪小熊' }, { displayName: '盐味柠檬' }, { author: { id: 'bad', nickname: '舟舟' } },
    { actor: { name: '落日' } }, { user: { nickname: '追风' } }, { authorName: '匿名用户', nickname: '听雨' },
    { author: { name: '云朵' } }, { authorName: ' ', actor: { nickname: '小王' } }, {},
  ];
  const expected = ['沿岸旅客', '小渔船', '港口阿叔', '骑行社', '流浪小熊', '盐味柠檬', '舟舟', '落日', '追风', '听雨', '云朵', '小王', '匿名用户'];
  const comments = fields.map((field, index) => ({ authorId: 'npc_99', ...field, id: index, content: '评论' + index,
    replyToId: index ? '0' : null, timestamp: '1700000000' }));
  const payload = { posts: [{ authorId: 'npc_77', author: { nickname: '外地人' }, text: ' ', body: '去赶海',
    topics: [], tags: [{ name: '#灯塔#' }], createdAt: '2023-11-14T22:13:20Z', comments, commentCount: 100 }] };
  const api = { generateText: async () => ({ text: JSON.stringify(payload) }) };
  for (const platform of ['weibo', 'rednote', 'moments']) {
    const { posts: [post] } = await refreshCommunity({ adapters: { storage, context, api }, space, platform, signal: noAbort() });
    assert.equal(post.author, null);
    assert.equal(post.actor.nickname, '外地人');
    assert.equal(post.text, '去赶海');
    assert.equal(post.publishedAt, 1700000000000);
    assert.notEqual(post.createdAt, post.publishedAt);
    if (platform !== 'moments') assert.deepEqual(post.topics ?? post.tags, ['灯塔']);
    const action = { author: space.phoneIdentityId, comment: { id: 'local', text: '来啦', createdAt: Date.now() } };
    await storage.interactWithPost(post, action);
    await storage.interactWithPost(post, action);
  }
  await restoreVaultRecords(await captureVaultRecords(), 'all');
  const { items } = await storage.list('post', { spaceId: space.id });
  assert.equal(items.length, 3);
  for (const post of items) {
    assert.equal(post.commentCount, 101);
    assert.equal(post.comments[0].createdAt, 1700000000000);
    assert.deepEqual(post.comments.slice(0, -1).map(c => c.actor.nickname), expected);
    assert.ok(post.comments.slice(1, -1).every(c => c.replyToId === post.comments[0].id));
  }
});

test('热搜与旧双井号帖子统一匹配，缺少关联和热搜重复时仍保留有效帖子', () => {
  assert.equal(normalizeSocialTopic(' ＃ #北城大学教务处## ＃ '), '北城大学教务处');
  assert.deepEqual(socialTopics(['##灯市##', '#灯市#'], '逛完 ##灯市## 再去 ＃＃广场＃＃'), ['灯市', '广场']);
  assert.deepEqual(socialTopics([], '#灯市##广场#'), ['灯市', '广场']);
  const longTopic = '港口灯节和夜航消息'.repeat(8);
  assert.deepEqual(socialTopics([], '##' + longTopic + '##'), [longTopic]);
  const example = batch('weibo', ['a', 'b']);
  example.posts[0].topics = ['##灯市##', '#灯市#'];
  const parse = () => parseCommunityBatch(JSON.stringify(example), { platform: 'weibo', contacts: directory(['a', 'b']), batchId: 'hot-coverage' });
  const result = parse();
  assert.deepEqual(result.posts[0].topics, ['灯市']);
  assert.deepEqual(result.hot[0], { title: '词条0', topic: '灯市', rank: 1, score: 9000, badge: '爆' });
  assert.deepEqual(weiboTrends([{ ...result.posts[0], topics: ['#灯市#', '##灯市##'] }]).map(row => row.topic), ['灯市']);
  example.posts[2].topics = ['无关内容'];
  assert.deepEqual(parse().posts[2].topics, ['无关内容']);
  example.hot[1].topic = '#灯市#';
  assert.equal(parse().hot.filter(row => row.topic === '灯市').length, 1);
  delete example.hot;
  assert.ok(parse().hot.some(row => row.topic === '无关内容'));
});

test('话题刷新独立于广场，合并同话题的并发触发并原子保存带标签的热评帖子', async t => {
  const { storage, context, space, roles } = await fixture(t, 'topic-refresh');
  const platform = 'weibo';
  const gate = Promise.withResolvers();
  const boardGate = Promise.withResolvers();
  const started = Promise.withResolvers();
  const requested = [];
  await storage.updateSpace(space.id, { prefs: { communityRefreshCounts: { weibo: 8 } } });
  const adapters = { storage, context, api: { async generateText(_id, request, options) {
    const { topic, existingPosts, identity, world: storyWorld } = JSON.parse(request.messages[0].content);
    assert.equal(options.singleRequest, true);
    requested.push(topic);
    if (!topic) {
      assert.match(request.system, /恰好有 8 条/);
      assert.match(request.system, /覆盖热搜前 3 条/);
      await boardGate.promise;
      return { text: JSON.stringify(batch(platform, roles, '', 8)) };
    }
    assert.equal(topic, '港口新话题');
    assert.match(request.system, /恰好有 8 条/);
    assert.match(request.system, /支持和反对意见/);
    assert.equal(identity, '你');
    assert.equal(storyWorld, world);
    assert.deepEqual(existingPosts, [{ author: '街坊', verified: false, summary: '刚刚看到通知' }]);
    started.resolve();
    await gate.promise;
    const result = batch(platform, roles, '话题回复', 8);
    for (const post of result.posts) post.topics = ['#别的标签#'];
    return { text: JSON.stringify({ posts: result.posts }) };
  } } };
  const input = { adapters, space, platform };
  const main = refreshCommunity({ ...input, signal: noAbort() });
  const topic = refreshCommunity({ ...input, topic: ' ##港口新话题## ', signal: noAbort(), topicPosts: [
    { platform, spaceId: space.id, topics: ['##港口新话题##'], actor: { nickname: '街坊' }, text: '刚刚看到通知' },
    { platform, spaceId: space.id, topics: ['其他话题'], actor: { nickname: '无关用户' }, text: '无关帖子' },
  ] });
  await started.promise;
  assert.equal(await refreshCommunity({ ...input, topic: '#港口新话题#', signal: noAbort() }), null);
  boardGate.resolve();
  const mainResult = await main;
  const board = (await storage.readSpace(space.id)).weiboHot;
  assert.equal(board.batchId, mainResult.batchId);
  assert.equal((await readWeiboHotPosts(storage, { spaceId: space.id, board, topic: '港口人流' }, noAbort())).length, 3);
  gate.resolve();
  const result = await topic;
  assert.equal(requested.length, 2);
  assert.equal(result.hot, null);
  assert.equal(result.posts.length, 8);
  assert.ok(result.posts.every(post => post.topics[0] === '港口新话题' && post.comments.length >= 2));
  const rows = (await storage.list('post', { spaceId: space.id })).items;
  assert.equal(rows.filter(post => post.batchId === result.batchId && post.topics.includes('港口新话题')).length, 8);
  assert.deepEqual((await storage.readSpace(space.id)).weiboHot, board);
});

test('三端分别只发一次请求，作者快照、热搜、图槽、互评与 Vault 同批落盘', async t => {
  const { storage, space, roles, context } = await fixture(t, 'live-community');
  const inserted = [];
  storage.subscribeNewImageSlots(ref => inserted.push(ref));
  for (const platform of ['weibo', 'rednote', 'moments']) {
    let calls = 0;
    const api = { generateText: async (id, request, options) => {
      calls++;
      assert.ok(id);
      assert.equal(options.singleRequest, true);
      assert.equal(request.maxTokens, { weibo: 9344, rednote: 10240, moments: 6400 }[platform]);
      const prompt = JSON.parse(request.messages[0].content);
      assert.equal(prompt.world, world);
      assert.equal(prompt.platform, platform);
      return { text: '按你的要求：\n' + fence + 'json\n' + JSON.stringify(batch(platform, roles)) + '\n' + fence };
    } };
    const out = await refreshCommunity({ storage, adapters: { storage, api, context }, space, platform, signal: noAbort() });
    assert.equal(calls, 1);
    assert.equal(out.posts.length, { weibo: 4, rednote: 5, moments: 4 }[platform]);
    if (platform === 'weibo') assert.equal((await storage.readSpace(space.id)).weiboHot.batchId, out.batchId);
    if (platform === 'rednote') assert.equal(out.posts[1].gallery[0].ratio, 0.75);
    if (platform === 'moments') assert.deepEqual(out.posts[0].likes, [roles[1]]);
  }
  assert.equal((await storage.list('contact', { spaceId: space.id })).items.length, 3);
  assert.equal(inserted.length, 0);
  const snapshot = await captureVaultRecords();
  await restoreVaultRecords(snapshot, 'all');
  assert.equal((await storage.list('post', { spaceId: space.id })).items.length, 13);
  assert.equal((await storage.readSpace(space.id)).weiboHot.entries.length, 5);
  await storage.updateSpace(space.id, { prefs: { imageAuto: false, imageAutoApps: { rednote: true } } });
  for (const platform of ['weibo', 'rednote']) {
    const api = { generateText: async () => ({ text: JSON.stringify(batch(platform, roles)) }) };
    await refreshCommunity({ adapters: { storage, api, context }, space, platform, signal: noAbort() });
  }
  assert.equal(inserted.length, 5);
  assert.ok(inserted.every(ref => ref.platform === 'rednote'));
});

test('双触发合并，取消后迟到响应不会写入，索引碰撞与坏 JSON 均零部分写入', async t => {
  const { storage, space, roles, context } = await fixture(t, 'batch-races');
  let settle, started;
  const call = new Promise(resolve => { started = resolve; });
  let count = 0;
  const api = { generateText: async () => {
    count++;
    if (count === 1) return new Promise(resolve => { settle = resolve; started(); });
    return { text: JSON.stringify(batch('weibo', roles, '成功轮')) };
  } };
  const first = controller();
  const options = { adapters: { storage, context, api }, platform: 'weibo', space };
  const running = refreshCommunity({ ...options, signal: first.signal });
  await call;
  assert.equal(await refreshCommunity({ ...options, signal: noAbort() }), null);
  assert.equal(count, 1);
  first.abort();
  await assert.rejects(running, { name: 'AbortError' });
  const current = await refreshCommunity({ ...options, signal: noAbort() });
  settle({ text: JSON.stringify(batch('weibo', roles, '过期轮')) });
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.ok((await storage.list('post', { spaceId: space.id })).items.every(post => post.text.includes('成功轮')));
  assert.equal((await storage.readSpace(space.id)).weiboHot.batchId, current.batchId);
  const malformed = { generateText: async () => ({ text: '解释：{"hot":[],"posts":[{"text":"坏 JSON"}]' }) };
  await assert.rejects(refreshCommunity({ ...options, adapters: { storage, context, api: malformed }, signal: noAbort() }), /格式异常/);
  const existing = current.posts[0];
  await assert.rejects(storage.putCommunityBatch({ spaceId: space.id, identity: space.phoneIdentityId, platform: 'weibo',
    batchId: 'collision', posts: [{ ...existing, id: 'valid-first' }, existing], hot: current.hot, signal: noAbort() }), /已保存/);
  assert.equal((await storage.list('post', { spaceId: space.id })).items.length, 4);
  assert.equal((await storage.readSpace(space.id)).weiboHot.batchId, current.batchId);
});

test('刷新条数限制为 1–8，按 App 保存并随 Vault 恢复，超额只取有效帖子', async t => {
  const { storage, space, roles, context } = await fixture(t, 'refresh-counts');
  assert.equal(communityRefreshCount(space.prefs, 'rednote'), 5);
  const saved = await storage.updateSpace(space.id, { prefs: { communityRefreshCounts: { weibo: 1, rednote: 8, moments: 9 } } });
  assert.deepEqual(saved.prefs.communityRefreshCounts, { weibo: 1, rednote: 8, moments: 4 });
  await restoreVaultRecords(await captureVaultRecords(), 'all');
  assert.deepEqual((await storage.readSpace(space.id)).prefs.communityRefreshCounts, saved.prefs.communityRefreshCounts);
  const platform = 'weibo';
  const example = batch(platform, roles, '', 1);
  delete example.posts[0].author;
  example.posts[0].actor = actor;
  const api = { generateText: async (_id, request) => {
    assert.match(request.system, /恰好有 1 条/);
    return { text: JSON.stringify(example) };
  } };
  const input = { platform, space, signal: noAbort(), adapters: { storage, context, api } };
  assert.equal((await refreshCommunity(input)).posts.length, 1);
  example.posts.push(example.posts[0]);
  assert.equal((await refreshCommunity(input)).posts.length, 1);
  assert.equal((await storage.list('post', { spaceId: space.id })).items.length, 2);
});

test('小红书仅在提示词约定路人比例，解析允许偏差和纯路人并且不写通讯录', async t => {
  const { storage, space, roles, context } = await fixture(t, 'rednote-actor-only');
  const platform = 'rednote';
  const input = { platform, contacts: directory(roles), batchId: 'rednote-actors' };
  const example = batch(platform, roles);
  const parse = () => parseCommunityBatch(JSON.stringify(example), input);
  assert.equal(parse().posts.filter(post => post.actor).length, 4);
  example.posts[1].author = roles[0];
  delete example.posts[1].actor;
  assert.equal(parse().posts.filter(post => post.author).length, 2);
  for (const post of example.posts) {
    delete post.author;
    post.actor = actor;
  }
  example.posts[0].comments.pop();
  assert.equal(parse().posts[0].comments.length, 2);
  example.posts[0].comments.shift();
  await db.updateStory(space.hostStoryId, story => ({ ...story, cards: [...story.cards, { id: 'new', name: '未同步角色' }] }));
  const contacts = () => storage.list('contact', { spaceId: space.id }).then(page => page.items);
  const before = await contacts();
  const api = { generateText: async (_id, request) => {
    assert.match(request.system, /至少 4 篇由虚构作者发布/);
    return { text: JSON.stringify(example) };
  } };
  await refreshCommunity({ platform, space, signal: noAbort(), adapters: { storage, context, api } });
  const { items } = await storage.list('post', { spaceId: space.id });
  assert.ok(items.length === 5 && items.every(post => post.author === null && post.actor.nickname === actor.nickname));
  assert.deepEqual(await contacts(), before);
});

test('社区任务独立于观察者与当前身份，旧视角请求完成后仍按原批次落盘', async t => {
  const { storage, space, roles, context } = await fixture(t, 'detached-community');
  const entry = Promise.withResolvers();
  const upstream = Promise.withResolvers();
  const finished = Promise.withResolvers();
  let leases = 0;
  let calls = 0;
  const adapters = { storage, context, retainServices() { leases++; return () => leases--; },
    api: { generateText() { calls++; entry.resolve(); return upstream.promise; } } };
  const platform = 'moments';
  const firstView = controller();
  const seen = [];
  observeCommunityRefresh(space.id, platform, event => seen.push(event), firstView.signal);
  startCommunityRefresh({ adapters, space, platform });
  await entry.promise;
  firstView.abort();
  await storage.switchIdentity(space.id, roles[0]);
  const active = await storage.readSpace(space.id);
  assert.equal(communityRefreshJob(active, platform), undefined);
  assert.equal(communityRefreshJob(space, platform).identity, space.phoneIdentityId);
  startCommunityRefresh({ adapters, space, platform });
  assert.equal(calls, 1);
  assert.equal(leases, 1);
  const secondView = controller();
  t.after(() => secondView.abort());
  observeCommunityRefresh(space.id, platform, finished.resolve, secondView.signal);
  upstream.resolve({ text: JSON.stringify(batch(platform, roles)) });
  const result = await finished.promise;
  assert.equal(result.batch.posts.length, 4);
  assert.equal(seen.length, 1);
  assert.equal(leases, 0);
  assert.equal(communityRefreshJob(space, platform), undefined);
  assert.equal((await storage.readSpace(space.id)).phoneIdentityId, roles[0]);
});

test('角色同步幂等，保留个人字段与隐藏标记，可主动恢复', async t => {
  const { space, storage } = await fixture(t, 'roster');
  const contacts = () => storage.list('contact', { spaceId: space.id });
  const first = (await contacts()).items.find(row => row.sourceEntityId === 'card:a');
  assert.equal(first.sourceBinding.sourceCutoffNodeId, null);
  const updated = await storage.put('contact', { ...first, displayName: '我的别名', relationNote: '备注',
    roleConnectionId: '我的线路', avatarAssetId: 'a'.repeat(48) });
  await storage.setHostContactHidden(space.id, first.id, true);
  await db.updateStory('roster', story => ({ ...story, cards: [...story.cards.map(card => ({ ...card, name: '新名',
    base: '更新后的设定', relation: '同事', avatarAssetId: 'b'.repeat(48) })), { id: 'c', name: '新角色' }] }));
  await Promise.all([storage.syncHostContacts(space, noAbort()), storage.syncHostContacts(space, noAbort())]);
  assert.equal((await contacts()).items.length, 4);
  assert.deepEqual(await storage.read('contact', space.id, first.id), updated);
  assert.equal((await contacts()).items.find(row => row.sourceEntityId === 'card:b').displayName, '新名');
  assert.deepEqual((await storage.readSpace(space.id)).hiddenHostCards, ['card:a']);
  await restoreVaultRecords(await captureVaultRecords(), 'all');
  await storage.syncHostContacts(space, noAbort());
  assert.deepEqual((await storage.readSpace(space.id)).hiddenHostCards, ['card:a']);
  await storage.setHostContactHidden(space.id, first.id, false);
  await storage.syncHostContacts(space, noAbort());
  const restored = await storage.read('contact', space.id, first.id);
  assert.equal(restored.displayName, '我的别名');
  assert.equal(restored.avatarAssetId, 'a'.repeat(48));
  assert.equal(restored.roleConnectionId, '我的线路');
  assert.equal(restored.relationNote, '备注');
  assert.equal(restored.sourceProfile.name, '新名');
  assert.equal(restored.sourceProfile.relation, '同事');
  assert.equal(restored.sourceProfile.avatarAssetId, 'b'.repeat(48));
  assert.match(restored.sourceBinding.profileAtFreeze, /更新后的设定/);
  assert.deepEqual((await storage.readSpace(space.id)).hiddenHostCards, []);
});

test('小红书热度别名、单位与零值原子落盘，两平台提示词区分视角并只取近期片段', async t => {
  const { storage, space, context } = await fixture(t, 'rednote-counts');
  const variants = [
    [{ likeCount: 329, collectCount: '284' }, [329, 284]],
    [{ likes: '1.2k', collects: '300+' }, [1200, 300]],
    [{ likedCount: '1.5w', favorites: '2.1万' }, [15000, 21000]],
    [{ hearts: '3,210', stars: '1K+' }, [3210, 1000]],
    [{ likeCount: '', likes: '284', collectCount: '无', favorites: 28 }, [284, 28]],
    [{ likeCount: 0, hearts: 42, stars: -1 }, [0, 0]],
    [{ likes: [], collects: {} }, [0, 0]],
  ];
  await storage.updateSpace(space.id, { prefs: { communityRefreshCounts: { rednote: 7 } } });
  const calls = [];
  const api = { generateText: async (_, request) => {
    const input = JSON.parse(request.messages[0].content);
    calls.push({ ...input, system: request.system });
    return { text: JSON.stringify({ posts: input.platform === 'rednote'
      ? variants.map(([fields], index) => ({ title: '我的路线' + index, text: '我绕了一段路', ...fields }))
      : [{ text: '校园通告：临时封路' }] }) };
  } };
  const refresh = platform => refreshCommunity({ adapters: { storage, context, api }, space, platform, signal: noAbort() });
  await refresh('weibo');
  const { posts } = await refresh('rednote');
  const saved = await Promise.all(posts.map(row => storage.read('post', space.id, row.id)));
  assert.deepEqual(saved.map(row => [row.likeCount, row.collectCount]), variants.map(([, expected]) => expected));
  await refresh('weibo');
  assert.equal(calls.length, 3);
  assert.match(calls[0].system, /公共舆论场.*实时吃瓜/);
  assert.match(calls[1].system, /第一人称个人生活笔记.*禁止新闻播报.*likeCount.*collectCount/);
  assert.deepEqual(calls[1].otherAngles, ['校园通告：临时封路']);
  assert.deepEqual(calls[2].otherAngles, ['我的路线0', '我的路线1', '我的路线2', '我的路线3']);
});
