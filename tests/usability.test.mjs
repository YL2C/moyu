import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { deflateSync } from 'node:zlib';
import { JSDOM } from 'jsdom';
import { indexedDB, IDBKeyRange } from 'fake-indexeddb';

const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', { url: 'https://qa.example/moyu/' });
for (const key of ['window','document','Node','Event','CustomEvent','localStorage','location','FileReader']) globalThis[key] = dom.window[key];
globalThis.indexedDB = indexedDB; globalThis.IDBKeyRange = IDBKeyRange;
globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
globalThis.CSS = { escape: value => String(value).replace(/[^\w-]/g, (c) => '\\' + c) };
globalThis.requestAnimationFrame = fn => setTimeout(fn, 0); globalThis.cancelAnimationFrame = clearTimeout;
globalThis.confirm = () => true;
dom.window.HTMLElement.prototype.scrollIntoView = function() {};
const style = document.createElement('style'); style.textContent = await readFile(new URL('../css/app.css', import.meta.url), 'utf8'); document.head.append(style);
const { db, exportAll } = await import('../js/db.js');
const { choiceInput, toggleChoice, expandOptionInput } = await import('../js/personal.js');
const { readAttachment, attachmentBytes, selectedImport } = await import('../js/attachments.js');
const { chatMessages, newDiscussion, saveDiscussion, getDiscussion, exportDiscussions } = await import('../js/discuss.js');
const { markdownPack, importMarkdownPack, groupModules, deleteModules, undoModuleDelete } = await import('../js/rules.js');
const { getModules, saveModules, loadPrefs } = await import('../js/state.js');
const { protagonistState, reviewProtagonistChanges, pendingProtagonistChanges, applyProtagonistChanges } = await import('../js/protagonist.js');
const { buildContext } = await import('../js/prompt.js');
const { inlineText } = await import('../js/inline.js');
const play = await import('../js/views/play.js');
const extras = await import('../js/views/extras.js');
const settings = await import('../js/views/settings.js');
const discussion = await import('../js/views/discuss.js');
const chars = await import('../js/views/chars.js');
const memory = await import('../js/views/memory.js');
const { runArchivist } = await import('../js/memory.js');
const { resolveMemoryConnection } = await import('../js/state.js');
const storyView = await import('../js/views/story.js');
const libraryView = await import('../js/views/library.js');
let requests = [], responses = [], root;
const options = '\n\n【选项】\nA. 查看地图\nB. 收好信件\nC. 询问路人\nD. 留在原地';
const wait = async fn => { for (let i=0;i<300;i++) { if(await fn()) return; await new Promise(r=>setTimeout(r,10)); } throw new Error('等待状态超时'); };
const button = (text, container = document) => [...container.querySelectorAll('button')].find(b=>b.textContent===text);
const changeValue = (element, value) => {
  element.value = value;
  element.dispatchEvent(new Event('change'));
};
async function seedStory() {
  const story = { id:'story-qa',title:'测试故事',world:'主角是已经成年的青年。',rules:'保持设定',cards:[],headId:'a1',options:true,danmu:false,modules:{},localModules:[],packs:[],memEvery:0,protagonist:{name:'林舟',gender:'男',note:'初始是大学生。'} };
  const nodes = [{id:'u1',storyId:story.id,parentId:null,role:'user',kind:'start',text:'开始',createdAt:1},
    {id:'a1',storyId:story.id,parentId:'u1',role:'assistant',kind:'play',status:'done',text:'# 毕业之后\n\n林舟已经毕业，入职设计公司。'+options,createdAt:2}];
  await db.put('stories',story); await db.putMany('nodes',nodes); return {story,nodes};
}
beforeEach(async () => {
  for(const store of ['stories','nodes','extras','connections']) for(const item of await db.all(store)) await db.del(store,item.id);
  for(const key of ['modules','packs','disc.index','relay','defaultConn','memoryConn','globalMemo','modules.undo','fwTemplates','fwBase','fwPlaybooksV1','extraConnectionId','usageLog','requestLog','spend']) await db.kvSet(key,null);
  Object.defineProperty(document,'visibilityState',{configurable:true,value:'visible'});
  localStorage.clear(); document.body.innerHTML='<div id="fixture"></div><div id="toast"></div>'; root=document.querySelector('#fixture');
  requests=[]; responses=[];
  await db.put('connections',{id:'qa-conn',format:'openai',name:'测试连接',baseUrl:'https://model.qa.example/v1',apiKey:'virtual-key',model:'test',stream:false,maxTokens:2048});
  await db.kvSet('relay',{on:false});
  globalThis.fetch=async(url,init)=>{ requests.push({url,body:JSON.parse(init.body)}); let answer=responses.shift()??('# 新进展\n\n你收好了信。'+options);if(JSON.parse(init.body).messages[0]?.content.includes('【正文边界协议】'))answer='[MOYU_FINAL]\n'+answer+'\n[/MOYU_FINAL]';
    return new Response(JSON.stringify({choices:[{message:{content:answer},finish_reason:'stop'}],usage:{prompt_tokens:20,completion_tokens:20}}),{headers:{'Content-Type':'application/json'}}); };
});

test('故事设定可新增按需条目，正文只在名称、关键词或最近回复命中时发送', async () => {
  const { story } = await seedStory();
  await db.put('stories', { ...story, world: '赫林顿的名字可以出现在固定设定中。' });
  const dispose = await storyView.render(root, { id: story.id });
  try {
    await wait(() => button('添加按需设定', root));
    button('添加按需设定', root).click();
    const dialog = document.querySelector('[role="dialog"]');
    dialog.querySelector('[aria-label="条目名称"]').value = '赫林顿';
    dialog.querySelector('[aria-label="补充关键词"]').value = 'Herrington Academy、赫院';
    dialog.querySelector('[aria-label="设定正文"]').value = '校方把联谊选址定在北侧礼堂。';
    button('保存条目', dialog).click();
    await wait(() => !dialog.isConnected);

    const saved = await db.get('stories', story.id);
    assert.equal(saved.worldEntries.length, 1);
    const user = (text, director) => ({ role: 'user', kind: 'play', text, director });
    const reply = text => ({ role: 'assistant', kind: 'play', text });
    const payload = path => buildContext(saved, path);
    const quiet = payload([user('继续。')]);
    assert.match(quiet.system, /赫林顿的名字可以出现在固定设定中/);
    assert.doesNotMatch(quiet.system, /北侧礼堂/);
    for (const path of [[user('去赫林顿。')], [user('去 herrington academy。')],
      [user('继续。', '请安排赫院。')], [reply('赫林顿来了。'), reply('请入场。'), user('继续。')]]) {
      const context = payload(path);
      assert.match(context.system, /北侧礼堂/);
      assert.doesNotMatch(context.cachePrefix, /北侧礼堂/);
      assert.ok(context.info.parts.some(part => part.label === '按需设定 · 赫林顿'));
    }
    assert.doesNotMatch(payload([reply('提到赫林顿。'), reply('先入席。'), reply('上菜。'), user('继续。')]).system, /北侧礼堂/);

    root.querySelector('[aria-label="编辑 赫林顿"]').click();
    const edit = document.querySelector('[role="dialog"]');
    edit.querySelector('input[type="checkbox"]').checked = false;
    button('保存条目', edit).click();
    await wait(() => !edit.isConnected);
    assert.doesNotMatch(buildContext(await db.get('stories', story.id), [user('去赫林顿。')]).system, /北侧礼堂/);
  } finally { dispose(); }
});

test('游玩页在弹幕昵称后显示半角冒号，无昵称的弹幕保留原样', async () => {
  const { story, nodes } = await seedStory();
  story.danmu = true;
  nodes[1].text = '# 启航\n\n你走过码头。\n\n【弹幕】\n潮声听众｜船开了。\n我只想说：还有人没上船。' + options;
  await db.put('stories', story);
  await db.put('nodes', nodes[1]);
  const dispose = await play.render(root, { id: story.id });
  try {
    const comments = [...root.querySelectorAll('.danmu .dm')];
    assert.deepEqual(comments.map(comment => comment.textContent), ['潮声听众:船开了。', '我只想说：还有人没上船。']);
    assert.equal(comments[0].querySelector('b').textContent, '潮声听众:');
    assert.equal(comments[1].querySelector('b'), null);
  } finally { dispose(); }
});

test('主题下拉保留旧字号，各自保存字体与排版，滑动即时预览', async () => {
  await db.kvSet('prefs', { fontSize: 19, font: 'sans', indent: false });
  await loadPrefs();
  await settings.render(root, { section: '阅读' });
  const page = document.documentElement;
  assert.equal(page.dataset.theme, 'default');
  const themes = root.querySelector('[aria-label="阅读主题"]');
  assert.deepEqual([...themes.options].map(option => option.textContent), ['默认', '纸书', '专利文档']);
  const slider = label => root.querySelector(`input[type=range][aria-label="${label}"]`);
  const preview = () => root.querySelector('.reading-preview');
  assert.equal(slider('字号').valueAsNumber, 19);
  changeValue(themes, 'paper');
  assert.equal(page.dataset.theme, 'paper');
  assert.equal(page.style.getPropertyValue('--read-size'), '16px');
  const picker = () => root.querySelector('select[aria-label="正文字体"]');
  assert.equal(picker().value, 'kinghwa');
  assert.equal(page.dataset.font, 'kinghwa');
  assert.deepEqual([...picker().options].map(option => option.textContent), ['宋体', '黑体', '京华老宋体']);
  root.querySelector('.reading-design').open = true;
  changeValue(picker(), 'serif');
  assert.equal(page.dataset.font, 'serif');
  const size = slider('字号');
  size.value = '18';
  size.dispatchEvent(new Event('input'));
  assert.equal(preview().style.getPropertyValue('--read-size'), '18px');
  assert.equal(page.style.getPropertyValue('--read-size'), '16px');
  size.dispatchEvent(new Event('change'));
  root.querySelector('[aria-label="增大字距"]').click();
  assert.equal(slider('字距').valueAsNumber, 0.1);
  changeValue(slider('行距'), '2.2');
  changeValue(slider('段距'), '0.6');
  assert.equal(preview().style.getPropertyValue('--read-letter-spacing'), '0.1px');
  assert.equal(preview().style.getPropertyValue('--read-line-height'), '2.2');
  assert.equal(preview().style.getPropertyValue('--read-paragraph-spacing'), '0.6em');
  await wait(async () => {
    const saved = await db.kvGet('prefs');
    return saved?.paperFontSize === 18 && saved?.paperFont === 'serif' && saved.readingSpacing?.paper?.paragraph === 0.6;
  });
  await loadPrefs();
  assert.equal(page.dataset.theme, 'paper');
  assert.equal(page.style.getPropertyValue('--read-size'), '18px');
  assert.equal(page.dataset.font, 'serif');
  assert.equal(page.style.getPropertyValue('--read-letter-spacing'), '0.1px');
  assert.equal(page.style.getPropertyValue('--read-line-height'), '2.2');
  assert.equal(page.style.getPropertyValue('--read-paragraph-spacing'), '0.6em');

  changeValue(themes, 'patent');
  assert.equal(page.dataset.theme, 'patent');
  assert.equal(page.dataset.font, 'serif');
  assert.equal(slider('字号').valueAsNumber, 16);
  assert.equal(slider('行距').valueAsNumber, 1.8);
  changeValue(slider('段距'), '0.7');
  changeValue(picker(), 'sans');
  await wait(async () => (await db.kvGet('prefs'))?.readingSpacing?.patent?.paragraph === 0.7);
  await loadPrefs();
  assert.equal(page.dataset.theme, 'patent');
  assert.equal(picker().value, 'sans');
  assert.equal(page.style.getPropertyValue('--read-paragraph-spacing'), '0.7em');
  changeValue(themes, 'paper');
  assert.equal(page.dataset.font, 'serif');
  assert.equal(page.style.getPropertyValue('--read-paragraph-spacing'), '0.6em');

  changeValue(themes, 'default');
  assert.equal(page.dataset.theme, 'default');
  assert.equal(page.style.getPropertyValue('--read-size'), '19px');
  assert.equal(page.dataset.font, 'sans');
  assert.equal(page.dataset.indent, 'off');
  assert.equal(picker().value, 'sans');
  assert.equal(page.style.getPropertyValue('--read-line-height'), '');
  assert.equal(slider('行距').valueAsNumber, 1.9);
  changeValue(slider('行距'), '1.5');
  changeValue(themes, 'paper');
  assert.equal(picker().value, 'serif');
  assert.equal(slider('行距').valueAsNumber, 2.2);
  changeValue(themes, 'default');
  assert.equal(slider('行距').valueAsNumber, 1.5);

  await wait(async () => (await db.kvGet('prefs'))?.theme === 'default');
  await db.kvSet('prefs', null);
  await loadPrefs();
});

test('阅读设置独立保存旁白和台词颜色，能够恢复配色并导入及删除本机字体', async () => {
  const loaded = new Set();
  const themeColor = document.createElement('meta');
  themeColor.name = 'theme-color';
  themeColor.dataset.defaultColor = '#f6f3ee';
  themeColor.dataset.paperColor = '#eeeae2';
  document.head.append(themeColor);
  Object.defineProperty(document, 'fonts', { value: loaded, configurable: true });
  globalThis.FontFace = class {
    constructor(family, data) { this.family = family; this.data = data; }
    async load() { assert.ok(this.data.byteLength); return this; }
  };
  try {
    await loadPrefs();
    await settings.render(root, {});
    const page = document.documentElement;
    const themes = root.querySelector('[aria-label="阅读主题"]');
    const design = () => root.querySelector('details.reading-design');
    const preview = () => root.querySelector('.reading-preview');
    changeValue(themes, 'paper');
    assert.equal(themeColor.content, '#eeeae2');
    assert.equal(design().open, false);
    assert.equal(design().firstElementChild.textContent, '字体设计');
    assert.equal(design().children[1], preview());
    assert.ok(design().contains(root.querySelector('.reading-colors')));
    design().open = true;
    const color = root.querySelector('[aria-label="台词颜色"]');
    color.value = '#334456';
    color.dispatchEvent(new Event('input'));
    assert.equal(preview().style.getPropertyValue('--custom-dialogue'), '#334456');
    assert.equal(page.style.getPropertyValue('--custom-dialogue'), '');
    changeValue(root.querySelector('[aria-label="旁白色值"]'), '#121212');
    color.dispatchEvent(new Event('change'));
    assert.equal(page.style.getPropertyValue('--custom-narration'), '#121212');
    assert.equal(page.style.getPropertyValue('--custom-dialogue'), '#334456');
    changeValue(themes, 'default');
    assert.equal(themeColor.content, '#f6f3ee');
    assert.equal(page.style.getPropertyValue('--custom-narration'), '');
    changeValue(themes, 'paper');
    assert.equal(page.style.getPropertyValue('--custom-dialogue'), '#334456');
    button('恢复主题配色', root).click();
    assert.equal(page.style.getPropertyValue('--custom-dialogue'), '');
    assert.equal(design().open, true);

    const picker = () => root.querySelector('select[aria-label="正文字体"]');
    const input = root.querySelector('input[type=file][aria-label="导入字体"]');
    assert.equal(input.parentElement.tagName, 'LABEL');
    assert.equal(input.hasAttribute('accept'), false);
    const chooseFile = file => {
      Object.defineProperty(input, 'files', { value: [file], configurable: true });
      input.dispatchEvent(new Event('change'));
    };
    input.dispatchEvent(new Event('cancel'));
    assert.equal(input.disabled, false);
    chooseFile(new File(['not a font'], '说明.txt'));
    await wait(() => document.querySelector('#toast').textContent.includes('请选择 TTF'));
    assert.equal(input.disabled, false);
    assert.equal(picker().value, 'kinghwa');
    const file = new File([new Uint8Array([1])], '我的字体.ttf');
    chooseFile(file);
    await wait(() => picker().selectedOptions[0]?.textContent === '我的字体');
    const fontId = picker().value;
    assert.equal(page.style.getPropertyValue('--local-read-font'), fontId);
    assert.equal((await db.kvGet(fontId)).size, 1);
    changeValue(themes, 'default');
    assert.equal(page.style.getPropertyValue('--local-read-font'), '');
    await wait(async () => (await db.kvGet('prefs'))?.theme === 'default');
    changeValue(themes, 'paper');
    await wait(() => page.style.getPropertyValue('--local-read-font') === fontId);
    button('删除此字体', root).click();
    await wait(() => picker().value === 'kinghwa');
    assert.equal(await db.kvGet(fontId, null), null);
    assert.equal(loaded.size, 0);
  } finally {
    await db.kvSet('prefs', null);
    await db.kvSet('readingFonts', []);
    await loadPrefs();
    delete globalThis.FontFace;
    delete document.fonts;
    themeColor.remove();
  }
});

test('故事列表可复制现有设定重新开局，剧情和分支与原故事隔离', async () => {
  const {story}=await seedStory();
  Object.assign(story,{
    opening:'从旧火车站的清晨开场。', connectionId:'qa-conn', memConnId:'qa-conn', danmu:false, options:false,
    chapters:1,lastTitle:'毕业之后',oocHandoff:{anchorId:'a1',text:'原故事讨论结论'},
    modules:{'local-1':true,'global-1':false},manualOn:{'local-1':true},stylePreset:'pack-1',styleSelections:{'pack-1':['local-1']},
    localModules:[{id:'local-1',name:'火车站',text:'保留老站钟。',mode:'manual',pack:'pack-1'}],
    packs:[{id:'pack-1',cardIds:['npc-1']}],moduleDeleteUndo:{mods:[{id:'removed'}]},
    cards:[{id:'npc-1',name:'林夏',initial:'列车员',now:'开局在值班'},{id:'npc-2',name:'陆遥',initial:'修钟人',auto:{from:1,to:1},now:'旧剧情状态',arc:'第1章登场',relation:'旧剧情关系'}],
  });
  story.protagonist.stateEntries=[{sourceNodeId:'a1',field:'status',value:'旧剧情主角状态'}];
  story.protagonist.updateUndo={entries:[],sourceNodeId:'a1'};
  await db.put('stories',story);
  await db.put('extras',{id:'old-extra',storyId:story.id,versions:[]});
  const disc=newDiscussion(story.id,'原故事讨论'); await saveDiscussion(disc);
  await libraryView.render(root);
  const openCopy=async()=>{
    root.querySelector('.story-card [aria-label="更多"]').click();
    button('复制故事并重新开局').click();
    await wait(()=>!!button('复制并重开'));
    return document.querySelector('[role=dialog]');
  };
  let dialog=await openCopy();
  assert.equal(dialog.querySelector('input').value,'测试故事（重开）');
  button('取消',dialog).click();
  assert.equal((await db.all('stories')).length,1);
  dialog=await openCopy();
  dialog.querySelector('input').value='新的第一章';
  button('复制并重开',dialog).click();
  await wait(()=>location.hash.startsWith('#/play/'));
  const id=decodeURIComponent(location.hash.slice('#/play/'.length));
  const copy=await db.get('stories',id);
  assert.notEqual(id,story.id);
  assert.equal(copy.title,'新的第一章');
  for(const key of ['world','opening','rules','connectionId','memConnId','memEvery','modules','manualOn','stylePreset','styleSelections','localModules','packs','options','danmu']) {
    assert.deepEqual(copy[key],story[key],key);
  }
  assert.equal(copy.headId,null);
  assert.equal(copy.chapters,0);
  for (const key of ['lastTitle','oocHandoff','moduleDeleteUndo']) assert.equal(copy[key],undefined,key);
  assert.deepEqual(copy.protagonist,{name:'林舟',gender:'男',note:'初始是大学生。'});
  assert.deepEqual(copy.cards,[story.cards[0],{id:'npc-2',name:'陆遥',initial:'修钟人'}]);
  assert.deepEqual(await db.byStory(id),[]);
  assert.deepEqual(await db.extrasOf(id),[]);
  assert.ok((await exportDiscussions()).every(d=>d.storyId!==id));
  assert.equal(requests.length,0);
  root.replaceChildren();
  const dispose=await play.render(root,{id});
  try {
    assert.equal(root.querySelector('.input-shell textarea').value,story.opening);
    button('开始').click();
    await wait(async()=>requests.length===1&&!dispose.busy()&&(await db.get('stories',id)).chapters===1);
    const sent=JSON.stringify(requests[0].body);
    assert.ok(sent.includes(story.opening));
    for(const prior of ['毕业之后','旧剧情主角状态','旧剧情状态','原故事讨论结论']) assert.ok(!sent.includes(prior),prior);
    assert.deepEqual(await db.get('stories',story.id),story);
    assert.equal((await db.byStory(story.id)).length,2);
    assert.equal((await db.extrasOf(story.id)).length,1);
  } finally {dispose();}
});

test('多选以点选顺序显示加号，取消或改写后保留补充，发送展开所有全文', () => {
  let input=toggleChoice('（抬眼）你好。','B'); input=toggleChoice(input,'A');
  assert.equal(input,'B+A （抬眼）你好。'); assert.equal(toggleChoice(input,'B'),'A （抬眼）你好。');
  assert.deepEqual(choiceInput('AB（继续）').labels,['A','B']);
  assert.equal(expandOptionInput(input,['查看地图','收好信件']),'（收好信件）\n（查看地图）\n（抬眼）你好。');
  assert.equal(expandOptionInput('A+',['查看地图']),'A+');
  assert.equal(choiceInput('Actually, wait.').labels.length,0);
});

test('游玩真实按钮多选与发送，输入栏采用居中对齐', async () => {
  const {story}=await seedStory(); const dispose=await play.render(root,{id:story.id});
  try {
    const buttons=root.querySelectorAll('.options [data-choice]'); buttons[0].click(); buttons[1].click();
    const ta=root.querySelector('textarea'); assert.equal(ta.value,'A+B');
    assert.notEqual(document.activeElement,ta,'点选多选不自动聚焦输入框或唤起键盘');
    assert.equal(buttons[0].getAttribute('aria-pressed'),'true');
    ta.value+='（把信放进包里）';ta.dispatchEvent(new Event('input'));
    assert.equal(getComputedStyle(root.querySelector('.input-shell')).alignItems,'center');
    assert.equal(getComputedStyle(root.querySelector('.inrow')).alignItems,'center');
    button('发送').click(); await wait(()=>requests.length===1&&!dispose.busy());
    const sent=requests[0].body.messages.at(-1).content;
    assert.ok(sent.includes('（查看地图）\n（收好信件）\n（把信放进包里）'));
    assert.equal(ta.value,'');
  } finally { dispose(); }
});

test('番外重写、切回旧版本后续写绑定各自素材与要求，重复点击只请求一次', async () => {
  const {story}=await seedStory();
  const oldContext={system:'旧版本专用设定',messages:[{role:'user',content:'旧版的要求'}],info:{totalChars:20,parts:[],chapters:[],cards:[]}};
  await db.put('extras',{id:'extra-qa',storyId:story.id,tplName:'小说体',tplText:'写场景',request:'新版要求',anchorId:'a1',anchorNo:1,length:'mid',cur:0,versions:[{text:'# 旧版\n\n旧版的结尾。',context:oldContext,request:'旧版的要求',status:'done'}]});
  const dispose=await extras.render(root,{id:story.id,extraId:'extra-qa'});
  try {
    responses.push('# 新版\n\n新版结尾。','接在旧版后面的新内容。');
    const generate=button('重新生成一个版本');generate.click();generate.click();
    await wait(()=>!dispose.busy()&&requests.length===1);
    assert.equal((await db.get('extras','extra-qa')).versions.length,2);
    root.querySelector('[aria-label="上一个版本"]').click();
    await wait(()=>root.textContent.includes('旧版的结尾。'));
    button('接着当前版本写').click(); await wait(()=>!dispose.busy()&&requests.length===2);
    const sent=requests[1].body;
    assert.ok(sent.messages[0].content.startsWith('旧版本专用设定'));assert.ok(sent.messages[0].content.includes('正文边界协议'));
    assert.ok(sent.messages.some(m=>m.role==='assistant'&&m.content.includes('旧版的结尾。')));
    assert.equal(sent.max_tokens,2048);
    const saved=await db.get('extras','extra-qa');
    assert.ok(saved.versions[0].text.endsWith('接在旧版后面的新内容。'));
    assert.equal(saved.versions[1].text,'# 新版\n\n新版结尾。');
  } finally {dispose();}
});

test('Markdown按文件分组，批量删除撤销不覆盖之后新建的模块',async()=>{
  const a=await importMarkdownPack('## 节奏\n写具体行动\n## 对白\n各有口吻','文风甲.md');
  assert.equal(a.mods.length,2);assert.equal(a.mods[0].pack,a.mods[1].pack);
  await groupModules(a.mods.map(m=>m.id),'统一文风');
  assert.equal(new Set((await getModules()).map(m=>m.pack)).size,1);
  await deleteModules(a.mods.map(m=>m.id));await saveModules([{id:'new',name:'后来新增',text:'保留'}]);
  assert.equal(await undoModuleDelete(),2);assert.equal((await getModules()).length,3);
});

test('设置栏目可折叠并记忆，规则管理提供批量选中删除与恢复',async()=>{
  await importMarkdownPack('## 节奏\n写具体行动\n## 对白\n各有口吻','文风甲.md');
  await settings.render(root,{section:'modules'});
  assert.ok(root.querySelectorAll('details.settings-section').length>=8);
  assert.equal(root.querySelector('#sec-modules').open,true);
  assert.equal(root.querySelectorAll('.rule-pack').length,1);
  button('全选').click();button('删除所选').click();await wait(async()=>!(await getModules()).length);
  await wait(()=>!!button('撤销上次删除'));button('撤销上次删除').click();await wait(async()=>(await getModules()).length===2);
  await wait(()=>[...root.querySelectorAll('.settings-section')].some(d=>d.firstElementChild.textContent==='阅读'));
  const reading=[...root.querySelectorAll('.settings-section')].find(d=>d.firstElementChild.textContent==='阅读');
  reading.open=true;reading.dispatchEvent(new Event('toggle'));
  assert.equal(localStorage.getItem('moyu-yl2c.settings.fold.阅读'),'open');
});

test('复制 API 连接复用地址和密钥，选模型保存后可在游玩页切换', async () => {
  const {story} = await seedStory();
  const source = {...await db.get('connections','qa-conn'), createdAt: 1, mt8000: true, viaRelay: true};
  await db.put('connections', source);
  await settings.render(root,{});
  const openCopy = async () => {
    button('复制连接', root).click();
    await wait(() => !!document.querySelector('[role=dialog]'));
    return document.querySelector('[role=dialog]');
  };
  let dialog = await openCopy();
  assert.equal(dialog.querySelector('input[type=password]').value, source.apiKey);
  assert.equal(button('删除', dialog), undefined);
  button('取消', dialog).click();
  assert.equal((await db.all('connections')).length, 1);

  const originalFetch = globalThis.fetch;
  const outgoing = [];
  globalThis.fetch = (url, init) => {
    outgoing.push({url, auth: init.headers.Authorization});
    if (url.endsWith('/models')) return new Response(JSON.stringify({data:[{id:'second-model'}]}));
    return originalFetch(url, init);
  };
  dialog = await openCopy();
  button('获取模型列表', dialog).click();
  await wait(() => !!button('second-model'));
  button('second-model').click();
  await wait(() => dialog.querySelector('input[list]').value === 'second-model');
  button('保存副本', dialog).click();
  await wait(() => !document.querySelector('[role=dialog]'));
  const copy = (await db.all('connections')).find(c => c.id !== source.id);
  assert.equal(copy.model, 'second-model');
  assert.equal(copy.viaRelay, true);
  assert.deepEqual(await db.get('connections',source.id), source);
  assert.equal(await db.kvGet('defaultConn',null), null);
  assert.ok((await exportAll()).connections.every(c => !c.apiKey));

  root.replaceChildren();
  const dispose = await play.render(root,{id:story.id});
  try {
    const chip = root.querySelector('.model-chip');
    assert.equal(chip.textContent, source.name);
    chip.click();
    const copiedModel = () => [...document.querySelectorAll('[role=dialog] .menu-list button')].find(b => b.firstChild.textContent === 'second-model');
    await wait(copiedModel);
    copiedModel().click();
    await wait(() => chip.textContent === 'second-model');
    button('继续').click();
    await wait(() => requests.length === 1 && !dispose.busy());
    assert.equal(requests[0].body.model, 'second-model');
    assert.deepEqual(outgoing, [
      {url:source.baseUrl + '/models', auth:'Bearer ' + source.apiKey},
      {url:source.baseUrl + '/chat/completions', auth:'Bearer ' + source.apiKey},
    ]);
  } finally { dispose(); }
});

test('复制 Vertex 连接保留服务账号 JSON 和地区', async () => {
  const key = JSON.stringify({type:'service_account',private_key:'fake-key',project_id:'fake-project',client_email:'test@example.test'});
  await db.put('connections',{id:'qa-conn',format:'vertex',apiKey:key,model:'first-model',region:'us-central1',mt8000:true});
  await db.kvSet('defaultConn', 'qa-conn');
  await settings.render(root,{});
  button('复制连接', root).click();
  await wait(() => !!document.querySelector('[role=dialog]'));
  const dialog = document.querySelector('[role=dialog]');
  assert.equal(dialog.querySelector('textarea').value, key);
  dialog.querySelector('input[list]').value = 'second-model';
  button('保存副本',dialog).click();
  await wait(() => !document.querySelector('[role=dialog]'));
  const copy = (await db.all('connections')).find(c => c.id !== 'qa-conn');
  assert.equal(copy.format, 'vertex');
  assert.equal(copy.apiKey, key);
  assert.equal(copy.region, 'us-central1');
  assert.equal(copy.model, 'second-model');
  assert.equal(await db.kvGet('defaultConn',null), 'qa-conn');
});

test('故事批量开关不修改另一个故事的启用状态',async()=>{
  const {story}=await seedStory();const {mods}=await importMarkdownPack('## 一\n规则一\n## 二\n规则二','规则.md');
  await db.put('stories',{...story,id:'other-story',modules:{[mods[0].id]:true}});
  const dispose=await storyView.render(root,{id:story.id,tab:'rules'});
  try {await wait(()=>!!button('全部开启'));button('全部开启').click();await wait(async()=>(await db.get('stories',story.id)).modules[mods[1].id]);
    assert.deepEqual((await db.get('stories','other-story')).modules,{[mods[0].id]:true});
  } finally {dispose();}
});

const sampleCard={spec:'chara_card_v3',spec_version:'3.0',data:{name:'测试人物',description:'成年人物，擅长设计。',personality:'说话直接',scenario:'工作室初见',first_mes:'你好。',character_book:{entries:[{comment:'城市',content:'故事发生在架空城市。',constant:true,enabled:true}]},extensions:{regex_scripts:[{scriptName:'界面',replaceString:'<script>notExecutable()</script>'}]}}};
function pngCard(kind='tEXt') {
  const json=Buffer.from(JSON.stringify(sampleCard)).toString('base64');
  let payload=Buffer.concat([Buffer.from('ccv3\0'),Buffer.from(json)]);
  if(kind==='zTXt')payload=Buffer.concat([Buffer.from('ccv3\0\0'),deflateSync(Buffer.from(json))]);
  if(kind==='iTXt')payload=Buffer.concat([Buffer.from('ccv3\0\x01\0\0\0'),deflateSync(Buffer.from(json))]);
  const chunk=(type,payload)=>{const out=Buffer.alloc(payload.length+12);out.writeUInt32BE(payload.length);out.write(type,4);payload.copy(out,8);return out;};
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk(kind,payload),chunk('IEND',Buffer.alloc(0))]);
}

test('PNG原始字节与JSON结构可往返，支持三种文字块且不执行脚本',async()=>{
  for(const kind of ['tEXt','zTXt','iTXt']){
    const bytes=pngCard(kind),a=await readAttachment(new File([bytes],'角色.png',{type:'image/png'}));
    assert.deepEqual(Buffer.from(attachmentBytes(a)),bytes);assert.equal(a.cardName,'测试人物');
    assert.equal(a.config.regex,1);assert.equal(a.items[0].json.data.extensions.regex_scripts[0].scriptName,'界面');
    const imported=selectedImport(a);assert.equal(imported.data.description,sampleCard.data.description);
    assert.ok(!imported.data.extensions.regex_scripts);
    a.sections.forEach(s=>s.selected=s.key.startsWith('book:'));
    assert.equal(selectedImport(a).entries.length,1);
  }
  await assert.rejects(readAttachment(new File([new Uint8Array([255,216,255])],'已转换.jpeg')),/原始PNG/);
});

test('讨论附件先本地拆解，发给模型只有勾选的文字；备份保留原始PNG',async()=>{
  const d=newDiscussion('','附件测试');await saveDiscussion(d);
  const dispose=await discussion.render(root,{id:d.id});
  try{
    button('📎 上传并拆卡').click();const input=document.querySelector('input[type=file]');const bytes=pngCard();
    Object.defineProperty(input,'files',{value:[new File([bytes],'角色.png',{type:'image/png'})]});input.dispatchEvent(new Event('change'));
    await wait(()=>root.querySelector('.attachment-card'));
    assert.equal(requests.length,0);
    const omit=root.querySelector('[aria-label="携带 性格"]');omit.checked=false;omit.dispatchEvent(new Event('change'));
    await wait(async()=>!(await getDiscussion(d.id)).pendingAttachments[0].sections.find(s=>s.key==='personality').selected);
    button('发送').click();await wait(()=>requests.length===1&&!dispose.busy());
    const sent=requests[0].body.messages.at(-1).content;
    assert.ok(sent.includes('成年人物，擅长设计。'));assert.ok(!sent.includes('说话直接'));assert.ok(!sent.includes('notExecutable'));
    const saved=await getDiscussion(d.id);assert.deepEqual(Buffer.from(attachmentBytes(saved.messages[0].attachments[0])),bytes);
    const backup=JSON.parse(JSON.stringify(await exportDiscussions()));assert.equal(backup.find(x=>x.id===d.id).messages[0].attachments[0].original,saved.messages[0].attachments[0].original);
    assert.ok(!JSON.stringify(chatMessages(saved)).includes('image_url'));
  }finally{dispose();}
});

test('主角更新只接受有原文依据的状态字段，并隔离分支及保留固定设定',()=>{
  const p={name:'林舟',gender:'男',note:'初始是大学生。'};
  const sources=[{id:'chapter:1',label:'第1章',text:'林舟已经毕业，入职设计公司。'}];
  const changes=reviewProtagonistChanges({changes:[{field:'identity',value:'设计公司职员',evidence:[{source:'chapter:1',quote:'已经毕业，入职设计公司'}]},{field:'name',value:'改名了',evidence:[]},{field:'abilities',value:'获得超能力',evidence:[{source:'chapter:1',quote:'获得超能力'}]}]},sources,{});
  assert.equal(changes.length,2);assert.equal(changes[1].valid,false);
  const next=applyProtagonistChanges(p,changes,'branch-a');assert.equal(next.name,p.name);assert.equal(next.gender,p.gender);assert.equal(next.note,p.note);
  assert.equal(protagonistState(next,[{id:'branch-a'}]).identity.value,'设计公司职员');assert.deepEqual(protagonistState(next,[{id:'branch-b'}]),{});
});

test('主角卡实际整理、审阅保存、撤销，正文上下文读取当前变化',async()=>{
  const {story,nodes}=await seedStory();await configureMemory();const dispose=await chars.render(root,{id:story.id});
  try{
    responses.push(JSON.stringify({changes:[{field:'identity',value:'设计公司职员',conflict:false,evidence:{source:'第1章',quote:'“林舟已经毕业, 入职**设计公司**。”'}}]}));
    button('根据当前剧情更新').click();await wait(()=>!!button('读取剧情并生成建议'));button('读取剧情并生成建议').click();
    await wait(()=>!button('保存勾选项').disabled);button('保存勾选项').click();
    await wait(async()=>(await db.get('stories',story.id)).protagonist.stateEntries?.length===1);
    assert.equal(requests[0].body.model, 'memory-model');
    const saved=await db.get('stories',story.id);assert.equal(saved.protagonist.name,'林舟');assert.equal(saved.protagonist.note,'初始是大学生。');
    assert.equal(saved.protagonist.stateEntries[0].evidence[0].source,'chapter:1');
    assert.equal(saved.protagonist.stateEntries[0].manualConfirmed,undefined);
    assert.ok(buildContext(saved,nodes).system.includes('设计公司职员'));
    await wait(()=>!!button('撤销上次更新'));button('撤销上次更新').click();await wait(async()=>(await db.get('stories',story.id)).protagonist.stateEntries.length===0);
  }finally{dispose();}
});

test('旧主角卡草稿全都未核验时仍可逐项勾选，保存标为手动确认', async () => {
  const {story,nodes}=await seedStory();
  await db.kvSet('background.characters.'+story.id+'.update',{
    state:'done',
    meta:{sources:[{id:'chapter:1',label:'第1章',text:'林舟已经毕业，入职设计公司。'}],current:{},anchor:'a1',reviewedHead:'a1'},
    text:JSON.stringify({changes:[
      {field:'identity',value:'设计公司职员'},
      {field:'abilities',value:'获得超能力',evidence:[{source:'chapter:1',quote:'获得了超能力'}]},
    ]}),
  });
  const dispose=await chars.render(root,{id:story.id});
  try {
    button('根据当前剧情更新').click();
    await wait(()=>!!button('保存勾选项'));
    const checks=[...document.querySelectorAll('[role=dialog] input[type=checkbox]')];
    const save=button('保存勾选项');
    assert.equal(checks.length,2);
    assert.ok(checks.every(check=>!check.checked&&!check.disabled));
    assert.equal(save.disabled,true);
    checks[0].click(); assert.equal(save.disabled,false);
    checks[0].click(); assert.equal(save.disabled,true);
    checks[0].click(); save.click();
    await wait(()=>!document.querySelector('[role=dialog]'));
    const saved=await db.get('stories',story.id);
    assert.equal(saved.protagonist.stateEntries.length,1);
    const entry=saved.protagonist.stateEntries[0];
    assert.equal(entry.field,'identity');
    assert.equal(entry.sourceNodeId,nodes[1].id);
    assert.equal(entry.manualConfirmed,true);
    assert.deepEqual(entry.evidence,[]);
    assert.equal(requests.length,0);
    assert.ok(root.querySelector('.protagonist-state').textContent.includes('手动确认'));
  } finally {dispose();}
});

test('主角状态默认收起、可记住展开状态，编辑不会触发折叠或改变资料',async()=>{
  const {story}=await seedStory();
  story.protagonist.stateEntries=[{field:'status',value:'已经毕业，正在适应新工作。',sourceNodeId:'a1'}];
  await db.put('stories',story);
  let dispose=await chars.render(root,{id:story.id});
  try{
    const fold=root.querySelector('details.protagonist-state');assert.equal(fold.open,false);
    assert.ok(fold.textContent.includes('已经毕业，正在适应新工作。'));
    fold.open=true;fold.dispatchEvent(new Event('toggle'));
    dispose();root.replaceChildren();dispose=await chars.render(root,{id:story.id});
    assert.equal(root.querySelector('details.protagonist-state').open,true);
    button('编辑',root.querySelector('[data-name="主角"]')).click();
    assert.ok(document.querySelector('[role=dialog]'));
    assert.equal(root.querySelector('details.protagonist-state').open,true);
    assert.deepEqual((await db.get('stories',story.id)).protagonist.stateEntries,story.protagonist.stateEntries);
    assert.equal(requests.length,0);
    button('取消',document.querySelector('[role=dialog]')).click();
  }finally{dispose();}
});

test('关键文字加粗与强调色仅创建文本节点，关闭后去标记并阻止HTML执行',()=>{
  const output=document.createElement('div');output.append(inlineText('他答应**明天回来**，留下==一封信==。<img src=x onerror=alert(1)>'));
  assert.equal(output.querySelector('strong').textContent,'明天回来');assert.equal(output.querySelector('.text-highlight').textContent,'一封信');assert.equal(output.querySelector('img'),null);
  output.replaceChildren(inlineText('**承诺**与==线索==',false));assert.equal(output.textContent,'承诺与线索');assert.equal(output.children.length,0);
});

test('引号内台词柔和配色，与关键词强调独立且不执行HTML',()=>{
  const output=document.createElement('div');
  output.append(inlineText('他问：“你会**明天回来**吗？带着==那封信==。”<script>bad()</script>'));
  const dialogue=output.querySelector('.dialogue-text');
  assert.ok(dialogue);assert.equal(dialogue.querySelector('strong').textContent,'明天回来');
  assert.equal(dialogue.querySelector('.text-highlight').textContent,'那封信');assert.equal(output.querySelector('script'),null);
  output.replaceChildren(inlineText('“**回来**。”',false,true));
  assert.ok(output.querySelector('.dialogue-text'));assert.equal(output.querySelector('strong'),null);
  output.replaceChildren(inlineText('“**回来**。”',true,false));
  assert.equal(output.querySelector('.dialogue-text'),null);assert.ok(output.querySelector('strong'));
  output.replaceChildren(inlineText('“还没有说完'));assert.equal(output.textContent,'“还没有说完');
});


async function seedRelayExtra({pending=true, versions=[]}={}) {
  const {story}=await seedStory();
  const conn=await db.get('connections','qa-conn');await db.put('connections',{...conn,viaRelay:true,stream:true});
  await db.kvSet('relay',{on:true,url:'https://relay.qa.example',token:'virtual-relay-secret'});
  await db.put('extras',{id:'relay-extra',storyId:story.id,tplName:'日记体',request:'写一天的日记',anchorId:'a1',anchorNo:1,length:'mid',cur:0,pending,versions});
  return story;
}
let extraBoundary=false;
function extraRelayMock(stream, job = () => ({ state: 'done' })) {
  extraBoundary=false;const calls=[];
  globalThis.fetch=async(url,init={})=>{
    calls.push({url,method:init.method});
    if(url.endsWith('/jobs')){
      const payload = JSON.parse(init.body);
      calls.at(-1).backgroundRetry = payload.backgroundRetry;
      extraBoundary = JSON.parse(payload.body).messages[0]?.content.includes('正文边界协议');
      return Response.json({ id:'extra-task', backgroundRetry: payload.backgroundRetry === true }, { status: 201 });
    }
    if(init.method==='DELETE')return new Response('{}');
    if(url.includes('/stream?'))return stream(init,calls);
    return Response.json(job());
  };
  return calls;
}
function extraSSE(text,{signal,hang=false}={}) {
  if(extraBoundary)text='[MOYU_FINAL]\n'+text+(hang?'':'\n[/MOYU_FINAL]');
  const data='data: '+JSON.stringify({choices:[{delta:{content:text},finish_reason:hang?null:'stop'}],usage:hang?undefined:{prompt_tokens:20,completion_tokens:8}})+'\n\n';
  const body=hang?new ReadableStream({start(c){c.enqueue(new TextEncoder().encode(data));signal.addEventListener('abort',()=>c.error(new DOMException('aborted','AbortError')),{once:true});}}):data+'data: [DONE]\n\n';
  return new Response(body,{headers:{'X-Upstream-Status':'200','X-Upstream-Content-Type':'text/event-stream','X-Job-State':hang?'running':'done'}});
}

test('番外先保存后台任务，断线后重进自动接回；不重建任务、不依赖原连接密钥',async()=>{
  const story=await seedRelayExtra();let fail=true;
  const retry = () => fail ? {
    backgroundRetry: true, state: 'running', upstreamStatus: null,
    trace: { attempts: [{ slot: 0, status: 503 }], count: 4, waitUntil: Date.now() + 60_000 },
  } : { backgroundRetry: true, state: 'done' };
  const calls=extraRelayMock(async()=>{
    const saved=(await db.get('extras','relay-extra')).versions[0];
    assert.equal(saved.relayJob,'extra-task');assert.equal(saved.relayContext.connection.model,'test');
    assert.ok(!JSON.stringify(saved.relayContext).includes('virtual-key'));
    return extraSSE('重新接回的完整日记。');
  }, retry);
  let dispose=await extras.render(root,{id:story.id,extraId:'relay-extra'});
  try{
    await wait(()=>root.textContent.includes('秒后自动重试'));
    assert.equal(calls.find(c=>c.method==='POST').backgroundRetry,true);
    assert.ok(!calls.some(c=>c.url.includes('/stream?')));
    assert.equal(button('重新生成一个版本'),undefined);
    assert.equal(((await db.kvGet('usageLog',[]))||[]).length,0);
    dispose();await wait(()=>!dispose.busy());root.replaceChildren();fail=false;
    await db.del('connections','qa-conn');
    dispose=await extras.render(root,{id:story.id,extraId:'relay-extra'});
    await wait(()=>!dispose.busy());
    const saved=await db.get('extras','relay-extra');
    assert.equal(saved.versions.length,1);assert.equal(saved.versions[0].text,'重新接回的完整日记。');
    assert.equal(saved.versions[0].status,'done');assert.equal(saved.versions[0].relayJob,undefined);
    assert.equal(calls.filter(c=>c.method==='POST').length,1);assert.equal(calls.filter(c=>c.method==='DELETE').length,0);
    assert.equal(((await db.kvGet('usageLog',[]))||[]).length,1);
  }finally{dispose();}
});

test('番外续写返回前台重连保留原文，重放不重复追加，切走不停止后台任务',async()=>{
  const context={system:'设定与旧剧情证据',messages:[{role:'user',content:'日记要求'}],
    info:{totalChars:14,parts:[],chapters:[],cards:[],recall:{evidence:[{ chapter: 1, text: '旧剧情证据' }]}}};
  const story=await seedRelayExtra({pending:false,versions:[{text:'原本的日记。',status:'done',context,usageN:{input:5,output:4,cached:0}}]});
  let streams=0;
  const calls=extraRelayMock(init=>extraSSE(++streams===1?'续写片段':'续写片段，完整结尾。',{signal:init.signal,hang:streams===1}));
  const dispose=await extras.render(root,{id:story.id,extraId:'relay-extra'});
  try{
    button('接着当前版本写').click();await wait(()=>root.textContent.includes('续写片段'));
    assert.equal(dispose.busy(),true);
    document.dispatchEvent(new Event('visibilitychange'));
    await wait(()=>!dispose.busy());
    assert.deepEqual((await db.get('extras','relay-extra')).versions[0].context, context);
    assert.ok(calls.every(call => call.url.startsWith('https://relay.qa.example/')));
    const v=(await db.get('extras','relay-extra')).versions[0];
    assert.equal(v.text,'原本的日记。续写片段，完整结尾。');assert.equal(v.usageN.input,25);assert.equal(v.usageN.output,12);
    assert.equal(calls.filter(c=>c.method==='POST').length,1);assert.equal(calls.filter(c=>c.method==='DELETE').length,0);
    assert.equal(streams,2);
  }finally{dispose();}
});

test('番外手动接回、恢复网络不重复创建，任务过期保留已收正文',async()=>{
  const story=await seedRelayExtra({pending:false,versions:[{text:'已经收到的番外片段。',status:'streaming',relayJob:'extra-task',relayContext:{server:'https://relay.qa.example',base:'',mode:'new',inChars:5,connection:{format:'openai',model:'test',stream:true}}}]});let phase='auth';
  const calls=extraRelayMock(()=>phase==='auth'?new Response('{}',{status:401}):new Response('{}',{status:404}));
  const dispose=await extras.render(root,{id:story.id,extraId:'relay-extra'});
  try{
    await wait(()=>!dispose.busy()&&button('接回后台生成'));
    const reconnectButton=button('接回后台生成');reconnectButton.click();reconnectButton.click();
    await wait(()=>!dispose.busy());
    assert.equal(calls.filter(c=>c.url.includes('/stream?')).length,2);
    phase='expired';window.dispatchEvent(new Event('online'));await wait(()=>!dispose.busy());
    const v=(await db.get('extras','relay-extra')).versions[0];
    assert.equal(v.error.kind,'relay_expired');assert.equal(v.relayJob,undefined);
    assert.ok(button('重新生成一个版本'));
    assert.equal(v.text,'已经收到的番外片段。');
    assert.equal(calls.filter(c=>c.method==='POST').length,0);
  }finally{dispose();}
});

test('番外主动停止会停止原后台任务，旧版无编号任务给出真实提示',async()=>{
  const story=await seedRelayExtra();
  const calls=extraRelayMock(()=>new Response('{}',{status:401}));
  let dispose=await extras.render(root,{id:story.id,extraId:'relay-extra'});
  try{
    await wait(()=>!dispose.busy()&&button('停止后台生成'));
    button('停止后台生成').click();await wait(()=>!dispose.busy());
    assert.equal(calls.filter(c=>c.method==='DELETE').length,1);
    assert.equal((await db.get('extras','relay-extra')).versions[0].relayJob,undefined);
    dispose();root.replaceChildren();
    await db.put('extras',{id:'legacy-extra',storyId:story.id,cur:0,versions:[{text:'已收到的旧番外',status:'error',error:{kind:'relay_network',message:'长时间没有响应',hint:'点接回后台生成'}}]});
    dispose=await extras.render(root,{id:story.id,extraId:'legacy-extra'});
    assert.ok(root.textContent.includes('没有保存后台任务编号'));
    assert.ok(root.textContent.includes('已收到的旧番外'));assert.ok(button('接着当前版本写'));
  }finally{dispose();}
});


test('番外断线可自动重试接回，自动重试仅订阅原任务',async()=>{
  const story=await seedRelayExtra();let streams=0;
  const calls=extraRelayMock(()=>{if(++streams===1)throw new TypeError('temporary offline');return extraSSE('网络恢复后的日记。');});
  const dispose=await extras.render(root,{id:story.id,extraId:'relay-extra'});
  try{
    await wait(()=>root.textContent.includes('网络恢复后的日记。')&&!dispose.busy());
    assert.equal(streams,2);assert.equal(calls.filter(c=>c.method==='POST').length,1);
  }finally{dispose();}
});

test('番外正在生成时离开再重进保留同一版本；主动停止只取消原任务',async()=>{
  const story=await seedRelayExtra();let streams=0;
  const calls=extraRelayMock(init=>extraSSE(++streams===1?'已经收到的片段':'已经收到的片段，接回后内容。',{signal:init.signal,hang:true}));
  let dispose=await extras.render(root,{id:story.id,extraId:'relay-extra'});
  try{
    await wait(()=>root.textContent.includes('已经收到的片段'));
    assert.equal(typeof dispose.background,'function');
    dispose.background();await wait(()=>!dispose.busy());
    assert.equal(calls.filter(c=>c.method==='DELETE').length,0);
    assert.equal((await db.get('extras','relay-extra')).versions[0].relayJob,'extra-task');
    dispose();
    root.replaceChildren();dispose=await extras.render(root,{id:story.id,extraId:'relay-extra'});
    await wait(()=>root.textContent.includes('接回后内容'));
    button('停止').click();await wait(()=>!dispose.busy());
    const saved=await db.get('extras','relay-extra');
    assert.equal(saved.versions.length,1);assert.equal(saved.versions[0].text,'已经收到的片段，接回后内容。');
    assert.equal(saved.versions[0].status,'partial');assert.equal(saved.versions[0].relayJob,undefined);
    assert.equal(calls.filter(c=>c.method==='POST').length,1);assert.equal(calls.filter(c=>c.method==='DELETE').length,1);
  }finally{dispose();}
});

test('四个玩法升级仅补一次，保留自定义模板与后续删除、修改',async()=>{
  const {getTemplates,saveTemplates}=await import('../js/fanwai.js');
  await db.kvSet('fwTemplates',[{id:'custom',name:'我的写法',scope:'char',text:'保持我的写法'}]);
  const list=await getTemplates();assert.equal(list.length,5);assert.equal(list[0].text,'保持我的写法');
  assert.ok(list.some(t=>t.name==='一起参加恋综'));assert.ok(list.every(t=>t.text));
  const kept=list.filter(t=>t.name!=='他的聊天记录');kept[1].text='自己编辑后的要求';await saveTemplates(kept);
  const again=await getTemplates();assert.equal(again.length,4);assert.equal(again[1].text,'自己编辑后的要求');
});

test('玩法快照仅取锚点前最近三章，带子类与自由扩展，空素材报告不得编造评分',async()=>{
  const {buildExtraContext,builtinTemplates}=await import('../js/fanwai.js');
  const {story}=await seedStory();const template=builtinTemplates().find(t=>t.name==='恋爱脑报告');
  const chapters=[1,2,3,4,5].map(no=>({no,id:'chapter-'+no,title:'事件'+no,said:'行动'+no,text:'第'+no+'章独有事件'}));
  const make=anchorNo=>buildExtraContext(story,{template,chapters,anchorNo,recentN:0,variant:'观察侧重：日程让步'});
  const a=make(3),b=make(4);
  assert.deepEqual(a.info.snapshotChapters,[1,2,3]);assert.deepEqual(b.info.snapshotChapters,[2,3,4]);
  assert.ok(!a.system.includes('第4章独有事件'));assert.ok(b.system.includes('第4章独有事件'));
  assert.ok(a.system.includes('自由扩展'));assert.ok(a.system.includes('观察侧重：日程让步'));assert.ok(a.system.includes('资料不足'));
  assert.notEqual(a.system,b.system);
  const empty=make(0);assert.ok(empty.system.includes('没有可评分的历史事件'));
});

test('六种材料本地排版保留内容，缺失标记回退；HTML与链接不执行、不加载',async()=>{
  const {renderExtraLayout,parseExtraLayout}=await import('../js/extra-layout.js');
  const {samples}=await import('./extra-samples.js');
  for(const text of Object.values(samples)){
    const out=renderExtraLayout(text);assert.ok(out.querySelector('.ex-block'));assert.ok(out.textContent.length>80);
    assert.equal(out.querySelector('img,script,iframe'),null);
  }
  const report=renderExtraLayout(samples['恋爱脑报告']);assert.equal(report.querySelectorAll('progress').length,3);
  assert.equal(report.querySelector('progress').value,87);
  const chat=renderExtraLayout(samples['他的聊天记录']);assert.ok(chat.querySelector('.mine .ex-bubble'));assert.ok(chat.textContent.includes('撤回'));
  const forum=renderExtraLayout(samples['论坛体']);assert.ok(forum.querySelector('.ex-op'));assert.ok(forum.querySelector('.ex-quote'));assert.ok(forum.querySelector('.hot'));
  const broken='【聊天】\n会话｜未完成\n我｜测试｜<img src=x onerror=alert(1)>\n消息还没写完';
  const fallback=renderExtraLayout(broken);assert.ok(fallback.querySelector('.ex-chat'));assert.ok(fallback.textContent.includes('<img src=x onerror=alert(1)>\n消息还没写完'));assert.equal(fallback.querySelector('img'),null);
  const fragment='【聊天】\n会话｜还没有消息';assert.equal(renderExtraLayout(fragment).textContent,fragment);
  const invalid=renderExtraLayout('【报告】\n指数｜破坏测试｜9999｜<script>bad()</script>｜http://example.test\n【/】');
  assert.equal(invalid.querySelector('progress'),null);assert.ok(invalid.textContent.includes('未评分'));assert.equal(invalid.querySelector('script,a'),null);
  const nested='【论坛】\n楼主｜甲｜今天｜内容\n【聊天】\n他｜乙｜你好\n【/】';
  assert.deepEqual(parseExtraLayout(nested).map(b=>b.type),['论坛','聊天']);assert.ok(renderExtraLayout(nested).textContent.includes('你好'));
});

test('番外实际创建可选自定义子类，生成五类布局，原文切换后文字不丢失；新旧版本续写沿用素材',async()=>{
  const {samples}=await import('./extra-samples.js');const {story}=await seedStory();
  await extras.render(root,{id:story.id});button('✦ 写一篇番外').click();await wait(()=>!!document.querySelector('[role=dialog] select'));
  const dialog=document.querySelector('[role=dialog]'),type=dialog.querySelector('select');
  for(const name of ['一起参加恋综','他的聊天记录','我跟你的同人文','恋爱脑报告'])assert.ok([...type.options].some(o=>o.text===name));
  type.value='playbook-fic';type.dispatchEvent(new Event('change'));
  dialog.querySelector('[aria-label="题材"]').value='星际';dialog.querySelector('[aria-label="平台"]').value='AO3';dialog.querySelector('[aria-label="自定义子类"]').value='船舱便签';
  button('开始写',dialog).click();await wait(async()=>(await db.extrasOf(story.id)).length===1);
  const x=(await db.extrasOf(story.id))[0];assert.equal(x.layout,'fic');assert.ok(x.variant.includes('船舱便签'));assert.ok(x.variant.includes('星际'));
  responses.push(samples['我跟你的同人文']);root.replaceChildren();const dispose=await extras.render(root,{id:story.id,extraId:x.id});
  try{
    await wait(()=>!dispose.busy());assert.equal(requests.length,1);assert.ok(root.querySelector('.ex-fic'));assert.ok(root.querySelector('.ex-forum'));
    const v=(await db.get('extras',x.id)).versions[0];assert.equal(v.layoutVersion,1);
    button('原文').click();assert.equal(root.querySelector('.extra-raw').textContent,samples['我跟你的同人文']);
    button('排版').click();assert.ok(root.querySelector('.ex-fic'));
    responses.push('\n\n【场景】\n他把新的便签递了过来。\n【/】');button('接着当前版本写').click();await wait(()=>!dispose.busy()&&requests.length===2);
    assert.equal(requests[0].body.messages[0].content,requests[1].body.messages[0].content);
    assert.ok((await db.get('extras',x.id)).versions[0].text.endsWith('【/】'));
  }finally{dispose();}
});

async function openExtraForm(story,template) {
  root.replaceChildren();await extras.render(root,{id:story.id});button('✦ 写一篇番外').click();
  await wait(()=>!!document.querySelector('[role=dialog] select'));
  const dialog=document.querySelector('[role=dialog]'),select=dialog.querySelector('select');
  select.value=template;select.dispatchEvent(new Event('change'));return dialog;
}

test('聊天与报告无子类菜单；记录主人、报告对象和报告人各自保存，选中角色卡进入上下文',async()=>{
  const {story}=await seedStory();story.cards=[{id:'c1',name:'许秋',initial:'出版社编辑',personality:'讲话直截了当'}];await db.put('stories',story);
  const chat=await openExtraForm(story,'playbook-chat');
  assert.equal([...chat.querySelectorAll('details')].find(d=>d.firstElementChild.textContent.includes('子类')).hidden,true);
  const owner=chat.querySelector('[aria-label="看谁的手机"]');
  assert.ok([...owner.options].some(o=>o.text.includes('主角（你）')));assert.ok([...owner.options].some(o=>o.text==='不同人'));
  owner.value='__self';owner.dispatchEvent(new Event('change'));button('开始写',chat).click();
  await wait(async()=>(await db.extrasOf(story.id)).length===1);
  const first=(await db.extrasOf(story.id))[0];assert.equal(first.cast.owner.kind,'self');assert.equal(first.pov,'');assert.equal(first.cast.protagonist.name,'林舟');assert.equal(first.variant,'');
  const report=await openExtraForm(story,'playbook-report');
  assert.equal([...report.querySelectorAll('details')].find(d=>d.firstElementChild.textContent.includes('子类')).hidden,true);
  report.querySelector('[aria-label="看谁的恋爱脑报告"]').value='card-0';
  const writer=report.querySelector('[aria-label="谁写报告"]');writer.value='__named';writer.dispatchEvent(new Event('change'));
  report.querySelector('[aria-label="谁写报告姓名"]').value='夏晚';
  button('开始写',report).click();await wait(async()=>(await db.extrasOf(story.id)).length===2);
  const second=(await db.extrasOf(story.id)).find(x=>x.id!==first.id);
  assert.equal(second.cast.subject.name,'许秋');assert.equal(second.cast.reporter.name,'夏晚');
  responses.push('【报告】\n标题｜观察记录\n总评｜他给你留出了时间。\n【/】');
  root.replaceChildren();const dispose=await extras.render(root,{id:story.id,extraId:second.id});
  try{await wait(()=>!dispose.busy());const system=requests[0].body.messages[0].content;
    assert.ok(system.includes('许秋'));assert.ok(system.includes('出版社编辑'));assert.ok(system.includes('夏晚'));
    assert.ok(system.includes('完整报告'));assert.ok(root.querySelector('.ex-report-document'));assert.ok(root.textContent.includes('谁写报告：夏晚'));
  }finally{dispose();}
});

test('恋综随行人支持角色多选和手填，所有选中的人物都进入生成快照',async()=>{
  const {story}=await seedStory();story.cards=[{id:'c1',name:'许秋',initial:'出版社编辑'},{id:'c2',name:'陆明',initial:'热爱露营'}];await db.put('stories',story);
  const dialog=await openExtraForm(story,'playbook-show');
  assert.equal(dialog.querySelector('[aria-label="视角角色"]').closest('.field').hidden,true);
  dialog.querySelector('[aria-label="随行人：许秋"]').checked=true;dialog.querySelector('[aria-label="随行人：陆明"]').checked=true;
  dialog.querySelector('[aria-label="其他随行人"]').value='夏晚、许秋';
  button('开始写',dialog).click();await wait(async()=>(await db.extrasOf(story.id)).length===1);
  const x=(await db.extrasOf(story.id))[0];assert.deepEqual(x.cast.companions.map(p=>p.name),['许秋','陆明','夏晚']);assert.equal(x.cast.owner,undefined);
  const {buildExtraContext}=await import('../js/fanwai.js');
  const ctx=buildExtraContext(story,{chapters:[],anchorNo:0,template:{name:x.tplName,text:x.tplText,layout:x.layout},cast:x.cast});
  assert.ok(ctx.system.includes('出版社编辑'));assert.ok(ctx.system.includes('热爱露营'));assert.ok(ctx.system.includes('夏晚'));assert.ok(ctx.system.includes('主角默认参与'));
});

test('番外独立API贯穿新建重写续写，显式切换后生效，删除连接不回退正文API',async()=>{
  const {story}=await seedStory();story.connectionId='qa-conn';await db.put('stories',story);
  await db.put('connections',{id:'extra-api',name:'番外专用',format:'openai',baseUrl:'https://extra.qa.example/v1',apiKey:'virtual-extra-key',model:'extra-test',stream:false});
  const dialog=await openExtraForm(story,'playbook-chat');dialog.querySelector('[aria-label="番外 API"]').value='extra-api';
  button('开始写',dialog).click();await wait(async()=>(await db.extrasOf(story.id)).length===1);
  const x=(await db.extrasOf(story.id))[0];assert.equal(x.connectionId,'extra-api');assert.equal(await db.kvGet('extraConnectionId',''),'extra-api');
  responses.push('第一篇文字','接着写的文字','重新生成的文字');root.replaceChildren();const dispose=await extras.render(root,{id:story.id,extraId:x.id});
  try{
    await wait(()=>!dispose.busy());button('接着当前版本写').click();await wait(()=>!dispose.busy()&&requests.length===2);
    button('重新生成一个版本').click();await wait(()=>!dispose.busy()&&requests.length===3);
    assert.ok(requests.every(r=>r.url==='https://extra.qa.example/v1/chat/completions'));
    const saved=await db.get('extras',x.id);assert.ok(saved.versions.every(v=>v.connectionId==='extra-api'));
    await db.del('connections','extra-api');button('接着当前版本写').click();await wait(()=>!dispose.busy());assert.equal(requests.length,3);
    root.querySelector('[aria-label="选择番外 API"]').click();await wait(()=>!!document.querySelector('.menu-list button'));
    document.querySelector('.menu-list button').click();await wait(async()=>(await db.get('extras',x.id)).connectionId==='qa-conn');
    button('接着当前版本写').click();await wait(()=>!dispose.busy()&&requests.length===4);
    assert.equal(requests[3].url,'https://model.qa.example/v1/chat/completions');assert.equal((await db.get('stories',story.id)).connectionId,'qa-conn');
  }finally{dispose();}
});

test('连续聊天消息不重复昵称，节目弹幕静态换行，报告是统一文档布局',async()=>{
  const {renderExtraLayout}=await import('../js/extra-layout.js');
  const chat=renderExtraLayout('【聊天】\n会话｜测试\n我｜林舟｜第一句\n我｜林舟｜第二句\n他｜许秋｜回答\n【/】');
  assert.equal(chat.querySelectorAll('.ex-message .ex-time').length,2);assert.equal(chat.querySelectorAll('.consecutive').length,1);
  const show=renderExtraLayout('【节目】\n弹幕｜观众一｜第一条\n弹幕｜观众二｜第二条\n【/】');root.append(show);
  assert.equal(show.querySelector('.ex-danmu').getAttribute('aria-label'),'节目弹幕');
  // 样式来自本测试进程加载的实际CSS。
  assert.equal(getComputedStyle(show.querySelector('.ex-danmu')).overflow,'visible');
  const report=renderExtraLayout('【报告】\n标题｜报告\n总评｜完整的总评\n现场｜新的现场\n处方｜下次见。\n【/】',{reportMode:true});
  assert.ok(report.classList.contains('ex-report-document'));assert.ok(report.textContent.includes('新的现场'));
});

test('保存过的玩法模板只补一次新版要求，用户改写的内容保留',async()=>{
  const {getTemplates,saveTemplates}=await import('../js/fanwai.js');
  await db.kvSet('fwPlaybooksV1',true);
  await db.kvSet('fwTemplates',[{id:'playbook-chat',name:'他的聊天记录',scope:'all',text:'我自己补充的口吻要求'}]);
  const list=await getTemplates();assert.equal(list.length,1);assert.ok(list[0].text.startsWith('我自己补充的口吻要求'));assert.ok(list[0].text.includes('新版记录要求'));
  const text=list[0].text;assert.equal((await getTemplates())[0].text,text);
  list[0].text='我又重新编辑了';await saveTemplates(list);assert.equal((await getTemplates())[0].text,'我又重新编辑了');
});

test('番外列表停留期间新增角色后，打开表单仍能直接选择最新全部角色卡',async()=>{
  const {story}=await seedStory();await extras.render(root,{id:story.id});
  const updated={...story,cards:[{id:'first',name:'郁黎安',initial:'建筑师，克制'},{id:'second',name:'许秋',initial:'编辑，讲话直接'}]};
  await db.put('stories',updated);
  button('✦ 写一篇番外').click();await wait(()=>!!document.querySelector('[role=dialog] select'));
  const dialog=document.querySelector('[role=dialog]'),type=dialog.querySelector('select');
  for(const [id,label] of [['playbook-chat','看谁的手机'],['playbook-report','看谁的恋爱脑报告'],['playbook-fic','和谁的同人文']]){
    type.value=id;type.dispatchEvent(new Event('change'));
    const select=dialog.querySelector(`[aria-label="${label}"]`);const texts=[...select.options].map(o=>o.textContent);
    assert.ok(texts.includes('郁黎安'));assert.ok(texts.includes('许秋'));
    assert.ok(texts.indexOf('许秋')<texts.indexOf('不同人'));
    assert.equal(select.querySelector('optgroup').label,'角色卡');
    if(id==='playbook-fic')assert.ok(!texts.some(t=>t.includes('主角（你）')));
    else assert.ok(texts[1].includes('主角（你）'));
  }
  type.value='playbook-report';type.dispatchEvent(new Event('change'));
  const reporter=dialog.querySelector('[aria-label="谁写报告"]');assert.ok(![...reporter.options].some(o=>o.text==='不同人'));assert.ok([...reporter.options].some(o=>o.text==='郁黎安'));
  type.value='playbook-show';type.dispatchEvent(new Event('change'));
  assert.ok(dialog.querySelector('[aria-label="随行人：郁黎安"]'));assert.ok(dialog.querySelector('[aria-label="随行人：许秋"]'));
  button('取消',dialog).click();assert.equal(requests.length,0);
});

test('同人选择的是主角的关系对象，报告作者独立，不能把对方当主角或叙述者',async()=>{
  const {buildExtraContext,builtinTemplates}=await import('../js/fanwai.js');
  const {castText}=await import('../js/extra-options.js');
  const {story}=await seedStory();story.cards=[{id:'partner',name:'郁黎安',initial:'建筑师，克制'},{id:'writer',name:'许秋',initial:'编辑，讲话直接'}];
  const protagonist={kind:'self',name:'林舟'},target={kind:'character',cardId:'partner',name:'郁黎安'},reporter={kind:'character',cardId:'writer',name:'许秋'};
  const ficCast={version:3,protagonist,partner:target};
  const ctx=buildExtraContext(story,{chapters:[],anchorNo:0,scope:'char',template:builtinTemplates().find(t=>t.layout==='fic'),cast:ficCast});
  assert.ok(ctx.system.includes('林舟＋郁黎安'));assert.ok(ctx.system.includes('不是叙述视角或作者'));assert.ok(!ctx.system.includes('以郁黎安的视角写'));assert.ok(ctx.system.includes('建筑师，克制'));
  const r=castText({version:3,protagonist,subject:target,reporter},'report');
  assert.ok(r.includes('看谁的恋爱脑报告】郁黎安'));assert.ok(r.includes('谁写报告】许秋'));assert.ok(r.includes('与林舟的关系'));
  const chat=castText({version:3,protagonist,owner:target},'chat');assert.ok(chat.includes('玩家主角始终是林舟'));assert.ok(chat.includes('各组会话来自同一位手机主人'));
  const mixed=castText({version:3,protagonist,partner:{kind:'mixed'}},'fic');assert.ok(mixed.includes('各篇分别'));assert.ok(mixed.includes('不混成多人共同恋爱'));
});

test('聊天用文字头像与窄气泡，混合材料仍归属于同一篇完整报告',async()=>{
  const {renderExtraLayout}=await import('../js/extra-layout.js');
  const text='【报告】\n标题｜完整观察报告\n总评｜从一场接人开始。\n【/】\n【聊天】\n会话｜证据一\n我｜郁黎安｜已经出发。\n我｜郁黎安｜你等我。\n他｜林舟｜好。\n【/】\n【论坛】\n标题｜旁观记录\n楼主｜许秋｜今天｜他确实绕路了。\n【/】\n【节目】\n采访｜郁黎安｜顺路而已。\n【/】\n【同人】\n标题｜猜测\n正文｜网友猜错了他的理由。\n【/】\n【报告】\n结语｜以上材料共同解释了这次例外。\n处方｜下次别等雨停，等我。\n【/】';
  const doc=renderExtraLayout(text,{reportMode:true});root.append(doc);
  for(const type of ['chat','forum','show','fic'])assert.ok(doc.querySelector('.ex-'+type));
  assert.equal(doc.querySelectorAll('.ex-fallback').length,0);assert.ok(doc.textContent.includes('共同解释'));
  const bubbles=doc.querySelectorAll('.ex-bubble');assert.equal(getComputedStyle(bubbles[0]).maxWidth,'79%');assert.equal(getComputedStyle(bubbles[0]).fontSize,'12px');
  assert.equal(doc.querySelectorAll('.ex-chat-avatar').length,2);assert.equal(doc.querySelectorAll('img').length,0);
  assert.equal(getComputedStyle(doc.querySelector('.ex-chat-avatar')).width,'22px');
});


test('模型省略闭合、使用扩展材料或格式变体时逐块恢复，不让其余材料丢失排版',async()=>{
  const {renderExtraLayout,parseExtraLayout}=await import('../js/extra-layout.js');
  const text=`# 现场记录
【节目】
环节｜互猜习惯｜你接过答题器。
字幕｜回答正确
郁黎安｜我记得。
弹幕｜只关心晚饭｜这题怎么记得这么清楚？
【场景】
你转过头看他。
【/】
**【聊天记录】**
会话 │ 他的工作群
手机主人｜郁黎安
我｜不爱画直线｜已经到了。
他｜钢结构不背锅｜收到。
【备忘录】
标题｜周三的安排
时间｜今天 01:23
1. 提前出门。
2. 带上热茶。
【／】
【同人文】
标题｜下班以后
作者｜夜航编辑
正文｜林舟收起了信，许秋先移开目光。
【/同人文】
[评论区]
#1｜只关心晚饭｜今天｜这段像真的。
[/评论区]`;
  const out=renderExtraLayout(text);
  for(const cls of ['show','chat','note','fic','forum'])assert.ok(out.querySelector('.ex-'+cls),cls);
  for(const phrase of ['你接过答题器','我记得','你转过头','已经到了','钢结构不背锅','提前出门','带上热茶','许秋先移开目光','这段像真的'])assert.ok(out.textContent.includes(phrase),phrase);
  assert.equal(out.querySelector('.ex-fallback'),null);assert.equal(parseExtraLayout(text).filter(b=>b.recovered).length,2);
  assert.equal(out.querySelector('img,script,a'),null);
});

test('热评可省略时间、点赞带标签并换行写内容；未知栏目与昵称不吞字',async()=>{
  const {renderExtraLayout}=await import('../js/extra-layout.js');
  const out=renderExtraLayout(`【论坛】
标题｜施工现场
#1｜钢结构不背锅｜今日14:13｜先把图纸看完。
热评｜#4｜不喝蜂蜜水｜点赞 89｜

划重点：他亲自端了热茶。
【/】
【聊天】
会话｜工作群
备注｜钢结构不背锅｜周既白
钢结构不背锅｜14:18｜明天见。
【/】
【同人】
作者的话｜这个结尾留给你们。
正文｜林舟没有回头。
【/】`);
  const hot=out.querySelectorAll('.ex-post')[1];assert.ok(hot.querySelector('.hot'));assert.equal(hot.querySelector('.ex-author').textContent,'不喝蜂蜜水');
  assert.equal(hot.querySelector('.ex-likes').textContent,'赞 89');assert.ok(hot.querySelector('.ex-body').textContent.includes('他亲自端了热茶'));
  assert.equal(out.querySelector('.ex-bubble').textContent,'明天见。');assert.equal(out.querySelector('.ex-chat-note').textContent,'钢结构不背锅 · 周既白');assert.ok(out.querySelector('.ex-fic .ex-callout').textContent.includes('作者的话'));assert.ok(out.textContent.includes('这个结尾留给你们'));
});

test('报告撰写口吻与收报告现场、手机阅读人称、同人内外人称同时进入最终指令',async()=>{
  const {buildExtraContext,builtinTemplates}=await import('../js/fanwai.js');
  const {story}=await seedStory();story.cards=[{name:'未登场的同事',initial:'工程师，讲话精确'}];
  const chapters=[{no:1,id:'chapter-one',title:'初次见面',text:'你收到他留的便条。'}];
  const make=(layout,cast)=>buildExtraContext(story,{chapters,anchorNo:1,template:builtinTemplates().find(t=>t.layout===layout),cast});
  const cast={version:3,protagonist:{kind:'self',name:'林舟'},owner:{kind:'character',name:'许秋'}};
  const chat=make('chat',cast);assert.ok(chat.system.includes('以“你”代指玩家主角'));assert.ok(chat.system.includes('先写你在何种场景'));assert.ok(chat.system.includes('网名或备注'));
  assert.ok(chat.info.cards.includes('未登场的同事'));assert.ok(chat.system.includes('正文尚未出场'));assert.ok(chat.info.parts.find(p=>p.label==='当前叙事修订（优先于旧模板冲突条款）').text.endsWith('必须有看到手机的场景。'));
  const mixed=make('chat',{...cast,owner:{kind:'mixed'}});assert.ok(mixed.info.parts.find(p=>p.label==='当前叙事修订（优先于旧模板冲突条款）').text.endsWith('分别标明各手机主人。'));
  const report=make('report',{...cast,subject:cast.owner,reporter:{kind:'character',name:'未登场的同事'}});
  assert.ok(report.system.includes('开篇必须先写“你”收到'));assert.ok(report.system.includes('以撰写人自己的口吻'));assert.ok(report.system.includes('不能写进可见报告'));assert.ok(report.system.includes('自行判断被报告人是否在场'));assert.ok(report.system.includes('若他没看到则不强加读后反应'));
  assert.ok(!report.system.includes('证据注明素材章节或原文短句'));assert.ok(!report.system.includes('章节及具体证据'));
  const fic=make('fic',{...cast,partner:cast.owner});assert.ok(fic.system.includes('同人作品内部以第三人称'));assert.ok(fic.system.includes('现实场景必须以“你”'));assert.ok(fic.system.includes('甚至亲自写同人'));assert.ok(fic.info.cards.includes('未登场的同事'));
});

test('已保存第三版模板升级口吻但不删除自定义内容，旧番外重写仍收到最新修订',async()=>{
  const {getTemplates,buildExtraContext}=await import('../js/fanwai.js');
  const {story}=await seedStory();
  const oldText='我补充的要求。证据注明素材章节或原文短句，不能为凑分捏造正史。';
  await db.kvSet('fwPlaybooksV1',true);await db.kvSet('fwTemplates',[{id:'playbook-report',name:'恋爱脑报告',layout:'report',playbookRevision:3,text:oldText}]);
  const list=await getTemplates();assert.equal(list[0].playbookRevision,5);assert.ok(list[0].text.startsWith('我补充的要求。'));assert.ok(!list[0].text.includes('证据注明素材章节或原文短句'));
  assert.ok(list[0].text.includes('开篇必须先写'));assert.equal((await getTemplates())[0].text,list[0].text);
  const ctx=buildExtraContext(story,{chapters:[],anchorNo:0,template:{name:'恋爱脑报告',layout:'report',text:oldText}});
  assert.ok(ctx.info.parts.find(p=>p.label==='当前叙事修订（优先于旧模板冲突条款）').text.includes('绝不能写进可见报告'));assert.equal(ctx.info.parts.at(-1).label,'最终输出要求');
});

test('恋综对白在无外层标记和场景内均排版，片段与弹幕保持发生顺序',async()=>{
  const {renderExtraLayout}=await import('../js/extra-layout.js');
  const text=`你们装作初次见面的嘉宾。

对白 | 许秋 | （放下茶杯）“你做什么工作？”

你转过身，把杯子推过去。

【场景】
对白｜你｜“写字。”
字幕｜这个回答有点敷衍
观察室｜今天也不交稿｜他刚刚在笑。
【/】
【节目】
环节｜答案揭晓｜片段之前
弹幕｜快门比嘴快｜弹幕在这里
对白｜许秋｜“我知道。”
规则｜收工｜片段之后
【/】`;
  const out=renderExtraLayout(text,{layout:'show'});root.append(out);
  assert.equal(out.querySelectorAll('.ex-show-dialogue').length,3);
  for(const s of ['你们装作初次见面','你转过身','这个回答有点敷衍','他刚刚在笑','我知道'])assert.ok(out.textContent.includes(s));
  assert.ok(!out.textContent.includes('对白｜'));assert.ok(!out.textContent.includes('对白 |'));
  const main=out.querySelector('.ex-show').textContent;assert.ok(main.indexOf('片段之前')<main.indexOf('弹幕在这里'));assert.ok(main.indexOf('弹幕在这里')<main.indexOf('我知道'));assert.ok(main.indexOf('我知道')<main.indexOf('片段之后'));
  assert.equal(getComputedStyle(out.querySelector('.ex-danmu')).overflow,'visible');
  const novel=renderExtraLayout('对白｜甲｜这是小说里引用的格式。');assert.equal(novel.querySelector('.ex-show-dialogue'),null);
});

test('同人每篇评论嵌在本篇正文下面，独立论坛仍是独立帖子',async()=>{
  const {renderExtraLayout}=await import('../js/extra-layout.js');
  const text=['第一篇','第二篇','第三篇'].map((name,i)=>`【同人】\n标题｜${name}\n正文｜故事${i}\n【/】\n【评论区】\n标题｜${name}评论区\n#1｜读者${i}｜今天｜评论${i}\n【/】`).join('\n')+'\n【场景】\n你把手机递了过去。\n【/】\n【论坛】\n标题｜独立吃瓜帖\n楼主｜另一个人｜今天｜另一个话题\n【/】';
  const out=renderExtraLayout(text);root.append(out);
  assert.equal(out.querySelectorAll('.ex-fic').length,3);assert.equal(out.querySelectorAll('.ex-fic > .ex-fic-comments').length,3);
  [...out.querySelectorAll('.ex-fic')].forEach((fic,i)=>{assert.ok(fic.querySelector('.ex-fic-text').textContent.includes('故事'+i));assert.ok(fic.querySelector('.ex-fic-comments').textContent.includes('评论'+i));assert.equal(fic.querySelector('.ex-fic-comments .ex-eyebrow'),null);assert.ok(!fic.querySelector('.ex-fic-comments').classList.contains('ex-block'));});
  assert.equal(out.querySelectorAll(':scope > .ex-forum').length,1);assert.ok(out.querySelector(':scope > .ex-forum').textContent.includes('独立吃瓜帖'));
});

test('报告内聊天比普通聊天更小，字号不被放大的正文覆盖，强调与台词仍保留',async()=>{
  const {renderExtraLayout}=await import('../js/extra-layout.js');
  const text='【聊天】\n会话｜证据\n我｜截稿不交稿｜“**我记得**。”\n他｜快门比嘴快｜行。\n【/】';
  const host=document.createElement('div');host.className='gm';host.style.fontSize='28px';root.append(host);
  const report=renderExtraLayout(text,{reportMode:true}),chat=renderExtraLayout(text);host.append(report,chat);
  assert.equal(getComputedStyle(report.querySelector('.ex-bubble')).fontSize,'12px');assert.equal(getComputedStyle(chat.querySelector('.ex-bubble')).fontSize,'13px');
  assert.equal(getComputedStyle(report.querySelector('.ex-chat-head')).fontSize,'12px');assert.ok(report.querySelector('.ex-bubble .dialogue-text strong'));assert.ok(report.textContent.includes('截稿不交稿'));
});

test('三篇大跨度同人与所有番外网名、手机末尾未读彩蛋写入指令并迁移旧模板',async()=>{
  const {buildExtraContext,builtinTemplates,getTemplates}=await import('../js/fanwai.js');
  const {story}=await seedStory();const make=layout=>buildExtraContext(story,{chapters:[],anchorNo:0,template:builtinTemplates().find(t=>t.layout===layout)});
  const fic=make('fic');assert.ok(fic.system.includes('每次必须恰好三篇'));assert.ok(fic.system.includes('至少三个维度拉开距离'));assert.ok(fic.system.includes('用户指定题材时遵守指定'));assert.ok(fic.system.includes('故意OOC'));assert.ok(fic.system.includes('紧接该【同人】块'));
  const chat=make('chat');assert.ok(chat.system.includes('你没有看到的记录'));assert.ok(chat.system.includes('主角尚不知道'));assert.ok(chat.system.includes('不把它变成已发生的正史'));
  for(const template of [...builtinTemplates(),{name:'自定义',text:'写一个日常'}]){
    const ctx=buildExtraContext(story,{chapters:[],anchorNo:0,template});assert.ok(ctx.system.includes('所有番外的网名与备注'));assert.ok(ctx.system.includes('脑洞大'));
  }
  await db.kvSet('fwPlaybooksV1',true);await db.kvSet('fwTemplates',[{id:'playbook-fic',name:'我跟你的同人文',playbookRevision:4,text:'保留我的要求。写2—3篇差异明显的网友同人及本人读后现场'}]);
  const list=await getTemplates();assert.equal(list[0].playbookRevision,5);assert.ok(list[0].text.startsWith('保留我的要求'));assert.ok(!list[0].text.includes('写2—3篇'));assert.ok(list[0].text.includes('每次必须恰好三篇'));assert.equal((await getTemplates())[0].text,list[0].text);
});

test('实际番外阅读按保存的恋综形式修复没有节目块的对白，原文切换保留所有字符',async()=>{
  const {story}=await seedStory();const text='# 开场\n\n你端起杯子。\n\n对白｜许秋｜“我来晚了吗？”\n\n你摇了摇头。';
  await db.put('extras',{id:'loose-show',storyId:story.id,tplName:'一起参加恋综',layout:'show',anchorNo:1,cur:0,versions:[{id:'v1',text,status:'done',layoutVersion:1}]});
  const dispose=await extras.render(root,{id:story.id,extraId:'loose-show'});
  try{assert.ok(root.querySelector('.ex-show-dialogue'));assert.ok(root.textContent.includes('你摇了摇头'));button('原文').click();assert.equal(root.querySelector('.extra-raw').textContent,text);button('排版').click();assert.ok(root.querySelector('.ex-show-dialogue'));}finally{dispose();}
});

test('已存档思考标签在正文和番外原文/排版阅读中隐藏，原始存档仍保留',async()=>{
  const {story,nodes}=await seedStory();
  const raw='<think>HIDDEN_SECRET\n【选项】\nA. 错误\nB. 错误</think># 门口\n你打开了门。\n【选项】\nA. 进去\nB. 等待';
  nodes[1].text=raw;await db.put('nodes',nodes[1]);
  const dispose=await play.render(root,{id:story.id});
  try {assert.ok(!root.textContent.includes('HIDDEN_SECRET'));assert.ok(root.textContent.includes('你打开了门'));assert.equal((await db.get('nodes',nodes[1].id)).text,raw);}finally{dispose();}
  await db.put('extras',{id:'tagged-extra',storyId:story.id,tplName:'他的聊天记录',layout:'chat',anchorNo:1,cur:0,versions:[{id:'v1',text:'<think>EXTRA_SECRET</think># 手机\n【聊天】\n我｜许秋｜收到。\n【/】',layoutVersion:1,status:'done'}]});
  root.replaceChildren();const end=await extras.render(root,{id:story.id,extraId:'tagged-extra'});
  try{assert.ok(!root.textContent.includes('EXTRA_SECRET'));assert.ok(root.querySelector('.ex-bubble'));button('原文').click();assert.ok(!root.querySelector('.extra-raw').textContent.includes('EXTRA_SECRET'));assert.ok((await db.get('extras','tagged-extra')).versions[0].text.includes('EXTRA_SECRET'));}finally{end();}
});

test('正文限流只发送一次，重试按钮冷却并且重新进页面仍有效', async () => {
  const { story } = await seedStory();
  let calls = 0;
  globalThis.fetch = async () => { calls++; return Response.json({ error: { status: 'RESOURCE_EXHAUSTED' } }, { status: 429 }); };
  let dispose = await play.render(root, { id: story.id });
  try {
    root.querySelector('.options [data-choice]').click();
    button('发送').click();
    await wait(() => calls === 1 && !dispose.busy());
    assert.ok(root.textContent.includes('模型容量紧张，请稍后手动重试或换模型'));
    const retry = () => [...root.querySelectorAll('button')].find((b) => b.textContent.startsWith('重试（'));
    assert.ok(retry()?.disabled);
    retry().click();
    assert.equal(calls, 1);
    dispose();
    root.replaceChildren();
    dispose = await play.render(root, { id: story.id });
    assert.ok(retry()?.disabled);
    const { getRequestLog } = await import('../js/cost.js');
    assert.deepEqual((await getRequestLog(story.id)).map((r) => [r.posts, r.status]), [[1, 429]]);
  } finally { dispose(); }
});

test('未标记的回复在手动确认前不入档，确认后接回原章节，无重复调用或记账',async()=>{
  const {story}=await seedStory();const raw="I'm drafting the next scene.\n临时标记";let calls=0;
  globalThis.fetch=async()=>{calls++;return new Response(JSON.stringify({choices:[{message:{content:raw},finish_reason:'stop'}],usage:{prompt_tokens:10,completion_tokens:15}}),{headers:{'Content-Type':'application/json'}});};
  const dispose=await play.render(root,{id:story.id});
  try{root.querySelector('.options [data-choice]').click();button('发送').click();await wait(()=>!dispose.busy()&&calls===1);
    const updated=await db.get('stories',story.id);const n=await db.get('nodes',updated.headId);
    assert.equal(n.text,'');assert.equal(n.error.kind,'output_format');assert.equal(n.error.detail,raw);assert.ok(root.textContent.includes('回复缺少正文标记'));
    assert.ok(!root.querySelector('.gm').textContent.includes('临时标记'));
    const ctx=buildContext(updated,[n]);assert.ok(!ctx.messages.some(m=>m.content.includes('drafting')));
    button('接回本次回复',root).click();
    let preview=document.querySelector('[role=dialog]');
    assert.equal(preview.querySelector('textarea').value,raw);
    button('取消',preview).click();
    assert.equal((await db.get('nodes',n.id)).text,'');
    button('接回本次回复',root).click();
    preview=document.querySelector('[role=dialog]');
    const recovered='# 找到地址\n\n你展开了旧地图。';
    preview.querySelector('textarea').value=recovered;
    const {getUsageLog}=await import('../js/cost.js');
    const usageBefore=await getUsageLog(story.id);
    button('保存为本章',preview).click();
    await wait(()=>!dispose.busy()&&root.textContent.includes('你展开了旧地图'));
    const saved=await db.get('nodes',n.id);
    assert.equal(saved.text,recovered);assert.equal(saved.status,'done');assert.equal(saved.error,null);
    assert.equal((await db.get('stories',story.id)).lastTitle,'找到地址');
    assert.ok(buildContext(updated,[saved]).messages.some(m=>m.content.includes('你展开了旧地图')));
    assert.deepEqual(await getUsageLog(story.id),usageBefore);
    assert.equal(calls,1);
  }finally{dispose();}
});

test('旧版被误拦的番外可以接回到原版本，续写前文与截断状态保留',async()=>{
  const {story}=await seedStory();
  const text='# 楼下\n\n你把钥匙留在门口。';
  await db.put('extras',{id:'recover-extra',storyId:story.id,tplName:'番外',cur:0,versions:[
    {id:'v1',text,status:'partial',error:{kind:'output_format',detail:'<think>HIDDEN</think>楼道的灯忽然亮了。',finish:'length'}},
    {id:'v2',text:'另一个版本',status:'done'}
  ]});
  const dispose=await extras.render(root,{id:story.id,extraId:'recover-extra'});
  try{
    button('接回本次回复',root).click();
    const preview=document.querySelector('[role=dialog]');
    assert.equal(preview.querySelector('textarea').value,'楼道的灯忽然亮了。');
    button('保存到当前版本',preview).click();
    await wait(()=>!dispose.busy()&&root.textContent.includes('楼道的灯忽然亮了。'));
    const saved=await db.get('extras','recover-extra');
    assert.equal(saved.versions[0].text,text+'\n\n楼道的灯忽然亮了。');
    assert.equal(saved.versions[0].status,'partial');
    assert.equal(saved.versions[0].error,null);
    assert.equal(saved.versions[1].text,'另一个版本');
    assert.equal(requests.length,0);
  }finally{dispose();}
});

test('选项框内独立编辑，正文页内出戏连聊两轮，确认结论后手动继续', async () => {
  const {story} = await seedStory();
  let dispose = await play.render(root,{id:story.id});
  try {
    const edit = root.querySelector('[aria-label="修改选项 B"]');
    const option = root.querySelector('[data-choice=B]');
    assert.equal(edit.parentElement, option.parentElement);
    assert.equal(getComputedStyle(edit).width, '34px');
    edit.click();
    assert.equal(option.getAttribute('aria-pressed'), 'false');
    document.querySelector('[role="dialog"] textarea').value = '把信交给同伴';
    button('保存', document.querySelector('[role="dialog"]')).click();
    await wait(() => root.querySelector('[data-choice=B]')?.textContent.includes('把信交给同伴'));

    root.querySelector('[data-choice=B]').click();
    const input = root.querySelector('.input-shell textarea');
    root.querySelector('[aria-label=出戏]').click();
    const panel = root.querySelector('.composer .ooc-panel');
    const oocInput = panel.querySelector('textarea');
    const oocSend = () => panel.querySelector('[aria-label="发送场外消息"]').click();
    assert.equal(panel.hidden, false);
    assert.ok(root.querySelector('.feed').textContent.includes('林舟已经毕业'));
    assert.equal(root.querySelector('[data-choice=B]').getAttribute('aria-pressed'), 'true');
    assert.equal(input.value, 'B');
    responses.push('建议先讨论误会原因，不发生新事件。', '他暂时还不知道真相。');
    oocInput.value = '场外讨论专用文字'; oocSend();
    await wait(() => requests.length === 1 && !dispose.busy());
    assert.equal(oocInput.placeholder, '场外讨论…');
    assert.ok(panel.textContent.includes('建议先讨论误会原因'));
    assert.ok(!root.querySelector('.feed').textContent.includes('场外讨论专用文字'));
    assert.ok(requests[0].body.messages[0].content.includes('场外模式'));
    assert.ok(!requests[0].body.messages[0].content.includes('【输出格式】'));
    oocInput.value = '那就先讲讲他的动机'; oocSend();
    await wait(() => requests.length === 2 && !dispose.busy());
    assert.equal(root.querySelector('[aria-label=出戏]').getAttribute('aria-checked'), 'true');

    button('带结论回正文').click();
    const dialog = document.querySelector('[role=dialog]');
    assert.ok(dialog.querySelector('textarea').value.includes('他暂时还不知道真相'));
    dialog.querySelector('textarea').value = '下一轮只写试探，不公开真相。';
    button('确认并回正文', dialog).click();
    await wait(() => panel.hidden && root.textContent.includes('下一轮只写试探'));
    assert.equal(requests.length, 2);
    assert.equal(input.value, 'B');

    dispose(); root.replaceChildren(); dispose = await play.render(root,{id:story.id});
    assert.ok(root.textContent.includes('下一轮只写试探'));
    root.querySelector('textarea').value = 'AB';
    button('发送').click();
    await wait(() => requests.length === 3 && !dispose.busy());
    const sent = requests[2].body.messages;
    assert.ok(sent.at(-1).content.includes('（查看地图）\n（把信交给同伴）'));
    assert.ok(sent.at(-1).content.includes('下一轮只写试探'));
    assert.ok(!JSON.stringify(sent).includes('场外讨论专用文字'));
    assert.ok(!JSON.stringify(sent).includes('B. 收好信件'));
    assert.equal((await db.get('stories',story.id)).oocHandoff, undefined);
  } finally { dispose(); }
});

test('快捷菜单显示文风状态，弹层只选主文风，记住从故事规则选择的子项', async () => {
  const {story} = await seedStory();
  await db.kvSet('packs', [{id:'style-a',name:'龙族文风预设',kind:'preset'},{id:'style-b',name:'另一个文风',kind:'preset'},{id:'world',name:'世界书',kind:'lore'}]);
  await saveModules([
    {id:'a1',pack:'style-a',name:'甲文风',text:'文风甲规则',mode:'always'},
    {id:'a2',pack:'style-a',name:'乙文风',text:'文风乙规则',mode:'always',defaultOn:false},
    {id:'b1',pack:'style-b',name:'其他写法',text:'其他写法规则',mode:'always'},
  ]);
  let dispose = await play.render(root,{id:story.id});
  const chip = () => root.querySelector('.play-tools-panel [aria-haspopup=dialog]');
  const show = async () => {
    root.querySelector('.play-tools-trigger').click();
    chip().click();
    assert.ok(root.querySelector('.play-tools-panel').hidden);
    await wait(() => document.querySelector('[aria-label=主文风]'));
    return document.querySelector('[role=dialog]');
  };
  const selectPreset = val => {
    const select = document.querySelector('[aria-label=主文风]');
    select.value = val;
  };
  const save = async (s) => {
    button('保存',s).click();
    await wait(() => !document.querySelector('[role=dialog]'));
  };
  try {
    assert.equal(chip().querySelector('.play-tools-value').textContent, '关');
    let s = await show();
    assert.equal(s.querySelector('[aria-label=主文风] option[value=world]'), null);
    selectPreset('style-a');
    assert.equal(s.querySelectorAll('input[type=checkbox]').length, 0);
    await save(s);
    assert.equal(chip().querySelector('.play-tools-value').textContent, '龙族文风预设');
    const stored = await db.get('stories', story.id);
    assert.deepEqual([stored.modules.a1, stored.modules.a2], [true, true]);
    await db.put('stories', {...stored, modules: {...stored.modules, a2: false}});
    s = await show(); selectPreset(''); await save(s);
    assert.equal(chip().querySelector('.play-tools-value').textContent, '关');
    s = await show(); selectPreset('style-b'); await save(s);
    s = await show(); selectPreset('style-a'); await save(s);
    assert.equal(chip().querySelector('.play-tools-value').textContent, '龙族文风预设');
    button('继续').click();
    await wait(() => requests.length === 1 && !dispose.busy());
    assert.ok(requests[0].body.messages[0].content.includes('文风甲规则'));
    assert.ok(!requests[0].body.messages[0].content.includes('文风乙规则'));
    dispose(); root.replaceChildren(); dispose = await play.render(root,{id:story.id});
    s = await show();
    assert.ok(s.textContent.includes('上一轮实发 · 龙族文风预设 · 1 项'));
    assert.ok(!s.textContent.includes('甲文风'));
    button('取消',s).click();
    const latest = await db.get('stories', story.id);
    await db.put('stories', {...latest, modules: {...latest.modules, b1:true}});
    root.querySelector('.play-tools-trigger').click();
    assert.equal(chip().querySelector('.play-tools-value').textContent, '已开 2 套');
  } finally { dispose(); }
});

test('出戏后台生成重新打开时在正文内接回，章节和选项一直可见', async () => {
  const story = await seedRelayExtra();
  let offline = true;
  const calls = extraRelayMock(() => {
    if (offline) throw new TypeError('offline');
    return extraSSE('接回的场外回复。');
  });
  let dispose = await play.render(root,{id:story.id});
  try {
    root.querySelector('[aria-label=出戏]').click();
    root.querySelector('.ooc-panel textarea').value = '这段角色动机是什么？';
    root.querySelector('[aria-label="发送场外消息"]').click();
    await wait(() => button('接回后台生成', root.querySelector('.ooc-panel')) && !dispose.busy());
    assert.ok(root.querySelector('.feed [data-choice=A]'));
    dispose(); root.replaceChildren(); offline = false;
    dispose = await play.render(root,{id:story.id});
    const panel = root.querySelector('.ooc-panel');
    assert.equal(panel.hidden, false);
    await wait(() => panel.textContent.includes('接回的场外回复') && !dispose.busy());
    assert.ok(root.querySelector('.feed [data-choice=A]'));
    assert.equal(calls.filter(c => c.method === 'POST').length, 1);
    assert.ok(!calls.some(c => c.method === 'DELETE'));
  } finally { dispose(); }
});

test('游玩页连续两轮写入缓存用量，花费可查看真实命中数', async () => {
  const {story} = await seedStory();
  await db.put('connections', { id:'qa-conn', format:'anthropic', apiKey:'fixture-key', model:'claude-sonnet-4-6', promptCache:true, stream:false });
  globalThis.fetch = async (url, init) => {
    assert.equal(url, 'https://api.anthropic.com/v1/messages');
    requests.push({body:JSON.parse(init.body)});
    const hit = requests.length === 2;
    return Response.json({ content:[{ type:'text', text:'[MOYU_FINAL]\n# 下一章\n\n故事继续。\n[/MOYU_FINAL]' }], stop_reason:'end_turn',
      usage:{ input_tokens:500, cache_read_input_tokens:hit ? 4100 : 0, cache_creation_input_tokens:hit ? 0 : 4100, output_tokens:36 } });
  };
  const dispose = await play.render(root, {id:story.id});
  try {
    for (let turns = 1; turns <= 2; turns++) {
      button('继续',root).click();
      await wait(() => requests.length === turns && !dispose.busy());
    }
    assert.deepEqual(requests[0].body.system[0], requests[1].body.system[0]);
    const rows = await db.kvGet('usageLog',[]);
    assert.deepEqual(rows.map(x => [x.input,x.cached,x.written,x.cacheMode]),[[4600,0,4100,'claude'],[4600,4100,0,'claude']]);
    root.querySelector('[aria-label="更多"]').click();
    await wait(() => document.querySelector('.menu-list'));
    [...document.querySelectorAll('.menu-list button')].find(b => b.firstChild.textContent === '花费').click();
    await wait(() => document.querySelector('[role="dialog"] .sb')?.textContent.includes('命中 4.1千'));
  } finally { dispose(); }
});

test('讨论回复与整理草稿通过服务器接回，分开保存且只请求原任务', async () => {
  const story = await seedRelayExtra();
  const d = newDiscussion(story.id,story.title);
  await saveDiscussion(d);
  let offline = true;
  let total = 0;
  const calls = extraRelayMock(() => {
    if (offline) throw new TypeError('offline');
    return extraSSE(total === 1 ? '接回的完整讨论。' : '{"changes":[{"target":"rules","text":"让对话自然"}]}');
  });
  const fetchMock = globalThis.fetch;
  globalThis.fetch = (url, init) => { if (url.endsWith('/jobs')) total++; return fetchMock(url,init); };
  let dispose = await discussion.render(root,{id:d.id});
  try {
    root.querySelector('textarea').value = '看看这一章的人设';
    button('发送',root).click();
    await wait(() => button('接回后台生成',root) && !dispose.busy());
    assert.equal(total,1);
    dispose(); root.replaceChildren(); offline = false;
    dispose = await discussion.render(root,{id:d.id});
    await wait(async () => (await getDiscussion(d.id)).messages.at(-1)?.content === '接回的完整讨论。');
    assert.equal(total,1);
    offline = true;
    button('整理成修改',root).click();
    await wait(() => button('接回',root));
    await wait(async () => (await db.kvGet('background.discussion.'+d.id+'.changes',null))?.state === 'pending');
    dispose(); root.replaceChildren(); offline = false;
    dispose = await discussion.render(root,{id:d.id});
    await wait(() => button('查看待写回的修改',root));
    assert.equal(total,2);
    assert.ok(calls.every(c => c.method !== 'DELETE'));
    assert.equal((await db.get('stories',story.id)).rules,'保持设定');
    button('查看待写回的修改',root).click();
    await wait(() => document.querySelector('[role=dialog] .chg-text'));
    assert.equal(document.querySelector('.chg-text').value,'让对话自然');
    button('关闭',document.querySelector('[role=dialog]')).click();
  } finally { dispose(); }
});

const newStoryFixture = {
  title: '潮汐港', world: '港城由行会管理。', opening: '清晨，雾潮淹过码头。', rulesExtra: '只写主角亲历的事。',
  protagonist: { name: '阿岚', gender: '男', note: '主角是灯塔学徒。' },
  cards: [
    { name: '白棠', aliases: ['船长', '白师傅'], core: true, initial: '白棠不知道灯塔信号的含义。', base: '说话简短。' },
    { name: '周衡', core: false, initial: '守仓人。' },
  ],
};

test('讨论生成新故事一次请求，审阅并分别保存世界、主角和 NPC', async () => {
  const { story: existing } = await seedStory();
  const d = newDiscussion(existing.id, '讨论新档');
  d.messages = [{ role: 'user', content: '讨论一个港城故事。' }, { role: 'assistant', content: '从灯塔学徒开局。' }];
  await saveDiscussion(d);
  responses.push(JSON.stringify(newStoryFixture));
  const dispose = await discussion.render(root, { id: d.id });
  try {
    const generate = button('生成新故事', root);
    generate.click();
    generate.click();
    await wait(() => document.querySelector('[aria-label="角色卡草稿"]'));
    const dialog = document.querySelector('[role=dialog]');
    assert.equal(requests.length, 1);
    assert.match(requests[0].body.messages.at(-1).content, /必须返回 world、protagonist 和 cards/);
    assert.equal((await db.all('stories')).length, 1);
    assert.equal(dialog.querySelector('[aria-label="世界设定"]').value, newStoryFixture.world);
    assert.equal(dialog.querySelector('[aria-label="主角设定"]').value, newStoryFixture.protagonist.note);
    const cards = [...dialog.querySelectorAll('[aria-label="角色卡草稿"] details')];
    assert.equal(cards.length, 2);
    cards[0].open = true;
    cards[0].querySelector('[aria-label="初始设定"]').value += ' 开局时站在雾里。';
    dialog.querySelector('[aria-label="主角设定"]').value += ' 熟悉潮汐。';
    button('创建', dialog).click();
    await wait(() => location.hash.startsWith('#/play/'));
    const saved = (await db.all('stories')).find(s => s.id !== existing.id);
    assert.equal(saved.world, newStoryFixture.world);
    assert.equal(saved.opening, newStoryFixture.opening);
    assert.ok(saved.rules.endsWith(newStoryFixture.rulesExtra));
    assert.equal(saved.protagonist.name, '阿岚');
    assert.equal(saved.protagonist.gender, '男');
    assert.match(saved.protagonist.note, /熟悉潮汐/);
    assert.deepEqual(saved.cards.map(c => [c.name, c.aliases, c.core]), [['白棠', '船长、白师傅', true], ['周衡', '', false]]);
    assert.equal(new Set(saved.cards.map(c => c.id)).size, 2);
    assert.match(saved.cards[0].initial, /站在雾里/);
    const context = buildContext(saved, []);
    assert.match(context.system, /玩家扮演的“你”/);
    assert.match(context.system, /白棠不知道灯塔信号/);
    assert.doesNotMatch(context.system, /守仓人/);
    assert.deepEqual(await db.get('stories', existing.id), existing);
    assert.equal(requests.length, 1);
  } finally { dispose(); location.hash = ''; }
});

test('旧版混合草稿保留原文，用户主动重新整理后才发新请求', async () => {
  const d = newDiscussion('', '讨论新档');
  d.messages = [{ role: 'user', content: '讨论开场。' }, { role: 'assistant', content: '从港口开始。' }];
  await saveDiscussion(d);
  const key = 'background.discussion.' + d.id + '.story';
  const old = { id: 'old-draft', state: 'done', text: JSON.stringify({ title: '旧草稿', world: '设定和人设混在一起。' }) };
  await db.kvSet(key, old);
  const dispose = await discussion.render(root, { id: d.id });
  try {
    await wait(() => button('查看新故事草稿', root));
    button('查看新故事草稿', root).click();
    await wait(() => document.querySelector('[aria-label="模型返回的草稿"]'));
    assert.equal(document.querySelector('[aria-label="模型返回的草稿"]').value, old.text);
    button('关闭', document.querySelector('[role=dialog]')).click();
    assert.deepEqual(await db.kvGet(key), old);
    assert.equal(requests.length, 0);
    assert.equal((await db.all('stories')).length, 0);
    button('查看新故事草稿', root).click();
    await wait(() => button('重新整理'));
    responses.push(JSON.stringify(newStoryFixture));
    button('重新整理').click();
    await wait(() => document.querySelector('[aria-label="角色卡草稿"]'));
    assert.equal(requests.length, 1);
    assert.equal((await db.all('stories')).length, 0);
  } finally { dispose(); }
});

test('拆卡离页后可接回原任务，草稿审阅之前原角色列表不变', async () => {
  const story = await seedRelayExtra();
  let offline = true;
  const calls = extraRelayMock(() => {
    if (offline) throw new TypeError('offline');
    return extraSSE('[{"name":"阿文","initial":"入职设计公司","core":true}]');
  });
  let dispose = await chars.render(root,{id:story.id});
  const key = 'background.characters.'+story.id+'.split';
  try {
    button('让 AI 从设定和剧情里拆角色卡',root).click();
    await wait(async () => (await db.kvGet(key,null))?.state === 'pending');
    assert.ok(!JSON.stringify(await db.kvGet(key,null)).includes('virtual-key'));
    dispose(); root.replaceChildren(); offline = false;
    dispose = await chars.render(root,{id:story.id});
    await wait(() => button('查看草稿',root));
    assert.deepEqual((await db.get('stories',story.id)).cards,[]);
    assert.equal(calls.filter(c=>c.method==='POST').length,1);
    assert.equal(calls.filter(c=>c.method==='DELETE').length,0);
    button('查看草稿',root).click();
    await wait(() => button('添加选中的'));
    button('添加选中的').click();
    await wait(async () => (await db.get('stories',story.id)).cards[0]?.name === '阿文' && !await db.kvGet(key,null));
  } finally { dispose(); }
});

test('番外自动人物在界面预告首位角色卡，生成快照保存该人物', async () => {
  const {story} = await seedStory();
  story.cards = [{id:'other',name:'配角'},{id:'lead',name:'首位常驻',core:true}];
  await db.put('stories',story);
  const dispose = await extras.render(root,{id:story.id});
  try {
    button('✦ 写一篇番外',root).click();
    await wait(() => document.querySelector('[aria-label=视角角色]'));
    const owner = document.querySelector('[aria-label=视角角色]');
    assert.equal(owner.value,'');
    assert.equal(owner.selectedOptions[0].textContent,'自动安排 · 首位常驻');
    button('开始写').click();
    await wait(async () => (await db.extrasOf(story.id)).length === 1);
    const [saved] = await db.extrasOf(story.id);
    assert.equal(saved.pov,'首位常驻');
    assert.equal(saved.cast.owner.cardId,'lead');
  } finally { dispose?.(); }
});

test('设置的两个备份导入入口均可选已有的 .moyu 文件', async () => {
  await settings.render(root, { section: '' });
  for (const label of ['导入备份', '导入完整迁移包']) {
    button(label, root).click();
    const input = document.querySelector('body > input[type="file"]');
    assert.ok(input);
    assert.equal(input.hasAttribute('accept'), false);
    Object.defineProperty(input, 'files', { value: [new File(['MOYU-MIGRATION-V1\n'], '旧存档.moyu')] });
    input.dispatchEvent(new Event('change'));
    await wait(() => document.getElementById('migration-password'));
    assert.equal(document.querySelector('.sheet .sh .t').textContent, '导入完整迁移包');
    button('取消', document.querySelector('.sheet')).click();
  }
});

test('完整迁移导出的弹窗显示字符数和要求', async () => {
  await settings.render(root, { section: '' });
  button('导出完整迁移包', root).click();
  const input = document.getElementById('migration-password');
  input.value = '12345678901';
  input.dispatchEvent(new Event('input'));
  assert.match(document.getElementById('migration-password-count').textContent, /已输入 11 个字符，至少需要 12 个/);
  assert.doesNotMatch(document.querySelector('.sheet').textContent, /null/);
});

async function configureMemory() {
  await db.put('connections', {
    id: 'qa-memory', format: 'openai', name: '独立记忆连接', model: 'memory-model',
    baseUrl: 'https://memory.qa.example/v1', apiKey: 'virtual-memory-key', stream: false,
  });
  await db.kvSet('memoryConn', 'qa-memory');
}

const archiveResponse = (changes = []) => ({
  summary: '林舟正式入职。', irreversible: [], items: [], threads: [], knowledge: [],
  offscreen: [], repeats: [], newCharacters: [], cards: {}, conflicts: [], unsure: [],
  protagonistChanges: changes,
});

test('全局选择适用于各故事档案，旧故事设置和失效的 API 不会触发回退', async () => {
  const { story } = await seedStory();
  story.memConnId = story.connectionId = 'qa-conn';
  await db.put('stories', story);
  await db.put('stories', { ...story, id: 'other', headId: 'other-a1' });
  await db.put('nodes', { id: 'other-a1', storyId: 'other', role: 'assistant', text: '另一个故事开始了。' });
  const disposeUnconfigured = await memory.render(root, { id: story.id });
  assert.ok(button('现在整理（1 章）', root).disabled);
  assert.ok(root.textContent.includes('未配置或连接不可用'));
  disposeUnconfigured();
  root.replaceChildren();
  await configureMemory();
  await db.kvSet('memoryConn', null);
  await settings.render(root, { section: 'connections' });
  const picker = root.querySelector('[aria-label="记忆整理 API"]');
  assert.ok(picker.closest('details').open);
  changeValue(picker, 'qa-memory');
  await wait(async () => (await db.kvGet('memoryConn')) === 'qa-memory');
  for (const id of [story.id, 'other']) {
    root.replaceChildren();
    const dispose = await memory.render(root, { id });
    try {
      responses.push(JSON.stringify(archiveResponse()));
      button('现在整理（1 章）', root).click();
      await wait(() => !!button('已是最新', root));
    } finally { dispose(); }
  }
  assert.equal(requests.length, 2);
  assert.ok(requests.every(({ url, body }) => url.startsWith('https://memory.qa.example/') && body.model === 'memory-model'));
  await db.del('connections', 'qa-memory');
  assert.equal(await resolveMemoryConnection(), null);
  root.replaceChildren();
  const disposeDeleted = await memory.render(root, { id: story.id });
  assert.match(root.textContent, /未配置或连接不可用/);
  assert.ok(button('重新整理最近一次', root).disabled);
  disposeDeleted();
});

test('达到故事整理频率后，同一份前情响应生成待审建议，保存前不影响主角卡', async () => {
  const { story } = await seedStory();
  story.memEvery = 1;
  story.connectionId = story.memConnId = 'qa-conn';
  await db.put('stories', story);
  await configureMemory();
  const disposePlay = await play.render(root, { id: story.id });
  try {
    responses.push('# 新职位\n\n林舟领到了设计部的正式工牌。' + options, JSON.stringify(archiveResponse([
      { field: 'identity', value: '设计部正式职员', evidence: [{ source: 'chapter:2', quote: '林舟领到了设计部的正式工牌。' }] },
      { field: 'identity', value: '重复的身份建议', evidence: [{ source: 'chapter:2', quote: '林舟领到了设计部的正式工牌。' }] },
      { field: 'abilities', value: '拥有未证实的权力', evidence: [{ source: 'chapter:2', quote: '小说没有写过的内容' }] },
    ])));
    const textarea = root.querySelector('.composer textarea');
    textarea.value = '继续工作';
    button('发送', root.querySelector('.composer')).click();
    await wait(async () => (await db.byStory(story.id)).some(n => n.checkpoint?.protagonistDraft));
    assert.deepEqual(requests.map(r => r.body.model), ['test', 'memory-model']);
    assert.match(requests[1].body.messages[1].content, /protagonistChanges/);
    const head = (await db.get('stories', story.id)).headId;
    const checkpoint = (await db.get('nodes', head)).checkpoint;
    assert.deepEqual(checkpoint.protagonistDraft.changes.map(c => [c.field, c.valid]), [['identity', true], ['abilities', false]]);
    assert.equal((await db.get('stories', story.id)).protagonist.stateEntries, undefined);
    assert.ok(!buildContext(await db.get('stories', story.id), [await db.get('nodes', head)]).system.includes('拥有未证实的权力'));
  } finally { disposePlay(); }
});

test('前情完整时截断的主角建议不会触发拆批或额外调用', async () => {
  const { story, nodes } = await seedStory();
  for (let i = 2; i <= 3; i++) {
    nodes.push({ id: 'a' + i, storyId: story.id, parentId: 'a' + (i - 1), role: 'assistant',
      text: '新的故事章节 ' + i, createdAt: i + 1 });
  }
  await db.putMany('nodes', nodes);
  await configureMemory();
  const { protagonistChanges, ...core } = archiveResponse();
  const incomplete = JSON.stringify(core).slice(0, -1) + ',"protagonistChanges":[{"field":"identity","value":"一半';
  globalThis.fetch = async (url, init) => {
    requests.push({ url, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ choices: [{ message: { content: incomplete }, finish_reason: 'length' }] }),
      { headers: { 'Content-Type': 'application/json' } });
  };
  await runArchivist(story, new Map(nodes.map(n => [n.id, n])), nodes, await resolveMemoryConnection());
  const checkpoint = (await db.get('nodes', 'a3')).checkpoint;
  assert.equal(checkpoint.upTo, 3);
  assert.equal(checkpoint.summaries[0].text, '林舟正式入职。');
  assert.equal(checkpoint.protagonistDraft, undefined);
  assert.equal(requests.length, 1);
});

test('归档主角建议可在后续章节审阅，字段变化默认取消勾选，原分支外不可见', async () => {
  const { story, nodes } = await seedStory();
  nodes[1].checkpoint = { upTo: 1, protagonistDraft: { id: 'draft-id', changes: [
    { field: 'identity', value: '设计部正式职员', previous: '', valid: true, conflict: false,
      evidence: [{ source: 'chapter:1', label: '第1章', quote: '林舟已经毕业，入职设计公司。' }] },
    { field: 'status', value: '准备上班', previous: '', valid: true, conflict: false,
      evidence: [{ source: 'chapter:1', label: '第1章', quote: '林舟已经毕业，入职设计公司。' }] },
  ] } };
  const followup = { id: 'a2', storyId: story.id, parentId: 'a1', role: 'assistant', text: '林舟到了公司。' };
  const branch = { id: 'alternate', storyId: story.id, parentId: 'u1', role: 'assistant', text: '故事有另一种展开。' };
  const sibling = { id: 'sibling', storyId: story.id, parentId: 'a1', role: 'assistant', text: '林舟改变了主意。' };
  await db.putMany('nodes', [...nodes, followup, branch, sibling]);
  story.headId = 'a2';
  story.protagonist.stateEntries = [{ sourceNodeId: 'a2', field: 'status', value: '已完成报到' }];
  await db.put('stories', story);
  const dispose = await chars.render(root, { id: story.id });
  try {
    button('主角卡有待确认更新（2）', root).click();
    await wait(() => !!button('保存勾选项'));
    const firstReview = document.querySelector('[role=dialog]');
    const checks = [...firstReview.querySelectorAll('input[type=checkbox]')];
    assert.deepEqual(checks.map(check => check.checked), [true, false]);
    assert.match(firstReview.textContent, /这一栏在生成建议后已更新/);
    const concurrent = await db.get('stories', story.id);
    concurrent.protagonist.stateEntries.push({ sourceNodeId: 'a2', field: 'identity', value: '已调到产品部' });
    await db.put('stories', concurrent);
    button('保存勾选项').click();
    await wait(() => firstReview.textContent.includes('分支或主角状态已变化'));
    assert.deepEqual([...firstReview.querySelectorAll('input[type=checkbox]')].map(check => check.checked), [false, false]);
    firstReview.querySelector('input[type=checkbox]').click();
    button('保存勾选项').click();
    await wait(() => !document.querySelector('[role=dialog]'));
    const saved = await db.get('stories', story.id);
    const state = protagonistState(saved.protagonist, [...nodes, followup]);
    assert.equal(state.identity.value, '设计部正式职员');
    assert.equal(state.identity.sourceNodeId, 'a2');
    assert.equal(protagonistState(saved.protagonist, [...nodes, sibling]).identity, undefined);
    assert.equal(pendingProtagonistChanges(saved.protagonist, [...nodes, sibling]).length, 2);
    assert.equal(state.status.value, '已完成报到');
    assert.ok(button('主角卡有待确认更新（1）', root));
    assert.equal(requests.length, 0);
    saved.headId = branch.id;
    await db.put('stories', saved);
    root.replaceChildren();
    const disposeBranch = await chars.render(root, { id: story.id });
    try { assert.doesNotMatch(root.textContent, /主角卡有待确认更新/); }
    finally { disposeBranch(); }
  } finally { dispose(); }
});

test('角色页创建客串先处理撞名；游玩用可变后缀读取已冻结来源', async () => {
  const { story, nodes } = await seedStory();
  const originalFact = '苏遥把林舟送的银色怀表装进蓝布袋，约定立秋归还。';
  const source = { id: 'guest-source', title: '南岸线', headId: 'guest-chapter',
    protagonist: { name: '林舟', aliases: '阿舟' },
    cards: [{ id: 'visitor', name: '苏遥', base: '苏遥一直珍视林舟送的怀表。' }] };
  await db.put('stories', { ...story, connectionId: 'qa-conn', recallConnectionId: 'guest-helper' });
  await db.put('stories', source);
  await db.put('nodes', { id: 'guest-chapter', storyId: source.id, parentId: null,
    role: 'assistant', status: 'done', kind: 'play', text: originalFact, createdAt: 1 });
  await db.put('connections', { id: 'guest-helper', name: '检索助手', baseUrl: 'https://guest-helper.example/v1',
    format: 'openai', model: 'deepseek-chat', apiKey: 'fixture', stream: false });
  const disposeChars = await chars.render(root, { id: story.id });
  try {
    button('编辑', root).click();
    const protagonistDialog = document.querySelector('[role="dialog"]');
    protagonistDialog.querySelector('[aria-label="主角别名"]').value = '阿舟';
    button('保存', protagonistDialog).click();
    await wait(() => !protagonistDialog.isConnected);
    assert.equal((await db.get('stories', story.id)).protagonist.aliases, '阿舟');
    button('＋ 添加客串', root).click();
    await wait(() => document.querySelector('[aria-label="来源故事"] option[value="guest-source"]'));
    const dialog = document.querySelector('[role="dialog"]');
    changeValue(dialog.querySelector('[aria-label="来源故事"]'), source.id);
    changeValue(dialog.querySelector('[aria-label="来源角色"]'), 'card:visitor');
    button('查看冻结资料', dialog).click();
    await wait(() => button('确认冻结', dialog));
    const mapping = dialog.querySelector('[aria-label="林舟的当前故事称呼"]');
    assert.ok(mapping);
    button('确认冻结', dialog).click();
    await wait(() => dialog.textContent.includes('请先设置当前故事称呼'));
    assert.equal((await db.get('stories', story.id)).guestPackages, undefined);
    mapping.value = '南岸林舟';
    button('确认冻结', dialog).click();
    await wait(() => !dialog.isConnected);
    assert.match(root.textContent, /林舟 → 南岸林舟/);
  } finally { disposeChars(); }

  const parent = await db.get('stories', story.id);
  assert.equal(parent.guestPackages[0].sourceCutoffNodeId, source.headId);
  const regularFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (!String(url).includes('guest-helper.example')) return regularFetch(url, init);
    const body = JSON.parse(init.body);
    requests.push({ url, body });
    const sources = JSON.parse(body.messages.at(-1).content).sources;
    const found = sources.flatMap(row => row.candidates).find(row => row.text.includes(originalFact));
    assert.ok(found);
    return Response.json({ choices: [{ message: { content: JSON.stringify([{ id: found.id, quote: originalFact }]) }, finish_reason: 'stop' }] });
  };
  const disposePlay = await play.render(root, { id: story.id });
  try {
    const textarea = root.querySelector('.composer textarea');
    const message = '苏遥，南岸林舟送的银色怀表后来放在哪里？';
    textarea.value = message;
    button('发送', root.querySelector('.composer')).click();
    await wait(() => requests.some(row => row.body.model === 'test'));
    const host = requests.find(row => row.body.model === 'test');
    const prefix = buildContext(parent, [...nodes, { role: 'user', kind: 'play', text: message }]).cachePrefix;
    const system = host.body.messages[0].content;
    assert.ok(system.includes(prefix));
    assert.ok(system.indexOf('【只读客串资料') >= system.indexOf(prefix) + prefix.length);
    assert.doesNotMatch(prefix, /客串|南岸林舟/);
    assert.match(host.body.messages[0].content, /苏遥一直珍视南岸林舟送的怀表/);
    assert.match(host.body.messages[0].content, /苏遥把南岸林舟送的银色怀表装进蓝布袋/);
    assert.deepEqual(await db.get('stories', source.id), source);
    await wait(async () => (await db.byStory(story.id)).some(node => node.role === 'assistant' && node.id !== nodes[1].id && node.status === 'done'));
  } finally { globalThis.fetch = regularFetch; disposePlay(); }
});

test('番外新建和重写重检，续写复用已保存证据，真实写作请求保留 recent、pin 和合法引文', async () => {
  const { longExtraStory } = await import('./fixtures/extra-recall-story.mjs');
  const { story, nodes } = longExtraStory();
  await db.put('stories', { ...story, recallConnectionId: 'extra-lookup' });
  await db.putMany('nodes', [...nodes.values()]);
  await db.put('connections', { id: 'extra-lookup', format: 'openai', model: 'selector', apiKey: 'test-only',
    baseUrl: 'https://lookup.qa.example/v1', stream: false, mt8000: true });
  await db.put('extras', { id: 'extra-search-qa', storyId: story.id, request: '想写她以前收到后一直留着的「星形钥匙」。',
    tplName: '小说体', length: 'short', anchorId: 'a70', anchorNo: 70, recentN: 6, pinned: [28], connectionId: 'qa-conn',
    pending: true, cur: 0, versions: [] });
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    requests.push({ url, body });
    let content = '[MOYU_FINAL]\n# 钥匙\n\n这是一篇番外。\n[/MOYU_FINAL]';
    if (body.model === 'selector') {
      const data = JSON.parse(body.messages.at(-1).content);
      assert.doesNotMatch(JSON.stringify(data), /未来隔离|晨星印记|旧分支独有|当前角色状态/);
      const row = data.candidates.find(c => c.segments.some(s => s.text.includes('星形钥匙')));
      const n = row.segments.find(s => s.text.includes('星形钥匙')).n;
      content = JSON.stringify({ selected: [{ id: row.id, start: n, end: n, reason: '展示用理由' }], gaps: [] });
    }
    return Response.json({ choices: [{ message: { content }, finish_reason: 'stop' }], usage: { prompt_tokens: 80, completion_tokens: 20 } });
  };
  const dispose = await extras.render(root, { id: story.id, extraId: 'extra-search-qa' });
  try {
    await wait(() => !dispose.busy());
    assert.deepEqual(requests.map(r => r.body.model), ['selector', 'test']);
    const system = requests[1].body.messages[0].content;
    assert.match(system, /第28章[^\n]*（指定素材）/);
    assert.match(system, /钟楼雨夜|第二个雨夜/);
    assert.match(system, /【自动检索旧剧情】[\s\S]*星形钥匙送给许秋/);
    assert.doesNotMatch(system, /展示用理由|未来隔离|晨星印记|旧分支独有/);
    const saved = await db.get('extras', 'extra-search-qa');
    assert.deepEqual(saved.versions[0].context.info.recentChapters, [65, 66, 67, 68, 69, 70]);
    assert.equal(saved.versions[0].context.info.recall.evidence[0].reason, '展示用理由');
    await db.put('nodes', { ...nodes.get('a17'), text: '# 已校对\n\n林舟把星形钥匙送给许秋，她把钥匙系在深蓝色绳上。' });
    button('接着当前版本写').click();
    await wait(() => !dispose.busy() && requests.length === 3);
    assert.equal(requests[2].body.messages[0].content, system);
    button('重新生成一个版本').click();
    await wait(() => !dispose.busy() && requests.length === 5);
    assert.deepEqual(requests.map(r => r.body.model), ['selector', 'test', 'test', 'selector', 'test']);
    assert.match(requests[4].body.messages[0].content, /深蓝色绳/);
    await db.put('stories', { ...story, headId: 'old-branch' });
    button('重新生成一个版本').click();
    await wait(() => !dispose.busy());
    assert.equal(requests.length, 5);
    assert.match(document.querySelector('#toast').textContent, /重新选择时间点/);
    assert.match(root.textContent, /这是一篇番外/);
  } finally { dispose(); }
});

test('共用和故事规则使用同一详情，保存双向同步，选择、开关、来源和顺序独立', async () => {
  const { setCurrentStory } = await import('../js/state.js');
  const { story } = await seedStory();
  const shared = { id:'g', pack:'gp', name:'核心', text:'正文\r\n第二行', mode:'always', note:' 原注 ', order:32 };
  const local = { id:'l', pack:'lp', name:'住址', text:'小巷', keywords:'街道', mode:'keyword', defaultOn:false, order:12 };
  const globalList = [shared, {...shared,id:'g2',name:'节奏',readOnly:true}];
  await saveModules(globalList);
  await db.kvSet('packs',[{id:'gp',name:'金鱼灯',kind:'preset'}]);
  Object.assign(story, { modules:{g:true,l:false,l2:true}, packs:[{id:'lp',name:'世界书',kind:'world'}],
    localModules:[local,{...local,id:'l2',name:'人物',defaultOn:true}] });
  await db.put('stories',story);
  const sentIds = (source, modules) => buildContext(source, [{role:'user',text:'街道'}], {modules}).info.moduleIds;
  assert.deepEqual(sentIds(story, globalList), ['g','l2']);
  const other = {...story,id:'other'};
  await db.put('stories',other);
  setCurrentStory(story.id);
  const row = id => root.querySelector('[data-rule-id="'+id+'"]');
  const dialog = () => document.querySelector('.rule-editor');
  const save = async () => {
    button('保存',dialog()).click();
    await wait(()=>!dialog());
  };
  let dispose = await storyView.render(root,{ id:story.id,tab:'rules' });
  try {
    const group = row('g').closest('details');
    group.open = true;
    const check = row('g').querySelector('.rule-select input'), toggle = row('g').querySelector('.switch input');
    check.click();
    assert.ok(check.checked && toggle.checked && !dialog());
    toggle.click();
    assert.ok(check.checked && !toggle.checked && !dialog());
    toggle.click();
    assert.equal(button('编辑',row('g')),undefined);
    row('g').querySelector('.rule-content span').click();
    assert.ok(check.checked && toggle.checked);
    const name = dialog().querySelector('[aria-label="名字"]');
    name.value='   ';
    button('保存',dialog()).click();
    await wait(()=>document.querySelector('#toast').textContent==='起个名字');
    name.value='新核心';
    await save();
    assert.ok(group.open && check.checked && toggle.checked);
    assert.match(row('g').textContent,/新核心/);
    assert.deepEqual(await getModules(),[{...shared,name:'新核心'},globalList[1]]);
    row('g2').querySelector('.rule-content').click();
    assert.ok(dialog().querySelector('textarea').readOnly);
    assert.equal(button('保存',dialog()),undefined);
    assert.equal(button('删除',dialog()),undefined);
    button('关闭',dialog()).click();

    row('l').closest('details').open=true;
    row('l').querySelector('.rule-content small').click();
    dialog().querySelector('[aria-label="关键词"]').value='河边';
    dialog().querySelector('textarea').value='河边的小巷';
    await save();
    assert.match(row('l').textContent,/河边 · 5 字/);
    assert.equal(row('l').querySelector('.switch input').checked,false);
    dispose(); root.replaceChildren();
    dispose = await settings.render(root,{section:'modules'});
    assert.match(row('g').textContent,/新核心/);
    button('编辑',row('l')).click();
    assert.equal(dialog().querySelector('textarea').value,'河边的小巷');
    dialog().querySelector('[aria-label="名字"]').value='新住址';
    await save();
    row('g').querySelector('.rule-content').click();
    dialog().querySelector('textarea').value='修改正文';
    await save();
    dispose(); root.replaceChildren();
    dispose = await storyView.render(root,{id:story.id,tab:'rules'});
    assert.match(row('g').textContent,/4 字/);
    assert.match(row('l').textContent,/新住址/);
    const current = await db.get('stories',story.id);
    assert.deepEqual(current.localModules,[{...local,text:'河边的小巷',keywords:'河边',name:'新住址'},story.localModules[1]]);
    assert.deepEqual(current.packs,story.packs);
    assert.deepEqual(sentIds(current, await getModules()), ['g','l2']);
    assert.deepEqual(current.modules,story.modules);
    assert.deepEqual(await getModules(),[{...shared,name:'新核心',text:'修改正文'},globalList[1]]);
    assert.deepEqual(await db.get('stories','other'),other);
  } finally { dispose(); setCurrentStory(null); }
});

test('故事规则删除和撤销保留原位置及启用状态，整包开关按默认值恢复', async () => {
  const {story} = await seedStory();
  story.packs = [{id:'pack',name:'设定包',kind:'world'}];
  story.localModules = ['a','b','c'].map(id=>({id,pack:'pack',name:id,text:id,mode:'always',defaultOn:id!=='b'}));
  story.modules = { a:true, b:false, c:true };
  await db.put('stories',story);
  const dispose = await storyView.render(root,{id:story.id,tab:'rules'});
  try {
    const master = root.querySelector('.rule-pack-with-master > .switch input');
    master.click();
    assert.ok([...root.querySelectorAll('.rule-row .switch input')].every(input=>!input.checked));
    master.click();
    root.querySelector('[data-rule-id="a"] .rule-content').click();
    button('删除',document.querySelector('.rule-editor')).click();
    await wait(()=>!document.querySelector('.rule-editor'));
    assert.deepEqual((await db.get('stories',story.id)).localModules,story.localModules.slice(1));
    button('撤销上次删除',root).click();
    await wait(()=>root.querySelector('[data-rule-id="a"]'));
    const saved = await db.get('stories',story.id);
    assert.deepEqual(saved.localModules,story.localModules);
    assert.deepEqual(saved.modules,story.modules);
  } finally { dispose(); }
});

test('状态栏只改变跑团阅读视图，编辑、备份、Vault、继续、重写及失败重试仍使用原始协议', async () => {
  const {chapter} = await import('./play-status-fixture.js');
  const {exportStory} = await import('../js/db.js');
  const {buildTranscript} = await import('../js/exporter.js');
  const {captureVaultRecords} = await import('../js/vault-data.js');
  const {story,nodes} = await seedStory();
  const raw = chapter+'\n<status>\n[Book|书名|摘要|感想]\n地点：卧室\n</status>';
  const original = {...nodes[1],text:raw};
  await db.put('nodes',original);
  let dispose = await play.render(root,{id:story.id});
  const checkRequest = () => {
    const history = requests.at(-1).body.messages.filter(m=>m.role==='assistant');
    assert.equal(history[0]?.content,raw);
  };
  try {
    const gm = root.querySelector('.gm');
    const cards = gm.querySelectorAll('details.play-status');
    assert.equal(cards.length,2);
    assert.ok([...cards].every(card=>!card.open));
    assert.equal(gm.querySelector('h2').textContent,'灯下');
    assert.equal(gm.querySelector('.text-highlight').textContent,'上次读过的那页');
    assert.doesNotMatch(gm.textContent,/<\/?cat>|\{\{|\}\}|#|\|/i);
    cards[0].querySelector('summary').click();
    assert.ok(cards[0].open && !cards[1].open);
    assert.equal(cards[0].querySelectorAll('.play-status-field').length,6);
    assert.equal(cards[0].querySelectorAll('li').length,3);
    gm.querySelector('.more').click();
    await wait(()=>document.querySelector('.menu-list'));
    const edit = [...document.querySelectorAll('.menu-list button')].find(b=>b.textContent.startsWith('修改这一章'));
    edit.click();
    await wait(()=>document.querySelector('.sheet textarea'));
    assert.equal(document.querySelector('.sheet textarea').value,raw);
    button('取消',document.querySelector('.sheet')).click();
    assert.deepEqual(await db.get('nodes',original.id),original);
    assert.equal((await exportStory(story.id)).nodes.find(n=>n.id===original.id).text,raw);
    assert.equal((await buildTranscript(story.id)).chapters[0].text,raw.slice('# 灯下\n\n'.length));
    const vault = (await captureVaultRecords()).find(row=>row.store==='nodes' && row.key===original.id);
    assert.equal(JSON.parse(new TextDecoder().decode(vault.bytes)).value.text,raw);
    button('继续',root).click();
    await wait(()=>requests.length===1 && !dispose.busy());
    checkRequest();
    button('重写这轮',root).click();
    await wait(()=>requests.length===2 && !dispose.busy());
    checkRequest();
    dispose(); root.replaceChildren();
    const latest = await db.get('stories',story.id);
    const failed = await db.get('nodes',latest.headId);
    await db.put('nodes',{...failed,text:'',status:'error',error:{kind:'network',message:'断线'}});
    dispose = await play.render(root,{id:story.id});
    button('重试',root).click();
    await wait(()=>requests.length===3 && !dispose.busy());
    checkRequest();
    assert.deepEqual(await db.get('nodes',original.id),original);
  } finally { dispose(); }
});

test('状态栏绝不运行角色卡代码，不泄露思考内容，不挤入选项，未闭合尾段仍可读', async () => {
  const {story,nodes} = await seedStory();
  const attack = '<script>window.bad=1</script><img src=x onerror="bad()"><style>body{display:none}</style>';
  const broken = '<cat>\n[Intro]{{测试}}\n【选项】\n未闭合';
  const text = '<think><cat>私密草稿</cat></think>\n# 日落\n\n正文。'+options+
    '\n<cat>\n[X]{{'+attack+'}}\n普通文字。\n</cat>\n'+broken;
  await db.put('nodes',{...nodes[1],text});
  const dispose = await play.render(root,{id:story.id});
  try {
    const gm = root.querySelector('.gm');
    assert.equal(gm.querySelectorAll('details.play-status').length,1);
    assert.equal(gm.querySelectorAll('script, img, style, cat').length,0);
    assert.equal(gm.querySelector('.play-status-values').textContent,attack);
    assert.doesNotMatch(gm.textContent,/私密草稿|状态栏生成中/);
    assert.equal(gm.querySelector(':scope > .play-status-note').textContent,broken);
    assert.equal(gm.querySelectorAll('[data-choice]').length,4);
    assert.doesNotMatch(gm.querySelector('.options').textContent,/cat|Intro/);
  } finally { dispose(); }
});

test('状态栏手账按字段显示刻度、收支和存档，歧义数据不推算，其他卡仍用通用布局', async () => {
  const { projectPlayStatus, statusViews } = await import('../js/views/play-status.js');
  const { journal, cat } = await import('./play-status-fixture.js');
  const expanded = new Set();
  const show = raw => root.replaceChildren(...statusViews(projectPlayStatus(raw), expanded));
  const read = selector => root.querySelector(selector)?.textContent;
  const balance = () => read('.journal-balance');
  show(journal);
  for (const open of [true, false]) {
    root.querySelector('summary').click();
    show(journal);
    assert.equal(root.querySelector('details').open, open);
  }
  assert.deepEqual([...root.querySelectorAll('progress')].map(el => [el.getAttribute('aria-label'), el.value, el.max]),
    [['在意值', 72, 100], ['真心值', 41.25, 100]]);
  assert.match(read('.journal-ledger'), /今日收入\+¥3,700工资\+¥3,200稿费\+¥500今日支出−¥12矿泉水2瓶−¥6冰棍2根−¥6初始资产¥15,420/);
  assert.equal(balance(), '当前总资产（推算）¥19,108');
  assert.match(read('.journal-saves li'), /01初次碰面周三傍晚 · 书店两个人/);
  assert.match(read('.journal-excerpt'), /信还摊在桌边/);
  assert.doesNotMatch(root.textContent, /\{\{|\}\}|#|\||<cat>/);
  show(cat);
  assert.equal(balance(), '当前总资产（推算）¥122,340');
  const simple = money => '<cat>\n[Bars|105|未填]\n[Money|' + money + ']\n[Saves|#01|周末|街边|相遇|小雨#02|周一|公园|重逢|晴]\n</cat>';
  show(simple('0|矿泉水2瓶;-6 冰棍2根;-6|15420|备注'));
  assert.equal(balance(), '当前总资产（推算）¥15,408');
  assert.equal(root.querySelectorAll('progress').length, 0);
  assert.match(read('.journal-bars'), /105真心值未填/);
  assert.equal(read('.journal-saves li:last-child strong'), '重逢');
  show(simple('工资;+100|稿费;+0.20|茶;-0.10|水;-3|1,000|备注'));
  assert.equal(balance(), '当前总资产（推算）¥1,097.10');
  for (const money of ['0|水;-6 还有别的|200|备注','0||200|备注','0|水;+8|200|备注','0|1|2|3|备注','0|0|未知|<img src=x>']) {
    show(simple(money));
    assert.equal(balance(), undefined);
    assert.ok(root.textContent.includes(money.split('|').at(-1)));
    assert.equal(root.querySelector('img'), null);
  }
  for (const raw of ['<cat>[Bars|10|20]\n[HP|30]</cat>', '<status>[Bars|10|20]\n[Money|2|3|4|5]</status>']) {
    show(raw);
    assert.equal(root.querySelector('.journal-section'), null);
    assert.equal(read('.play-status-label'), 'Bars');
  }
});

test('番外旧稿自动排版手账，切换版本和原文不串状态，续写使用原文且正史不变', async () => {
  const { story, nodes } = await seedStory();
  const { journal, cat } = await import('./play-status-fixture.js');
  const first = '# 番外\n\n风停了。\n' + journal;
  const second = '# 另一版\n【聊天】\n我｜许秋｜收到。\n【/】\n' + cat + '\n<status>地点：街角</status>';
  const id = 'extra-cards';
  await db.put('extras', { id, storyId: story.id, anchorId: 'a1', anchorNo: 1, connectionId: 'qa-conn', cur: 0,
    versions: [{id:'v1', status:'done', text:first}, {id:'v2', status:'done', text:second, layoutVersion:1, layout:'chat'}] });
  await extras.render(root, { id:story.id });
  assert.doesNotMatch(root.querySelector('.story-card').textContent, /<cat>|Intro/);
  root.replaceChildren();
  const dispose = await extras.render(root, { id:story.id, extraId:id });
  const card = () => root.querySelector('.play-status');
  try {
    assert.equal(card().open, false);
    assert.match(card().querySelector('.journal-balance').textContent, /19,108/);
    assert.doesNotMatch(root.textContent, /<cat>|\{\{/);
    card().querySelector('summary').click();
    root.querySelector('[aria-label="下一个版本"]').click();
    await wait(() => root.querySelector('.ex-bubble'));
    assert.equal(root.querySelectorAll('.play-status').length, 2);
    assert.equal(card().open, false);
    assert.match(root.querySelector('.ex-bubble').textContent, /收到/);
    root.querySelector('[aria-label="上一个版本"]').click();
    await wait(() => card()?.open);
    button('原文').click();
    assert.equal(card(), null);
    assert.equal(root.querySelector('.extra-raw').textContent, first);
    button('排版').click();
    assert.equal(card().open, true);
    assert.equal(requests.length, 0);
    responses.push('天亮了。\n' + cat);
    button('接着当前版本写').click();
    await wait(() => !dispose.busy() && requests.length === 1);
    assert.equal(requests[0].body.messages.find(m => m.role === 'assistant').content, first);
    assert.equal(root.querySelectorAll('.play-status').length, 2);
    const saved = await db.get('extras',id);
    assert.equal(saved.versions[0].text, first + '天亮了。\n' + cat);
    assert.equal(saved.versions[1].text, second);
    assert.deepEqual(await db.get('nodes', nodes[1].id), nodes[1]);
  } finally { dispose(); }
});

test('三项手账指标按行显示角色原话与原因，不推算异常数字，不执行标签', async () => {
  const { projectPlayStatus, statusViews } = await import('../js/views/play-status.js');
  const { dynamicJournal } = await import('./play-status-fixture.js');
  const show = raw => root.replaceChildren(...statusViews(projectPlayStatus(raw), new Set([0])));
  show(dynamicJournal);
  assert.deepEqual([...root.querySelectorAll('progress')].map(el => [el.getAttribute('aria-label'),el.value]),
    [['好感度',35],['逗弄欲',70],['期待感',60]]);
  assert.equal(root.querySelectorAll('.journal-reason').length, 3);
  assert.equal(root.querySelector('.journal-words').textContent, '她竟然还记得我喜欢哪一本。');
  assert.doesNotMatch(root.textContent, /今日账本|真心值|在意值|\{\{|[|#]/);
  show('<cat>[Bars|#好感度|101|我还好。#不安|0|<img src=x>#期待|100|明天见！#未完|剩下的文字]</cat>');
  assert.deepEqual([...root.querySelectorAll('progress')].map(el => el.value), [0,100]);
  assert.equal(root.querySelector('img'), null);
  assert.match(root.textContent, /101.*我还好.*<img src=x>.*剩下的文字/);
});

test('整组与单条复制保留顺序和手动触发状态，改用副本只替换已开启的项，编辑互不影响', async () => {
  const { story } = await seedStory();
  const { copyRulesToStory, saveRule } = await import('../js/rules.js');
  const rows = [
    {id:'a', pack:'p', name:'天气', mode:'keyword', keywords:'晴天', text:'天气原文\r\n第二行', note:'备注', order:10},
    {id:'b', pack:'p', name:'开场', mode:'manual', text:'情境文字', defaultOn:false},
    {id:'c', pack:'p', name:'收场', mode:'always', text:'关闭规则'},
  ];
  await saveModules(rows);
  Object.assign(story,{modules:{a:true,b:true,c:false}, manualOn:{b:true}, stylePreset:'p'});
  await db.put('stories',story);
  const other = {...story,id:'other'};
  await db.put('stories',other);
  const { saved, copies } = await copyRulesToStory(story.id, rows, {name:'独立规则',kind:'preset',replaceEnabled:true});
  assert.equal(new Set([...rows,...copies].map(m=>m.id)).size,6);
  assert.equal(saved.stylePreset,saved.packs[0].id);
  for (const [i,m] of copies.entries()) {
    assert.deepEqual(m,{...rows[i],id:m.id,pack:saved.packs[0].id});
    assert.equal(saved.modules[m.id],!!story.modules[rows[i].id]);
    assert.equal(saved.modules[rows[i].id],false);
  }
  const ids = s => buildContext(s,[{role:'user',text:'晴天'}],{modules:rows}).info.moduleIds;
  assert.deepEqual(ids(saved), copies.slice(0,2).map(m=>m.id));
  await saveRule(copies[0],{text:'局部改动'}, story.id);
  const single = await copyRulesToStory(story.id,rows.slice(0,1),{name:'另一份'});
  assert.equal(single.saved.localModules[0].text,'局部改动');
  assert.equal(single.saved.modules[single.copies[0].id],false);
  assert.deepEqual(ids(single.saved),ids(saved));
  assert.deepEqual(await getModules(),rows);
  assert.deepEqual(await db.get('stories','other'),other);
  await assert.rejects(copyRulesToStory(story.id,rows,{name:'另一份'}),/同名/);
  assert.deepEqual(await db.get('stories',story.id),single.saved);
});

test('食堂手账在指标名带括号、零宽字符、全角分隔符和旧式扁平列时仍显示三个刻度', async () => {
  const { projectPlayStatus, statusViews } = await import('../js/views/play-status.js');
  const { canteenJournal } = await import('./play-status-fixture.js');
  const show = raw => root.replaceChildren(...statusViews(projectPlayStatus(raw), new Set([0])));
  const plain = canteenJournal.replace('{{#好感度}}', '#好感度');
  for (const raw of [
    canteenJournal, plain, plain.replace('Bars|#', 'Bars|\u200b#'), plain.replaceAll('#','＃').replaceAll('|','｜'),
    plain.replace('Bars|#','Bars|'), plain.replaceAll(' #',' |#'), plain.replace('[Bars|','[Bars]').replace('微升。）]', '微升。）'),
    plain.replace(/\[Bars\|.+\]/, '[Bars]{{#好感度}}{{38}}{{过来吃饭。（提前到了。） #掌控欲}}{{76}}{{太吵。（维持。）#口是心非}}{{85}}{{谁撒谎了？（微升。）}}'),
  ]) {
    show(raw);
    assert.deepEqual([...root.querySelectorAll('progress')].map(e => [e.getAttribute('aria-label'),e.value]),
      [['好感度',38],['掌控欲',76],['口是心非',85]], raw);
    assert.equal(root.querySelectorAll('.journal-reason').length, 3);
    assert.match(root.querySelector('.journal-metrics').textContent,/过来吃饭。.*太吵。.*谁撒谎了？/);
    assert.doesNotMatch(root.querySelector('.journal-metrics').textContent,/Bars|[#＃|｜]/);
    assert.equal(root.querySelector('.journal-excerpt').textContent, '一日不见，如三月兮。');
    assert.equal(root.querySelectorAll('.journal-saves li').length,3);
  }
  for (const text of ['意译：探讨艺术与数学之间的联系。','书籍简介：介绍全书结构。','原文待核实']) {
    show(plain.replace('一日不见，如三月兮。', text));
    assert.equal(root.querySelector('.journal-excerpt'),null);
    assert.ok(root.textContent.includes(text));
    assert.ok(root.textContent.includes('等人时才知道时间有多慢。'));
  }
});
