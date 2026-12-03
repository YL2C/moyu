import { test } from 'node:test';
import assert from 'node:assert/strict';
import 'fake-indexeddb/auto';
import { db, exportStory } from '../js/db.js';
import { buildContext } from '../js/prompt.js';
import { storyGuestContext, buildGuestCandidates } from '../js/story-guest-recall.js';
import { freezeGuest, guestFixedBlock, guestFixedCost, GUEST_FIXED_LIMIT, GUEST_FIXED_TOTAL, guestPath, guestQuery, mapGuestMaterial, readGuestSource, validateGuest } from '../js/story-guests.js';

let namespace = 0;
const helper = { id: 'helper', model: 'deepseek-chat', format: 'openai', apiKey: 'fixture', baseUrl: 'https://helper.example/v1' };
const silver = '梁源一直随身保留兰瓷送的银色胸针，说会把它带去冬至宴会。';
const quartz = '梁言收到了兰瓷送的白色石英，答应把信物放在书房里。';
const future = '兰瓷后来送梁源紫晶项链，并说出从未告诉他的暗号。';
const card = (id, name, rest = {}) => ({ id, name, base: name + '说话冷静。', ...rest });
const chapter = (storyId, id, parentId, text, extras = {}) => ({
  id: storyId + ':' + id, storyId, parentId: parentId && storyId + ':' + parentId,
  role: 'assistant', kind: 'play', status: 'done', createdAt: 100, text, ...extras,
});

async function fixture() {
  const key = 'guest-' + ++namespace;
  const a = { id: key + '-a', title: '当前故事', headId: null, recallConnectionId: helper.id,
    protagonist: { name: '兰瓷', aliases: '阿瓷、瓷瓷' }, cards: [card('a-side', '颜令')] };
  const b = { id: key + '-b', title: '梁源线', headId: key + '-b:cut', protagonist: { name: '兰瓷', aliases: '阿瓷、瓷瓷' },
    cards: [card('visitor', '梁源', { now: '与兰瓷和颜令一起守着信物。' }), card('b-side', '颜令')] };
  const c = { id: key + '-c', title: '梁言线', headId: key + '-c:cut', protagonist: { name: '兰瓷', aliases: '阿瓷' },
    cards: [card('visitor', '梁言', { now: '把兰瓷送的石英收在书房。' })] };
  const nodes = [chapter(b.id, 'root', null, '梁源在码头初见兰瓷。'),
    chapter(b.id, 'cut', 'root', silver), chapter(b.id, 'other', 'root', '旧分支中兰瓷送给梁源银色胸针之后一起去了上海。'),
    chapter(c.id, 'cut', null, quartz)];
  await db.putMany('stories', [a, b, c]);
  await db.putMany('nodes', nodes);
  const first = freezeGuest(await readGuestSource(b.id), 'card:visitor');
  const second = freezeGuest(await readGuestSource(c.id), 'card:visitor');
  first.mappings = { protagonist: { name: '小a', aliases: ['小瓷A'] }, 'card:b-side': { name: '颜令B', aliases: [] } };
  second.mappings = { protagonist: { name: '小c', aliases: [] } };
  a.guestPackages = [validateGuest(a, first), validateGuest(a, second)];
  await db.put('stories', a);
  return { a, b, c, first, second, nodes };
}

function request(t, choose = batches => batches.flatMap(batch => batch.candidates.slice(0, 1))) {
  const sent = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(init.body);
    assert.equal(body.model, helper.model);
    const { sources } = JSON.parse(body.messages.at(-1).content);
    sent.push(sources);
    const selected = choose(sources).map(row => ({ id: row.id, quote: row.quote ?? row.text }));
    return Response.json({ choices: [{ message: { content: JSON.stringify(selected) }, finish_reason: 'stop' }] });
  });
  return sent;
}

test('Case 1、2、8、11｜来源独立反向映射，A 别名优先，B 的所有撞名实体正向映射', async t => {
  const { a, first, second } = await fixture();
  assert.throws(() => validateGuest(a, { ...first, mappings: { protagonist: first.mappings.protagonist } }), /颜令/);
  assert.throws(() => validateGuest(a, { ...first, mappings: { ...first.mappings, protagonist: { name: '阿瓷' } } }), /称呼重复/);
  assert.equal(guestQuery('阿瓷站在梁源旁边。', a, first), '当前故事另一角色站在梁源旁边。');
  assert.equal(guestQuery('梁源以前和小瓷A也遇到过这种事吗？', a, first), '梁源以前和兰瓷也遇到过这种事吗？');
  assert.equal(guestQuery('兰瓷看着梁源，也想问小a和小c。', a, second), '当前故事另一角色看着梁源，也想问小a和兰瓷。');
  assert.equal(mapGuestMaterial('兰瓷曾与颜令一起看望梁源。', a, first).text, '小a曾与颜令B一起看望梁源。');
  assert.equal(mapGuestMaterial('阿瓷曾亲手整理梁言的书房。', a, second).text, '小c曾亲手整理梁言的书房。');

  const sent = request(t);
  const output = await storyGuestContext({ story: a, input: '梁源，你记得小a以前送的银色胸针吗？梁言，小c送的白色石英呢？', conn: helper });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].length, 2);
  assert.match(sent[0][0].query, /兰瓷以前送的银色胸针/);
  assert.match(sent[0][1].query, /兰瓷送的白色石英/);
  assert.match(output.fixed, /小a和颜令B一起守着/);
  assert.match(output.fixed, /小c送的石英/);
  assert.match(output.dynamic, /小a送的银色胸针/);
  assert.match(output.dynamic, /小c送的白色石英/);
});

test('Case 3、5、6、9｜先按冻结分支裁切，快照冻结，显式刷新才能推进', async t => {
  const { a, b, first, nodes } = await fixture();
  const later = chapter(b.id, 'later', 'cut', future);
  await db.put('nodes', later);
  await db.put('stories', { ...b, headId: later.id,
    cards: [card('visitor', '梁源', { now: '兰瓷给了紫晶项链。' }), b.cards[1]] });
  const sent = request(t);
  const old = await storyGuestContext({ story: a, input: '梁源还记得小a送的银色胸针和紫晶项链吗？', conn: helper });
  assert.doesNotMatch(JSON.stringify(sent), /紫晶项链，并|暗号|去了上海/);
  assert.doesNotMatch(old.dynamic, /暗号|上海/);
  assert.match(old.fixed, /一起守着信物/);
  assert.doesNotMatch(old.fixed, /紫晶项链/);
  assert.equal(first.sourceHeadIdAtFreeze, nodes[1].id);
  assert.equal(first.sourceCutoffNodeId, nodes[1].id);
  assert.equal(first.sourceCutoffCreatedAt, nodes[1].createdAt);

  const refreshed = validateGuest(a, freezeGuest(await readGuestSource(b.id), first.sourceEntityId, first));
  a.guestPackages = [refreshed];
  await db.put('stories', a);
  const after = await storyGuestContext({ story: a, input: '梁源，小a送的紫晶项链有什么暗号？', conn: helper });
  assert.equal(refreshed.sourceCutoffNodeId, later.id);
  assert.match(after.fixed, /小a给了紫晶项链/);
  assert.match(after.dynamic, /暗号/);
  assert.doesNotMatch(after.dynamic, /上海/);
  assert.deepEqual(await db.get('nodes', later.id), later);
  assert.equal((await db.get('stories', b.id)).guestPackages, undefined);
  assert.throws(() => validateGuest(a, { ...first, sourceStoryId: a.id }), /不能邀请当前故事/);
});

test('Case 10｜回滚、断链、切换旧分支或删源，保留冻结资料，动态检索暂停', async t => {
  const { a, b, first } = await fixture();
  a.guestPackages = [first];
  await db.put('stories', a);
  const sent = request(t);
  for (const [headId, status] of [[b.id + ':root', 'history_changed'], [b.id + ':other', 'history_changed'],
    [b.id + ':missing', 'history_changed']]) {
    await db.put('stories', { ...b, headId });
    const out = await storyGuestContext({ story: a, input: '查梁源的银色胸针', conn: helper });
    assert.equal(out.statuses[0].status, status);
    assert.match(out.fixed, /只读客串资料/);
    assert.equal(out.dynamic, '');
  }
  await db.del('stories', b.id);
  assert.equal(guestPath(await readGuestSource(b.id), first).status, 'source_unavailable');
  const out = await storyGuestContext({ story: a, input: '银色胸针', conn: helper });
  assert.equal(out.statuses[0].status, 'source_unavailable');
  assert.equal(out.dynamic, '');
  assert.match(out.fixed, /一起守着信物/);
  assert.equal(sent.length, 0);
});

test('合法旧节点的修改可被召回，来源挂载的客串权限不会递归，已写入剧情仍可命中', async t => {
  const { a, b, first, nodes } = await fixture();
  a.guestPackages = [first];
  await db.put('stories', a);
  await db.put('stories', { ...b, guestPackages: [{ sourceStoryId: 'other-source', snapshot: { text: '禁止递归标记' } }] });
  await db.put('nodes', { ...nodes[0], text: '曾经的外来客容秋亲手修好梁源的青铜怀表。' });
  const sent = request(t);
  const out = await storyGuestContext({ story: a, input: '青铜怀表是谁修好的？梁源还记得容秋吗？', conn: helper });
  assert.equal(out.statuses.length, 0);
  assert.match(out.dynamic, /容秋亲手修好梁源的青铜怀表/);
  assert.doesNotMatch(JSON.stringify(sent), /禁止递归标记/);
  assert.equal((await db.get('stories', b.id)).guestPackages[0].sourceStoryId, 'other-source');
});

test('首次发现配角冲突时丢弃候选，保存设置提示，手工映射后才注入', async t => {
  const { a, b, first, nodes } = await fixture();
  a.guestPackages = [first];
  a.cards.push(card('new-local', '陆巡', { aliases: '巡哥' }));
  await db.put('stories', a);
  await db.put('stories', { ...b, cards: [...b.cards, card('new-source', '陆巡', { aliases: '巡哥' })] });
  await db.put('nodes', { ...nodes[0], text: '陆巡把唯一的红木棋盘交给梁源，拜托他保存到夙夜结束。' });
  const sent = request(t);
  const before = await storyGuestContext({ story: a, input: '聊聊红木棋盘是谁给梁源的。', conn: helper });
  assert.equal(before.dynamic, '');
  assert.doesNotMatch(JSON.stringify(sent), /唯一的红木棋盘/);
  const current = await db.get('stories', a.id);
  const stored = current.guestPackages[0];
  assert.ok(stored.pendingConflicts.some(row => row.id === 'card:new-source'));
  stored.entities.push(...stored.pendingConflicts);
  stored.mappings['card:new-source'] = { name: '陆巡B', aliases: [] };
  stored.pendingConflicts = [];
  await db.put('stories', current);
  const after = await storyGuestContext({ story: current, input: '红木棋盘是谁拜托梁源保存的？', conn: helper });
  assert.match(after.dynamic, /陆巡B把唯一的红木棋盘/);
});

test('可证的摘要可以使用，跨 cutoff 聚合忽略未来文字，候选可用边界原文', async () => {
  const { a, b, first, nodes } = await fixture();
  await db.put('nodes', { ...nodes[1], checkpoint: { upTo: 2, earlyUpTo: 0, summaries: [
    { from: 1, to: 1, text: '兰瓷在码头给梁源留了蓝色邀请函。' },
    { from: 2, to: 4, text: '梁源从兰瓷手中拿到银色胸针，未来暗号是七七九。' },
  ] } });
  const path = guestPath(await readGuestSource(b.id), first).path;
  assert.ok(buildGuestCandidates(path, guestQuery('小a留的蓝色邀请函是什么？', a, first), first)
    .some(row => row.label.includes('摘要') && row.text.includes('蓝色邀请函')));
  const picked = buildGuestCandidates(path, '梁源的银色胸针为什么留到冬至？', first);
  assert.ok(picked.some(row => row.text.includes('银色胸针')));
  assert.ok(picked.every(row => !row.text.includes('七七九')));
});

test('Case 4、7｜NONE、伪造原文或检索失败只保留快照，稳定缓存前缀不变', async t => {
  const { a } = await fixture();
  const input = [{ role: 'user', kind: 'play', text: '梁源，你坐这里。' }];
  assert.equal(buildContext(a, input).cachePrefix, buildContext({ ...a, guestPackages: [] }, input).cachePrefix);
  let mode = 'none';
  t.mock.method(globalThis, 'fetch', async () => {
    assert.notEqual(mode, 'quiet');
    if (mode === 'failure') return new Response('offline', { status: 503 });
    const data = mode === 'fake' ? [{ id: 1, quote: '这是并不存在的伪造原文。' }] : [];
    return Response.json({ choices: [{ message: { content: JSON.stringify(data) }, finish_reason: 'stop' }] });
  });
  for (const next of ['none', 'fake', 'failure']) {
    mode = next;
    const out = await storyGuestContext({ story: a, input: '黑色袖扣和银色胸针曾经是兰瓷的礼物吗？', conn: helper });
    assert.match(out.fixed, /只读客串资料/);
    assert.equal(out.dynamic, '');
  }
  mode = 'quiet';
  const quiet = await storyGuestContext({ story: a, input: input[0].text, conn: helper });
  assert.match(quiet.fixed, /只读客串资料/);
  assert.equal(quiet.dynamic, '');
  assert.match(guestFixedBlock(a, a.guestPackages[0]).text, /小a和颜令B/);
});

test('检索助手返回期间来源回滚时，结果不进入主持资料', async t => {
  const { a, b, first } = await fixture();
  a.guestPackages = [first];
  await db.put('stories', a);
  let count = 0;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    count++;
    const body = JSON.parse(init.body);
    const row = JSON.parse(body.messages.at(-1).content).sources[0].candidates[0];
    await db.put('stories', { ...b, headId: b.id + ':root' });
    return Response.json({ choices: [{ message: { content: JSON.stringify([{ id: row.id, quote: row.text }]) }, finish_reason: 'stop' }] });
  });
  const out = await storyGuestContext({ story: a, input: '梁源还记得小a送的银色胸针吗？', conn: helper });
  assert.equal(count, 1);
  assert.equal(out.dynamic, '');
  assert.match(out.fixed, /一起守着信物/);
});

test('当前故事导出保留客串固定资料，没有拷贝来源故事正文或权限', async () => {
  const { a, b, first } = await fixture();
  const exported = await exportStory(a.id);
  assert.deepEqual(exported.stories.map(row => row.id), [a.id]);
  assert.ok(exported.nodes.every(row => row.storyId === a.id));
  assert.equal(exported.stories[0].guestPackages[0].sourceCutoffNodeId, first.sourceCutoffNodeId);
  assert.doesNotMatch(JSON.stringify(exported), /紫晶项链|去了上海/);
  assert.ok(await db.get('stories', b.id));
});

test('尚未写完的来源节点即使复用 ID 补完，也不能给既有客串补入未来剧情', async t => {
  const { a, b, nodes, first } = await fixture();
  const unfinished = { ...nodes[0], status: 'partial', text: '这段原本没写完。' };
  await db.put('nodes', unfinished);
  const read = await readGuestSource(b.id);
  await db.put('stories', { ...b, headId: unfinished.id });
  assert.throws(() => freezeGuest({ ...read, path: [unfinished] }, first.sourceEntityId), /稳定节点/);
  await db.put('stories', b);
  const frozen = freezeGuest(await readGuestSource(b.id), first.sourceEntityId, first);
  a.guestPackages = [frozen];
  await db.put('stories', a);
  assert.deepEqual(frozen.sourceUnfinishedNodeIds, [unfinished.id]);
  await db.put('nodes', { ...unfinished, status: 'done', text: '梁源后来才知道蓝皮盒子里的最终口令来自兰瓷。' });
  const sent = request(t);
  const result = await storyGuestContext({ story: a, input: '蓝皮盒子里的最终口令是什么？', conn: helper });
  assert.equal(result.dynamic, '');
  assert.doesNotMatch(JSON.stringify(sent), /蓝皮盒子里的最终口令来自/);
});

test('9、121、241 条映射的固定预算只保留实际涉及的名称映射', async t => {
  const { a, first } = await fixture();
  let previous;
  for (const count of [9, 121, 241]) {
    const guest = structuredClone(first);
    for (let i = 0; i < count - 2; i++) {
      const id = 'card:extra-' + i;
      const name = '来源配角' + i;
      guest.entities.push({ id, name, names: [name] });
      guest.mappings[id] = { name: '客串配角' + i, aliases: [] };
    }
    validateGuest(a, guest);
    const snapshot = structuredClone(guest.mappings);
    const { text } = guestFixedBlock(a, guest);
    assert.ok(guestFixedCost(text) <= GUEST_FIXED_LIMIT);
    assert.match(text, /来源中的「兰瓷」在当前故事称为「小a」/);
    assert.match(text, /来源中的「颜令」在当前故事称为「颜令B」/);
    assert.match(text, /与小a和颜令B一起守着信物/);
    assert.doesNotMatch(text, /来源配角|客串配角/);
    assert.deepEqual(guest.mappings, snapshot);
    if (previous) assert.equal(text, previous);
    previous = text;
    t.diagnostic(count + ' 条映射 · 固定块 ' + Array.from(text).length + ' 字符 / ' + guestFixedCost(text) + ' 字节（含分隔符）');
  }
});

test('完整厚卡和关键经历取舍，不截断正文、标题或名称映射', async () => {
  const { a, first } = await fixture();
  const large = '梁源的长篇铺陈。'.repeat(800);
  first.snapshot.text += '\n〔过长资料〕\n' + large + '\n〔可用资料〕\n兰瓷托付颜令保管信物。';
  first.snapshot.keyExperiences = [large, '兰瓷与颜令约在冬至归还。'];
  const { text } = guestFixedBlock(a, first);
  assert.ok(guestFixedCost(text) <= GUEST_FIXED_LIMIT);
  assert.doesNotMatch(text, /过长资料|长篇铺陈/);
  assert.match(text, /〔可用资料〕\n小a托付颜令B保管信物。/);
  assert.match(text, /关键经历：小a与颜令B约在冬至归还。/);
  const oversized = structuredClone(first);
  oversized.sourceTitle = '标题。'.repeat(3000);
  assert.equal(guestFixedBlock(a, oversized).text, '');
});

test('全轮固定预算含分隔符，无法放下最小身份块的客串不进入检索或动态注入', async t => {
  const { a, first, second } = await fixture();
  const d = { id: a.id + '-d', title: '程野线', headId: a.id + '-d:cut', cards: [card('visitor', '程野')] };
  await db.put('stories', d);
  await db.put('nodes', chapter(d.id, 'cut', null, '程野珍藏赤玉戒指，答应三月在石桥上归还。'));
  const third = freezeGuest(await readGuestSource(d.id), 'card:visitor');

  for (const guest of [first, second]) {
    const prefix = guest.snapshot.text + '\n〔补充〕\n完整资料。';
    guest.snapshot.text = prefix;
    const available = GUEST_FIXED_LIMIT - guestFixedCost(guestFixedBlock(a, guest).text);
    guest.snapshot.text = prefix + '🌲'.repeat(Math.floor(available / 4)) + 'A'.repeat(available % 4);
    assert.equal(guestFixedCost(guestFixedBlock(a, guest).text), GUEST_FIXED_LIMIT);
  }

  a.guestPackages = [first, second, third];
  await db.put('stories', a);
  const sent = request(t);
  const result = await storyGuestContext({ story: a,
    input: '梁源和小a的银色胸针，梁言和小c的白色石英，还有程野的赤玉戒指都在哪里？', conn: helper });
  assert.equal(guestFixedCost(result.fixed), GUEST_FIXED_TOTAL);
  assert.equal(result.fixed, [guestFixedBlock(a, first).text, guestFixedBlock(a, second).text].join('\n\n'));
  assert.doesNotMatch(result.fixed, /程野/);
  assert.deepEqual((await db.get('stories', a.id)).guestPackages.map(row => row.id), [first.id, second.id, third.id]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].length, 2);
  assert.ok(sent[0].flatMap(source => source.candidates).every(row => !/程野|赤玉戒指/.test(row.text)));
  assert.match(result.dynamic, /小a送的银色胸针/);
  assert.match(result.dynamic, /小c送的白色石英/);
  assert.doesNotMatch(result.dynamic, /程野|赤玉戒指/);
  t.diagnostic('三名客串保留两名 · 固定合计 ' + guestFixedCost(result.fixed) + ' 字节（含分隔符）');
});
