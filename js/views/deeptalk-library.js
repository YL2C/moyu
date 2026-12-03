import { db } from '../db.js';
import { readLongTermMemory } from '../long-term-memory.js';
import { longTermWriteLimits } from '../long-term-write-rules.js';
import { longTermMemoryPanel } from './long-term-memory.js';
import { LONG_TERM_ALWAYS_LIMIT, longTermAlwaysLimit } from '../long-term-memory-recall.js';
import { setStoryIndexMode, storyIndexMode } from '../deeptalk-story-index.js';
import { estimateMemoryBackfill } from '../deeptalk-memory.js';
import { chatInputBudget, chatMinRounds, MAX_CHAT_ROUNDS } from '../deeptalk-window.js';
import { el, sheet, pickRawFile, toast } from '../util.js';
import { shortMemoryDay, timelineGroups, TIMELINE_LIMIT } from '../deeptalk-timeline.js';
import { connLabel, go } from '../state.js';
import { MATERIAL_SLOTS, MATERIAL_LABELS, TOPIC_SLOTS, MATERIAL_MAX_BYTES, RECALL_LABELS,
  parseMaterialPackage, parseTopicDocument, currentMaterial } from '../deeptalk-materials.js';
import { deepTalkMaterials, deepTalkMemory, deepTalkSettings, deepTalkConnections, saveDeepTalkMaterials, saveMaterialEdit,
  restoreMaterialEdition, saveDeepTalkSettings,
  refreshStoryIndexesNow, storyIndexMaintenanceStatus, changeMemoryTimeline, showLegacyMemory, searchDeepTalkMessages } from '../deeptalk.js';

const button = (label, click, attrs = {}) => el('button', { type: 'button', class: 'btn small', onclick: click, ...attrs }, label);
const date = timestamp => new Date(timestamp).toLocaleString('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });
const PACKAGE_FILE_TYPES = '.json,application/json';
const TOPIC_FILE_TYPES = `${PACKAGE_FILE_TYPES},.md,.markdown,.txt,text/markdown,text/plain`;

async function readPackage(file, options) {
  if (file.size > MATERIAL_MAX_BYTES) throw new Error('资料包不能超过 4 MB');
  return parseMaterialPackage(await file.text(), options);
}

export function openDeepTalkLibrary({ onCarry, onOrganize, onBackfill, onClose, initialTab }) {
  let stopIndexWatch = () => {};
  let stopHistorySearch = () => {};
  const panel = sheet({ title: '资料与记忆', onClose: () => { stopIndexWatch(); stopHistorySearch(); onClose?.(); } });
  panel.panel.classList.add('deeptalk-sheet');
  const content = el('div', { class: 'deeptalk-sheet-content' });
  const tabs = el('div', { class: 'deeptalk-sheet-tabs' });
  panel.body.append(tabs, content);
  panel.foot.append(button('完成', panel.close));
  let request = 0;

  async function draw(tab = 'materials') {
    stopIndexWatch();
    stopHistorySearch();
    const token = ++request;
    tabs.hidden = false;
    tabs.replaceChildren(...[['materials', '资料包'], ['memories', '聊天记忆'], ['long-term', '长期动态记忆'], ['settings', '整理设置']].map(([id, label]) =>
      button(label, () => void draw(id), { 'aria-pressed': String(tab === id) })));
    content.replaceChildren(el('div', { class: 'deeptalk-subtle' }, '读取中…'));
    try {
      if (tab === 'materials') {
        const data = await deepTalkMaterials();
        if (token === request) drawMaterials(data);
      } else if (tab === 'memories') {
        const data = await deepTalkMemory();
        if (token === request) drawMemories(data);
      } else if (tab === 'long-term') {
        const [data, settings] = await Promise.all([readLongTermMemory(), deepTalkSettings()]);
        if (token === request) content.replaceChildren(longTermMemoryPanel(data, { onCarry, onClose: panel.close, settings }));
      } else {
        const [settings, connections, stories] = await Promise.all([deepTalkSettings(), deepTalkConnections(), db.all('stories')]);
        if (token === request) drawSettings(settings, connections, stories);
      }
    } catch (error) { if (token === request) content.replaceChildren(el('p', { class: 'deeptalk-subtle' }, error.message)); }
  }

  async function importDocuments(button, load) {
    const token = request;
    button.disabled = true;
    try {
      const documents = await load();
      if (!documents) return;
      const present = await deepTalkMaterials();
      const changed = Object.entries(documents).some(([slot, original]) => present[slot] && present[slot].original.sha256 !== original.sha256);
      if (changed) {
        const activation = Object.keys(TOPIC_SLOTS).every(slot => Object.hasOwn(documents, slot))
          ? '导入后会同时启用两份专题。' : '导入后会启用新资料。';
        if (!window.confirm(activation + '旧原件和编辑记录仍可在版本中查看。继续导入吗？')) return;
      }
      const result = await saveDeepTalkMaterials(documents);
      toast(result.changed ? '已导入' : '这份资料已经导入');
      if (token === request && panel.panel.isConnected) await draw();
    } catch (error) { toast(error.message || '资料导入失败', 4200); }
    finally { button.disabled = false; }
  }

  function drawMaterials(data) {
    const importButton = button('导入资料包', event => importDocuments(event.currentTarget, async () => {
      const file = await pickRawFile(PACKAGE_FILE_TYPES);
      return file ? readPackage(file) : null;
    }));
    const cards = slots => Object.entries(slots).map(([slot, label]) => {
      const document = currentMaterial(data[slot]);
      const isTopic = Object.hasOwn(TOPIC_SLOTS, slot);
      return el('div', { class: 'deeptalk-list-item' },
        el('div', { class: 'deeptalk-list-title' }, label),
        el('div', { class: 'deeptalk-subtle' }, document ? document.sourceName : '等待导入'),
        el('div', { class: 'deeptalk-panel-actions' },
          document && button('查看全文与编辑', () => drawDocument(slot, data[slot])),
          isTopic && button(document ? '导入新版本' : '导入专题', event => importDocuments(event.currentTarget, async () => {
            const file = await pickRawFile(TOPIC_FILE_TYPES);
            if (!file) return null;
            if (/\.json$/i.test(file.name) || file.type === 'application/json') return readPackage(file, { topicsOnly: true });
            return { [slot]: await parseTopicDocument(slot, file) };
          }))));
    });
    content.replaceChildren(
      el('div', { class: 'deeptalk-panel-actions' }, importButton),
      ...cards(MATERIAL_SLOTS),
      el('h3', {}, '专题资料'),
      el('p', { class: 'deeptalk-subtle' }, '可单独导入 Markdown 或 TXT。专题 JSON 资料包会一次导入两份。'),
      ...cards(TOPIC_SLOTS));
  }

  function drawDocument(slot, record, versionId = currentMaterial(record).id, partId = '') {
    request++;
    tabs.hidden = true;
    const active = currentMaterial(record);
    const versions = [record.original, ...record.editions];
    const document = versions.find(version => version.id === versionId) || active;
    const editable = document.id === active.id;
    const part = document.sections.find(section => section.id === partId) || document.sections[0];
    const recallLabel = Object.hasOwn(RECALL_LABELS, part.recall) ? RECALL_LABELS[part.recall] : '';
    const hint = typeof part.hint === 'string' ? part.hint.trim() : '';
    const versionSelect = el('select', { 'aria-label': '资料版本', onchange: event => drawDocument(slot, record, event.target.value, part.id) },
      versions.map(version => el('option', { value: version.id, selected: version.id === document.id },
        `${version.id === record.original.id ? '导入原件' : date(version.at)}${version.id === active.id ? ' · 使用中' : ''}`)));
    const full = el('textarea', { readonly: true, rows: '9', 'aria-label': `${MATERIAL_LABELS[slot]}全文`, class: 'deeptalk-document-text' });
    full.value = document.text;
    const find = el('input', { type: 'search', placeholder: '搜索原文', 'aria-label': '搜索原文' });
    const search = () => {
      const query = find.value.trim();
      if (!query) return;
      let at = full.value.toLowerCase().indexOf(query.toLowerCase(), full.selectionEnd);
      if (at < 0) at = full.value.toLowerCase().indexOf(query.toLowerCase());
      if (at < 0) { toast('没有找到这段文字'); return; }
      full.focus(); full.setSelectionRange(at, at + query.length);
    };
    find.addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); search(); } });
    const sectionSelect = el('select', { 'aria-label': '选择段落', onchange: event => drawDocument(slot, record, document.id, event.target.value) },
      document.sections.map(section => el('option', { value: section.id, selected: section.id === part.id }, section.title)));
    const editor = el('textarea', { rows: '6', readonly: !editable, 'aria-label': '段落原文', class: 'deeptalk-document-text' });
    editor.value = document.text.slice(part.start, part.end);
    const onlyManual = el('input', { type: 'checkbox', checked: !!part.manualOnly, disabled: !editable });
    const save = button('保存编辑', async () => {
      save.disabled = true;
      try {
        const materials = await saveMaterialEdit(slot, document.id, part.id, editor.value, onlyManual.checked);
        drawDocument(slot, materials[slot], undefined, part.id);
        toast('已保存新版本');
      } catch (error) { toast(error.message); save.disabled = false; }
    });
    content.replaceChildren(...[button('返回资料', () => void draw()),
      el('h3', {}, MATERIAL_LABELS[slot]),
      el('div', { class: 'deeptalk-panel-actions' }, versionSelect,
        !editable && button('启用该版本', async () => {
          try { const result = await restoreMaterialEdition(slot, document.id); drawDocument(slot, result[slot], document.id, part.id); }
          catch (error) { toast(error.message); }
        })),
      el('div', { class: 'deeptalk-panel-actions' }, find, button('查找', search)), full,
      el('h3', {}, '按段编辑'), sectionSelect,
      recallLabel && el('p', { class: 'deeptalk-subtle' }, `默认调用 · ${recallLabel}`),
      hint && !/^(?:undefined|null)$/i.test(hint) && el('p', { class: 'deeptalk-subtle' }, hint), editor,
      ...(editable ? [el('label', { class: 'deeptalk-check' }, onlyManual, '仅手动带入')] : []),
      el('div', { class: 'deeptalk-panel-actions' }, editable && save,
        editable && !part.duplicateOf && !(Object.hasOwn(TOPIC_SLOTS, slot) && part.recall === 'view_only') &&
          button('带入下一条', () => { onCarry(`${slot}/${part.id}`, part.title); panel.close(); }))].filter(Boolean));
  }

  function drawMemories(memory) {
    const hasTimeline = Array.isArray(memory.timeline);
    const toggle = hasTimeline && button(memory.timelineLegacyView ? '启用追加列表' : '切回旧版显示', async () => {
      try { await showLegacyMemory(!memory.timelineLegacyView); await draw('memories'); }
      catch (error) { toast(error.message); }
    });
    const timeline = hasTimeline && !memory.timelineLegacyView ? timelineList(memory.timeline) :
      el('div', {}, (Array.isArray(memory.snapshot) ? memory.snapshot : []).filter(Boolean)
        .map(item => el('div', { class: 'deeptalk-list-item' },
          el('span', { class: 'deeptalk-subtle' }, item.label), el('div', { class: 'deeptalk-quote' }, item.quote))));
    content.replaceChildren(...[historySearchPanel(), el('h3', {}, '近期脉络'),
      hasTimeline && el('p', { class: 'deeptalk-subtle' }, `首次迁移保留 ${memory.migratedTimelineCount} 条旧记忆`),
      memory.timelineMigrationFailed && el('p', { class: 'deeptalk-subtle', role: 'status' }, '迁移未完成，正在使用旧版记忆。重新打开可再试。'),
      toggle, timeline,
      button('长期动态记忆', () => void draw('long-term'))].filter(Boolean));
  }

  function historySearchPanel() {
    const input = el('input', { type: 'search', 'aria-label': '查找聊天原文', placeholder: '输入关键词' });
    const submit = el('button', { type: 'submit', class: 'btn small' }, '查找');
    const status = el('p', { class: 'deeptalk-subtle', role: 'status' });
    const results = el('div');
    let search;
    stopHistorySearch = () => { search?.abort(); };

    function showGroup(title, messages, term) {
      const list = el('div');
      const more = button('显示更多', () => appendPage());
      let shown = 0;
      function appendPage() {
        for (const message of messages.slice(shown, shown + 20)) {
          const text = message.text;
          const position = text.normalize('NFKC').toLowerCase().indexOf(term);
          const start = message.text.length <= 160 ? 0 : Math.max(0, position - 56);
          const preview = (start ? '…' : '') + text.slice(start, start + 160).trim() + (start + 160 < text.length ? '…' : '');
          const hasDate = Number.isFinite(message.at) && Number.isFinite(new Date(message.at).getTime());
          const label = [hasDate ? date(message.at) : '日期未知',
            message.alternate && '其他版本', message.partial && '未完成', message.excludeContext && '不再联想']
            .filter(Boolean).join(' · ');
          list.append(el('details', { class: 'deeptalk-list-item' },
            el('summary', {}, el('span', { class: 'deeptalk-subtle' }, label),
              el('div', { class: 'deeptalk-quote' }, preview)),
            el('div', { class: 'deeptalk-quote' }, text)));
        }
        shown += 20;
        more.hidden = shown >= messages.length;
      }
      appendPage();
      return el('section', {}, el('h4', {}, `${title} · ${messages.length} 条`), list, more);
    }

    input.addEventListener('input', () => {
      search?.abort();
      status.textContent = '';
      results.replaceChildren();
    });
    const form = el('form', { onsubmit: async event => {
      event.preventDefault();
      search?.abort();
      const query = input.value.trim();
      results.replaceChildren();
      if (!query) { status.textContent = '请输入关键词。'; return; }
      const controller = new AbortController();
      search = controller;
      status.textContent = '正在搜索聊天原文…';
      try {
        const { user, assistant } = await searchDeepTalkMessages(query, { signal: controller.signal });
        if (controller.signal.aborted) return;
        status.textContent = user.length || assistant.length ? '' : '没有找到匹配的聊天原文。';
        const term = query.normalize('NFKC').toLowerCase();
        if (user.length) results.append(showGroup('你的发言', user, term));
        if (assistant.length) results.append(showGroup('助手回复', assistant, term));
      } catch {
        if (!controller.signal.aborted) status.textContent = '暂时读不到聊天原文，请重试。';
      }
    } }, el('div', { class: 'deeptalk-panel-actions' }, input, submit));
    return el('details', { class: 'deeptalk-list-item' }, el('summary', {}, '搜索聊天原文'), form, status, results);
  }

  function timelineList(rows) {
    const { recent, history } = timelineGroups(rows);
    const search = el('input', { type: 'search', 'aria-label': '搜索近期和历史记忆', placeholder: '搜索近期和历史记忆' });
    const results = el('div');
    const card = ({ id, day, entry, pinned = entry.pinned }) => {
      const change = async action => {
        try { await changeMemoryTimeline(id, action); await draw('memories'); }
        catch (error) { toast(error.message); }
      };
      return el('div', { class: 'deeptalk-list-item' },
        entry.manualOnly && el('p', { class: 'deeptalk-subtle' }, '仅手动'),
        el('div', { class: 'deeptalk-quote' }, [shortMemoryDay(day), entry.text || entry.quote, entry.meaning].filter(Boolean).join('｜')),
        entry.text && entry.text !== entry.quote && el('details', {}, el('summary', {}, '查看原话'), el('p', {}, entry.quote)),
        el('div', { class: 'deeptalk-panel-actions' }, button(pinned ? '取消置顶' : '置顶', () => change('pin')),
          entry.manualOnly && button('带入下一条', () => { onCarry('timeline/' + id, entry.label); panel.close(); }),
          button('删除', () => change('delete'))));
    };
    const drawResults = () => {
      const term = search.value.trim().normalize('NFKC').toLowerCase();
      const matches = row => !term || [row.day, shortMemoryDay(row.day), row.entry.label, row.entry.text, row.entry.quote, row.entry.meaning]
        .some(value => typeof value === 'string' && value.normalize('NFKC').toLowerCase().includes(term));
      const sections = [];
      for (const label of new Set([...recent, ...history].map(row => row.entry.label))) {
        const current = recent.filter(row => row.entry.label === label && matches(row));
        const past = history.filter(row => row.entry.label === label && matches(row));
        if (!current.length && !past.length) continue;
        if (current.length) sections.push(el('h4', {}, label), ...current.map(card));
        if (past.length) {
          const name = { 近期近况: '历史近况', 新梗: '历史新梗' }[label] || `历史${label}`;
          sections.push(el('details', { open: !!term }, el('summary', {}, `${name} · ${past.length} 条`), past.map(card)));
        }
      }
      results.replaceChildren(...(sections.length ? sections :
        [el('p', { class: 'deeptalk-subtle' }, term ? '没有找到这条记忆' : '整理后显示近期发言。')]));
    };
    search.addEventListener('input', drawResults);
    drawResults();
    return el('div', {}, el('p', { class: 'deeptalk-subtle' }, `每类展示 ${TIMELINE_LIMIT} 条，其余可在历史中查看。`), search, results);
  }

  function drawSettings(settings, connections, stories) {
    const inputBudget = el('input', { type: 'number', min: '1000', step: '1', required: true, 'aria-label': '单轮输入目标（Token）' });
    inputBudget.value = chatInputBudget(settings.inputTokenBudget);
    const contextMinimum = el('input', { type: 'number', min: '1', max: String(MAX_CHAT_ROUNDS), step: '1', required: true, 'aria-label': '近期对话保底轮数' });
    contextMinimum.value = chatMinRounds(settings.minContextRounds);
    const select = el('select', { 'aria-label': '日常记忆整理 API' },
      el('option', { value: '' }, '暂不选择'), connections.map(conn => el('option', { value: conn.id }, `${connLabel(conn)} · ${conn.model}`)));
    select.value = connections.some(conn => conn.id === settings.memoryConnectionId) ? settings.memoryConnectionId : '';
    const webConnections = connections.filter(conn => conn.model === 'perplexity/sonar');
    const webSearch = el('select', { 'aria-label': '网页搜索 API' },
      el('option', { value: '' }, '暂不选择'), webConnections.map(conn => el('option', { value: conn.id }, connLabel(conn))));
    webSearch.value = webConnections.some(conn => conn.id === settings.webSearchConnectionId) ? settings.webSearchConnectionId : '';
    const automatic = el('input', { type: 'checkbox', checked: !!select.value && settings.autoMemory, disabled: !select.value });
    const topics = el('input', { type: 'checkbox', checked: !!select.value && settings.autoTopics, disabled: !select.value });
    const storyRecall = el('input', { type: 'checkbox', checked: !!select.value && settings.autoStoryRecall });
    const searchMemory = el('input', { type: 'checkbox', checked: settings.autoSearchMemory });
    const autoWrite = el('input', { type: 'checkbox', checked: settings.autoWriteLongTermMemory });
    const writerLimits = longTermWriteLimits(settings);
    const writeRequests = el('input', { type: 'number', min: '1', max: '4', step: '1', required: true });
    const writeInput = el('input', { type: 'number', min: '1000', max: '80000', step: '1', required: true });
    writeRequests.value = writerLimits.requests;
    writeInput.value = writerLimits.input;
    const alwaysBudget = el('input', { type: 'number', min: '0', max: String(LONG_TERM_ALWAYS_LIMIT), step: '1', required: true });
    alwaysBudget.value = longTermAlwaysLimit(settings);
    const scope = el('select', { 'aria-label': '跑团检索范围' },
      el('option', { value: 'all' }, '全部故事'), el('option', { value: 'selected' }, '仅所选故事'));
    scope.value = settings.storyRecallScope === 'selected' ? 'selected' : 'all';
    const selectedStories = new Set(settings.storyRecallIds || []);
    const storyList = el('div');
    for (const story of [...stories].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))) {
      const check = el('input', { type: 'checkbox', checked: selectedStories.has(story.id) });
      check.addEventListener('change', () => {
        if (check.checked) selectedStories.add(story.id);
        else selectedStories.delete(story.id);
      });
      storyList.append(el('label', { class: 'deeptalk-check' }, check, story.title || '未命名故事'));
    }
    if (!stories.length) storyList.append(el('p', { class: 'deeptalk-subtle' }, '本机暂无跑团故事。'));
    const storyControls = el('div', {},
      el('label', { class: 'deeptalk-field' }, '跑团检索范围', scope), storyList,
      el('p', { class: 'deeptalk-subtle' }, '按上方范围检索故事标题、角色卡及别名、设定、剧情、番外与讨论，优先当前分支。跑团摘录和角色梗概共用 800 字预算。'));
    const updateStoryControls = () => {
      storyControls.hidden = !storyRecall.checked;
      storyList.hidden = scope.value !== 'selected';
    };
    select.addEventListener('change', () => {
      automatic.disabled = topics.disabled = !select.value;
      if (!select.value) automatic.checked = topics.checked = false;
      updateStoryControls();
    });
    scope.addEventListener('change', updateStoryControls);
    storyRecall.addEventListener('change', updateStoryControls);
    updateStoryControls();
    const save = async () => {
      if (!inputBudget.reportValidity() || !contextMinimum.reportValidity()) throw new Error('请检查输入预算和保底轮数。');
      if (!writeRequests.reportValidity() || !writeInput.reportValidity()) throw new Error('请检查本轮请求和累计输入上限。');
      if (!alwaysBudget.reportValidity()) throw new Error('请检查长期记忆常驻额度。');
      return saveDeepTalkSettings({ memoryConnectionId: select.value, webSearchConnectionId: webSearch.value,
        autoMemory: !!select.value && automatic.checked, autoTopics: !!select.value && topics.checked,
        autoStoryRecall: storyRecall.checked, autoSearchMemory: searchMemory.checked,
        autoWriteLongTermMemory: autoWrite.checked, longTermWriteRequests: Number(writeRequests.value),
        longTermWriteInputTokens: Number(writeInput.value), longTermAlwaysTokens: Number(alwaysBudget.value),
        inputTokenBudget: Number(inputBudget.value), minContextRounds: Number(contextMinimum.value),
        storyRecallScope: scope.value, storyRecallIds: stories.filter(story => selectedStories.has(story.id)).map(story => story.id) });
    };
    const backfill = button('回补整理', async () => {
      const connectionId = select.value;
      if (!connectionId) return toast('请先选择日常记忆整理 API。');
      const token = request;
      backfill.disabled = true;
      try {
        const plan = await estimateMemoryBackfill(connectionId);
        if (token !== request || !backfill.isConnected || select.value !== connectionId) return;
        if (!plan.requestCount) return toast('没有可回补的旧消息。');
        if (!window.confirm(`可回补 ${plan.ids.length} 轮，预计最多 ${plan.requestCount} 次请求（${plan.connection.model}）。确认开始？`)) return;
        await save();
        panel.close();
        await onBackfill(plan);
      } catch (error) { toast(error.message || '无法预估回补请求'); }
      finally { backfill.disabled = false; }
    });
    const indexStatus = el('p', { class: 'deeptalk-subtle', role: 'status', 'aria-live': 'polite' });
    let requested = false;
    let mode = '';
    const refreshIndex = button('立即生成／刷新索引', async () => {
      if (!storyRecall.checked || !select.value) return toast('请启用跑团自动联想并选择整理 API');
      refreshIndex.disabled = requested = true;
      try { await save(); refreshStoryIndexesNow(); }
      catch (error) { refreshIndex.disabled = requested = false; toast(error.message); }
    });
    const changeMode = button('一键回退到薄卡', async () => {
      changeMode.disabled = true;
      try {
        await setStoryIndexMode(mode === 'thin' ? 'thick' : 'thin');
        mode = await storyIndexMode();
        showIndexStatus();
        toast(mode === 'thin' ? '已切回备份薄卡' : '已切回五栏厚卡');
      } catch (error) { toast(error.message || '切换索引失败'); }
      finally { changeMode.disabled = false; }
    }, { disabled: true });
    void storyIndexMode().then(value => { mode = value; changeMode.disabled = false; showIndexStatus(); }).catch(() => {});
    const showIndexStatus = () => {
      const state = storyIndexMaintenanceStatus();
      const phases = { waiting: '等待处理', busy: '等待当前聊天完成', running: '正在生成', done: '本批已处理', thin: '正在使用备份薄卡',
        no_connection: '请先选择整理 API', off: '跑团自动联想已关闭', error: '索引队列出错' };
      changeMode.textContent = mode === 'thin' ? '切回五栏厚卡' : '一键回退到薄卡';
      indexStatus.textContent = state ? [
        state.total > 0 && `${mode === 'thin' ? '已生成薄卡' : '已生成厚卡'} ${state.ready}/${state.total}`, phases[state.phase],
        state.pending > 0 && `剩余 ${state.pending} 本`,
        state.errors?.length > 0 && `${state.errors.length} 本未完成 · ${state.errors[0]}`,
      ].filter(Boolean).join(' · ') : '可以手动开始生成故事索引。';
      if (['done', 'thin', 'no_connection', 'off', 'error'].includes(state?.phase)) requested = false;
      refreshIndex.disabled = requested || mode === 'thin';
    };
    window.addEventListener('moyu:story-index-status', showIndexStatus);
    stopIndexWatch = () => window.removeEventListener('moyu:story-index-status', showIndexStatus);
    showIndexStatus();
    content.replaceChildren(
      el('label', { class: 'deeptalk-check' }, searchMemory, '允许 5.6 Flex 自主检索日常聊天与长期记忆'),
      el('p', { class: 'deeptalk-subtle' }, '直连流式时，模型可按需查找本机旧聊天和长期动态记忆。调用后会多发一次作答请求。'),
      el('label', { class: 'deeptalk-check' }, autoWrite, '自动写入长期记忆'),
      el('p', { class: 'deeptalk-subtle' }, '5.6 Flex 直连流式回复完成后，按需判断是否保存。'),
      el('label', { class: 'deeptalk-field' }, '长期记忆常驻额度（Token）', alwaysBudget),
      el('label', { class: 'deeptalk-field' }, '单轮主模型请求上限', writeRequests),
      el('label', { class: 'deeptalk-field' }, '单轮主模型累计输入上限（Token）', writeInput),
      el('label', { class: 'deeptalk-field' }, '单轮输入目标（Token）', inputBudget),
      el('label', { class: 'deeptalk-field' }, '近期对话保底轮数', contextMinimum),
      el('p', { class: 'deeptalk-subtle' }, '最多带 30 轮完整问答。输入预算涵盖常驻资料、记忆和本轮发言。长消息优先保留保底轮次，仍受接口硬上限约束。'),
      el('label', { class: 'deeptalk-field' }, '日常记忆整理 API', select),
      el('label', { class: 'deeptalk-field' }, '网页搜索 API', webSearch),
      el('p', { class: 'deeptalk-subtle' }, '请选择配置为 perplexity/sonar 的 Requesty 连接。网页搜索使用这条连接直连。'),
      el('p', { class: 'deeptalk-subtle' }, '可选用与跑团相同的 API。整理只读取符合条件的旧发言，涉及敏感记忆的条目默认为仅手动带入。'),
      ...(!connections.length ? [button('前往 API 连接设置', () => { panel.close(); go('settings/connections'); })] : []),
      el('label', { class: 'deeptalk-check' }, automatic, '满约 20 轮或间隔 6 小时后自动整理'),
      el('label', { class: 'deeptalk-check' }, topics, '专题自动联想'),
      el('label', { class: 'deeptalk-check' }, storyRecall, '跑团自动联想'),
      storyControls,
      el('div', { class: 'deeptalk-panel-actions' }, refreshIndex, changeMode), indexStatus,
      el('p', { class: 'deeptalk-subtle' }, '使用所选 API 更新索引、定位故事和辅助选段。定位后唯一命中的角色卡或设定会直接送给聊天模型。'),
      el('div', { class: 'deeptalk-panel-actions' },
        button('保存设置', async () => { try { await save(); toast('日常记忆设置已保存'); } catch (error) { toast(error.message); } }),
        button('整理记忆', async () => {
          try { await save(); panel.close(); await onOrganize(); }
          catch (error) { toast(error.message); }
        }), onBackfill && backfill));
  }

  void draw(initialTab);
  return panel;
}
