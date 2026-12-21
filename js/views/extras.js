// 墨游 · 番外册：列表、新建、阅读与重写

import { db } from '../db.js';
import { editStoryRule } from './rules-ui.js';
import { el, uid, toast, menu, sheet, promptText, ago, approxTokens } from '../util.js';
import { getConnections, connLabel, getModules, resolveMemoryConnection, canUseMemoryConnection, go, setCurrentStory, watchStory, PLAY_KEYS, getPrefs, usesPatentTheme } from '../state.js';
import { inlineText } from '../inline.js';
import { streamWithRetry, ApiError, guessFormat } from '../api.js';
import { extraConnection, connectionSelect, personPicker, companionPicker, castSummary } from '../extra-options.js';
import { documentLines, documentStatus } from './document-reader.js';
import { projectPlayStatus, statusViews } from './play-status.js';
import { renderExtraLayout } from '../extra-layout.js';
import { recoverableOutput, stripReasoning } from '../reasoning.js';
import { playbookOf, layoutOf, FIC_AXES } from '../extra-playbooks.js';
import { retryStatus } from '../vertex-routes.js';
import { cancelRelayJob } from '../relay.js';
import { normalizeUsage, computeCost, fmtMoney, fmtTokens, recordUsage } from '../cost.js';
import { getTemplates, getBase, buildExtraContext, chaptersOf, fixedExtraChapters, extraBlocks, SCOPES, LENGTHS, lengthOf } from '../fanwai.js';

import { journalBookReminder } from '../prompt.js';
import { extraChapterBoundary, runExtraRecall } from '../extra-recall.js';

const SCOPE_SHORT = { all: '全知', public: '只知道公开的事', char: '视角角色所知' };

function pathTo(nodes, nodeId) {
  const out = [];
  let cur = nodeId ? nodes.get(nodeId) : null;
  const seen = new Set();
  while (cur && !seen.has(cur.id)) { seen.add(cur.id); out.unshift(cur); cur = cur.parentId ? nodes.get(cur.parentId) : null; }
  return out;
}

function sw(checked) {
  const input = el('input', { type: 'checkbox' });
  input.checked = !!checked;
  return { input, el: el('label', { class: 'switch' }, input, el('span')) };
}

function curVersion(x) { return x.versions?.[x.cur ?? 0] || null; }
function extraTitle(x) {
  const v = curVersion(x);
  const t = v?.text ? extraBlocks(v.text).title : '';
  return t || x.tplName || '番外';
}
function metaLine(x) {
  return [x.tplName || '自定义', x.anchorNo > 0 ? `第 ${x.anchorNo} 章之后` : '正史开始前', SCOPE_SHORT[x.scopeUsed] || '', !x.cast && x.pov ? '视角：' + x.pov : ''].filter(Boolean).join(' · ');
}

export async function render(root, { id, extraId }) {
  const story = await db.get('stories', id);
  if (!story) { toast('找不到这个故事'); setCurrentStory(null); go(''); return; }
  const nodes = new Map((await db.byStory(id)).map((n) => [n.id, n]));
  if (extraId) return renderReader(root, story, nodes, extraId);
  return renderList(root, story, nodes);
}

// ───────────── 列表 ─────────────
async function renderList(root, story, nodes) {
  const extras = (await db.extrasOf(story.id)).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  const wrap = el('div', { class: 'wrap' });
  root.append(el('div', { class: 'view' },
    el('div', { class: 'topbar' },
      el('div', { class: 'title', style: { paddingLeft: '6px', minHeight: '36px', display: 'flex', flexDirection: 'column', justifyContent: 'center' } }, usesPatentTheme() ? '附录索引' : '番外', el('div', { class: 'sub', text: story.title || '未命名故事' }))),
    el('div', { class: 'scroll' }, wrap)));

  wrap.append(el('button', { class: 'btn primary block', style: { margin: '4px 0 12px' }, onclick: () => newExtra(story, nodes) }, usesPatentTheme() ? '＋ 新建附录' : '✦ 写一篇番外'));
  if (!extras.length) wrap.append(el('div', { class: 'empty', style: { padding: '28px 8px' } }, '还没有番外。', el('br'), '论坛体、日记体、采访……或者写一句突然想到的点子。'));
  // 按形式筛选（照老版碎片集）
  const kinds = [...new Set(extras.map((x) => x.tplName || '自定义'))];
  const list = el('div');
  let filter = '';
  const drawList = () => {
    list.replaceChildren();
    for (const x of extras) {
      if (filter && (x.tplName || '自定义') !== filter) continue;
      list.append(itemEl(x));
    }
  };
  if (kinds.length > 1) {
    const bar = el('div', { class: 'filters' });
    const chips = [['', '全部'], ...kinds.map((k) => [k, k])].map(([k, label]) => {
      const b = el('button', { class: 'chip' + (k === filter ? ' on' : ''), onclick: () => { filter = k; chips.forEach((c) => c.classList.toggle('on', c === b)); drawList(); } }, label);
      return b;
    });
    bar.append(...chips);
    wrap.append(bar);
  }
  wrap.append(list);
  function itemEl(x) {
    const v = curVersion(x);
    const preview = v?.text && projectPlayStatus(stripReasoning(v.text, { streaming: true }), !!v.relayJob);
    const first = preview ? extraBlocks(preview.mainText).blocks[0] : '';
    return el('div', { class: 'card story-card', onclick: () => go(`extra/${encodeURIComponent(story.id)}/${encodeURIComponent(x.id)}`) },
      el('div', { class: 't' }, el('span', { text: extraTitle(x) }),
        v?.relayJob ? el('span', { class: 'badge', text: '后台生成中' }) : (x.versions?.length || 0) > 1 ? el('span', { class: 'badge', text: `${x.versions.length} 个版本` }) : null),
      el('div', { class: 'm', text: metaLine(x) }),
      first ? el('div', { class: 'm clamp', style: { color: 'var(--text3)' }, text: first.replace(/\s+/g, ' ').slice(0, 80) }) : null,
      el('div', { class: 'd', text: ago(x.updatedAt) }));
  }
  drawList();
  wrap.append(el('div', { class: 'hint', style: { marginTop: '16px' } },
    '番外单独存放：不改正史，也不会作为前情发给正文。想互动着玩 IF 线，用正文某一章的“回到这里”开分支。',
    el('br'), el('a', { href: 'javascript:void 0', onclick: () => go('settings/fanwai') }, '管理番外模板和通用要求')));
}

// ───────────── 新建 ─────────────
async function newExtra(story, nodes) {
  // 列表可能停留较久，打开表单时重新读取角色页使用的同一份已保存角色卡。
  const fresh = await db.get('stories',story.id);
  if(!fresh){toast('找不到这个故事');return;}
  story = fresh; nodes = new Map((await db.byStory(story.id)).map(n=>[n.id,n]));
  const templates = await getTemplates();
  const chapters = chaptersOf(pathTo(nodes, story.headId), { verifyExtra: true }).filter(c => c.eligible);
  const s = sheet({ title: usesPatentTheme() ? '新建附录' : '写一篇番外' });
  s.panel.classList.add('document-extra-form');

  const tplSel = el('select');
  templates.forEach((t) => tplSel.append(el('option', { value: t.id }, t.name)));
  tplSel.append(el('option', { value: '__custom' }, '自定义（自己写要求）'));
  const subtypeBox = el('details', {class:'card'});
  const subtypeFields = [];
  const req = el('textarea', { style: { minHeight: '80px' } });
  const owner = personPicker(story,'视角角色');
  const reporter = personPicker(story,'谁写报告',{mixed:false});
  const companions = companionPicker(story);
  const apiSelect = await connectionSelect();
  const anchorSel = el('select');
  const anchorOptions = [...chapters].reverse();
  anchorOptions.forEach((c, i) => anchorSel.append(el('option', { value: String(c.no) },
    i === 0 ? `当前进度（第 ${c.no} 章之后）` : `第 ${c.no} 章之后${c.title ? ' · ' + c.title : ''}`)));
  anchorSel.append(el('option', { value: '0' }, '正史开始前'));
  const recent = el('input', { type: 'number', min: '0', max: '20', step: '1' }); recent.value = '6';
  const autoRecall = el('input', { type: 'checkbox', checked: true });
  const pinBox = el('div');
  const pinChecks = chapters.map((c) => {
    const cb = el('input', { type: 'checkbox', value: String(c.no) });
    pinBox.append(el('label', { class: 'switch-row', style: { justifyContent: 'flex-start', gap: '10px', padding: '6px 0' } }, cb,
      el('div', { class: 'lbl', style: { fontSize: '14px' } }, `第 ${c.no} 章${c.title ? ' · ' + c.title : ''}`, c.said ? el('small', { text: c.said.slice(0, 40) }) : null)));
    return cb;
  });
  const scopeSel = el('select');
  for (const [k, v] of Object.entries(SCOPES)) scopeSel.append(el('option', { value: k }, v));
  let length = 'mid';
  const lenSeg = el('div', { class: 'filters', style: { margin: 0 } });
  const lenCustom = el('input', { type: 'number', min: '200', max: '20000', step: '100', placeholder: '自己填字数，例：6000', style: { marginTop: '8px' } });
  const clearLen = () => lenSeg.querySelectorAll('button').forEach((x) => x.classList.remove('on'));
  for (const [k, [label, n]] of Object.entries(LENGTHS)) {
    const b = el('button', { class: 'chip' + (k === length ? ' on' : ''), onclick: () => { length = k; lenCustom.value = ''; clearLen(); b.classList.add('on'); } }, `${label} · 约${n}字`);
    lenSeg.append(b);
  }
  lenCustom.addEventListener('input', () => {
    const n = Number(lenCustom.value);
    if (n >= 200) { length = Math.min(n, 20000); clearLen(); }
  });
  const withMods = sw(true);
  const ruleNames = el('div');
  const ruleOptions = el('div', { class: 'switch-row' }, el('div', { class: 'lbl' },
    '带上这个故事的规则模块', el('small', {}, '不带正文的游玩规则'), ruleNames), withMods.el);
  async function showRules() {
    const modules = [...(await getModules()), ...(story.localModules || [])];
    const active = modules.filter(m => m.mode !== 'manual' && m.mode !== 'keyword' && story.modules?.[m.id]);
    ruleNames.replaceChildren(...active.map(rule => el('button', { class: 'rule-link', onclick: () =>
      editStoryRule(story, rule, async () => {
        story = await db.get('stories', story.id);
        await showRules();
      }) }, rule.name)));
    ruleOptions.hidden = !active.length;
  }
  await showRules();
  const tplHint = el('div', { class: 'hint' });
  const syncTpl = () => {
    const t = templates.find((x) => x.id === tplSel.value);
    subtypeBox.replaceChildren(el('summary', {text:'子类与风格 · 默认随机',style:{cursor:'pointer'}}));
    subtypeFields.length = 0;
    const p = playbookOf(t);
    const layout = layoutOf(t);
    owner.el.hidden = layout === 'show';
    owner.configure({label:layout==='chat'?'看谁的手机':layout==='report'?'看谁的恋爱脑报告':layout==='fic'?'和谁的同人文':'视角角色',allowSelf:layout!=='fic',mixed:true,autoCharacter:true});
    reporter.el.hidden = layout !== 'report';
    companions.el.hidden = layout !== 'show';
    subtypeBox.hidden = !p || ['chat','report'].includes(layout);
    if (p && !subtypeBox.hidden) {
      const axes = { [p.layout === 'fic' ? '题材' : '子类']: p.choices, ...(p.layout==='fic' ? FIC_AXES : {}) };
      for (const [label, choices] of Object.entries(axes)) {
        const select = el('select', {'aria-label':label});
        select.append(el('option', {value:''}, '随机 · 由当前剧情决定'), ...choices.map(c=>el('option',{value:c},c)));
        subtypeBox.append(el('div',{class:'field'},el('label',{text:label}),select)); subtypeFields.push({label,input:select});
      }
      const custom = el('input',{placeholder:'也可写池外的新玩法，例如：雨夜末班车恋综', 'aria-label':'自定义子类'});
      subtypeBox.append(el('div',{class:'field'},el('label',{text:'自定义扩展'}),custom),el('div',{class:'hint',text:'示例仅作启发；AI可根据人设与剧情自由扩展。全程仅生成文字。'}));
      subtypeFields.push({label:'自定义扩展',input:custom});
    }
    req.placeholder = t ? '这次想看什么？可以不填。例：他们吵架那晚，八卦组在扒' : '想看什么就写什么。例：如果他们小时候就认识；二十年后的同学会';
    tplHint.textContent = t ? `${SCOPE_SHORT[t.scope] ? '默认知情范围：' + SCOPE_SHORT[t.scope] + '。' : ''}${t.text.slice(0, 60)}${t.text.length > 60 ? '…' : ''}` : '自定义番外：要求写得越具体越好。写完满意的话，可以在设置里存成模板。';
  };
  tplSel.addEventListener('change', syncTpl); syncTpl();

  s.body.append(...[
    el('div', { class: 'field' }, el('label', { text: '形式' }), tplSel, tplHint),
    subtypeBox,
    el('div', { class: 'field' }, el('label', { text: '要求（可留空）' }), req),
    owner.el, reporter.el, companions.el,
    el('div',{class:'field'},el('label',{text:'番外 API'}),apiSelect,el('div',{class:'hint',text:'单独选择并记住，不跟随正文 API。'})),
    el('div', { class: 'field' }, el('label', { text: '时间点' }), anchorSel, el('div', { class: 'hint', text: '只附带时间点以前的正史章节。世界设定和角色卡沿用当前内容。' })),
    el('div', { class: 'field' }, el('label', { text: '带上时间点前最近几章的原文' }), recent, el('div', { class: 'hint', text: '让模型熟悉人物口吻和最近发生的事。更早的剧情可以在下面单独指定。' })),
    el('div', { class: 'field' },
      el('label', { class: 'switch-row', style: { justifyContent: 'flex-start', gap: '10px' } }, autoRecall, '自动补充相关旧剧情'),
      el('div', { class: 'hint', text: '从这个时间点以前的正史中，按本次番外要求、人物和剧情关系寻找相关旧事。' })),
    chapters.length ? el('details', { class: 'card', style: { padding: '10px 12px' } }, el('summary', { style: { cursor: 'pointer' }, text: '额外指定章节作素材（可选）' }), pinBox) : null,
    el('div', { class: 'field', style: { marginTop: '12px' } }, el('label', { text: '知情范围' }), scopeSel),
    el('div', { class: 'field' }, el('label', { text: '篇幅' }), lenSeg, lenCustom, el('div', { class: 'hint', text: '很长的番外模型可能一次写不完，写完后点“接着写”可以续上。' })),
    ruleOptions,
  ].filter(Boolean));
  s.foot.append(
    el('button', { class: 'btn ghost', onclick: () => s.close() }, '取消'),
    el('button', {
      class: 'btn primary',
      onclick: async () => {
        const t = templates.find((x) => x.id === tplSel.value) || null;
        if (!t && !req.value.trim()) { toast('自定义番外要写一下想看什么'); return; }
        if (!apiSelect.value) { toast('请选择番外 API；没有连接时先去设置添加'); return; }
        const layout = layoutOf(t);
        const cast = {version:3,protagonist:{kind:'self',name:story.protagonist?.name?.trim() || '主角'}};
        if(layout==='show')cast.companions=companions.value();
        else if(layout==='fic')cast.partner=owner.value();
        else if(layout==='report'){cast.subject=owner.value();cast.reporter=reporter.value();}
        else cast.owner=owner.value();
        if ([cast.owner,cast.partner,cast.subject,cast.reporter].some(p=>p?.kind==='named'&&!p.name)) {toast('请填写人物姓名');return;}
        if(cast.partner?.name && cast.partner.name===cast.protagonist.name){toast('请选择主角以外的同人关系对象');return;}
        const anchorNo = Number(anchorSel.value) || 0;
        const anchorCh = chapters.find((c) => c.no === anchorNo);
        const x = {
          id: uid(), storyId: story.id, createdAt: Date.now(), updatedAt: Date.now(),
          tplName: t ? t.name : '自定义', tplText: t ? t.text : '', tplScope: t ? t.scope : 'all',
          layout: layoutOf(t), variant: subtypeFields.filter(f=>f.input.value.trim()).map(f=>f.label+'：'+f.input.value.trim()).join('\n'),
          request: req.value.trim(), cast, pov: ['show','chat','fic','report'].includes(layout) ? '' : cast.owner?.name || '', connectionId:apiSelect.value,
          scope: scopeSel.value, anchorId: anchorCh ? anchorCh.id : null, anchorNo,
          recentN: Math.max(0, Math.min(20, Number(recent.value) || 0)),
          autoRecall: autoRecall.checked,
          pinned: pinChecks.filter((c) => c.checked).map((c) => Number(c.value)),
          length, withModules: !ruleOptions.hidden && withMods.input.checked,
          versions: [], cur: 0, pending: true,
        };
        x.scopeUsed = x.scope !== 'follow' ? x.scope : x.tplScope;
        await db.put('extras', x);
        await db.kvSet('extraConnectionId', apiSelect.value);
        s.close();
        go(`extra/${encodeURIComponent(story.id)}/${encodeURIComponent(x.id)}`);
      },
    }, '开始写'));
}

// ───────────── 阅读与重写 ─────────────
async function renderReader(root, story, nodes, extraId) {
  const x = await db.get('extras', extraId);
  if (!x) { toast('找不到这篇番外'); go(`extra/${encodeURIComponent(story.id)}`); return; }
  // 上次没写完就被打断的
  for (const v of x.versions || []) if (v.status === 'streaming' && !v.relayJob) { v.status = v.text?.trim() ? 'partial' : 'error'; v.error = { message: '生成被中断了', hint: '可以点“接着写”或“重写”。' }; }

  for (const v of x.versions || []) if (!v.relayJob && v.error?.kind === 'relay_network') {
    v.status = v.text?.trim() ? 'partial' : 'error';
    v.error = { ...v.error, message: '旧版番外任务无法接回', hint: '这次任务没有保存后台任务编号，无法取回原任务。已有文字保留，可续写；没有内容时需重新生成一个版本。更新后的新任务支持自动接回。' };
  }

  const expandedStatus = new WeakMap();
  const st = { streaming: null, recall: null, recallStatus: '', frame: 0, raw: null };
  let destroyed = false;
  const titleEl = el('div', { class: 'title' });
  const apiButton = el('button',{class:'btn small extra-api-btn',onclick:()=>chooseApi(),'aria-label':'选择番外 API','aria-haspopup':'dialog'},'番外 API');
  let connections = await getConnections();
  const defaultApi = await extraConnection(x.connectionId);
  if (!x.connectionId && defaultApi) x.connectionId = defaultApi.id;
  const content = el('div', { class: 'feed' });
  const scroller = el('div', { class: 'scroll' }, content);
  const documentFooter = documentStatus('番外版本');
  const lineNumbers = documentLines(content);
  root.append(el('div', { class: 'view document-extra' },
    el('div', { class: 'topbar' },
      el('button', { class: 'icon-btn', 'aria-label': '返回', onclick: () => go(`extra/${encodeURIComponent(story.id)}`) }, '‹'),
      titleEl, apiButton,
      el('button', { class: 'icon-btn', 'aria-label': '更多', onclick: () => moreMenu() }, '⋯')),
    scroller, documentFooter.bar));

  const save = () => { x.updatedAt = Date.now(); return db.put('extras', x).catch(() => {}); };
  const nearBottom = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 160;

  function draw({ stick = false } = {}) {
    const keep = stick && nearBottom();
    const v = curVersion(x);
    const api = connections.find(c=>c.id === (v?.connectionId || x.connectionId));
    apiButton.textContent = api ? connLabel(api) : '选择番外 API';
    apiButton.disabled = !!st.streaming || jobs>0 || !!pendingVersion();
    titleEl.replaceChildren(extraTitle(x), el('div', { class: 'sub', text: usesPatentTheme() ? '附录 · 不进正史' : '番外 · 不进正史' }));
    lineNumbers.disconnect();
    content.replaceChildren();
    documentFooter.position.textContent = v ? `版本 ${(x.cur ?? 0) + 1} / ${x.versions.length}` : '尚无版本';
    content.append(el('div', { class: 'card document-extra-meta', style: { fontFamily: 'var(--ui-font)', fontSize: '13.5px', marginTop: '8px' } },
      el('div', { class: 'muted', text: metaLine(x) }),
      x.request ? el('div', { style: { marginTop: '4px' }, text: '要求：' + x.request }) : null,
      x.variant ? el('div',{class:'hint',text:x.variant.replace(/\n/g,' · ')}) : null,
      x.cast ? el('div',{class:'hint',text:castSummary(v?.cast || x.cast,v?.layout || x.layout)}) : null));
    const g = el('div', { class: 'gm' });
    const live = !!st.streaming || jobs > 0;
    if (v?.text) {
      // 仅阅读时分离手账。未识别出协议的旧版仍默认原文，编辑和续写始终读 v.text。
      const source = stripReasoning(v.text, { streaming: true });
      const view = projectPlayStatus(source, live);
      const raw = st.raw ?? (!v.layoutVersion && view.mainText === source);
      const toggle = el('div',{class:'extra-view-toggle','aria-label':'番外阅读方式'});
      for (const [label,value] of [['排版',false],['原文',true]]) toggle.append(el('button',{class:'btn small'+(raw===value?' primary':''),'aria-pressed':String(raw===value),onclick:()=>{st.raw=value;draw();}},label));
      content.append(toggle);
      if (raw) g.append(el('div', { class: 'extra-raw', text: source }));
      else {
        const { title, blocks } = extraBlocks(view.mainText);
        const layout = v.layout || x.layout || layoutOf({ name: x.tplName });
        const { emphasis, dialogueColor } = getPrefs();
        if (title) g.append(el('h2', { text: title, style: { marginTop: '14px' } }));
        if (layout || /【(?:论坛|聊天|报告|节目|同人|场景|便笺|备忘录)】/.test(view.mainText)) {
          g.append(renderExtraLayout(view.mainText, {
            emphasis: emphasis !== false, dialogueColor: dialogueColor !== false, layout, reportMode: layout === 'report',
          }));
        } else {
          blocks.forEach((b, i) => g.append(el('p', {
            class: [b.includes('\n') ? 'fw' : '', live && !view.pending && i === blocks.length - 1 ? 'cursor' : ''].filter(Boolean).join(' ') || null,
          }, inlineText(b, emphasis !== false, dialogueColor !== false))));
        }
        if (view.blocks.length || view.pending || view.rawTail) {
          if (!expandedStatus.has(v)) expandedStatus.set(v, new Set());
          g.append(...statusViews(view, expandedStatus.get(v)));
        }
      }
    } else if (live) {
      g.append(el('div', { class: 'thinking', style: { marginTop: '14px' }, text: st.streaming?.progress || (v?.thinking ? '模型思考中' : '正在构思') }));
    }
    content.append(g);
    if (st.recallStatus) content.append(el('div', { class: 'note', role: 'status', text: st.recallStatus }));
    lineNumbers.observe();
    if (!live && v) {
      if (v.stopped && v.text?.trim()) content.append(el('div', { class: 'note', text: '已停止，这篇没写完。' }));
      else if (v.status === 'partial' && !v.error) content.append(el('div', { class: 'note', text: '达到输出上限，没写完。可以点“接着写”。' }));
      if (v.error) content.append(errorBox(v));
    }
    const tools = el('div', { class: 'tools', style: { margin: '14px 0 30px' } });
    if (live) tools.append(el('button', { class: 'btn small danger', onclick: () => (st.streaming?.ctrl || st.recall)?.abort('user') }, '停止'));
    else {
      if ((x.versions?.length || 0) > 1) {
        const i = x.cur ?? 0;
        const prev = el('button', { 'aria-label': '上一个版本', onclick: async () => { x.cur = i - 1; await save(); draw(); } }, '‹');
        const next = el('button', { 'aria-label': '下一个版本', onclick: async () => { x.cur = i + 1; await save(); draw(); } }, '›');
        prev.disabled = i <= 0; next.disabled = i >= x.versions.length - 1;
        tools.append(el('span', { class: 'ver' }, prev, `${i + 1}/${x.versions.length}`, next));
      }
      const wait = retryWait(v?.retryAfter);
      if (wait && !retryTimer) retryTimer = setTimeout(() => {
        retryTimer = null;
        if (!destroyed && !st.streaming) draw();
      }, Math.min(1000, v.retryAfter - Date.now() + 10));
      if (v?.relayJob) {
        tools.append(el('button', { class: 'btn small primary', onclick: () => resumePending() }, '接回后台生成'),
          el('button', { class: 'btn small', onclick: () => stopPending(v) }, '停止后台生成'));
      } else tools.append(...[
        el('button', { class: 'btn small', disabled: wait > 0, onclick: () => generate('new') }, v ? '重新生成一个版本' : '开始写'),
        wait ? el('span', { class: 'meta', text: `${wait} 秒后可重试` }) : null,
        v ? el('button', { class: 'btn small', onclick: async () => {
          const r = await promptText({ title: '换个要求重写', value: v?.request ?? x.request, placeholder: '这次想看什么？', okText: '重写' });
          if (r == null) return;
          x.request = r.trim(); await save(); generate('new');
        } }, '换个要求') : null,
        v?.text?.trim() ? el('button', { class: 'btn small primary', onclick: () => generate('continue') }, '接着当前版本写') : null,
        v?.text?.trim() ? el('button', { class: 'btn small', onclick: async () => {
          const note = await promptText({ title: '接着当前版本写', placeholder: '例如：继续写第二天；让他接着回答，不要收尾', okText: '续写' });
          if (note !== null) generate('continue', note.trim());
        } }, '补充续写要求') : null,
      ].filter(Boolean));
      if (v?.cost || v?.usageN) {
        tools.append(el('button', {
          class: 'meta', style: { border: 0, background: 'transparent', cursor: 'pointer', padding: '4px 0' },
          onclick: () => { const u = v.usageN; if (u) toast(`${u.est ? '粗估' : ''}输入 ${fmtTokens(u.input)} · 输出 ${fmtTokens(u.output)}${v.cost ? ' · ' + fmtMoney(v.cost) : ''}`, 4000); },
        }, [v.model, v.cost ? fmtMoney(v.cost) : fmtTokens((v.usageN?.input || 0) + (v.usageN?.output || 0)) + ' token'].filter(Boolean).join(' · ')));
      }
    }
    content.append(tools);
    if (keep) scroller.scrollTop = scroller.scrollHeight;
  }

  function errorBox(v) {
    const err = v.error;
    const box = el('div', { class: 'err' }, el('div', { class: 'h', text: '⚠ ' + (err.message || '出错了') }));
    if (err.hint) box.append(el('div', { class: 'hint', text: err.hint }));
    if (err.diagnostic) box.append(el('div', { class: 'hint', text: err.diagnostic }));
    const recoverable = recoverableOutput(err);
    if (recoverable && !v.relayJob) {
      const raw = el('details', {}, el('summary', { text: '原始信息' }), el('pre', { text: recoverable }));
      box.append(el('div', { class: 'row' },
        el('button', { class: 'btn small primary', onclick: () => recoverVersion(v, recoverable) }, '接回本次回复')),
      raw);
      return box;
    }
    if (err.detail) box.append(el('details', {}, el('summary', { text: '原始信息' }),
      el('pre', { text: [err.url, err.detail].filter(Boolean).join('\n') })));
    return box;
  }

  async function recoverVersion(v, value) {
    const available = () => !destroyed && !jobs && !st.streaming && !pendingVersion() && curVersion(x) === v;
    if (!available()) return;
    const error = v.error;
    const draft = await promptText({
      title: '接回本次回复', value, focus: false, okText: '保存到当前版本',
      hint: '核对并删去任何写作说明。保存后，这段文字会加入当前番外版本。',
    });
    if (draft == null || !available() || v.error !== error) return;
    const accepted = stripReasoning(draft).trim();
    if (!accepted) { toast('请保留要接回的正文'); return; }
    const next = { ...v, text: [v.text?.trimEnd(), accepted].filter(Boolean).join('\n\n'),
      status: /^(length|max_tokens)$/i.test(error.finish || '') ? 'partial' : 'done', error: null, stopped: false };
    jobs++;
    try {
      const updatedAt = Date.now();
      await db.put('extras', { ...x, updatedAt, versions: x.versions.map(version => version === v ? next : version) });
      Object.assign(v, next);
      x.updatedAt = updatedAt;
      if (!destroyed) toast('本次回复已接回');
    } catch { toast('没能保存，可以再点一次接回'); }
    finally {
      jobs--;
      if (!destroyed) draw();
      if (!jobs) idleCbs.forEach((fn) => { try { fn(); } catch {} });
    }
  }

  async function chooseApi() {
    if (jobs || st.streaming || pendingVersion()) return;
    connections = await getConnections();
    if (!connections.length) {toast('先在设置中添加 API 连接');return;}
    const selected = await menu('选择番外 API', connections.map(c => ({
      key: c.id, label: connLabel(c), hint: c.model || '',
    })), { anchor: apiButton, selected: curVersion(x)?.connectionId || x.connectionId });
    if (!selected || jobs || st.streaming || pendingVersion()) return;
    x.connectionId = selected;
    const v = curVersion(x); if(v) v.connectionId = selected;
    await db.kvSet('extraConnectionId',selected); await save(); draw();
  }

  async function readBranch() {
    const current = await db.get('stories', story.id);
    if (!current) throw new Error('找不到这个故事');
    const freshNodes = new Map((await db.byStory(current.id)).map(n => [n.id, n]));
    return { current, freshNodes, boundary: extraChapterBoundary(current, freshNodes, x) };
  }

  async function chooseAnchor() {
    if (jobs || st.streaming || pendingVersion()) return;
    const { current, freshNodes } = await readBranch();
    const chapters = chaptersOf(pathTo(freshNodes, current.headId), { verifyExtra: true }).filter(c => c.eligible);
    const target = await menu('重新选择番外时间点', [
      ...chapters.slice().reverse().map(c => ({ key: c.id, label: `第 ${c.no} 章之后`, hint: c.title })),
      { key: 'before', label: '正史开始前' },
    ], { selected: x.anchorId || 'before' });
    if (!target || jobs || st.streaming || pendingVersion()) return;
    const next = chapters.find(c => c.id === target);
    const old = extraChapterBoundary({ ...current, headId: x.anchorId }, freshNodes, x)?.chapters || [];
    const pinned = new Set(old.filter(c => c.eligible && x.pinned?.includes(c.no)).map(c => c.id));
    x.anchorId = next?.id || null;
    x.anchorNo = next?.no || 0;
    x.pinned = chapters.filter(c => c.no <= x.anchorNo && pinned.has(c.id)).map(c => c.no);
    await save();
    draw();
  }

  async function buildCtx(request = x.request, { signal, writer } = {}) {
    const modules = x.withModules ? [...(await getModules()), ...(story.localModules || [])].filter(m => m.mode !== 'manual' && m.mode !== 'keyword' && story.modules?.[m.id]) : [];
    const base = await getBase();
    const opts = { recentN: x.recentN, pinned: x.pinned || [],
      template: { name: x.tplName, text: x.tplText, scope: x.tplScope, layout: x.layout }, variant: x.variant, cast: x.cast, request,
      scope: x.scope, pov: x.pov, length: x.length, modules, base };
    const invalidAnchor = () => new Error('原时间点已不在当前正史分支，请从右上角「⋯」重新选择时间点。');
    const wantsRecall = signal && x.autoRecall !== false;
    let { current, boundary } = await readBranch();
    if (!boundary) throw invalidAnchor();
    let recall;
    const available = conn => canUseMemoryConnection(conn) && conn.id !== writer?.id &&
      !(conn.model === writer?.model && conn.baseUrl === writer?.baseUrl);
    if (wantsRecall && boundary.chapters.length) {
      const recallId = current.recallConnectionId;
      const conn = await (async () => {
        const configured = recallId ? await db.get('connections', recallId) : null;
        if (available(configured)) return configured;
        const memory = await resolveMemoryConnection();
        return available(memory) ? memory : null;
      })().catch(() => null);
      const fixed = fixedExtraChapters(boundary.chapters, { ...opts, anchorNo: boundary.anchorNo });
      const stamp = value => JSON.stringify(value?.chapters.filter(c => c.eligible) || null);
      const expected = stamp(boundary);
      try {
        recall = await runExtraRecall({ ...boundary, options: { ...opts, story: current, anchorNo: boundary.anchorNo }, fixed,
          conn, signal,
          stillCurrent: async () => stamp((await readBranch()).boundary) === expected,
          onStage: value => { st.recallStatus = value; if (!destroyed) draw(); },
        });
      } catch {
        recall = { status: 'fallback', anchorNo: boundary.anchorNo, candidates: 0, selected: 0, coverage: 0, missing: [], evidence: [] };
      }
      ({ current, boundary } = await readBranch());
      if (!boundary) throw invalidAnchor();
      if (stamp(boundary) !== expected) recall = { ...recall, status: 'fallback', anchorNo: boundary.anchorNo, selected: 0, missing: [], evidence: [] };
    }
    return buildExtraContext(current, { ...opts, ...boundary, recall });
  }

  let jobs = 0;
  let reconnectRequested = false;
  let relayRetry = 0;
  let relayTimer = null;
  let retryTimer = null;
  const retryWait = (until) => Math.max(0, Math.ceil(((until || 0) - Date.now()) / 1000));
  const pendingVersion = () => (x.versions || []).find((v) => v.relayJob);
  function scheduleResume() {
    clearTimeout(relayTimer);
    if (destroyed || relayRetry >= 40) return;
    const delay = Math.min(10000, 1500 * 2 ** Math.min(relayRetry++, 3));
    relayTimer = setTimeout(() => { if (!destroyed && document.visibilityState === 'visible') void resumePending(false); }, delay);
  }
  function resumePending(manual = true) {
    if (destroyed || jobs || st.streaming) return;
    const v = pendingVersion();
    if (!manual && v?.error?.kind === 'relay_throttled') return;
    if (v) { x.cur = x.versions.indexOf(v); return generate('resume'); }
  }
  async function stopPending(v) {
    if (jobs || st.streaming) return;
    jobs++; clearTimeout(relayTimer); draw();
    try {
      await cancelRelayJob(v.relayJob, v.relayContext?.server);
      delete v.relayJob; delete v.relayContext;
      clearTimeout(relayTimer); relayRetry = 0;
      v.stopped = !!v.text?.trim(); v.status = v.stopped ? 'partial' : 'error';
      v.error = v.stopped ? null : { message: '已停止', hint: '可以重新生成一个版本。' };
      await save(); draw();
    } catch (e) { toast(e.message, 4000); }
    finally {
      jobs--; reconnectRequested = false;
      if (!destroyed) draw();
      if (!jobs) idleCbs.forEach((f) => { try { f(); } catch {} });
    }
  }
  const idleCbs = new Set();
  async function generate(mode, note = '') {
    if (st.streaming || jobs || destroyed) return;
    const wait = retryWait(curVersion(x)?.retryAfter);
    if (mode === 'new' && wait) { toast(`请 ${wait} 秒后再重试`); return; }
    if (mode !== 'resume' && pendingVersion()) { toast('先接回或停止后台生成，再开始新的生成'); return; }
    jobs++;
    draw();
    try { return await generateInner(mode, note); }
    catch (e) { toast('生成失败：' + (e?.message || e), 4000); }
    finally { st.recall = null; st.recallStatus = ''; jobs--; if (!destroyed) draw(); if (reconnectRequested && !destroyed) { reconnectRequested = false; void resumePending(false); } if (!jobs) idleCbs.forEach((f) => { try { f(); } catch {} }); }
  }
  async function generateInner(mode, note) {
    // 先固定当前版本，异步读取连接和素材时不能串到另一个版本。
    const resuming = mode === 'resume';
    let v = mode === 'continue' || resuming ? curVersion(x) : null;
    if (resuming && !v?.relayJob) return;
    if (mode === 'continue' && !v?.text?.trim()) return;
    const saved = resuming ? v.relayContext : null;
    const outputBoundary=resuming?!!saved?.outputBoundary:true;
    const resumeJob = resuming ? v.relayJob : null;
    let route;
    let conn = resuming ? saved?.connection : await extraConnection(v?.connectionId || x.connectionId);
    if (!conn) { toast('这篇番外的 API 未选择或已被删除，请点右上角选择番外 API'); return; }
    const ctrl = new AbortController();
    if (!v) st.recall = ctrl;
    const ctx = v?.context || await buildCtx(v?.request ?? x.request, v ? {} : { signal: ctrl.signal, writer: conn });
    if (ctrl.signal.aborted || destroyed) {
      if (x.pending) { delete x.pending; await save(); }
      return;
    }
    st.recallStatus = ctx.info.recall && !ctx.info.recall.evidence.length ? '未找到额外旧剧情，已按现有素材继续。' : '';
    let base = stripReasoning(saved?.base,{streaming:true});
    const continuation = resuming ? saved.mode === 'continue' : mode === 'continue';
    const previousText = stripReasoning(v?.text,{streaming:true});
    const messages = [...ctx.messages];
    if (continuation) {
      if (!resuming) base = stripReasoning(v.text,{streaming:true});
      // 早先保存的番外上下文没有摘录提醒，续写时仅补在本次请求的尾部。
      const reminder = journalBookReminder((ctx.info?.parts || [])
        .filter(p => /^(番外通用要求|形式 · |规则模块 · |世界设定)/.test(p.label)).map(p => p.text));
      messages.push({ role: 'assistant', content: base }, { role: 'user', content: '（接着当前版本末尾往下写。已写内容保留，不重复，不另起标题；即使上一段已有收束，也按新进展继续。）' + (note ? '\n【本次续写要求】\n' + note : '') + (reminder && !ctx.messages[0]?.content?.includes(reminder) ? reminder : '') });
    } else if (!resuming) {
      v = { id: uid(), text: '', createdAt: Date.now(), request: x.request, context: ctx, layout:ctx.info.layout || '', layoutVersion:1, variant:x.variant || '', cast:x.cast, connectionId:conn.id };
      st.raw = null;
      x.versions = x.versions || [];
      x.versions.push(v);
      x.cur = x.versions.length - 1;
    }
    if (!resuming) v.connectionId = conn.id;
    v.status = 'streaming'; v.error = null; v.stopped = false; v.thinking = false; v.model = conn?.model || '';
    delete v.retryAfter;
    delete x.pending;
    await save();
    st.streaming = { ctrl, version: v };
    st.recall = null;
    draw();
    let usageRaw = null;
    let lastSave = 0;
    let pendingRelay = false;
    let autoResume = false;
    const onHide = () => { if (document.visibilityState === 'hidden') void save(); };
    document.addEventListener('visibilitychange', onHide);
    try {
      const r = await streamWithRetry(conn, {
        system: ctx.system, messages, signal: ctrl.signal, maxTokens: Number(conn.maxTokens) || Math.min(8000, Math.ceil(lengthOf(x.length)[1] * 2) + 1500),
        resumeJob, relayServer: saved?.server || '',
        backgroundRetry: true,
        onProgress: state => {
          if (st.streaming?.version !== v) return;
          const status = retryStatus(state);
          if (st.streaming.progress === status) return;
          st.streaming.progress = status;
          if (!destroyed && !v.text) draw({ stick: true });
        },
        outputBoundary,
        routeSnapshot: saved?.routes,
        onModelChange: resuming && previousText.length > base.length ? null : async next => {
          delete v.relayJob; delete v.relayContext;
          conn = next;
          v.model = next.model;
          await save();
        },
        onJob: async (jobId, server, routes) => {
          v.relayJob = jobId;
          v.relayContext = { server, routes, base, mode: continuation ? 'continue' : 'new', outputBoundary, inChars: ctx.info.totalChars + base.length,
            connection: { ...Object.fromEntries(['model', 'stream', 'priceMode', 'pricePerCall', 'priceIn', 'priceOut', 'priceCache', 'currency'].map((k) => [k, conn[k]])), format: guessFormat(conn) } };
          try { await db.put('extras', x); }
          catch { throw new ApiError('storage', '无法保存后台任务', { hint: '请先检查设备存储空间，再重试。' }); }
        },
        onText: (_d, full) => {
          // 后台从头重放时，追上现有文字前不回退，也不重复追加。
          if (resuming && base.length + full.length < previousText.length) return;
          v.text = base + full; v.thinking = false;
          st.streaming.progress = '';
          if (!st.frame) st.frame = requestAnimationFrame(() => { st.frame = 0; if (!destroyed) draw({ stick: true }); });
          const now = Date.now(); if (now - lastSave > 1500) { lastSave = now; save(); }
        },
        onThinking: () => { if (!v.thinking && !v.text) { v.thinking = true; draw(); } },
      }, { requestKind: resuming ? '接回番外' : continuation ? '续写番外' : '番外', storyId: story.id });
      v.text = resuming && previousText.length > base.length + r.text.length ? previousText : base + r.text;
      v.status = r.truncated ? 'partial' : 'done';
      route = r.route;
      usageRaw = r.usage || null;
    } catch (e) {
      route = e.route;
      const err = e instanceof ApiError ? e.toJSON() : { message: String(e?.message || e) };
      usageRaw=e?.usage || usageRaw;
      const received = base + (e?.partial ?? (v.text || '').slice(base.length));
      v.text = v.relayJob && previousText.length > received.length ? previousText : received;
      const has = !!v.text.trim();
      pendingRelay = !!v.relayJob && (['relay_network', 'relay_auth', 'relay_config', 'relay_throttled'].includes(err.kind) || (err.kind === 'aborted' && ['leave', 'reconnect'].includes(ctrl.signal.reason)));
      if (pendingRelay) {
        v.status = 'streaming'; autoResume = err.kind === 'relay_network';
        v.error = err.kind === 'relay_throttled'
          ? { ...err, hint: '请稍等再手动接回，原任务仍可取回。' }
          : { ...err, message: autoResume && relayRetry < 40 ? '连接断了，正在自动接回…' : '后台生成待接回', hint: '服务器仍会继续生成，回到前台或恢复网络后会自动接回，也可点“接回后台生成”。成功后最多保留 24 小时，满额时可能提前清理。' };
      } else if (err.kind === 'aborted') { v.stopped = has; v.status = has ? 'partial' : 'error'; v.error = has ? null : { message: '已停止', hint: '还没写出内容就停下了，可以点“重写”。' }; }
      else { v.status = has ? 'partial' : 'error'; v.error = err; if (!resuming) v.retryAfter = Date.now() + 10000; }
    } finally {
      document.removeEventListener('visibilitychange', onHide);
      if (st.frame) { cancelAnimationFrame(st.frame); st.frame = 0; }
      st.streaming = null;
      v.thinking = false;
      const outChars = Math.max(0, (v.text || '').length - base.length) + recoverableOutput(v.error).length;
      if (!pendingRelay && (outChars > 0 || usageRaw)) {
        const u = normalizeUsage(usageRaw, { inChars: v.relayContext?.inChars ?? ctx.info.totalChars + base.length, outChars });
        const c = computeCost(u, route || conn);
        if (continuation && v.usageN) {
          v.usageN = { input: v.usageN.input + u.input, cached: (v.usageN.cached || 0) + u.cached, output: v.usageN.output + u.output, est: v.usageN.est || u.est };
          v.cost = c && v.cost && v.cost.currency === c.currency ? { ...c, amount: v.cost.amount + c.amount, est: v.cost.est || c.est } : (c || v.cost || null);
        } else { v.usageN = u; v.cost = c; }
        await recordUsage({ kind: '番外', storyId: story.id, connectionId: route?.id, slot: route?.slot, model: conn.model, usage: u, cost: c, requestId: v.relayJob ? v.relayContext.server + '/' + v.relayJob : null });
      }
      if (!pendingRelay) { delete v.relayJob; delete v.relayContext; relayRetry = 0; clearTimeout(relayTimer); }
      else if ((v.text || '').length > previousText.length) relayRetry = 0;
      await save();
      if (autoResume) scheduleResume();
      if (!destroyed) draw();
    }
  }

  async function moreMenu() {
    if (st.streaming || jobs) return;
    if (pendingVersion()) { toast('请先接回或停止后台生成'); return; }
    const v = curVersion(x);
    const k = await menu(extraTitle(x), [
      v ? { key: 'edit', label: '修改文字' } : null,
      v ? { key: 'copy', label: '复制全文' } : null,
      { key: 'ctx', label: '查看发给模型的内容', hint: '这篇用了哪几章、哪些角色卡' },
      { key: 'anchor', label: '重新选择时间点', hint: '用于下一次生成，已保存的版本继续保留原素材' },
      v && x.versions.length > 1 ? { key: 'delv', label: '删除当前这个版本', danger: true } : null,
      { key: 'del', label: '删除这篇番外', danger: true },
    ]);
    if (k === 'copy') navigator.clipboard?.writeText(v.text || '').then(() => toast('已复制'), () => toast('复制失败'));
    else if (k === 'edit') {
      const s = sheet({ title: '修改番外' });
      const area = el('textarea', { style: { minHeight: '56vh' } });
      area.value = v.text || '';
      s.body.append(el('div', { class: 'field' }, area));
      s.foot.append(el('button', { class: 'btn ghost', onclick: () => s.close() }, '取消'),
        el('button', { class: 'btn primary', onclick: async () => { v.text = area.value; v.edited = true; await save(); s.close(); toast('已修改'); draw(); } }, '保存'));
    } else if (k === 'ctx') {
      let ctx;
      try { ctx = v?.context || await buildCtx(); }
      catch (error) { toast(error.message); return; }
      const recall = ctx.info.recall;
      const chaptersText = list => list?.length ? '第 ' + list.join('、') + ' 章' : '无';
      const s = sheet({ title: '这篇番外发给模型的内容' });
      s.body.append(
        el('div', { class: 'hint', style: { marginTop: 0, marginBottom: '10px' } }, `共约 ${ctx.info.totalChars.toLocaleString()} 字（粗估约 ${approxTokens(ctx.info.totalChars).toLocaleString()} token）。正史素材：${ctx.info.chapters.length ? '第 ' + ctx.info.chapters.join('、') + ' 章' : '无'}；角色卡：${ctx.info.cards.join('、') || '无'}。`),
        el('div', { class: 'hint', text: `最近章节：${chaptersText(ctx.info.recentChapters)}；手动指定：${chaptersText(ctx.info.pinnedChapters)}；模板快照：${chaptersText(ctx.info.snapshotChapters)}。` }),
        recall ? el('details', { class: 'card', open: true },
          el('summary', {}, '番外检索诊断'),
          el('div', { class: 'hint', text: `合法范围：当前分支第 1–${recall.anchorNo} 章。初筛候选 ${recall.candidates}，第一轮采用 ${recall.selected}，覆盖补检 ${recall.coverage ? '1 次' : '未触发'}，最终采用 ${recall.evidence.length}。` }),
          ...recall.evidence.map(row => el('div', {}, el('strong', { text: `第 ${row.chapter} 章${row.reason ? ' · ' + row.reason : ''}` }),
            el('pre', { class: 'raw', text: row.text }))),
          recall.missing?.length ? el('div', { class: 'hint', text: '未找到可靠证据：' + recall.missing.join('、') }) : null) : null,
        ...ctx.info.parts.map((p) => el('details', { class: 'card', style: { padding: '10px 12px' } }, el('summary', { style: { cursor: 'pointer', fontSize: '14px' }, text: `${p.label} · ${p.chars.toLocaleString()} 字` }), el('pre', { class: 'raw', text: p.text }))),
        el('details', { class: 'card', style: { padding: '10px 12px' } }, el('summary', { style: { cursor: 'pointer', fontSize: '14px' }, text: '最后的要求' }), el('pre', { class: 'raw', text: ctx.messages[0].content })));
      s.foot.append(el('button', { class: 'btn primary', onclick: () => s.close() }, '关闭'));
    } else if (k === 'anchor') await chooseAnchor();
    else if (k === 'delv') {
      if (!confirm('删除当前这个版本？')) return;
      x.versions.splice(x.cur, 1); x.cur = Math.max(0, Math.min(x.cur, x.versions.length - 1)); await save(); draw();
    } else if (k === 'del') {
      if (!confirm('删除这篇番外？')) return;
      await db.del('extras', x.id); toast('已删除'); go(`extra/${encodeURIComponent(story.id)}`);
    }
  }

  const reconnect = () => {
    if (destroyed) return;
    relayRetry = 0; clearTimeout(relayTimer);
    if (st.streaming?.version.relayJob) { reconnectRequested = true; st.streaming.ctrl.abort('reconnect'); }
    else if (jobs) reconnectRequested = true;
    else void resumePending(false);
  };
  const onVisible = () => { if (document.visibilityState === 'visible') reconnect(); };
  const onOnline = () => { if (document.visibilityState === 'visible') reconnect(); };
  document.addEventListener('visibilitychange', onVisible);
  window.addEventListener('online', onOnline);
  draw();
  if (pendingVersion()) void resumePending(false);
  else if (x.pending) generate('new');
  const unwatch = watchStory(story, null, PLAY_KEYS);
  const destroy = () => { destroyed = true; lineNumbers.disconnect(); unwatch(); clearTimeout(relayTimer); clearTimeout(retryTimer); document.removeEventListener('visibilitychange', onVisible); window.removeEventListener('online', onOnline); if (st.streaming) st.streaming.ctrl.abort('leave'); st.recall?.abort('leave'); };
  destroy.busy = () => jobs > 0;
  destroy.onIdle = (fn) => { idleCbs.add(fn); return () => idleCbs.delete(fn); };
  // 只有已经拿到服务器任务编号的请求才能安全脱离页面；直连请求保持原来的驻留逻辑。
  destroy.background = () => {
    const live = st.streaming?.version;
    if (live?.relayJob && !st.streaming.ctrl.signal.aborted) st.streaming.ctrl.abort('leave');
  };
  destroy.show = () => { documentFooter.refresh(); draw(); reconnect(); };
  return destroy;
}
