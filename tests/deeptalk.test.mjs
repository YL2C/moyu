import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { IDBFactory } from 'fake-indexeddb';
import { JSDOM } from 'jsdom';
import { db, exportAll, readMigrationDatabase } from '../js/db.js';
import { exportMigration, openMigration, restoreMigration } from '../js/migration.js';
import { parseMaterialPackage, parseTopicDocument, currentMaterial, MATERIAL_FORMAT, TOPIC_FORMAT } from '../js/deeptalk-materials.js';
import { buildDeepTalkContext } from '../js/deeptalk-context.js';
import { deepTalkMaterials, deepTalkMemory, deepTalkRequestPreview, generateDeepTalk, readDeepTalkThread, rememberDeepTalkTurn,
  restoreMaterialEdition, reviseDeepTalkMemory, saveDeepTalkMaterials, saveDeepTalkSettings, saveMaterialEdit,
  selectedReply, setTurnExcluded, deepTalkReplyTokens, getDeepTalkSpend, deepTalkSettings } from '../js/deeptalk.js';
import { organizeDeepTalk } from '../js/deeptalk-memory.js';
import { findChatStoryReferences } from '../js/deeptalk-story-recall.js';
import { readTopicChoices } from '../js/deeptalk-topics.js';
import { maintainStoryIndexes, readStoryRoute, readStoryIndex, refreshStoryIndex, readStoryIndexes, planStoryRoute, storyRouteInput, storyRouteHints, saveStoryIndexNotes, setStoryIndexMode, STORY_INDEX_PREFIX } from '../js/deeptalk-story-index.js';
import { captureVaultRecords, matchesVaultScope } from '../js/vault-data.js';
import { normalizeUsage, computeCost } from '../js/cost.js';

globalThis.indexedDB = new IDBFactory();

test('选段解析接受标点和解释，识别有效编号，并排除理由里的章号', () => {
  const read = text => readTopicChoices(['one', 'two', 'three'], text);
  assert.deepEqual(read('选择 1。'), [{ key: 'one', cards: [] }]);
  assert.deepEqual(read('选择片段：2。'), [{ key: 'two', cards: [] }]);
  assert.deepEqual(read('我建议选择 2＋A（剧情） 、 99、1（补充）。参考第 3 章。'),
    [{ key: 'two', cards: ['A'] }, { key: 'one', cards: [] }]);
  assert.deepEqual(read('候选编号 1 和 2，最终选择第 3 段。'), [{ key: 'three', cards: [] }]);
  assert.deepEqual(read('不选 2，推荐 1。'), [{ key: 'one', cards: [] }]);
  assert.deepEqual(read('```json\n{"choices": [2,1]}\n```'), [{ key: 'two', cards: [] }, { key: 'one', cards: [] }]);
  assert.deepEqual(read('我没有找到合适的片段。\n0。'), []);
  for (const text of ['参考第 2 章就好。', '选择第 2 章的相关剧情。', '选择 1.5。', '选择 99。', '忽略编号 2。']) {
    assert.equal(read(text), null, text);
  }
});

function source(slot, rows) {
  let text = '';
  const sections = rows.map(([id, excerpt, recall, topic]) => {
    const start = text.length;
    text += excerpt;
    const end = text.length;
    text += '\n\n';
    return { id, title: id, start, end, recall, topic };
  });
  return { slot, sourceName: '示例.md', text, sections, sha256: createHash('sha256').update(text).digest('hex') };
}

const pack = { format: MATERIAL_FORMAT, version: 1, offsetUnit: 'utf16', documents: [
  source('sensitive_memory', [
    ['REL-BRK-01', '示例关系的底稿。', 'explicit_topic', 'past_relationship'],
    ['REL-BRK-03', '测试用金钱片段，讨论过旅行预算。', 'explicit_topic', 'past_relationship'],
    ['REL-BRK-05', '测试用分手片段，当时有一个约定。', 'explicit_topic', 'past_relationship'],
    ['REL-BRK-08-family', '仅为测试的家庭片段。', 'explicit_topic', 'family_history'],
  ]),
  source('long_term_profile', [
    ['core-copy', '轻松聊，先听她说。🪶', 'view_only'],
    ['profile-past', '测试档案中的私密旧事。', 'explicit_topic', 'past_relationship'],
    ['fish', '这是只有同伴才懂的鱼的暗号。', 'on_topic', 'fish_joke'],
  ]),
  source('core_card', [
    ['tone', '轻松聊，先听她说。🪶', 'always'],
    ['core-past', '测试名片中的私密旧事。', 'explicit_topic', 'past_relationship'],
  ]),
] };

test('一个资料包按类型归位，字节不变，编辑与重导入保留版本', async () => {
  const documents = await parseMaterialPackage(JSON.stringify(pack));
  assert.equal(await saveDeepTalkMaterials(documents).then(result => result.changed), 3);
  const materials = await deepTalkMaterials();
  for (const original of pack.documents) assert.equal(materials[original.slot].original.text, original.text);
  const record = materials.core_card;
  await saveMaterialEdit('core_card', record.original.id, 'tone', '测试用的新语气。', true);
  assert.equal((await saveDeepTalkMaterials(documents)).changed, 0);
  const edited = (await deepTalkMaterials()).core_card;
  const current = currentMaterial(edited);
  const past = current.sections.find(item => item.id === 'core-past');
  assert.equal(current.text.slice(past.start, past.end), '测试名片中的私密旧事。');
  assert.equal(edited.original.text, record.original.text);
  await restoreMaterialEdition('core_card', edited.original.id);
  assert.equal(currentMaterial((await deepTalkMaterials()).core_card).text, record.original.text);
  const tampered = structuredClone(pack);
  tampered.documents[1].text += '损坏';
  await assert.rejects(parseMaterialPackage(JSON.stringify(tampered)), /校验失败/);
  const unsafe = structuredClone(pack);
  unsafe.documents[0].sections[0].recall = 'always';
  await assert.rejects(parseMaterialPackage(JSON.stringify(unsafe)), /调用范围/);
});

test('旧关系章节和敏感历史只在对应话题被召回', async () => {
  const materials = await deepTalkMaterials();
  const old = { text: '我和前任那段关系', sensitiveTopics: ['past_relationship'], selectedId: 'reply',
    replies: [{ id: 'reply', status: 'done', text: '测试版敏感历史回复' }] };
  const context = text => buildDeepTalkContext({ text, materials, turns: [old] });
  const normal = context('今天好开心，买了一条鱼');
  assert.doesNotMatch(normal.messages.at(-1).content, /测试用分手|私密旧事|家庭片段|鱼的暗号/);
  assert.equal(normal.messages.length, 1);
  assert.match(context('这么久了你还记得我的鱼吗').messages.at(-1).content, /鱼的暗号/);
  assert.doesNotMatch(context('我朋友的前任分手了').messages.at(-1).content, /测试用分手|私密旧事/);
  assert.doesNotMatch(context('今天不聊前任').messages.at(-1).content, /测试用分手|私密旧事/);
  const explicit = context('我和前任当初为什么分手？');
  assert.match(explicit.messages.at(-1).content, /测试用分手片段/);
  assert.doesNotMatch(explicit.messages.at(-1).content, /测试用金钱片段|家庭片段/);
  assert.equal(explicit.messages[1].content, old.replies[0].text);
  assert.ok(explicit.used.length <= 3);
  const following = context('那她为什么当时不愿意复合');
  assert.match(following.messages.at(-1).content, /测试用分手片段/);
  const manual = buildDeepTalkContext({ text: '说说这一条', materials, manualKeys: ['sensitive_memory/REL-BRK-08-family'] });
  assert.match(manual.messages.at(-1).content, /家庭片段/);
  assert.deepEqual(manual.activeSensitive, ['family_history']);
});

test('近期脉络和按需资料只附于最新发言，常驻内容与旧消息保持相同', async () => {
  const materials = await deepTalkMaterials();
  const turns = [{ text: '已经保存的用户原话', selectedId: 'r', replies: [{ id: 'r', status: 'done', text: '已经保存的回答' }] }];
  const one = buildDeepTalkContext({ text: '第一句新发言', materials, turns,
    memory: { snapshot: [{ label: '今天', quote: '旧版近期脉络' }] }, manualKeys: ['sensitive_memory/REL-BRK-08-family'] });
  const two = buildDeepTalkContext({ text: '第二句新发言', materials, turns,
    memory: { snapshot: [{ label: '今天', quote: '新版近期脉络' }] }, storyClarification: ['测试故事'] });
  assert.equal(one.system, two.system);
  assert.equal(one.cachePrefix, two.system);
  assert.match(one.system, /先听她说/u);
  assert.deepEqual(one.messages.slice(0, -1), two.messages.slice(0, -1));
  assert.equal(two.messages[0].content, turns[0].text);
  assert.doesNotMatch(one.system, /近期脉络|家庭片段/u);
  assert.match(one.messages.at(-1).content, /旧版近期脉络[\s\S]*家庭片段[\s\S]*<\/turn_references>\n\n第一句新发言$/u);
  assert.match(two.messages.at(-1).content, /新版近期脉络[\s\S]*<\/turn_references>\n\n第二句新发言$/u);
});

test('OpenAI 兼容用量计入缓存读取和写入，写入不重复计入总输入', () => {
  const usage = normalizeUsage({ prompt_tokens: 14_000, completion_tokens: 200,
    prompt_tokens_details: { cached_tokens: 9_000, cache_write_tokens: 3_000 } });
  assert.deepEqual(usage, { input: 14_000, cached: 9_000, written: 3_000, cacheReported: true, output: 200, est: false });
  const price = computeCost(usage, { priceIn: 2, priceOut: 8, priceCache: 0.2, priceCacheWrite: 2.5 });
  assert.equal(price.amount, (2_000 * 2 + 9_000 * 0.2 + 3_000 * 2.5 + 200 * 8) / 1e6);
});

test('切换 Sol / Flex、单条深入和重写使用同一线程与各自参数', async t => {
  const connection = { format: 'openai', stream: false, mt8000: true, temperature: 0.7,
    apiKey: 'fictional-key', baseUrl: 'https://api.example.test/v1' };
  await db.putMany('connections', [
    { ...connection, id: 'standard', model: 'openai/gpt-5.6-sol' },
    { ...connection, id: 'flex', model: 'openai/gpt-5.6-sol:flex', currency: 'USD', priceIn: 2, priceOut: 10, priceCache: 0.2 },
    { ...connection, id: 'archivist', model: 'example-archivist' },
  ]);
  const requestBodies = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(init.body);
    requestBodies.push(body);
    const archive = body.model === 'example-archivist';
    const input = archive && JSON.parse(body.messages.at(-1).content)[0];
    const content = archive ? JSON.stringify({ snapshot: [
      { category: '近期近况', turnId: input.turnId, quote: input.text, text: '最近学会了一道菜。' },
      { category: '在意的事', turnId: input.turnId, quote: input.text, text: input.text + '。' },
      { category: '新梗', turnId: input.turnId, quote: input.text, text: '示例梗', meaning: '一道反复练习的菜' },
    ], memories: [{ turnId: input.turnId, quote: input.text, kind: 'term', text: '练手菜', meaning: '用来练习的菜' },
      { turnId: input.turnId, quote: '测试模型编造的内容' }] }) : '<think>hidden</think>测试回复';
    return Response.json({ choices: [{ message: { content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 4, completion_tokens_details: { reasoning_tokens: 2 },
        ...(body.model.endsWith(':flex') ? { prompt_tokens_details: { cached_tokens: 4 } } : {}),
        ...(body.model === 'openai/gpt-5.6-sol' ? { total_tokens: 18 } : {}) } });
  });
  await saveDeepTalkSettings({ connectionId: 'standard' });
  const first = await generateDeepTalk({ text: '测试中我学会了一道新菜' });
  await saveDeepTalkSettings({ connectionId: 'flex', efforts: { flex: 'low' } });
  const second = await generateDeepTalk({ text: '这道菜还想再试一次', deeper: true });
  await generateDeepTalk({ turnId: second.id });
  assert.equal(requestBodies[0].model, 'openai/gpt-5.6-sol');
  assert.equal(requestBodies[0].reasoning_effort, 'medium');
  assert.equal(requestBodies[1].model, 'openai/gpt-5.6-sol:flex');
  assert.equal(requestBodies[1].reasoning_effort, 'high');
  assert.equal(requestBodies[2].reasoning_effort, 'low');
  assert.equal(requestBodies[1].temperature, undefined);
  assert.equal(requestBodies[1].messages[1].content, first.text);
  assert.doesNotMatch(selectedReply(first).text, /hidden/);
  assert.deepEqual(deepTalkReplyTokens(selectedReply(first)), { total: 18, estimated: false });
  assert.deepEqual(deepTalkReplyTokens(selectedReply(second)), { total: 14, estimated: false });
  assert.equal((await readDeepTalkThread()).turns[1].replies.length, 2);
  assert.equal(await organizeDeepTalk({ automatic: true }), null);
  await generateDeepTalk({ text: '今天还买了好喝的茶' });
  await saveDeepTalkSettings({ memoryConnectionId: 'archivist' });
  assert.equal((await organizeDeepTalk()).added, 1);
  const spend = (await getDeepTalkSpend()).all;
  assert.equal(spend.total.total, 74);
  assert.equal(spend.total.cached, 12);
  assert.equal(spend.total.cacheCount, 3);
  assert.ok(Math.abs(spend.total.costs.USD - 0.0001584) < 1e-12);
  assert.equal(spend.byKind['重写 / 重试'].count, 1);
  assert.equal(spend.byKind['整理记忆'].count, 1);
  assert.ok(spend.requests.some(row => row.kind === '重写回复' && row.posts === 1));
  assert.equal(requestBodies.at(-1).model, 'example-archivist');
  assert.doesNotMatch(JSON.stringify(requestBodies.at(-1)), /轻松聊|私密旧事|测试用分手片段/);
  const memory = await deepTalkMemory();
  assert.equal(memory.entries[0].status, 'candidate');
  assert.equal(memory.entries[0].meaning, '用来练习的菜');
  assert.deepEqual(memory.timeline.map(row => row.entry.text), ['最近学会了一道菜。', '示例梗']);
  assert.equal(memory.timeline[1].entry.meaning, '一道反复练习的菜');
  assert.equal(memory.timeline[0].entry.quote, first.text);
  await rememberDeepTalkTurn(second);
  await setTurnExcluded(second.id, true);
  const after = await deepTalkMemory();
  assert.equal(after.entries.find(item => item.turnId === second.id).excludedSource, true);
  await reviseDeepTalkMemory(memory.entries[0].id, { status: 'deleted' });
  assert.equal((await deepTalkMemory()).snapshot.length, 0);
  const plain = JSON.stringify(await exportAll());
  assert.doesNotMatch(plain, /deeptalk\.v1|测试档案中的私密旧事|学会了一道新菜/);
  const full = await readMigrationDatabase();
  assert.ok(full.kv.some(([key]) => key === 'deeptalk.v1.materials'));
  assert.ok(full.kv.some(([key]) => key === 'deeptalk.v1.thread'));
  assert.ok(full.kv.some(([key]) => key === 'deeptalk.v1.memoryUsage'));
});

test('加密迁移保存资料、聊天和设置，迁入后清除旧入口的转发任务号', async () => {
  const before = (await readDeepTalkThread()).turns.at(-1);
  const withJob = { ...before, replies: before.replies.map(reply => ({ ...reply, status: 'running', relayJob: 'example-task' })) };
  await db.kvSet('deeptalk.v1.turn.' + before.id, withJob);
  const password = '这是墨游日常聊天的测试迁移用密码';
  const file = await exportMigration(password);
  const saved = await openMigration(file, password);
  assert.ok(saved.stores.kv.some(([key, value]) => key === 'deeptalk.v1.settings' && value.connectionId === 'flex'));
  await restoreMigration(saved);
  const restored = (await readDeepTalkThread()).turns.at(-1);
  assert.equal(restored.text, before.text);
  assert.equal(selectedReply(restored).relayJob, undefined);
  assert.equal(selectedReply(restored).status, 'partial');
  assert.equal((await deepTalkMaterials()).sensitive_memory.original.text, pack.documents[0].text);
});

test('聊天页显示用量和花费，普通入口和专题卡片都能导入资料包', async t => {
  const dom = new JSDOM('<main id="root"></main><div id="toast"></div>', { url: 'https://moyu.example.test/#/chat', pretendToBeVisual: true });
  const bindings = { window: dom.window, document: dom.window.document, Node: dom.window.Node,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window) };
  const descriptors = new Map(Object.keys(bindings).map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const [name, value] of Object.entries(bindings)) Object.defineProperty(globalThis, name, { value, configurable: true });
  t.after(() => {
    dom.window.close();
    for (const [name, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor); else delete globalThis[name];
    }
  });
  await db.kvSet('deeptalk.v1.materials', {});
  const first = (await readDeepTalkThread()).turns[0];
  const now = new Date();
  const lastMonth = +new Date(now.getFullYear(), now.getMonth(), 0, 12);
  await db.kvSet(`deeptalk.v1.turn.${first.id}`, { ...first, at: lastMonth,
    replies: first.replies.map(reply => ({ ...reply, at: lastMonth })) });
  const { render } = await import('../js/views/deeptalk.js');
  const close = await render(document.querySelector('#root'));
  t.after(close);
  const findButton = label => [...document.querySelectorAll('button')].find(button => button.textContent === label);
  const until = async check => {
    for (let i = 0; i < 100; ++i) {
      const result = check();
      if (result) return result;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.fail('没有显示预期的聊天界面');
  };
  assert.equal(document.querySelector('.deeptalk-turn-tokens').textContent, '本轮 18 Token');
  findButton('花费').click();
  const panel = await until(() => document.querySelector('.deeptalk-spend'));
  const periods = await until(() => panel.querySelector('.deeptalk-spend-periods:not([hidden])'));
  const periodButtons = periods.querySelectorAll('button');
  assert.deepEqual([...periodButtons].map(button => button.firstElementChild.textContent), ['今天', '本月', '累计']);
  assert.equal(periodButtons[2].lastElementChild.textContent, '74 Token');
  assert.equal(periodButtons[2].getAttribute('aria-pressed'), 'true');
  assert.match(panel.textContent, /整理记忆 × 1/);
  assert.match(panel.textContent, /缓存命中 12/);
  assert.match(panel.textContent, /最近操作的请求次数/);
  assert.match(panel.querySelector('.deeptalk-spend-amount').textContent, /^约 \$/);
  periodButtons[0].click();
  assert.equal(periodButtons[0].getAttribute('aria-pressed'), 'true');
  assert.equal(periodButtons[0].lastElementChild.textContent, '56 Token');
  assert.match(panel.textContent, /共 4 次调用/);
  panel.querySelector('.sf .primary').click();
  findButton('资料与记忆').click();
  (await until(() => findButton('导入资料包'))).click();
  const picker = document.querySelector('input[type="file"]');
  const file = new File([JSON.stringify(pack)], '虚构资料.json', { type: 'application/json' });
  Object.defineProperty(picker, 'files', { value: [file] });
  picker.dispatchEvent(new dom.window.Event('change'));
  await until(() => [...document.querySelectorAll('.deeptalk-sheet .deeptalk-list-item button')].filter(button => button.textContent === '查看全文与编辑').length === 3);
  const names = [...document.querySelectorAll('.deeptalk-sheet .deeptalk-list-title')].map(item => item.textContent);
  assert.deepEqual(names, ['核心名片', '长期档案', '敏感记忆', '健身与运动', '兰瓷×颜令']);
  findButton('查看全文与编辑').click();
  assert.equal(document.querySelector('[aria-label="核心名片全文"]').value, pack.documents[2].text);
  assert.match(document.querySelector('.deeptalk-sheet-content').textContent, /默认调用 · 常驻/);
  assert.doesNotMatch(document.querySelector('.deeptalk-sheet-content').textContent, /undefined/);
  assert.doesNotMatch(document.querySelector('.deeptalk-feed').textContent, /^false/);

  const fitness = source('fitness', [['fitness-1', '训练记录🐾\r\n这次学会了新动作。', 'soft_recall']]);
  fitness.sections[0].hint = '聊学习新动作时';
  const shengweian = source('shengweian', [['story-1', '朋友组的故事原文。', 'soft_recall']]);
  shengweian.sections[0].hint = '提到朋友组时';
  const topicPack = { format: TOPIC_FORMAT, version: 1, offsetUnit: 'utf16', documents: [fitness, shengweian] };
  findButton('返回资料').click();
  (await until(() => findButton('导入专题'))).click();
  const topicPicker = document.querySelector('input[type="file"]');
  assert.ok(topicPicker.accept.split(',').includes('.json'));
  assert.ok(topicPicker.accept.split(',').includes('.md'));
  const topicFile = new File([JSON.stringify(topicPack)], '专题.JSON', { type: 'application/octet-stream' });
  Object.defineProperty(topicPicker, 'files', { value: [topicFile] });
  topicPicker.dispatchEvent(new dom.window.Event('change'));
  await until(() => [...document.querySelectorAll('.deeptalk-sheet .deeptalk-list-item button')].filter(button => button.textContent === '查看全文与编辑').length === 5);
  const materials = await deepTalkMaterials();
  for (const original of topicPack.documents) {
    assert.equal(materials[original.slot].original.text, original.text);
    assert.equal(materials[original.slot].original.sections[0].hint, original.sections[0].hint);
  }
});

test('专题原件和目录分别导入，按章节查看，旧资料与历史版本仍可读取', async () => {
  const exercise = '\uFEFF\\# 训练支持 🐾\r\n\r\n\\## 进步\r\n\r\n已经更快学会新动作。\r\n';
  const stories = '# 故事\n\n## 朋友\n原文记下了友情的变化。\n';
  const fitness = await parseTopicDocument('fitness', new File([exercise], '运动.md'));
  const shengweian = await parseTopicDocument('shengweian', new File([stories], '故事.md'));
  assert.equal(fitness.text, exercise);
  assert.equal(fitness.sha256, createHash('sha256').update(exercise).digest('hex'));
  assert.equal(fitness.text.slice(fitness.sections[1].start, fitness.sections[1].end), '\\## 进步\r\n\r\n已经更快学会新动作。\r\n');
  assert.equal(fitness.sections[1].hint, '进步');
  const document = { ...fitness, sections: fitness.sections.map(part => part.id === 'fitness-2' ? { ...part, hint: '聊动作学习时' } : part) };
  const parsed = await parseMaterialPackage(JSON.stringify({ format: TOPIC_FORMAT, version: 1, offsetUnit: 'utf16', documents: [document, shengweian] }));
  await saveDeepTalkMaterials({ fitness });
  await saveDeepTalkMaterials(parsed);
  const materials = await deepTalkMaterials();
  assert.equal(materials.fitness.original.text, exercise);
  assert.equal(materials.fitness.original.sections[1].hint, '聊动作学习时');
  assert.ok(materials.core_card);
  assert.ok(materials.sensitive_memory);
  const restored = await openMigration(await exportMigration('测试专题原文能通过加密迁移备份'), '测试专题原文能通过加密迁移备份');
  assert.equal(restored.stores.kv.find(([key]) => key === 'deeptalk.v1.materials')[1].fitness.original.text, exercise);
});

test('有回传的失败请求可统计；完成但缺少回传时显示估算', async t => {
  const responses = [
    { choices: [{ message: { content: '' } }], usage: { total_tokens: 27 } },
    { choices: [{ message: { content: '' } }], usage: { total_tokens: 30, prompt_tokens: 27, completion_tokens: 3,
      prompt_tokens_details: { cached_tokens: 0 } } },
    { choices: [{ message: { content: '测试回复' } }] },
  ];
  t.mock.method(globalThis, 'fetch', async () => Response.json(responses.shift()));
  const turn = await generateDeepTalk({ text: '模拟有用量的空回复' });
  const failed = selectedReply(turn);
  assert.equal(failed.status, 'error');
  assert.deepEqual(deepTalkReplyTokens(failed), { total: 27, estimated: false });
  const retry = selectedReply(await generateDeepTalk({ turnId: turn.id }));
  assert.equal(retry.usage.input, 27);
  assert.equal(retry.usage.output, 3);
  assert.equal(retry.usage.cacheReported, true);
  assert.equal(retry.usage.cached, 0);
  assert.ok((await getDeepTalkSpend()).all.requests.some(row => row.kind === '重试回复' && row.posts === 1));
  const completed = selectedReply(await generateDeepTalk({ text: '模拟无用量的正常回复' }));
  assert.equal(completed.status, 'done');
  assert.ok(deepTalkReplyTokens(completed).estimated);
  assert.ok(deepTalkReplyTokens(completed).total > completed.text.length);
});

test('按回复时间和设备日期计算今天、本月、累计，早期记录和重写不会漏算', async () => {
  const today = +new Date(2026, 10, 26);
  const thisMonth = +new Date(2026, 10, 2, 15);
  const lastMonth = +new Date(2026, 9, 31, 23, 59);
  const fixture = Array.from({ length: 305 }, (_, i) => ({ id: `earlier-${i}`, at: lastMonth,
    replies: [{ status: 'done', usage: { input: 2, output: 1 } }] }));
  fixture.push(
    { id: 'a', at: lastMonth, selectedId: 'new', replies: [
      { id: 'old', at: lastMonth, status: 'done', usage: { input: 100, output: 20 } },
      { id: 'new', at: today, status: 'done', usage: { input: 60, output: 40, est: true } },
    ] },
    { id: 'b', at: thisMonth, replies: [{ status: 'done', usage: { total: 200, input: 80, output: 5, est: true } }] },
    { id: 'c', at: today + 60_000, replies: [{ status: 'stopped' }] },
  );
  await Promise.all(fixture.map(turn => db.kvSet(`deeptalk.v1.turn.${turn.id}`, turn)));
  await db.kvSet('deeptalk.v1.thread', fixture.map(turn => turn.id));
  await db.kvSet('deeptalk.v1.memoryUsage', null);
  await db.kvSet('usageLog', [
    { kind: '日常记忆整理', at: today, input: 100_000, output: 500 },
    { kind: '整理前情', at: today, storyId: 'story-test', input: 9_999, output: 50 },
  ]);
  await db.kvSet('requestLog', [
    { kind: '正文', at: today, storyId: 'story-test', posts: 1, outcome: 'ok' },
    { kind: '日常聊天', at: lastMonth, posts: 1, outcome: 'ok' },
    { kind: '日常聊天', at: today, posts: 1, outcome: 'ratelimit', status: 429 },
  ]);
  const now = today + 12 * 3600_000;
  const spend = await getDeepTalkSpend(now);
  assert.deepEqual([spend.today.total.total, spend.month.total.total, spend.all.total.total], [100600, 100800, 101835]);
  assert.deepEqual([spend.today.total.count, spend.month.total.count, spend.all.total.count], [3, 4, 310]);
  assert.equal(spend.today.total.counted, 2);
  assert.equal(spend.today.total.estimated, true);
  assert.equal(spend.all.byKind['重写 / 重试'].total, 100);
  assert.equal(spend.all.byKind['整理记忆'].total, 100500);
  assert.deepEqual(spend.today.requests.map(row => row.status), [429]);
  assert.equal(spend.all.requests.length, 2);
  await db.kvSet('usageLog', []);
  assert.equal((await getDeepTalkSpend(now)).all.total.total, 101835);
});

test('专题筛选只看短目录与普通发言，选一段并记账，失败时回到聊天', async t => {
  await db.kvSet('deeptalk.v1.thread', []);
  const fitness = await parseTopicDocument('fitness', new File(['# 能力变化\n\n测试健身原文：动作变熟练。'], '健身.md'));
  const storyText = '# 朋友组\n\n测试友情原文：和朋友有合作，也替对方上心。\n\n'
    + '朋友们都过着自己的生活。'.repeat(100) + '\n\n# 另一节\n测试完全不同的章节。';
  const shengweian = await parseTopicDocument('shengweian', new File([storyText], '故事.md'));
  await saveDeepTalkMaterials({ fitness, shengweian });
  await saveDeepTalkSettings({ connectionId: 'standard', memoryConnectionId: 'archivist', autoTopics: true });
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    const selecting = body.model === 'example-archivist';
    const input = body.messages.at(-1).content;
    const current = input.split('\n', 1)[0];
    if (selecting && current.includes('模拟筛选失败')) return new Response('service unavailable', { status: 503 });
    const choice = input.match(/^(\d+) 兰瓷×颜令／朋友组/m)?.[1];
    const content = selecting ? (current.includes('其实能真心') ? choice : '0') : '测试回复';
    return Response.json({ choices: [{ message: { content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 9, completion_tokens: 1, total_tokens: 10 } });
  });
  await generateDeepTalk({ text: '我想聊我和前任的经历' });
  assert.equal(calls.length, 1);
  const first = selectedReply(await generateDeepTalk({ text: '想聊朋友组，会计算朋友的合作价值，其实能真心待人吗？' }));
  const selector = calls.at(-2);
  const main = calls.at(-1);
  assert.equal(selector.model, 'example-archivist');
  assert.equal(main.model, 'openai/gpt-5.6-sol');
  assert.doesNotMatch(JSON.stringify(selector), /前任|测试友情原文|测试健身原文|测试名片/);
  assert.match(main.messages.at(-1).content, /测试友情原文/);
  assert.doesNotMatch(main.messages.at(-1).content, /测试健身原文|测试完全不同的章节/);
  assert.ok(main.messages.at(-1).content.length < storyText.length);
  assert.deepEqual(first.refs.filter(ref => ref.topic).map(ref => [ref.key, ref.topic]), [['shengweian/shengweian-1', 'automatic']]);
  const none = selectedReply(await generateDeepTalk({ text: '我今天见了几位朋友。' }));
  assert.ok(!none.refs.some(ref => ref.topic));
  const failed = selectedReply(await generateDeepTalk({ text: '我想聊运动，模拟筛选失败。' }));
  assert.equal(failed.status, 'done');
  assert.ok(!failed.refs.some(ref => ref.topic));
  const before = calls.length;
  await generateDeepTalk({ text: '谢谢你！' });
  assert.equal(calls.length, before + 1);
  const spend = (await getDeepTalkSpend()).all;
  assert.equal(spend.byKind['专题联想'].count, 2);
  assert.equal(spend.byKind['专题联想'].total, 10);
  assert.ok(spend.requests.some(row => row.kind === '专题联想' && row.status === 503));
});

test('跑团与专题各走独立选择，锁书只引用该书当前分支原文', async t => {
  const canon = { id: 'canon', title: '圣维安正史测试', headId: 'canon-head', cards: [
    { name: '颜令', initial: '正史测试身份：白川会负责人。', relation: '和兰瓷合作调查灯塔误报。' },
    { name: '兰瓷', initial: '担任灯塔技术顾问，负责通行证。' },
    { name: '不在场角色', initial: '未参与本案。' },
  ] };
  const au = { id: 'au', title: '星际AU测试', headId: 'au-head', cards: [
    { name: '颜令', initial: '星际独有人设：舰队指挥。' }, { name: '兰瓷', initial: '星港调查员。' },
  ] };
  const marker = '灯塔误报以后，颜令把兰瓷的银色通行证压在桌上。';
  const longChapter = marker + '灯塔依然亮着，窗外海浪轻轻拍打石阶。'.repeat(36);
  await db.putMany('stories', [canon, au]);
  await db.putMany('nodes', [
    { id: canon.headId, storyId: canon.id, role: 'assistant', status: 'done', text: '# 灯塔误报\n\n' + longChapter },
    { id: 'side-branch', storyId: canon.id, role: 'assistant', status: 'done', text: '# 灯塔误报\n\n灯塔误报以后，颜令拿走兰瓷的银色通行证。分支专有内容。' },
    { id: au.headId, storyId: au.id, role: 'assistant', status: 'done', text: '# 灯塔误报\n\n' + marker + '星际分支专有内容。' },
  ]);
  await db.kvSet('deeptalk.v1.thread', []);
  const chat = '颜令在灯塔误报后当时说了什么？找银色通行证的章节原文。';
  const calls = [];
  let includeCards = false;
  const routeDirectory = body => JSON.parse(body.messages[0].content.split('\n').at(-1));
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    const directory = body.messages.at(-1).content;
    const selecting = body.model === 'example-archivist';
    const number = directory.match(/^(\d+) 跑团／/m)?.[1];
    const topicNumber = directory.includes('说回现实') && directory.match(/^(\d+) 健身与运动／/m)?.[1];
    let content = selecting ? (number ? number + (includeCards ? '+A+B' : '') : topicNumber || '0') : '测试聊天回复';
    if (body.messages[0].content.startsWith('为跑团检索定位唯一故事')) {
      const candidates = routeDirectory(body).filter(([, card]) => /圣维安正史测试|星际AU测试/u.test(card));
      content = JSON.stringify({ story: 0, alternatives: candidates.map(([id]) => id) });
    }
    return Response.json({ choices: [{ message: { content }, finish_reason: 'stop' }] });
  });
  const replyOf = async text => selectedReply(await generateDeepTalk({ text }));

  await saveDeepTalkSettings({ autoStoryRecall: false, autoTopics: true, storyRecallScope: 'all' });
  const disabled = await replyOf('圣维安正史测试 · ' + chat);
  assert.ok(!disabled.refs.some(ref => ref.story));
  assert.doesNotMatch(calls.at(-1).messages.at(-1).content, /跑团／/);

  await saveDeepTalkSettings({ autoStoryRecall: true });
  const beforeClarification = calls.length;
  const ambiguous = await replyOf(chat);
  assert.equal(calls.length - beforeClarification, 2);
  assert.doesNotMatch(calls.at(-1).messages.at(-1).content, /跑团检索待确认|存档名/);
  assert.ok(!ambiguous.refs.some(ref => ref.story));

  await saveDeepTalkSettings({ storyRecallScope: 'selected', storyRecallIds: [canon.id] });
  const beforeShared = calls.length;
  const exact = await replyOf(chat);
  assert.equal(calls.length - beforeShared, 2);
  const directory = calls.at(-2).messages.at(-1).content;
  assert.match(directory, /跑团／圣维安正史测试／第1章/);
  assert.doesNotMatch(directory, /兰瓷×颜令／|健身与运动／/);
  assert.match(directory, /摘句：.*桌上/);
  assert.doesNotMatch(directory, /星际AU测试|分支专有内容/);
  const input = calls.at(-1).messages.at(-1).content;
  assert.match(input, /以下是你们之前玩的跑团《圣维安正史测试》里的内容/u);
  const excerpt = JSON.parse(input.split('【跑团存档引文】\n')[1].split('\n', 1)[0]);
  assert.match(excerpt.出处, /圣维安正史测试.*第1章/);
  assert.ok(excerpt.原文.includes(marker));
  assert.ok(excerpt.原文.length > 460 && excerpt.原文.length <= 800);
  assert.ok(longChapter.includes(excerpt.原文));
  assert.ok(exact.refs.some(ref => ref.story && /角色卡 · 颜令/u.test(ref.title)));
  assert.equal(excerpt.角色梗概, undefined);

  includeCards = true;
  const backed = await replyOf('颜令和兰瓷各是什么身份？他们在灯塔误报后怎么处理银色通行证？找原文。');
  includeCards = false;
  const cardDirectory = calls.at(-2).messages.at(-1).content;
  assert.match(cardDirectory, /可附角色 [AB]=/);
  assert.doesNotMatch(cardDirectory, /舰队指挥|不在场角色/);
  const bundled = JSON.parse(calls.at(-1).messages.at(-1).content.split('【跑团存档引文】\n')[1].split('\n', 1)[0]);
  assert.deepEqual(bundled.角色梗概.map(card => card.角色).sort(), ['兰瓷', '颜令'].sort());
  assert.match(bundled.角色梗概.find(card => card.角色 === '颜令').梗概, /白川会负责人/);
  assert.ok(bundled.原文.includes(marker));
  assert.ok(JSON.stringify(bundled.原文).length - 2 + JSON.stringify({ 角色梗概: bundled.角色梗概 }).length <= 800);
  assert.deepEqual(backed.refs.find(ref => ref.story).characters.sort(), ['兰瓷', '颜令'].sort());

  const backToReality = await replyOf('说回现实，我想聊训练的能力变化。');
  assert.equal(backToReality.storyLookupStatus, 'skipped');
  assert.ok(backToReality.refs.some(ref => ref.key === 'fitness/fitness-1'));
  assert.ok(!backToReality.refs.some(ref => ref.story));

  await db.put('nodes', { id: canon.headId, storyId: canon.id, role: 'assistant', status: 'done',
    text: '# 灯塔误报\n\n灯塔误报以后，颜令将兰瓷的银色通行证收进保险柜。更新后的原文。' });
  await replyOf(chat);
  assert.match(calls.at(-1).messages.at(-1).content, /更新后的原文/);
  assert.doesNotMatch(calls.at(-1).messages.at(-1).content, /分支专有内容/);

  await db.updateStory(canon.id, story => ({ ...story, headId: 'side-branch' }));
  await replyOf(chat);
  assert.match(calls.at(-1).messages.at(-1).content, /分支专有内容/);
  assert.doesNotMatch(calls.at(-1).messages.at(-1).content, /更新后的原文|星际分支专有内容/);

  await saveDeepTalkSettings({ storyRecallScope: 'all', autoTopics: false });
  await replyOf('星际AU测试的第一章原文。');
  assert.match(calls.at(-1).messages.at(-1).content, /星际分支专有内容/);
  assert.doesNotMatch(calls.at(-2).messages.at(-1).content, /兰瓷×颜令／|健身与运动／/);

  await saveDeepTalkSettings({ storyRecallScope: 'selected', storyRecallIds: [] });
  const beforeEmpty = calls.length;
  await replyOf(chat);
  assert.equal(calls.length - beforeEmpty, 1);
  const state = await deepTalkSettings();
  assert.equal(state.storyRecallScope, 'selected');
  assert.ok(!(await deepTalkMemory()).entries.some(entry => entry.text.includes('分支专有内容')));
});

test('日常聊天可找到尚未在剧情出现的按需设定，并省略停用条目', async t => {
  const id = 'world-recall';
  const entry = { id: 'school', name: '赫林顿', keywords: '赫院',
    text: '校规规定，来到北侧礼堂的访客需要出示蓝色联谊请帖。', enabled: true };
  await db.put('stories', { id, title: '跨校联谊', headId: null, worldEntries: [entry] });
  await db.kvSet('deeptalk.v1.thread', []);
  await saveDeepTalkSettings({ autoStoryRecall: true, storyRecallScope: 'selected', storyRecallIds: [id], autoTopics: false });
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    const number = body.messages.at(-1).content.match(/^(\d+) 跑团／跨校联谊／按需设定 · 赫林顿/m)?.[1];
    return Response.json({ choices: [{ message: { content: body.model === 'example-archivist' ? number || '0' : '测试回复' },
      finish_reason: 'stop' }] });
  });
  for (const text of ['赫林顿有什么校规？', '赫院的校规原文是什么？']) {
    const before = calls.length;
    const reply = selectedReply(await generateDeepTalk({ text }));
    assert.equal(calls.length - before, 2);
    assert.match(calls.at(-2).messages.at(-1).content, /摘句：.*蓝色联谊请帖/);
    assert.match(calls.at(-1).messages.at(-1).content, /蓝色联谊请帖/);
    assert.equal(reply.refs.find(ref => ref.story)?.title, '跨校联谊 · 按需设定 · 赫林顿');
  }
  await db.updateStory(id, story => ({ ...story, worldEntries: [{ ...entry, enabled: false }] }));
  const before = calls.length;
  await generateDeepTalk({ text: '赫林顿有什么校规？' });
  assert.equal(calls.length - before, 1);
  assert.doesNotMatch(calls.at(-1).messages.at(-1).content, /蓝色联谊请帖/);
});

test('同名条目不会被交叉关键词挤掉，助手可补选只提到别名的剧情和关联设定', async t => {
  const id = 'schools';
  const name = '诺登海姆';
  const story = { id, title: '三校联谊测试', headId: 'dinner', worldEntries: [
    ...['圣维安', '赫林顿', '三校关系'].map((label, i) => ({
      id: 'related-' + i, name: label, keywords: name,
      text: label + '与诺登海姆互派代表，三方轮流承办联谊。' + '会后共同更新名单。'.repeat(70),
    })),
    { id: 'school', name, keywords: '赫林顿、圣维安、北境学院', text: '校徽画着一枝雪松。' + '校规与风俗会另附手册。'.repeat(75) },
  ] };
  await db.put('stories', story);
  await db.put('nodes', { id: story.headId, storyId: id, role: 'assistant', status: 'done',
    text: '# 晚宴延迟\n\n北境学院在晚宴上带来了银杯。' + '主持人走到窗边开始宣读名单。'.repeat(75) });
  await db.kvSet('deeptalk.v1.thread', []);
  await saveDeepTalkSettings({ autoStoryRecall: true, storyRecallScope: 'selected', storyRecallIds: [id], autoTopics: false });
  const calls = [];
  let decline = false;
  const selectionNumber = (directory, label) => directory.split('\n')
    .find(line => /^\d+ 跑团／/u.test(line) && line.includes(label))?.match(/^\d+/u)?.[0];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    const directory = body.messages.at(-1).content;
    const selection = ['按需设定 · 赫林顿', '第1章 · 晚宴延迟'].map(label => selectionNumber(directory, label)).filter(Boolean);
    return Response.json({ choices: [{ message: { content: body.model === 'example-archivist'
      ? decline || body.messages[0].content.startsWith('为跑团检索定位唯一故事') ? '0' : selection.join(',') : '测试回复' }, finish_reason: 'stop' }] });
  });
  const prompt = '好的！让我们再看看，你知道诺登海姆吗！';
  const reply = selectedReply(await generateDeepTalk({ text: prompt }));
  assert.equal(calls.length, 2);
  const directory = calls[0].messages.at(-1).content;
  assert.match(directory, /^1 跑团／三校联谊测试／按需设定 · 诺登海姆.*已锁定/mu);
  assert.match(directory, /第1章 · 晚宴延迟.*北境学院/u);
  assert.match(directory, /按需设定 · 三校关系/u);
  const sent = [...calls[1].messages.at(-1).content.matchAll(/【跑团存档引文】\n([^\n]+)/gu)];
  assert.equal(sent.length, 3);
  assert.match(sent[0][1], /校徽画着一枝雪松/u);
  assert.ok(sent.some(([, data]) => data.includes('带来了银杯')));
  assert.ok(sent.some(([, data]) => data.includes('互派代表')));
  assert.ok(sent.reduce((sum, [, data]) => sum + data.length, 0) <= 800);
  assert.equal(reply.storyLookupStatus, 'sent');
  assert.equal(reply.refs.filter(ref => ref.story).length, 3);

  decline = true;
  await db.kvSet('deeptalk.v1.thread', []);
  await generateDeepTalk({ text: prompt });
  assert.match(calls.at(-1).messages.at(-1).content, /校徽画着一枝雪松/u);
  assert.doesNotMatch(calls.at(-1).messages.at(-1).content, /带来了银杯/u);

  await db.put('stories', { ...story, id: 'other-au', title: '另一个三校AU', headId: null });
  await saveDeepTalkSettings({ storyRecallScope: 'all' });
  await db.kvSet('deeptalk.v1.thread', []);
  const before = calls.length;
  const ambiguous = selectedReply(await generateDeepTalk({ text: prompt }));
  assert.equal(calls.length - before, 2);
  assert.ok(!ambiguous.refs.some(ref => ref.story));
});

test('跑团检索覆盖番外版本、分支、开场、角色原话、前情、世界书与关联讨论', async () => {
  const id = 'source-coverage';
  const story = {
    id, title: '雪松学院测试', headId: 'latest-test', opening: '雾港换乘站的候车铃响了两声。',
    world: '榆木校徽由高年级设计。', modules: { map: true },
    localModules: [{ id:'map', name:'潮汐地图', text:'涨潮时走东侧连桥。', note:'仅本人看的私人备注' }],
    protagonist: { name: '星渊', gender: '女', note: '刚到学院', stateEntries: [
      { field: 'identity', value:'档案室代理馆长', sourceNodeId:'latest-test' },
    ] },
    cards: [{ id:'teacher', name:'洛教授', aliases:'老洛', voice:'深蓝时钟会记住每位迟到的人。', forbid:'禁止擅闯静音资料库。' }],
  };
  await db.put('stories', story);
  await db.putMany('nodes', [
    { id:'intro-test', storyId:id, role:'user', text:'我拿出了秋季通行证。', director:'本段不用夜视灯。' },
    { id:'latest-test', storyId:id, role:'assistant', parentId:'intro-test', status:'done',
      text:'# 银杯长廊\n\n他们归还了银杯。\n\n【弹幕】\n观察者｜白色信鸽落在舞台。\n\n【选项】\nA. 走进闭馆后的蓝室\nB. 在楼梯口等待',
      checkpoint:{ upTo:1, knowledge:['金铃失踪一事只有岑老师知道。'], offscreen:['守门人在修理梅花锁。'] } },
    { id:'retired-test', storyId:id, role:'assistant', parentId:'intro-test', status:'done',
      text:'# 银杯长廊旧案\n\n他们把银杯埋在百年老榆树下。' },
    { id:'ooc-test', storyId:id, role:'assistant', kind:'ooc', status:'done', text:'场外讨论安排下次再写松林风暴。' },
  ]);
  await db.put('extras', {id:'extra-test',storyId:id,tplName:'节庆番外',cur:1,versions:[
    {id:'earlier',text:'# 月潮信件\n\n黑曜羽毛被夹在旧信封里。',status:'done'},
    {id:'current',text:'# 月潮信件\n\n银杏叶被夹在新信封里。',status:'done'},
  ]});
  await db.kvSet('disc.index', [{id:'qa-note',storyId:id,title:'钟楼讨论',updatedAt:1,count:1}]);
  await db.kvSet('disc.qa-note', {id:'qa-note',storyId:id,title:'钟楼讨论',messages:[
    {role:'user',content:'保留修复青铜钟的提案。',attachments:[
      {name:'材料表',sections:[{name:'榆木名单',text:'档案记载了三名木工。'}]},
    ]},
  ]});
  const get = (text) => findChatStoryReferences({text,recent:'',settings:{storyRecallScope:'selected',storyRecallIds:[id]}});
  const cases = [
    ['月潮信件番外原文', /新信封/, /旧信封/],
    ['查看月潮信件番外第一版', /旧信封/, /新信封/],
    ['旧分支的百年老榆树', /埋在百年老榆树下/],
    ['雪松学院测试的开场是什么？', /雾港换乘站/],
    ['洛教授的深蓝时钟原话', /深蓝时钟会记住/],
    ['档案室代理馆长是谁？', /档案室代理馆长/],
    ['前情里谁知道金铃失踪？', /金铃失踪一事只有岑老师/],
    ['潮汐地图的世界书规则', /东侧连桥/, /私人备注/],
    ['钟楼讨论里提了什么？', /青铜钟/],
    ['讨论里的榆木名单附件', /三名木工/],
    ['场外说什么时候写松林风暴？', /下次再写松林风暴/],
    ['第一章的白色信鸽弹幕', /白色信鸽落在舞台/],
    ['第一章导演指令的夜视灯', /不用夜视灯/],
    ['第一章秋季通行证的玩家输入', /拿出了秋季通行证/],
    ['第一章有哪些候选选项？', /闭馆后的蓝室/],
  ];
  for (const [query, included, excluded] of cases) {
    const {rows} = await get(query);
    const body = rows.map(row => row.text).join('\n');
    assert.match(body, included, query);
    if (excluded) assert.doesNotMatch(body, excluded, query);
  }
  const extra = await db.get('extras', 'extra-test');
  await db.put('extras', {...extra, versions: [extra.versions[0], {...extra.versions[1],text:'# 月潮信件\n\n更新后换成红色丝带。'}]});
  const revised = (await get('月潮信件番外原文')).rows.map(row => row.text).join('\n');
  assert.match(revised, /红色丝带/);
  assert.doesNotMatch(revised, /新信封/);
  await db.del('extras', 'extra-test');
  assert.ok(!(await get('月潮信件番外原文')).rows.some(row => row.kind === 'extra'));
});

test('随口追问人名仍能跨故事找到角色卡，小助手未选时保留原卡', async t => {
  await db.putMany('stories', [
    { id: 'valix-test', title: '寂冥星饲养日志', cards: [{ name: '瓦里克斯', aliases: '虚冥之裔、主厨、杀神',
      initial: '虚冥之裔，族群中最古老的外神之一，也是寂冥星的主人。' }] },
    { id: 'older-query-story', title: '古堡测试', world: '古堡测试的守卫换了新制服。' },
  ]);
  await saveDeepTalkSettings({ autoStoryRecall: true, storyRecallScope: 'all', autoTopics: false });
  await db.kvSet('deeptalk.v1.thread', []);
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    return Response.json({ choices: [{ message: { content: body.model === 'example-archivist' ? '0' : '测试回复' }, finish_reason: 'stop' }] });
  });
  await generateDeepTalk({ text: '聊聊古堡测试的守卫。' });
  for (const text of ['我明白了，那瓦里克斯（笑）', '好，让我们再看看，瓦里克斯', '那虚冥之裔呢？']) {
    const reply = selectedReply(await generateDeepTalk({ text }));
    assert.match(calls.at(-1).messages.at(-1).content, /角色卡 · 瓦里克斯.*寂冥星的主人/u);
    assert.equal(reply.storyLookupStatus, 'sent');
    assert.match(reply.refs.find(ref => ref.story)?.title, /寂冥星饲养日志/u);
  }
});

test('全局检索不会因旧档案格式丢失另一故事的角色卡，预查能显示范围外的同名卡', async t => {
  const id = '000-legacy-archive';
  await db.put('stories', { id, title: '旧版存档', headId: 'legacy-broken-summary',
    cards: [{ name: '卡西安', initial: '灯塔的看守人。' }] });
  await db.put('nodes', { id: 'legacy-broken-summary', storyId: id, role: 'assistant', text: '他写下了名字。',
    checkpoint: { summaries: [null], cards: { 卡西安: { now: '目前守夜。' } } } });
  t.after(async () => { await db.del('stories', id); await db.del('nodes', 'legacy-broken-summary'); });
  const text = '好，让我们再看看，瓦里克斯';
  const find = (settings, query = text) => findChatStoryReferences({ text: query, recent: '', settings });
  const globalHits = await find({ storyRecallScope: 'all' });
  assert.match(globalHits.rows[0]?.text, /寂冥星的主人/u);
  assert.match((await find({ storyRecallScope: 'all' }, '卡西安')).rows[0]?.text, /灯塔的看守人/u);
  const scoped = await find({ storyRecallScope: 'selected', storyRecallIds: [id] });
  assert.equal(scoped.details.outsideCardCount, 1);
  assert.ok(!scoped.rows.some(row => row.storyId === 'valix-test'));

  const extrasOf = db.extrasOf;
  t.mock.method(db, 'extrasOf', storyId => storyId === 'valix-test'
    ? Promise.reject(new Error('测试番外读取失败')) : extrasOf(storyId));
  // Force a fresh lookup of the existing, directly stored character card.
  await db.put('stories', await db.get('stories', 'valix-test'));
  const partial = await find({ storyRecallScope: 'all' });
  assert.equal(partial.details.partial, 1);
  assert.ok(partial.rows[0]?.pinned);
  assert.match(partial.rows[0].text, /寂冥星的主人/u);

  const settings = await deepTalkSettings();
  await db.kvSet('deeptalk.v1.thread', []);
  t.after(() => saveDeepTalkSettings(settings));
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json({
    choices: [{ message: { content: '测试回复' }, finish_reason: 'stop' }],
  }));
  await saveDeepTalkSettings({ autoStoryRecall: true, autoTopics: false, memoryConnectionId: '',
    storyRecallScope: 'selected', storyRecallIds: [id] });
  const excluded = await deepTalkRequestPreview(text);
  assert.equal(excluded.storyLookupStatus, 'outside_scope');
  assert.equal(excluded.storyLookupDetails.searched, 1);
  assert.equal(request.mock.callCount(), 0);
  const missed = selectedReply(await generateDeepTalk({ text }));
  assert.equal(missed.storyLookupStatus, 'outside_scope');
  assert.doesNotMatch(JSON.parse(request.mock.calls[0].arguments[1].body).messages.at(-1).content, /寂冥星的主人/u);

  await saveDeepTalkSettings({ storyRecallScope: 'all' });
  const candidates = await deepTalkRequestPreview(text);
  assert.equal(candidates.storyLookupStatus, 'candidates');
  assert.ok(candidates.storyPreview.some(row => row.pinned && row.title.includes('角色卡 · 瓦里克斯')));
  assert.equal(request.mock.callCount(), 1);
  const reply = selectedReply(await generateDeepTalk({ text }));
  assert.equal(reply.storyLookupStatus, 'sent');
  assert.equal(reply.storyLookupDetails.partial, 1);
  assert.equal(reply.appVersion, candidates.appVersion);
  assert.match(JSON.parse(request.mock.calls[1].arguments[1].body).messages.at(-1).content, /角色卡 · 瓦里克斯.*寂冥星的主人/u);
});

test('全局短词查正文和番外，跨故事保留出处，并尊重手选故事范围', async () => {
  await db.putMany('stories', [
    { id: 'keyword-prose', title: '小镇的影子', headId: 'keyword-chapter' },
    { id: 'keyword-extra', title: '小教堂', headId: null },
    { id: 'keyword-title', title: '邪神的小新娘', world: '小镇的仪式在雪夜进行。' },
  ]);
  await db.put('nodes', { id: 'keyword-chapter', storyId: 'keyword-prose', role: 'assistant', status: 'done',
    text: '# 黑色壁炉\n\n雪停之后，那位邪神等在壁炉旁。' });
  await db.put('extras', { id: 'keyword-extra-record', storyId: 'keyword-extra', versions: [
    { text: '# 黑色烛台\n\n祭司目睹邪神穿过了钟楼。' },
  ] });
  for (const text of ['邪神', '跑团里有一个“邪神”，你能找到吗？', '帮我找一下跑团里的邪神']) {
    const { rows } = await findChatStoryReferences({ text, recent: '刚刚还在聊古堡测试', settings: { storyRecallScope: 'all' } });
    assert.ok(rows.some(row => /邪神等在壁炉旁/u.test(row.text)), text);
    assert.ok(rows.some(row => /邪神穿过了钟楼/u.test(row.text)), text);
    assert.ok(rows.some(row => row.storyId === 'keyword-title' && row.kind === 'overview'), text);
  }
  const { rows } = await findChatStoryReferences({ text: '邪神', recent: '',
    settings: { storyRecallScope: 'selected', storyRecallIds: ['keyword-extra'] } });
  assert.ok(rows.length > 0);
  assert.ok(rows.every(row => row.storyId === 'keyword-extra'));
});

test('明确查询无原词时用小助手扩词，最后只带本地命中的出处', async t => {
  await saveDeepTalkSettings({ autoStoryRecall: true, storyRecallScope: 'selected',
    storyRecallIds: ['valix-test'], autoTopics: false });
  await db.kvSet('deeptalk.v1.thread', []);
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    let content = '测试回复';
    if (body.model === 'example-archivist') {
      content = body.messages[0].content.startsWith('为用户在跑团存档中查找的关键词')
        ? '["不存在的词", "外神"]' : body.messages.at(-1).content.match(/^(\d+) 跑团／.*瓦里克斯/mu)?.[1] || '0';
    }
    return Response.json({ choices: [{ message: { content }, finish_reason: 'stop' }] });
  });
  const reply = selectedReply(await generateDeepTalk({ text: '帮我查一下跑团里的邪神' }));
  assert.equal(calls.length, 3);
  assert.equal(calls[0].messages.at(-1).content, '"邪神"');
  assert.match(calls[1].messages.at(-1).content, /外神之一/u);
  assert.match(calls[2].messages.at(-1).content, /角色卡 · 瓦里克斯.*外神之一/u);
  assert.doesNotMatch(calls[2].messages.at(-1).content, /不存在的词|邪神的小新娘/u);
  assert.equal(reply.storyLookupStatus, 'sent');
});

test('联想共享 30 秒，到点清空材料，取消时停止整轮', async t => {
  const id = 'budget-case';
  await db.put('stories', { id, title: '遗迹测试', cards: [{ name: '望舒朔', initial: '统领守夜队，守护封印的外神。' }] });
  await db.kvSet('deeptalk.v1.thread', []);
  await saveDeepTalkSettings({ connectionId: 'standard', memoryConnectionId: 'archivist', autoStoryRecall: true,
    autoTopics: false, storyRecallScope: 'selected', storyRecallIds: [id] });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const main = [];
  let open = Promise.withResolvers();
  let assistantCalls = 0;
  const response = content => Response.json({ choices: [{ message: { content }, finish_reason: 'stop' }] });
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.model !== 'example-archivist') { main.push(body); return response('测试回复'); }
    assistantCalls++;
    return new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
      open.resolve({ signal: init.signal, finish: content => resolve(response(content)) });
    });
  });

  const query = '帮我查一下跑团里的邪神';
  const started = generateDeepTalk({ text: query });
  const first = await open.promise;
  t.mock.timers.tick(22_000);
  open = Promise.withResolvers();
  first.finish('["外神", "邪祇"]');
  const second = await open.promise;
  t.mock.timers.tick(7_999);
  assert.equal(second.signal.aborted, false);
  t.mock.timers.tick(1);
  const result = selectedReply(await started);
  assert.equal(second.signal.aborted, true);
  assert.equal(result.storyLookupStatus, 'timeout');
  assert.equal(result.storyRecallMs, 30_000);
  assert.ok(!result.refs.some(ref => ref.story));
  assert.doesNotMatch(main[0].messages.at(-1).content, /统领守夜队/u);

  open = Promise.withResolvers();
  const controller = new AbortController();
  const cancelled = generateDeepTalk({ text: query, signal: controller.signal });
  await open.promise;
  controller.abort('stop');
  assert.equal(await cancelled, null);
  assert.equal(main.length, 1);
  assert.equal(assistantCalls, 3);
});

test('望舒朔原句允许自然选段，解析失败仅带唯一角色卡，多段剧情可同时入选', async t => {
  const id = 'choice-regression';
  const card = { name: '望舒朔', initial: '山城旧档的照看人。' };
  await db.put('stories', { id, title: '纸灯密信', headId: 'choice-2', cards: [card] });
  await db.putMany('nodes', [
    { id: 'choice-1', storyId: id, role: 'assistant', text: '# 古桥边\n\n望舒朔把纸灯密信交给守桥人。' },
    { id: 'choice-2', storyId: id, parentId: 'choice-1', role: 'assistant', text: '# 白石台阶\n\n守桥人把纸灯密信塞进墙缝。' },
  ]);
  await db.kvSet('deeptalk.v1.thread', []);
  await saveDeepTalkSettings({ connectionId: 'standard', memoryConnectionId: 'archivist', autoStoryRecall: true,
    autoTopics: false, storyRecallScope: 'selected', storyRecallIds: [id] });
  const requests = [];
  let mode = 'natural';
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(init.body);
    requests.push(body);
    let content = '测试回复';
    let finish = 'stop';
    if (body.model === 'example-archivist') {
      const directory = body.messages.at(-1).content;
      const number = directory.match(/^(\d+) .*角色卡 · 望舒朔/mu)?.[1];
      if (mode === 'natural') content = `选择 ${number}。`;
      else if (mode === 'invalid') content = '这一段要参考第一章。';
      else if (mode === 'truncated') { content = number; finish = 'length'; }
      else if (mode === 'declined') content = '选择 0。';
      else {
        const first = directory.match(/^(\d+) .*古桥边/mu)?.[1];
        const second = directory.match(/^(\d+) .*白石台阶/mu)?.[1];
        content = `候选编号 ${second}，最终选择 ${first}（前因） 、 ${second}（后果）。第 3 章只用于解释。`;
      }
    }
    return Response.json({ choices: [{ message: { content }, finish_reason: finish }] });
  });
  const text = '测试测试装修，让我们来说说望舒朔';
  for (const [next, status] of [['natural', 'sent'], ['invalid', 'invalid'], ['truncated', 'invalid']]) {
    mode = next;
    const count = requests.length;
    const reply = selectedReply(await generateDeepTalk({ text }));
    assert.equal(requests.length - count, 2, next);
    assert.equal(reply.storyLookupStatus, status, next);
    assert.equal(reply.refs.filter(ref => ref.story).length, status === 'sent' ? 1 : 0);
  }

  mode = 'declined';
  const none = selectedReply(await generateDeepTalk({ text }));
  assert.equal(none.storyLookupStatus, 'sent');
  assert.ok(none.refs.some(ref => /角色卡 · 望舒朔/u.test(ref.title)));

  mode = 'plot';
  const plot = selectedReply(await generateDeepTalk({ text: '纸灯密信的剧情原文，古桥边和白石台阶都有发生什么？' }));
  assert.equal(plot.storyLookupStatus, 'sent');
  assert.equal(plot.refs.filter(ref => ref.story).length, 2);
  const input = requests.at(-1).messages.at(-1).content;
  assert.match(input, /把纸灯密信交给守桥人/u);
  assert.match(input, /把纸灯密信塞进墙缝/u);

  const second = { ...card, id: 'second-card', initial: '这里有另一份同名角色卡。' };
  await db.put('stories', { ...(await db.get('stories', id)), cards: [card, second] });
  mode = 'invalid';
  const ambiguous = selectedReply(await generateDeepTalk({ text }));
  assert.equal(ambiguous.storyLookupStatus, 'invalid');
  assert.ok(!ambiguous.refs.some(ref => ref.story));
});

const thickFields = (distinction, extra = {}) => ({ distinction, aliases: '', setting: '', relations: '', recent: '', ...extra });
const thickCard = (distinction, extra) => JSON.stringify(thickFields(distinction, extra));

test('语义定书后唯一角色卡直送，承接同名角色，切书和回到日常都会更新范围', async t => {
  const first = { id: 'route-first', title: '南岚春日', headId: 'route-first-scene',
    protagonist: { name: '兰瓷', note: '合租房间里的摄影师。' },
    cards: [{ name: '望舒朔', initial: '掌星神使之子，负责巡查南岚。' }] };
  const second = { id: 'route-second', title: '海岛来信',
    protagonist: { name: '兰瓷', note: '替海岛修理旧渡船的人。' } };
  await db.putMany('stories', [first, second]);
  await db.put('nodes', { id: first.headId, storyId: first.id, role: 'assistant', status: 'done',
    text: '# 合租\n\n兰瓷当时坐在窗边，想着应该把合租合同放在哪里。' });
  await refreshStoryIndex(first.id, async () => thickCard('南岚春日 · 民俗AU。望舒朔是掌星神使家的长子，兰瓷摄影师，南岚求职和合租。'));
  await db.kvSet('deeptalk.v1.thread', []);
  await saveDeepTalkSettings({ connectionId: 'standard', memoryConnectionId: 'archivist', autoStoryRecall: true,
    autoTopics: false, storyRecallScope: 'selected', storyRecallIds: [first.id, second.id] });
  const calls = [];
  const stages = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(init.body);
    let content = '测试回复';
    let kind = 'main';
    if (body.model === 'example-archivist') {
      const payload = body.messages.at(-1).content;
      if (body.messages[0].content.startsWith('为跑团检索定位唯一故事')) {
        kind = 'route';
        const request = JSON.parse(body.messages[0].content.split('\n').at(-1));
        assert.equal(request.length, 2);
        const [id, index] = request.find(([, card]) => card.includes('南岚春日'));
        assert.match(index, /掌星神使家的长子/u);
        content = JSON.stringify({ story: id, terms: ['望舒朔'] });
      } else {
        kind = 'select';
        const candidate = payload.match(/^(\d+) .*第1章 · 合租/mu)?.[1] || payload.match(/^(\d+) 跑团／/mu)?.[1];
        content = candidate ? '选择 ' + candidate + '。' : '0';
      }
    }
    calls.push({ kind, body });
    return Response.json({ choices: [{ message: { content }, finish_reason: 'stop' }] });
  });
  async function reply(text) {
    return selectedReply(await generateDeepTalk({ text, onSearching: stage => stages.push(stage) }));
  }
  const linked = await reply('掌星神使家的长子是谁？');
  assert.deepEqual(calls.map(call => call.kind), ['route', 'main']);
  assert.ok(stages.includes('locating'));
  assert.deepEqual(linked.storyRoute, { storyId: first.id, title: first.title, method: 'semantic' });
  assert.match(calls.at(-1).body.messages.at(-1).content, /角色卡 · 望舒朔.*巡查南岚/u);
  assert.doesNotMatch(calls.at(-1).body.messages[0].content, /巡查南岚/u);

  const follow = await reply('确实是他家的兰瓷，但是怎么放那个合同？');
  assert.deepEqual(calls.slice(2).map(call => call.kind), ['select', 'main']);
  assert.equal(follow.storyRoute?.method, 'continuation');
  assert.match(calls.at(-1).body.messages.at(-1).content, /合租合同/u);
  assert.match(calls.at(-1).body.messages.at(-1).content, /主角卡 · 兰瓷.*摄影师/u);
  assert.doesNotMatch(calls.at(-1).body.messages.at(-1).content, /旧渡船/u);

  const switched = await reply('换到另一本的兰瓷');
  assert.equal(switched.storyRoute?.storyId, second.id);
  assert.match(calls.at(-1).body.messages.at(-1).content, /修理旧渡船/u);
  assert.doesNotMatch(calls.at(-1).body.messages.at(-1).content, /合租合同/u);

  const beforeDaily = calls.length;
  const daily = await reply('我今天买了橙子');
  assert.deepEqual(calls.slice(beforeDaily).map(call => call.kind), ['main']);
  assert.equal(daily.storyRoute, undefined);
  assert.ok(!daily.refs.some(ref => ref.story));
  assert.match(calls.at(-1).body.messages.at(-1).content, /我今天买了橙子$/u);
  assert.doesNotMatch(calls.at(-1).body.messages.at(-1).content, /跑团存档引文|南岚春日/u);
});

test('索引增量更新按故事去重，手动补充保留，索引进入加密跑团备份', async () => {
  const story = { id: 'index-increment', title: '银灯记事', cards: [
    { name: '景凌', aliases: '照夜、夜巡', initial: '夜巡的守门人。' },
  ], headId: 'index-chapter-1' };
  const other = { id: 'index-other', title: '北城书页', world: '北城书页发生在海边。' };
  await db.putMany('stories', [story, other]);
  await db.put('nodes', { id: story.headId, storyId: story.id, role: 'assistant', text: '第一章，铃响三声。' });
  const requests = [];
  const generate = async ({ messages }) => {
    requests.push(messages[0].content);
    return thickCard(requests.length === 3 ? '银灯记事 · 景凌、照夜，第二章失踪。' : '银灯记事 · 景凌、照夜，夜巡。'.repeat(18));
  };
  await refreshStoryIndex(story.id, generate);
  await refreshStoryIndex(other.id, generate);
  await saveStoryIndexNotes(story.id, '巡夜人');
  await refreshStoryIndex(story.id, generate);
  assert.equal(requests.length, 2);
  assert.match(requests[0], /景凌／照夜／夜巡/u);
  assert.ok(Array.from((await readStoryIndex(story)).text).length <= 150);

  await db.put('nodes', { id: 'index-chapter-2', storyId: story.id, parentId: story.headId,
    role: 'assistant', status: 'done', text: '第二章，灯笼失踪。' });
  await db.updateStory(story.id, data => ({ ...data, headId: 'index-chapter-2' }));
  await refreshStoryIndex(story.id, generate);
  await refreshStoryIndex(other.id, generate);
  assert.equal(requests.length, 3);
  assert.match(requests[2], /灯笼失踪/u);
  const index = await readStoryIndex(story);
  assert.match(index.text, /第二章失踪.*巡夜人/u);
  const row = (await captureVaultRecords()).find(row => row.key === STORY_INDEX_PREFIX + story.id);
  assert.equal(matchesVaultScope(row, 'story'), true);
  assert.equal(matchesVaultScope(row, 'chat'), false);
  assert.match(new TextDecoder().decode(row.bytes), /巡夜人/u);
});

test('同名主角按原文限定词定书，索引遗漏时仍引用世界设定与章节，原文撞车且模型拒绝定书时跳过', async t => {
  const unique = { id: 'qualifier-world', title: '冬日记录', protagonist: { name: '林舟', note: '一位普通住户。' },
    world: '主角属于阿斯伯格谱系（ASD）。他按固定时间出门。' };
  const chapter = { id: 'qualifier-chapter', title: '新城旧事', protagonist: { name: '林舟', note: '一位普通住户。' },
    headId: 'qualifier-scene' };
  const others = Array.from({ length: 21 }, (_, i) => ({ id: 'qualifier-other-' + i, title: '测试档案' + i,
    protagonist: { name: '林舟', note: '一位普通住户。' }, world: '林舟正在找工作。' }));
  const scope = [unique, chapter, ...others];
  await db.putMany('stories', scope);
  await db.put('nodes', { id: chapter.headId, storyId: chapter.id, role: 'assistant', status: 'done',
    text: '# 落脚\n\n林舟毕业以后留在新城找工作，准备与旧同事合租。' });
  // A complete generated index can omit the only clue. Neither test may depend on a digest containing it.
  for (const story of scope) {
    await db.kvSet(STORY_INDEX_PREFIX + story.id, { schema: 1, state: 'ready', fields: thickFields('林舟。') });
  }
  await saveDeepTalkSettings({ connectionId: 'standard', memoryConnectionId: 'archivist', autoStoryRecall: true,
    autoTopics: false, storyRecallScope: 'selected', storyRecallIds: scope.map(story => story.id) });
  const calls = [];
  const scanned = new Set();
  const byStory = db.byStory;
  t.mock.method(db, 'byStory', id => { scanned.add(id); return byStory(id); });
  let choose = false;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    let content = '测试回复';
    if (body.model === 'example-archivist') {
      assert.match(body.messages[0].content, /为跑团检索定位唯一故事/u);
      const choices = JSON.parse(body.messages[0].content.split('\n').at(-1));
      const { hints } = JSON.parse(body.messages.at(-1).content);
      assert.equal(choices.length, 23);
      assert.equal(hints.filter(hint => hint.hits.some(hit => hit[1].includes('阿斯伯格谱系'))).length, 2);
      const known = choices.find(([, card]) => card.startsWith(unique.title))[0];
      content = choose ? JSON.stringify({ story: String(known) }) : '{"story":0,"alternatives":[1,2]}';
    }
    return Response.json({ choices: [{ message: { content }, finish_reason: 'stop' }] });
  });
  async function reply(text) {
    calls.length = 0;
    await db.kvSet('deeptalk.v1.thread', []);
    return selectedReply(await generateDeepTalk({ text }));
  }
  const exact = await reply('有阿斯伯格的林舟');
  assert.equal(calls.length, 1);
  assert.equal(scanned.size, 23);
  assert.equal(exact.storyLookupDetails.scanned, 23);
  assert.equal(exact.storyRouting.ready, 23);
  assert.equal(exact.storyRouting.semanticStatus, 'not_needed');
  assert.equal(exact.storyRoute?.storyId, unique.id);
  assert.match(exact.refs.find(ref => ref.story)?.title, /世界设定/u);
  assert.match(calls[0].messages.at(-1).content, /阿斯伯格谱系（ASD）/u);
  assert.doesNotMatch(calls[0].messages[0].content, /阿斯伯格谱系/u);

  for (const text of ['正在找工作合租的林舟', '合租的林舟']) {
    const recent = await reply(text);
    assert.equal(calls.length, 1);
    assert.equal(recent.storyRouting.semanticStatus, 'not_needed');
    assert.equal(recent.storyRoute?.storyId, chapter.id);
    assert.match(recent.refs.find(ref => ref.story)?.title, /第1章/u);
    assert.match(calls[0].messages.at(-1).content, /准备与旧同事合租/u);
  }

  await db.updateStory(others[0].id, prior => ({ ...prior, world: unique.world }));
  const tie = await reply('有阿斯伯格的林舟');
  assert.equal(tie.storyLookupStatus, 'no_match');
  assert.equal(tie.storyRoute, undefined);
  assert.ok(!tie.refs.some(ref => ref.story));

  choose = true;
  const decided = await reply('有阿斯伯格的林舟');
  assert.equal(calls.length, 2);
  assert.equal(decided.storyRoute?.method, 'semantic');
  assert.equal(decided.storyRoute?.storyId, unique.id);
  assert.match(calls[1].messages.at(-1).content, /阿斯伯格谱系/u);
});

test('定书只接受明确、单一且在范围内的编号', () => {
  const books = [{ storyId: 'winter' }, { storyId: 'summer' }];
  for (const answer of ['2。', '我选择第 ２ 个故事。', '结果如下：\n```json\n{"story":2}\n```', '故事 ID：summer。'])
    assert.equal(readStoryRoute(answer, books)?.story, books[1], answer);
  for (const answer of ['第 2 章写到这点', '选择 1、2', '9', '选择 1。选择 2。'])
    assert.equal(readStoryRoute(answer, books), null, answer);
  assert.deepEqual(readStoryRoute('0。', books), { story: undefined });
});

test('索引队列逐本处理并报告问题，刷新能恢复失败卡', async t => {
  const id = 'worker-failure';
  await db.put('stories', { id, title: '测试索引', world: '北方雪地' });
  const target = new EventTarget();
  let calls = 0;
  const worker = maintainStoryIndexes({ target, delay: 0,
    getSettings: async () => ({ enabled: true, connection: {}, allowed: new Set([id]) }),
    generate: async () => ++calls === 1 ? { error: '辅助接口请求失败', retryable: false }
      : '说明\n```json\n' + thickCard('测试索引 · 北方雪地') + '\n```',
  });
  t.after(worker.stop);
  const done = () => new Promise(resolve => {
    const listener = () => {
      if (worker.status().phase !== 'done') return;
      target.removeEventListener('moyu:story-index-status', listener);
      resolve();
    };
    target.addEventListener('moyu:story-index-status', listener);
  });
  await done();
  assert.equal(worker.status().ready, 0);
  assert.deepEqual(worker.status().errors, ['辅助接口请求失败']);
  worker.refresh();
  await done();
  assert.equal(worker.status().ready, 1);
});

test('路由目录固定全量，人物组合和近期章节只进入动态线索', async () => {
  const first = { id: 'prefilter-a', title: '海城旧案', cards: [{ name: '岑青' }, { name: '林泉', aliases: '泉叔' }] };
  const second = { id: 'prefilter-z', title: '山城新案', updatedAt: 200, cards: [{ name: '岑青' }], headId: 'prefilter-new' };
  await db.putMany('stories', [second, first]);
  await db.put('nodes', { id: second.headId, storyId: second.id, role: 'assistant', status: 'done',
    text: '开头刚签好合租协议。' + '后面的细节。'.repeat(25) });
  const indexes = await readStoryIndexes({ storyRecallScope: 'selected', storyRecallIds: [first.id, second.id] });
  assert.equal(planStoryRoute('岑青和泉叔', indexes)?.story?.storyId, first.id);
  assert.equal(planStoryRoute('你还记得月白少爷吗', indexes)?.semantic, true);
  const hints = await storyRouteHints('岑青最近在哪里', indexes, []);
  assert.equal(hints[0].story, 2);
  assert.match(hints[0].chapters[0], /^开头刚签好合租协议/u);
  assert.ok(hints[0].chapters[0].length <= 80);
  const a = storyRouteInput('问题一', [], null, indexes, hints);
  const b = storyRouteInput('问题二', [], null, indexes, []);
  assert.equal(a.cachePrefix, b.cachePrefix);
  assert.equal(a.system, a.cachePrefix);
  assert.deepEqual(JSON.parse(a.system.split('\n').at(-1)).map(([i]) => i), [1, 2]);
  assert.notEqual(a.messages[0].content, b.messages[0].content);
});

test('厚卡生成前整批保存薄卡，单卡重试，刷新保留手动栏并可切回薄卡', async t => {
  const stories = [{ id: 'thick-a', title: '海灯', world: '港口镇' }, { id: 'thick-b', title: '冬港', world: '冰原' }];
  await db.putMany('stories', stories);
  const behavior = [];
  for (const story of stories) {
    await db.kvSet(STORY_INDEX_PREFIX + story.id, { schema: 1, state: 'ready',
      text: story.title + '的原始薄卡', manual: '原有补充' });
  }
  const target = new EventTarget();
  const worker = maintainStoryIndexes({ target, delay: 0,
    getSettings: async () => ({ enabled: true, connection: {}, allowed: new Set(stories.map(story => story.id)) }),
    generate: async (_connection, { messages }) => {
      const title = messages[0].content.split('\n')[0];
      behavior.push(title);
      for (const story of stories) {
        const saved = await db.kvGet(STORY_INDEX_PREFIX + story.id, {});
        assert.deepEqual(saved.thinBackup, { text: story.title + '的原始薄卡', manual: '原有补充', state: 'ready' });
      }
      return behavior.length === 1 ? { error: '临时错误' } : thickCard(title + '的新索引', { aliases: '旧称号' });
    },
  });
  t.after(async () => { worker.stop(); await setStoryIndexMode('thick'); });
  await new Promise(resolve => target.addEventListener('moyu:story-index-status', () => {
    if (worker.status().phase === 'done') resolve();
  }));
  assert.deepEqual(behavior, ['海灯', '冬港', '海灯']);
  assert.equal(worker.status().ready, 2);
  assert.deepEqual(worker.status().errors, []);

  const [story] = stories;
  await saveStoryIndexNotes(story.id, '新增补充', { aliases: '手动称号' });
  await refreshStoryIndex(story.id, async () => thickCard('刷新后的区分点', { aliases: '候选称号' }), true);
  let index = await readStoryIndex(story);
  assert.match(index.text, /刷新后的区分点.*手动称号.*新增补充/u);
  assert.equal(index.automaticFields.aliases, '旧称号');
  await setStoryIndexMode('thin');
  index = await readStoryIndex(story);
  assert.match(index.text, /原有补充.*原始薄卡/u);
  assert.doesNotMatch(index.text, /手动称号|刷新后的区分点/u);
  await setStoryIndexMode('thick');
  assert.match((await readStoryIndex(story)).text, /手动称号/u);
});
