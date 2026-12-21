import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { buildContext, formatContract } from '../js/prompt.js';
import { parseReply, replyForContext } from '../js/parse.js';
import { optionInput, expandOptionInput } from '../js/personal.js';
import { APP_VERSION } from '../js/util.js';

test('导入旧规则后仍按个人输入约定解释，保留故事规则，正文要求四选项', () => {
  const oldRule = '玩家输入里，“”内是台词，引号外是动作。';
  const ctx = buildContext({ rules: oldRule, danmu: false }, [{ role: 'user', kind: 'play', text: '（收好信）我跟你走。' }]);
  assert.ok(ctx.system.includes(oldRule));
  assert.ok(ctx.system.includes('括号外是主角说出口的台词，不需要加引号'));
  assert.ok(ctx.system.indexOf('【玩家输入约定】') > ctx.system.indexOf(oldRule));
  assert.ok(ctx.system.includes('D. ……'));
  assert.ok(ctx.messages[0].content.includes('A/B/C/D 四行'));
  assert.ok(!ctx.system.includes('【弹幕】'));
  assert.ok(!formatContract({ options: false }).includes('【选项】'));
});

test('最近的旧回复没有昵称时，本轮仍明确要求每条弹幕带网名', () => {
  const ctx = buildContext({}, [
    { id: 'old', role: 'assistant', text: '# 开门\n\n你推开门。\n\n【弹幕】\n这也敢进去！' },
    { role: 'user', kind: 'continue' },
  ]);
  assert.match(ctx.system, /每条都用“网名｜弹幕内容”/);
  assert.match(ctx.messages.at(-1).content, /每条都写成“网名｜弹幕内容”/);
});

test('混合弹幕逐条显示清楚标记的网名，句内冒号原样保留', () => {
  const node = {
    text: '# 开门\n\n你推开门。\n\n【弹幕】\n- 灯笼放映室｜来了！\n【桥头第一排】：我等到了。\n我只想说: 门后还有人。\n回头看啊！\n\n【选项】\nA. 进门\nB. 等一会儿',
    optionEdits: { A: '直接进门' },
  };
  const expected = [
    { name: '灯笼放映室', text: '来了！' },
    { name: '桥头第一排', text: '我等到了。' },
    { name: '', text: '我只想说: 门后还有人。' },
    { name: '', text: '回头看啊！' },
  ];
  assert.deepEqual(parseReply(node.text).danmu, expected);
  const rebuilt = parseReply(replyForContext(node));
  assert.deepEqual(rebuilt.danmu, expected);
  assert.deepEqual(rebuilt.options, ['直接进门', '等一会儿']);
});

test('旧弹幕的冒号格式兼容，无昵称的旧弹幕保留原样', () => {
  assert.deepEqual(parseReply('【弹幕】\n夜灯：吓一跳。\n山风: 里面还有人。').danmu, [
    { name: '夜灯', text: '吓一跳。' },
    { name: '山风', text: '里面还有人。' },
  ]);
  assert.deepEqual(parseReply('【弹幕】\n吓一跳。\n里面还有人。').danmu, [
    { name: '', text: '吓一跳。' },
    { name: '', text: '里面还有人。' },
  ]);
});

test('选择行动不误作台词，已有括号保持原样', () => {
  assert.equal(optionInput('收好信'), '（收好信）');
  assert.equal(optionInput('（收好信）'), '（收好信）');
  assert.equal(optionInput('(收好信)'), '(收好信)');
});

test('选项字母在发送时展开全文，保留补充、改选、多选和自由输入', () => {
  const options = ['查看地图', '（留在原地）', '询问路人', '收好信'];
  assert.equal(expandOptionInput('A', options), '（查看地图）');
  assert.equal(expandOptionInput('A（把信收好）我跟你去。', options), '（查看地图）\n（把信收好）我跟你去。');
  assert.equal(expandOptionInput('B', options), '（留在原地）');
  assert.equal(expandOptionInput('AB（先看看）', options), '（查看地图）\n（留在原地）\n（先看看）');
  assert.equal(expandOptionInput('AA', options), '（查看地图）');
  assert.equal(expandOptionInput('d\n我跟你去。', options), '（收好信）\n我跟你去。');
  assert.equal(expandOptionInput('（只说自己的行动）', options), '（只说自己的行动）');
  assert.equal(expandOptionInput('Actually, wait.', options), 'Actually, wait.');
  assert.equal(expandOptionInput('D', options.slice(0, 3)), 'D');
  assert.equal(expandOptionInput('A', []), 'A');
  assert.equal(expandOptionInput('', options), '');
});

test('个人版升级只清理自己的旧缓存，离线查找不读取其他应用缓存', async () => {
  const handlers = {}, deleted = [], opened = [];
  const source = await readFile(new URL('../sw.js', import.meta.url), 'utf8');
  vm.runInNewContext(source, {
    self: { addEventListener: (type, fn) => handlers[type] = fn, clients: { claim: async () => {} },
      location: { origin: 'https://yl2c.github.io', href: 'https://yl2c.github.io/moyu/sw.js' } },
    caches: {
      keys: async () => ['moyu-v0.6.14', 'yl2c-cache', 'moyu-yl2c-personal-old', 'moyu-yl2c-personal-0.6.14-personal.3', 'moyu-yl2c-personal-' + APP_VERSION],
      delete: async key => deleted.push(key),
      open: async key => { opened.push(key); return { match: async req => req === './index.html' ? 'personal-index' : undefined }; },
    },
    URL, Response, fetch: async () => { throw new Error('offline'); }, setTimeout: () => {},
  });
  let finished;
  handlers.activate({ waitUntil: p => finished = p }); await finished;
  assert.deepEqual(deleted, ['moyu-yl2c-personal-old', 'moyu-yl2c-personal-0.6.14-personal.3']);
  handlers.fetch({ request: { method: 'GET', mode: 'navigate', url: 'https://yl2c.github.io/moyu/' }, respondWith: p => finished = p });
  assert.equal(await finished, 'personal-index');
  assert.deepEqual(opened, ['moyu-yl2c-personal-' + APP_VERSION]);
});

async function installWorker(missing) {
  const handlers = {}, core = [], optional = [], warnings = [];
  let activate = false;
  const source = await readFile(new URL('../sw.js', import.meta.url), 'utf8');
  vm.runInNewContext(source, {
    self: {
      addEventListener: (type, fn) => handlers[type] = fn,
      location: { origin: 'https://yl2c.github.io', href: 'https://yl2c.github.io/moyu/sw.js' },
      skipWaiting: async () => { activate = true; },
    },
    caches: { open: async () => ({
      addAll: async requests => {
        assert.equal(activate, false);
        core.push(...requests);
        if (core.some(request => new URL(request.url).pathname.endsWith(missing))) throw new Error('HTTP 404');
      },
      add: async request => {
        assert.equal(activate, false);
        optional.push(request);
        if (new URL(request.url).pathname.endsWith(missing)) throw new Error('HTTP 404');
      },
    }) },
    URL, Request, AbortController, console: { warn: (...args) => warnings.push(args) }, setTimeout, clearTimeout,
  });
  let finished;
  handlers.install({ waitUntil: p => finished = p });
  return { finished, core, optional, warnings, passed: () => activate };
}

test('可选 Phone 资源 404 只警告，核心与可选请求都绕过旧 HTTP 缓存', async () => {
  const worker = await installWorker('/css/phone.css');
  await worker.finished;
  assert.ok(worker.passed());
  assert.ok(worker.core.some(r => r.url.endsWith('/css/app.css')));
  assert.ok(worker.optional.some(r => r.url.endsWith('/server/vertex-policy.mjs')));
  assert.deepEqual(Array.from(worker.warnings[0][1]), ['./css/phone.css']);
  assert.ok([...worker.core, ...worker.optional].every(r => r.cache === 'reload'));
});

test('核心资源 404 拒绝安装，未请求启用新 worker', async () => {
  const worker = await installWorker('/css/app.css');
  await assert.rejects(worker.finished, /404/);
  assert.equal(worker.passed(), false);
  assert.equal(worker.optional.length, 0);
});

test('在线取文件必须重新核验服务器，离线可回退，第三方 API 不拦截', async () => {
  const handlers = {}, fetched = [], saved = [];
  const source = await readFile(new URL('../sw.js', import.meta.url), 'utf8');
  vm.runInNewContext(source, {
    self: { addEventListener: (type, fn) => handlers[type] = fn,
      location: { origin: 'https://yl2c.github.io', href: 'https://yl2c.github.io/moyu/sw.js' } },
    caches: { open: async () => ({ put: async (req, res) => saved.push(await res.text()) }) },
    fetch: async (req, init) => { fetched.push({ url: req.url, cache: init.cache }); return new Response('新版右侧按钮'); },
    URL, setTimeout: () => {},
  });
  let finished;
  handlers.fetch({ request: { method: 'GET', url: 'https://yl2c.github.io/moyu/js/views/play.js' }, respondWith: p => finished = p });
  assert.equal(await (await finished).text(), '新版右侧按钮');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fetched[0].cache, 'no-cache');
  assert.deepEqual(saved, ['新版右侧按钮']);
  handlers.fetch({ request: { method: 'GET', url: 'https://api.example/v1/models' }, respondWith: () => assert.fail('不能拦截第三方 API') });
  assert.equal(fetched.length, 1);
});

test('长句误填网名时逐条保留两侧评论，原话中的人物冒号不充当观众名', async () => {
  const { danmuDisplayText } = await import('../js/parse.js');
  const raw = ['【弹幕】', '哈哈哈哈精准背刺！！他差点当场出局！！｜小林内心：还好赶上了。',
    '再放大一点就能看清楚是谁了快别把照片发到群聊里去！！｜来不及了',
    '隔壁选手又跑来送分了｜接得漂亮', '短网名｜小林：没想到吧！', '【桥头风】│今天见', '[星星]:还有一场',
    '海风︱这次赶得上吗？', '没有署名的一句话。', '【选项】', 'A. 回家', 'B. 出门'].join('\n');
  const {danmu,options} = parseReply(raw);
  assert.deepEqual(danmu.map(x=>x.name), ['', '', '', '短网名','桥头风','星星','海风','']);
  assert.deepEqual(danmu.slice(0,3).map(danmuDisplayText),raw.split('\n').slice(1,4).map(line=>line.replace('｜',' ')));
  assert.equal(danmu[3].text,'小林：没想到吧！');
  assert.deepEqual(options,['回家','出门']);
  assert.equal(replyForContext({text:raw}),raw);
  const context = buildContext({}, [{role:'assistant', text:raw}, {role:'user',text:'出门'}]);
  assert.doesNotMatch(context.system + context.cachePrefix, /2到8字短网名|观众 01/);
  assert.match(context.messages.at(-1).content,/2到8字短网名/);
  assert.doesNotMatch(buildContext({danmu:false},[{role:'user',text:'出门'}]).messages.at(-1).content,/短网名/);
});

test('仅在启用手账的正文和番外请求末尾要求逐字摘录，不改历史、规则或缓存前缀', async () => {
  const { buildExtraContext } = await import('../js/fanwai.js');
  const old = '<cat>\n[Bars|#好感度|数值|文案]\n[Book|{{书名}}|{{书籍摘要}}|{{读书感想}}]\n</cat>\n无法确认时写明“意译”并概括书意。';
  const modules = [{id:'j',name:'手账',mode:'always',text:old}];
  const story = {modules:{j:true},danmu:false,options:false};
  const path = [{id:'u',role:'user',text:'去食堂'}, {id:'a',role:'assistant',text:'<cat>[Book|书|意译：旧内容|短评]</cat>'}, {role:'user',text:'继续'}];
  const check = ctx => {
    assert.match(ctx.messages.at(-1).content,/逐字摘录.*禁止简介.*原文待核实/);
    assert.ok(ctx.system.includes(old));
    assert.doesNotMatch(ctx.system + (ctx.cachePrefix || ''),/逐字摘录/);
  };
  const ctx = buildContext(story,path,{modules});
  check(ctx);
  assert.equal(ctx.messages[0].content,'去食堂');
  assert.equal(ctx.messages[1].content,path[1].text);
  assert.equal(path[2].text,'继续');
  assert.equal(modules[0].text,old);
  check(buildExtraContext(story,{chapters:[],anchorNo:0,modules}));
  assert.equal(buildContext({...story,modules:{}},path,{modules}).messages.at(-1).content,'继续');
  assert.doesNotMatch(buildContext(story,[{role:'user',kind:'ooc',text:'讨论'}],{modules}).messages[0].content,/逐字摘录/);
});
