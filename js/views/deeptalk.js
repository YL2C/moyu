import { webSourceUrl } from '../deeptalk-web-search.js';
import { el, sheet, toast, menu, autoGrow } from '../util.js';
import { connLabel, getCurrentStory, go } from '../state.js';
import { supportsReasoningEffort, supportsVisionInput } from '../api.js';
import { createPhoneMediaAdapter } from '../phone/media-adapter.js';
import { MAX_VISION_IMAGES, VISION_LINE_REQUIRED, visionThumbnail } from '../deeptalk-images.js';
import { fmtMoney, fmtTokens } from '../cost.js';
import { deepTalkSettings, deepTalkConnections, selectedReply, readDeepTalkThread, saveDeepTalkSettings, generateDeepTalk,
  chooseDeepTalkReply, rememberDeepTalkTurn, setTurnExcluded, stopPendingDeepTalk, deepTalkRequestPreview,
  deepTalkReplyTokens, deepTalkUsageSplit, getDeepTalkSpend, EFFORT_LABELS, MAX_USER_CHARS } from '../deeptalk.js';
import { backfillDeepTalkMemory, organizeDeepTalk } from '../deeptalk-memory.js';
import { CHAT_IDLE_GAP } from '../deeptalk-window.js';
import { openDeepTalkLibrary } from './deeptalk-library.js';
import { readLongTermMemory } from '../long-term-memory.js';

const button = (label, click, attrs = {}) => el('button', { type: 'button', class: 'btn small', onclick: click, ...attrs }, label);
const tokenNumbers = new Intl.NumberFormat('zh-CN');
const formatTokenAmount = ({ total, estimated }) => `${estimated ? '约 ' : ''}${tokenNumbers.format(total)}`;
const spendPeriods = [['today', '今天'], ['month', '本月'], ['all', '累计']];
const spendTimestamp = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const usageSplit = (input, output, estimated) => `${estimated ? '约 ' : ''}入 ${fmtTokens(input)} · 出 ${fmtTokens(output)}`;
const writerStatus = report => report.status === 'checking' && Date.now() - report.started > 60_000 ? 'timeout' : report.status;
const spendAmount = costs => Object.entries(costs).map(([currency, amount]) => fmtMoney({ currency, amount })).join(' + ');

function spendDetails({ total, byKind, averageInput, requests, recent }) {
  const amount = spendAmount(total.costs);
  const headline = amount ? `约 ${amount}` : total.splitCount ? '没设计价方式，算不出金额' : total.count ? '暂无可计价用量' : '暂无花费记录';
  const notes = [
    `共 ${total.count} 次调用${total.splitCount ? ` · ${total.splitEstimated ? '约 ' : ''}输入 ${fmtTokens(total.input)} · 输出 ${fmtTokens(total.output)} token` : ''}`,
    averageInput != null ? `聊天回复平均每轮 ${byKind['聊天回复'].splitEstimated ? '约 ' : ''}${fmtTokens(averageInput)} 输入 token` : '',
    total.cacheCount ? `缓存命中 ${fmtTokens(total.cached)}${total.written ? ` · 写入 ${fmtTokens(total.written)}` : ''}${total.cacheCount < total.count ? `（${total.cacheCount} 次有缓存用量）` : ''}`
      : total.count ? '接口未回传缓存用量' : '',
    total.count > total.counted ? `${total.count - total.counted} 次未回传用量` : '',
    total.counted > total.splitCount ? `${total.counted - total.splitCount} 次仅有用量合计` : '',
    amount && total.priced < total.count ? `金额合计自 ${total.priced} 次有价格记录的调用` : '',
  ].filter(Boolean);
  const groups = Object.entries(byKind).filter(([, entry]) => entry.count).map(([kind, entry]) => {
    const money = spendAmount(entry.costs);
    const usage = entry.splitCount ? usageSplit(entry.input, entry.output, entry.splitEstimated)
      : entry.counted ? `${formatTokenAmount(entry)} Token` : '用量未回传';
    return el('div', { class: 'deeptalk-spend-row' }, el('span', {}, `${kind} × ${entry.count}`),
      el('span', { class: 'deeptalk-spend-value' }, [usage, money && `约 ${money}`].filter(Boolean).join(' · ')));
  });
  const requestRows = requests.map(row => el('div', { class: 'hint', text: [
    spendTimestamp.format(row.at), row.kind, row.model, `${row.posts} 次请求`,
    row.cachePosts ? `含 ${row.cachePosts} 次缓存请求` : '', row.relayPosts ? '经转发' : '',
    row.status ? `HTTP ${row.status}` : ({ ok: '完成', ratelimit: '限流', aborted: '已停止', timeout: '超时' }[row.outcome] || '失败'),
  ].filter(Boolean).join(' · ') }));
  const usageRows = recent.map(row => {
    const usage = row.usage;
    const tokens = deepTalkReplyTokens(row);
    const split = deepTalkUsageSplit(usage);
    return el('div', { class: 'deeptalk-spend-call' },
      el('div', {}, [spendTimestamp.format(row.at), row.kind, row.model].filter(Boolean).join(' · ')),
      el('div', { class: 'hint' }, [
        tokens && `${formatTokenAmount(tokens)} Token`,
        split && usageSplit(split.input, split.output, split.est),
        (usage?.cacheReported || usage?.cached > 0 || usage?.written > 0) && `命中 ${fmtTokens(usage.cached)}`,
        usage?.written > 0 && `写入 ${fmtTokens(usage.written)}`,
        row.cost && `约 ${fmtMoney({ ...row.cost, est: false })}`,
      ].filter(Boolean).join(' · ')));
  });
  return [
    el('div', { class: 'card' }, el('div', { class: 'deeptalk-spend-amount' }, headline),
      ...notes.map(text => el('div', { class: 'hint', text }))),
    groups.length && el('div', { class: 'card' }, groups),
    requestRows.length && el('div', { class: 'section-title' }, '最近操作的请求次数'),
    requestRows.length && el('div', { class: 'card deeptalk-spend-requests' }, requestRows),
    usageRows.length && el('div', { class: 'section-title' }, '最近的调用'),
    usageRows.length && el('div', { class: 'card' }, usageRows),
    el('p', { class: 'hint' }, '今天、本月以设备日期为准。金额按调用时的连接价格估算，实际扣费以服务商账单为准。'),
  ].filter(Boolean);
}

export function playModeSwitch(mode, storyId) {
  const story = storyId ? `#/play/${encodeURIComponent(storyId)}` : '#/';
  return el('nav', { class: 'play-mode-switch', 'aria-label': '游玩模式' },
    el('a', { href: story, 'aria-current': mode === 'story' ? 'page' : null }, '跑团'),
    el('a', { href: storyId ? '#/phone/' + encodeURIComponent(storyId) : '#/phone' }, '手机'),
    el('a', { href: '#/chat', 'aria-current': mode === 'chat' ? 'page' : null }, '日常聊天'));
}

export async function render(root) {
  const ownerDocument = root.ownerDocument;
  let [{ turns, start }, settings, connections] = await Promise.all([readDeepTalkThread(), deepTalkSettings(), deepTalkConnections()]);
  let running = null;
  let organizing = null;
  let organizeTimer;
  let disposed = false;
  let changing = false;
  let lastMessage = '';
  let oneShot = false;
  let drawer = null;
  let refreshSpend = null;
  const carry = new Map();
  const idleListeners = new Set();
  const media = createPhoneMediaAdapter();
  const picks = [];
  let draftRevision = 0;
  let previewTask;
  let historyImages;
  let imageViewer;

  const status = el('p', { class: 'deeptalk-status', role: 'status', hidden: true });
  const organizeNote = el('span', { role: 'status' });
  const cancelOrganizing = button('停止整理', () => organizing?.abort('stop'), { hidden: true });
  const organizeStatus = el('div', { class: 'deeptalk-status', hidden: true }, organizeNote, ' ', cancelOrganizing);
  const models = el('select', { 'aria-label': '日常聊天模型' });
  const effort = el('select', { 'aria-label': '思考强度' },
    ...['medium', 'low', 'high'].map(value => el('option', { value }, EFFORT_LABELS[value])),
    el('optgroup', { label: '高级' }, ...['xhigh', 'max', 'default'].map(value => el('option', { value }, EFFORT_LABELS[value]))));
  const effortField = el('label', { class: 'deeptalk-field' }, '思考强度', effort);
  const addConnection = el('a', { class: 'btn small', href: '#/settings' }, '配置 API');
  const empty = el('div', { class: 'deeptalk-empty' }, el('h2', {}, '日常聊天'), el('p', {}, '准备好以后，随便说点什么。'));
  const feed = el('div', { class: 'deeptalk-feed', role: 'log', 'aria-label': '日常聊天记录', 'aria-live': 'off' });
  const viewport = el('div', { class: 'deeptalk-scroll' }, feed);
  const earlier = button('更早的消息', () => void older());
  const draft = el('textarea', { rows: '1', maxlength: MAX_USER_CHARS, placeholder: '说点什么…', 'aria-label': '日常聊天输入' });
  const imageInput = el('input', { type: 'file', accept: 'image/*,.heic,.heif', multiple: true, hidden: true });
  const addImage = button('+', () => imageInput.click(), { 'aria-label': '添加图片' });
  const previews = el('div', { class: 'deeptalk-image-strip', hidden: true });
  const send = button('发送', () => void run(), { class: 'btn primary deeptalk-send' });
  const deepen = button('本条深入想想', () => { oneShot = !oneShot; sync(); }, { 'aria-pressed': 'false' });
  const review = button('本轮资料', () => void openPreview());
  const carried = el('div', { class: 'deeptalk-carry', hidden: true });
  const composer = el('div', { class: 'composer deeptalk-composer' },
    carried, previews,
    el('div', { class: 'deeptalk-composer-tools' }, deepen, review),
    el('div', { class: 'inrow' }, addImage, draft, send));

  function drawPicks() {
    previews.hidden = !picks.length;
    previews.replaceChildren(...picks.map((item, index) => el('div', { class: 'deeptalk-image-preview' },
      item.url ? el('img', { src: item.url, alt: `待发送图片 ${index + 1}` })
        : item.previewFailed ? '无法预览' : '正在预览…',
      button('×', () => removePicks([item]), { 'aria-label': `移除图片 ${index + 1}` }))));
    sync();
  }

  function removePicks(items) {
    for (const item of items) {
      const index = picks.indexOf(item);
      if (index < 0) continue;
      picks.splice(index, 1);
      item.preview?.abort();
      if (item.url) URL.revokeObjectURL(item.url);
    }
    drawPicks();
  }

  function queuePreview() {
    if (disposed || running || previewTask) return;
    const item = picks.find(pick => !pick.preview);
    if (!item) return;
    const controller = item.preview = new AbortController();
    previewTask = visionThumbnail(item.file, controller.signal).then(blob => {
      if (!controller.signal.aborted) item.url = URL.createObjectURL(blob);
    }).catch(() => { item.previewFailed = true; }).finally(() => {
      previewTask = null;
      if (!disposed) { drawPicks(); queuePreview(); }
    });
  }

  imageInput.addEventListener('change', () => {
    const files = [...imageInput.files];
    imageInput.value = '';
    if (!supportsVisionInput(conn()) || disposed) return;
    const room = MAX_VISION_IMAGES - picks.length;
    if (files.length > room) toast('一次最多发送 4 张图片。');
    picks.push(...files.slice(0, room).map(file => ({ file })));
    drawPicks();
    queuePreview();
  });

  function showLibrary(initialTab) {
    drawer?.close();
    drawer = openDeepTalkLibrary({
      initialTab,
      onCarry: (key, title) => {
        if (!carry.has(key) && carry.size >= 3) { toast('一次最多带入三条资料'); return; }
        carry.set(key, title); sync();
      },
      onOrganize: () => organize(),
      onBackfill: plan => organize({ backfill: plan }),
      onClose: () => { drawer = null; void refresh(); },
    });
  }

  root.append(el('section', { class: 'view deeptalk-view' },
    el('div', { class: 'topbar' }, el('div', { class: 'title' }, '日常聊天'),
      button('花费', openSpend, { 'aria-haspopup': 'dialog' }), button('资料与记忆', () => showLibrary())),
    playModeSwitch('chat', getCurrentStory()),
    el('div', { class: 'deeptalk-controls' }, el('label', { class: 'deeptalk-field deeptalk-model' }, '模型', models), effortField, addConnection),
    status, organizeStatus, viewport, composer));
  autoGrow(draft, .28);

  const conn = () => connections.find(item => item.id === settings.connectionId);
  const atBottom = () => viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 125;
  const scrollBottom = () => { viewport.scrollTop = viewport.scrollHeight; };
  const busy = () => !!running;
  function notifyIdle() { if (!busy()) { for (const callback of [...idleListeners]) callback(); } }

  function updateModels() {
    models.replaceChildren(el('option', { value: '' }, '选择聊天连接'), ...connections.map(c => el('option', { value: c.id },
      c.name && c.name !== c.model ? `${connLabel(c)} · ${c.model}` : c.model)));
    models.value = conn()?.id || '';
    sync();
  }

  function sync() {
    const write = selectedReply(turns.at(-1))?.longTermWrite;
    const notice = !running && !draft.value.trim() && write &&
      (write.changed?.length ? ` · 已更新 ${write.changed.length} 条长期记忆` :
        writerStatus(write) === 'pending' ? ' · 有记忆待确认' :
        ['failed', 'timeout'].includes(writerStatus(write)) ? ' · 记忆未保存' : '');
    review.textContent = '本轮资料' + (notice || '');
    const connection = conn();
    const supported = !!connection && supportsReasoningEffort(connection);
    effortField.hidden = !supported;
    effort.value = supported ? settings.efforts[connection.id] || 'medium' : 'medium';
    deepen.hidden = !supported;
    deepen.disabled = changing || !!running;
    deepen.setAttribute('aria-pressed', String(oneShot));
    models.disabled = changing || !connections.length;
    effort.disabled = changing;
    addConnection.hidden = !!connections.length;
    send.textContent = running ? '停止' : '发送';
    addImage.hidden = !supportsVisionInput(connection);
    if (addImage.hidden) imageInput.remove();
    else if (imageInput.parentNode !== composer) composer.append(imageInput);
    addImage.disabled = changing || picks.length >= MAX_VISION_IMAGES;
    send.disabled = !running && (!connection || (!draft.value.trim() && !picks.length) || changing);
    carried.hidden = !carry.size;
    carried.replaceChildren(...[...carry].map(([key, title]) => button(`${title} · 移除`, () => { carry.delete(key); sync(); })));
    const message = running?.message || lastMessage;
    status.textContent = message;
    status.hidden = !message;
  }

  async function selectSetting(patch) {
    changing = true; sync();
    try { settings = await saveDeepTalkSettings(patch); }
    catch (error) { toast(error.message); }
    finally { changing = false; updateModels(); }
  }
  models.addEventListener('change', () => { oneShot = false; void selectSetting({ connectionId: models.value }); });
  effort.addEventListener('change', () => { if (conn()) void selectSetting({ efforts: { [conn().id]: effort.value } }); });
  draft.addEventListener('input', () => { draftRevision++; sync(); });
  draft.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.isComposing && (event.ctrlKey || event.metaKey)) { event.preventDefault(); if (!running) void run(); }
  });

  function renderConversation({ follow = false } = {}) {
    const previous = viewport.scrollTop;
    historyImages?.abort();
    historyImages = new AbortController();
    feed.replaceChildren(...(start > 0 ? [el('div', { class: 'deeptalk-earlier' }, earlier)] : []),
      ...(turns.length ? turns.map(turnCard) : [empty]));
    if (follow) scrollBottom(); else viewport.scrollTop = previous;
  }

  function displayImage(container, assetId, signal, onOpen) {
    const fallback = () => { container.textContent = '图片暂不可用'; };
    void media.acquireImage(assetId, { signal }).then(({ url, release }) => {
      if (signal.aborted) { release(); return; }
      signal.addEventListener('abort', release, { once: true });
      const img = el('img', { src: url, alt: '聊天图片', decoding: 'async',
        loading: onOpen ? 'lazy' : 'eager', onerror: fallback });
      container.replaceChildren(onOpen ? button(img, onOpen, {
        class: 'deeptalk-image-button', 'aria-label': '查看大图',
      }) : img);
    }).catch(() => { if (!signal.aborted) fallback(); });
  }

  function openImage(assetId) {
    imageViewer?.close();
    const controller = new AbortController();
    imageViewer = sheet({ title: '聊天图片', onClose: () => { controller.abort(); imageViewer = null; } });
    imageViewer.body.classList.add('deeptalk-image-viewer');
    imageViewer.body.textContent = '正在读取图片…';
    displayImage(imageViewer.body, assetId, controller.signal);
  }

  function turnCard(turn) {
    const reply = selectedReply(turn);
    const active = running?.id === turn.id;
    const last = turns.at(-1)?.id === turn.id;
    const position = turn.replies.findIndex(item => item.id === reply?.id);
    const shown = active ? (running.text || '') : (reply?.text || '');
    const time = new Date(turn.at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
    const details = [reply?.model, reply?.effort && EFFORT_LABELS[reply.effort],
      reply?.elapsed && `${(reply.elapsed / 1000).toFixed(1)} 秒`, reply?.cost && fmtMoney(reply.cost)].filter(Boolean).join(' · ');
    const tokens = deepTalkReplyTokens(reply);
    const overBudget = reply?.contextWindow && (reply.contextWindow.overTarget ||
      (reply.usage?.est === false && reply.usage.input > reply.contextWindow.targetTokens));
    const images = turn.attachments?.length && el('div', { class: 'deeptalk-image-strip' }, turn.attachments.map(({ assetId }) => {
      const tile = el('div', { class: 'deeptalk-image-tile' }, '正在读取图片…');
      displayImage(tile, assetId, historyImages.signal, () => openImage(assetId));
      return tile;
    }));
    const user = el('div', { class: 'deeptalk-message user' },
      el('div', { class: 'deeptalk-bubble' }, !(images && turn.attachmentOnly === true) && turn.text, images),
      el('div', { class: 'deeptalk-message-tools' }, el('span', {}, time), button('⋯', () => void turnMenu(turn), { 'aria-label': '你的消息操作' })));
    const output = el('div', { class: 'deeptalk-bubble', 'data-chat-reply': turn.id, text: shown || (active ? '正在等回复…' : '') });
    const error = !active && (reply?.error || (reply?.status === 'running' ? '上次生成中断' : ''));
    const assistant = el('div', { class: 'deeptalk-message assistant' },
      output,
      error && el('div', { class: 'deeptalk-reply-status' }, error),
      reply?.imageWarning && el('div', { class: 'deeptalk-reply-status' }, reply.imageWarning),
      reply?.contextWindow?.hardLimited && el('div', { class: 'deeptalk-reply-status' }, '已按连接的上下文硬上限减少近期原文。'),
      overBudget && el('div', { class: 'deeptalk-reply-status' }, '本轮输入超出目标预算，可在「本轮资料」核对。'),
      !active && el('div', { class: 'deeptalk-message-tools' },
        reply && el('span', { class: 'deeptalk-turn-tokens' }, tokens ? `本轮 ${formatTokenAmount(tokens)} Token` : '本轮用量未返回'),
        details && el('span', { class: 'deeptalk-receipt' }, details),
        turn.replies.length > 1 && button('上一版', () => void switchReply(turn, position - 1), { disabled: position <= 0 || busy() }),
        turn.replies.length > 1 && el('span', {}, `${position + 1}/${turn.replies.length}`),
        turn.replies.length > 1 && button('下一版', () => void switchReply(turn, position + 1), { disabled: position >= turn.replies.length - 1 || busy() }),
        !reply?.relayJob && button(reply?.status === 'done' ? '重写' : '重试', () => void run(turn.id), { disabled: busy() }),
        last && reply?.relayJob && button('接回回复', () => void run(turn.id, true), { disabled: busy() }),
        last && reply?.relayJob && button('停止后台', () => void endPending(turn), { disabled: busy() }),
        shown && button('⋯', () => void turnMenu(turn, reply), { 'aria-label': '回复操作' })));
    return el('article', { class: 'deeptalk-turn' }, user, assistant);
  }

  async function older() {
    earlier.disabled = true;
    try {
      const oldHeight = viewport.scrollHeight;
      const page = await readDeepTalkThread({ count: 30, before: start });
      turns = [...page.turns, ...turns]; start = page.start;
      renderConversation(); viewport.scrollTop += viewport.scrollHeight - oldHeight;
    } catch (error) { toast(error.message); }
    finally { earlier.disabled = false; }
  }

  function replaceTurn(turn) {
    const index = turns.findIndex(existing => existing.id === turn.id);
    if (index < 0) turns.push(turn); else turns[index] = turn;
  }

  async function switchReply(turn, index) {
    if (busy() || !turn.replies[index]) return;
    try { replaceTurn(await chooseDeepTalkReply(turn.id, turn.replies[index].id)); renderConversation(); }
    catch (error) { toast(error.message); }
  }

  async function endPending(turn) {
    try { const updated = await stopPendingDeepTalk(turn); if (updated) replaceTurn(updated); renderConversation(); }
    catch (error) { toast(error.message); }
  }

  async function turnMenu(turn, reply = null) {
    const action = await menu('消息操作', [
      { key: 'remember', label: '记住这条' },
      { key: 'exclude', label: turn.excludeContext ? '恢复联想' : '不再联想' },
    ]);
    try {
      if (action === 'remember') { await rememberDeepTalkTurn(turn, reply); toast('已保存到聊天记忆'); }
      if (action === 'exclude') {
        const updated = await setTurnExcluded(turn.id, !turn.excludeContext);
        replaceTurn(updated); renderConversation(); toast(updated.excludeContext ? '此轮不再进入未来上下文' : '已恢复此轮上下文');
      }
    } catch (error) { toast(error.message); }
  }

  function openSpend() {
    drawer?.close();
    const panel = sheet({ title: '花费', onClose: () => { drawer = null; refreshSpend = null; } });
    panel.panel.classList.add('deeptalk-sheet', 'deeptalk-spend');
    panel.panel.setAttribute('aria-label', '日常聊天花费');
    drawer = panel;
    let period = 'all';
    let spend = null;
    const periodButtons = spendPeriods.map(([key, label]) => button(label, () => { period = key; update(); }, { 'aria-pressed': String(key === period) }));
    const periods = el('div', { class: 'deeptalk-spend-periods', role: 'group', 'aria-label': '统计时段', hidden: true }, periodButtons);
    const results = el('div', { 'aria-live': 'polite' }, el('p', { class: 'hint' }, '正在读取用量…'));
    panel.body.append(el('div', { class: 'section-title', text: '这个聊天' }), periods, results);
    panel.foot.append(button('去设价格 / 提醒线', () => { panel.close(); go('settings'); }, { class: 'btn ghost' }),
      button('关闭', panel.close, { class: 'btn primary' }));
    function update() {
      spendPeriods.forEach(([key, label], i) => {
        const entry = spend[key].total;
        const tokens = entry.counted || !entry.count ? `${formatTokenAmount(entry)} Token` : '—';
        periodButtons[i].setAttribute('aria-pressed', String(period === key));
        periodButtons[i].setAttribute('aria-label', `${label} ${tokens}`);
        periodButtons[i].replaceChildren(el('span', {}, label), el('strong', {}, tokens));
      });
      periods.hidden = false;
      results.replaceChildren(...spendDetails(spend[period]));
    }
    let newestRequest = 0;
    refreshSpend = async () => {
      const request = ++newestRequest;
      try {
        const next = await getDeepTalkSpend();
        if (drawer !== panel || request !== newestRequest) return;
        spend = next;
        update();
      } catch {
        if (drawer === panel && request === newestRequest) results.replaceChildren(el('p', { class: 'hint' }, '暂时读不到用量，请关闭后重开。'));
      }
    };
    void refreshSpend();
  }

  async function openPreview() {
    try {
      const previous = selectedReply(turns.at(-1));
      const text = draft.value.trim();
      const preview = text ? await deepTalkRequestPreview(text, [...carry.keys()]) : previous;
      const panel = sheet({ title: text ? '下一条会读取的资料' : '上一条使用的资料', onClose: () => { drawer = null; } });
      drawer = panel;
      const used = preview?.used || preview?.refs || [];
      const windowInfo = preview?.contextWindow;
      if (windowInfo) {
        const { rounds, oldestAt, pendingOutside, historyTokens, estimatedInputTokens, targetTokens, samples,
          overTarget, idleReduced, hardLimited, hardBlocked, hardLimit, minimum } = windowInfo;
        const input = Object.hasOwn(windowInfo, 'actualInputTokens') ? windowInfo.actualInputTokens
          : !preview.memorySearch && preview?.usage?.est === false ? preview.usage.input : null;
        const actual = !text && input > 0 ? input : null;
        const number = value => tokenNumbers.format(value);
        panel.body.append(el('h3', {}, '近期聊天原文'),
          el('p', { class: 'deeptalk-subtle' }, `带入 ${rounds} 轮完整问答 · 窗口外 ${pendingOutside} 轮待整理`),
          el('p', { class: 'deeptalk-subtle' }, `窗口起点 · ${oldestAt != null ? new Date(oldestAt).toLocaleString('zh-CN') : '无'}`),
          el('p', { class: 'deeptalk-subtle' }, `原文约 ${number(historyTokens)} Token · 总输入预估 ${number(estimatedInputTokens)} / ${number(targetTokens)} Token`),
          el('p', { class: 'deeptalk-subtle' }, [samples ? `使用同一线路的 ${samples} 次真实用量校准` : '等待同一线路回传用量校准',
            actual != null && `接口回报输入 ${number(actual)} Token（估算误差 ${Math.round(100 * Math.abs(estimatedInputTokens - actual) / actual)}%）`,
            text && '发送时会计入当轮联想资料'].filter(Boolean).join(' · ')));
        if (idleReduced) panel.body.append(el('p', { class: 'deeptalk-subtle' }, `间隔超过 6 小时且较早消息已整理，本轮保留最近 ${minimum} 轮。`));
        if (hardLimited) panel.body.append(el('p', { class: 'deeptalk-reply-status' }, hardBlocked
          ? `本轮发言与资料已超出连接的上下文硬上限 ${number(hardLimit)} Token，请精简输入后发送。`
          : `连接的上下文硬上限为 ${number(hardLimit)} Token，已进一步减少带入的旧对话。`));
        if (overTarget || actual > targetTokens) panel.body.append(el('p', { class: 'deeptalk-reply-status' }, overTarget
          ? '本轮输入超过目标预算，保留了可发送的完整问答。' : '接口实报输入超过目标预算。'));
      }
      const groups = [['常驻原文', preview?.always?.filter(part => !part.longTerm)],
        ['当轮选读', used.filter(part => part.topic !== 'automatic' && !part.chatHistory && !part.longTerm)]];
      if (preview?.longTermInput > 0) groups.push([`长期动态记忆 · 约 ${preview.longTermInput} Token`, [
        ...(preview.always || []).filter(part => part.longTerm).map(part => ({ ...part, title: '常驻 · ' + part.title })),
        ...used.filter(part => part.longTerm).map(part => {
          const label = { normal_new: '本轮新命中', normal_continued: '短追问延续', manual: '手动带入' }[part.memoryRecall];
          return label ? { ...part, title: label + ' · ' + part.title } : part;
        }),
      ]]);
      if (!text) {
        groups.push(['专题联想', used.filter(part => part.topic === 'automatic' && !part.story)]);
      }
      if (settings.autoStoryRecall || preview?.storyLookupStatus || used.some(part => part.story))
        groups.push([text ? '跑团本机预查' : '跑团联想', text ? preview?.storyPreview : used.filter(part => part.story)]);
      for (const [label, parts] of groups) {
        panel.body.append(el('h3', {}, label), el('p', { class: 'deeptalk-quote' }, parts?.length ? parts.map(part =>
          part.pinned ? part.title + ' · 直接命中' : part.characters?.length ? part.title + ' · 角色梗概：' + part.characters.join('、') : part.title).join('\n') : '无'));
      }
      if (preview?.historyRecall) {
        const recall = preview.historyRecall;
        const messages = { on_send: '发送后会搜索日常聊天原文。', hit: `带入 ${recall.hits?.length || 0} 处用户原话`,
          miss: '没有检索到匹配的用户原话。', timeout: '聊天原文检索超时。', failed: '暂时无法读取聊天原文。' };
        panel.body.append(el('h3', {}, '翻旧账'),
          el('p', { class: 'deeptalk-subtle' }, [messages[recall.status], recall.expanded && '已尝试一次扩词',
            Number.isFinite(recall.ms) && (recall.ms / 1000).toFixed(1) + ' 秒'].filter(Boolean).join(' · ')),
          recall.hits?.length ? el('p', { class: 'deeptalk-quote' }, recall.hits.map(hit => hit.day || '日期未知').join('\n')) :
            recall.days?.length ? el('p', { class: 'deeptalk-subtle' }, '搜索日期 · ' + recall.days.join('、')) : el('span'));
      }
      if (preview?.webSearch) {
        const search = preview.webSearch;
        const reason = { timeout: '搜索超时', aborted: '搜索已停止', empty: '搜索未返回内容',
          missing_summary: '搜索未返回正文', missing_sources: '搜索未返回可用来源', interrupted: '搜索流中断' };
        const urls = (search.sources || []).map(source => webSourceUrl(source.url)).filter(Boolean);
        const status = search.status === 'hit' ? '已取得网页来源' : reason[search.error] || '联网搜索未完成';
        panel.body.append(el('h3', {}, '网页搜索'),
          el('p', { class: 'deeptalk-subtle' }, [search.query, status,
            Number.isFinite(search.ms) ? (search.ms / 1000).toFixed(1) + ' 秒' : ''].filter(Boolean).join(' · ')));
        if (urls.length) panel.body.append(el('ul', {}, urls.map(url =>
          el('li', {}, el('a', { href: url, target: '_blank', rel: 'noopener noreferrer' }, url)))));
      }
      if (preview?.memorySearch) {
        const search = preview.memorySearch;
        const matches = [search.count > 0 && `${search.count} 处旧聊天`,
          search.longTermCount > 0 && `${search.longTermCount} 条长期记忆`].filter(Boolean).join('、');
        const status = { hit: '命中 ' + matches, miss: '没有找到匹配的旧聊天或长期记忆',
          not_used: '模型本轮未调用', invalid: '模型返回了不可执行的调用',
          failed: '读取记忆失败', unavailable: '线路未接受工具请求，已切回普通作答' };
        panel.body.append(el('h3', {}, '模型自主检索'),
          el('p', { class: 'deeptalk-subtle' }, [status[search.status], search.followFailed && '后续作答未完成'].filter(Boolean).join(' · ')));
      }
      if (!text && preview?.requestMetrics) {
        const request = preview.requestMetrics;
        const write = preview.longTermWrite;
        const operations = { CREATE: '新增', MERGE: '合并', SUPERSEDE: '更正' };
        const states = { checking: '正在后台判断', saved: '已更新', pending: '有待确认条目', no_change: '无需变更',
          budget: '已到本轮预算，结束判断', skipped: '来源或设置已变更，已跳过', failed: '保存判断失败', timeout: '保存判断超时或中断' };
        panel.body.append(el('h3', {}, '本轮主模型用量'),
          el('p', { class: 'deeptalk-subtle' }, `${write?.totalRequests ?? request.requests} 次请求 · ` +
            usageSplit(write?.totalInput ?? request.input, write?.totalOutput ?? request.output, write?.estimated ?? request.estimated) +
            ` Token · 正文请求 ${(request.ms / 1000).toFixed(1)} 秒`));
        if (write) {
          panel.body.append(el('p', { class: 'deeptalk-subtle' },
            `长期记忆 · ${states[writerStatus(write)]} · ${write.requests} 次请求 · ${(write.ms / 1000).toFixed(1)} 秒 · ` +
            usageSplit(write.input, write.output, write.estimated) + ' Token'));
          if (write.changed?.length || write.candidates?.length) {
            const state = await readLongTermMemory().catch(() => null);
            const lines = (write.changed || []).map(({ id, operation }) =>
              `${operations[operation]} · ${state?.entries.find(row => row.id === id)?.content || '条目已移除'}`);
            if (write.candidates?.length) lines.push(`${write.candidates.length} 条待确认`);
            panel.body.append(el('p', { class: 'deeptalk-quote' }, lines.join('\n')),
              button('打开长期动态记忆', () => showLibrary('long-term')));
          }
        }
      }
      const lookupStatus = preview?.storyLookupStatus;
      const details = preview?.storyLookupDetails;
      const routing = preview?.storyRouting;
      if (lookupStatus) {
        const labels = { sent: '已把上方跑团资料交给聊天模型', off: '跑团自动联想已关闭',
          skipped: '本轮未触发跑团检索', manual: '本轮带了手选资料，已跳过自动联想', sensitive: '本轮触及敏感聊天主题，已跳过自动联想',
          ambiguous: '多本存档有线索，本轮未带入', no_match: '检索范围内没有找到相关资料',
          empty_scope: '检索范围内没有故事', outside_scope: '有匹配的角色卡在本轮检索范围外',
          partial: '部分存档内容读取失败，其余资料未找到匹配', declined: '小助手未选中跑团资料',
          timeout: '检索超时，未取得可用资料', timed_partial: '部分检索完成，已使用找到的资料',
          failed: '本轮检索或小助手请求失败', invalid: '小助手返回的选段无法读取',
          invalid_card: '选段结果无法读取，已带上本机唯一命中的角色卡',
          filtered: '候选被本轮的资料筛选规则排除', changed: '候选资料在发送前已更新，请重发',
          no_helper: '有候选资料，但尚未配置辅助选段模型', candidates: '本机预查已完成，尚未调用模型',
          locating_on_send: '发送后会先查原文，必要时再调用小助手定书。' };
        const routingLabels = { locked: '已锁定', ambiguous: '返回多个候选', no_match: '未找到故事', failed: '请求失败',
          invalid: '返回格式无法读取', timeout: '超时', skipped: '已跳过', no_helper: '未配置小助手', not_needed: '本轮无需调用' };
        const seconds = ms => `${(ms / 1000).toFixed(1)} 秒`;
        const notes = [labels[lookupStatus],
          Number.isInteger(routing?.rawMatches) && `原文限定词候选 ${routing.rawMatches} 本`,
          routing?.total > 0 && `故事索引已生成 ${routing.ready}/${routing.total}`,
          routing && `语义定书 · ${routingLabels[routing.semanticStatus]}${Number.isFinite(routing.semanticMs) ? ' · ' + seconds(routing.semanticMs) : ''}`,
          routing?.usage && `路由用量 · 入 ${routing.usage.input} · 出 ${routing.usage.output}${routing.usage.cacheReported ? ' · 命中 ' + routing.usage.cached : ''}${routing.usage.est ? ' · 估算' : ''}`,
          Number.isFinite(routing?.scanMs) && `本机查原文 ${seconds(routing.scanMs)}`,
          details && `${details.scope === 'all' ? '全部故事' : '仅所选故事'} · 范围内 ${details.searched}/${details.total} 个故事`,
          details?.scanned != null && details.scanned < details.searched && `已扫描 ${details.scanned}/${details.searched} 个故事`,
          details?.outsideCardCount && lookupStatus !== 'outside_scope' && `范围外也有 ${details.outsideCardCount} 个故事含同名或同别名角色卡`,
          details?.partial && `有 ${details.partial} 个故事仅查了角色卡`,
          preview.storyClarification?.join('、'), preview.storyMayExpand && '发送后，小助手可尝试用相关词补查。',
          Number.isFinite(preview.storyRecallMs) && `本轮检索 ${(preview.storyRecallMs / 1000).toFixed(1)} 秒`,
          preview.storyRoute && `锁定故事《${preview.storyRoute.title}》 · ${{ title: '明确书名', entity: '本机直接命中',
            combination: '人物组合命中', continuation: '上文承接', semantic: '语义命中', qualifier: '原文限定词命中' }[preview.storyRoute.method] || '跑团检索'}`,
          preview.appVersion && `${text ? '当前版本' : '该回复使用的版本'} ${preview.appVersion}`];
        panel.body.append(...notes.filter(Boolean).map(note => el('p', { class: 'deeptalk-subtle' }, note)));
        if (['off', 'outside_scope', 'empty_scope', 'no_helper'].includes(lookupStatus))
          panel.foot.append(button('检索设置', () => showLibrary('settings')));
      }
      if (preview?.storyRouting?.rawOutput) panel.body.append(el('details', {},
        el('summary', {}, '路由原始输出'), el('p', { class: 'deeptalk-quote' }, preview.storyRouting.rawOutput)));
      panel.foot.append(button('关闭', panel.close));
    } catch (error) { toast(error.message); }
  }

  async function organize(options = {}) {
    if (organizing || disposed) {
      if (organizing && options.backfill) toast('当前正在整理记忆，请等这一批结束。');
      return;
    }
    clearTimeout(organizeTimer);
    const controller = new AbortController();
    organizing = controller;
    const show = (text, active = false) => {
      if (disposed) return;
      organizeNote.textContent = text;
      organizeStatus.hidden = !text;
      cancelOrganizing.hidden = !active;
    };
    let started = false;
    let backfillProgress;
    if (!options.automatic && !options.resumeOnly) show('正在检查待整理的消息…', true);
    try {
      if (options.backfill) {
        const done = await backfillDeepTalkMemory(options.backfill, {
          signal: controller.signal,
          onProgress: progress => {
            started = true;
            backfillProgress = progress;
            show(`正在回补第 ${progress.batch}/${progress.total} 批 · 已处理 ${progress.processed} 轮`, true);
          },
        });
        const detail = [
          done.stopped ? '回补已停止' : '回补结束',
          `已处理 ${done.processed} 轮`,
          `${done.requests} 次请求`,
          done.added && `${done.added} 条记忆待确认`,
          done.pending && `${done.pending} 轮仍待整理`,
        ];
        show(detail.filter(Boolean).join(' · '));
        return;
      }
      const finished = await organizeDeepTalk({ ...options, signal: controller.signal, onStart: () => {
        started = true;
        show('正在整理记忆…', true);
      } });
      if (finished?.retryIn && !disposed) {
        organizeTimer = setTimeout(resumeOrganization, finished.retryIn + 100);
      } else if (finished) {
        const parts = [
          finished.processed ? `已整理 ${finished.processed} 轮` : '本批暂无可写入的记忆',
          finished.added && `${finished.added} 条记忆待确认`,
          finished.count > finished.processed && `${finished.count - finished.processed} 轮仍待整理`,
        ];
        show(parts.filter(Boolean).join(' · '));
      } else if (!options.automatic && !options.resumeOnly) show('暂时没有可整理的发言，或其他窗口正在整理。');
    } catch (error) {
      const completed = backfillProgress?.processed ? `已处理 ${backfillProgress.processed} 轮 · ` : '';
      show(completed + (error.message || '整理失败，聊天原文已保留'));
    }
    finally {
      if (started && !disposed) void refreshSpend?.();
      organizing = null;
    }
  }

  function resumeOrganization() {
    if (ownerDocument.visibilityState === 'hidden') stopToolOnLeave();
    else void organize({ automatic: true, resumeOnly: true });
  }

  async function run(turnId = '', resume = false) {
    if (running) { running.controller.abort('stop'); return; }
    if (changing) return;
    const text = draft.value.trim();
    const selected = turnId ? [] : [...picks];
    const revision = draftRevision;
    if (!turnId && !text && !selected.length) return;
    if (!resume && turns.some(turn => selectedReply(turn)?.relayJob)) {
      toast('请先接回或停止上一条后台回复'); return;
    }
    if (!resume && !conn()) { toast('先选择日常聊天模型'); return; }
    const anchor = turnId && turns.find(turn => turn.id === turnId);
    if (!resume && (selected.length || anchor?.attachments?.length) && !supportsVisionInput(conn())) {
      lastMessage = VISION_LINE_REQUIRED;
      sync();
      return;
    }
    const controller = new AbortController();
    running = { controller, message: '正在连接…', id: '', text: '' };
    lastMessage = ''; sync();
    let completed = false;
    const previous = turns.at(-1);
    const afterGap = !turnId && previous && Date.now() - previous.at >= CHAT_IDLE_GAP;
    let gapTurnId;
    let pressureStarted = false;
    try {
      await previewTask;
      if (controller.signal.aborted) return;
      const result = await generateDeepTalk({ text, imageFiles: selected.map(item => item.file), turnId, resume, deeper: oneShot, manualKeys: [...carry.keys()], signal: controller.signal,
        onToolPending: pending => {
          running.toolPending = pending;
          if (ownerDocument.visibilityState === 'hidden') stopToolOnLeave();
        },
        onSearching: stage => {
          running.message = stage === 'web' ? '正在搜索网页…' : stage === 'web-done' ? '正在连接…'
            : stage === 'history' || stage === 'memory-tool' ? '正在查聊天原文…'
            : stage === 'history-expand' ? '正在用相关词补查…' : '正在回忆…';
          sync();
        },
        onImageWarning: message => { lastMessage = message; toast(message); sync(); },
        onStart: turn => {
          if (afterGap) gapTurnId = turn.id;
          if (disposed) return;
          replaceTurn(turn); running.id = turn.id; running.text = selectedReply(turn).text;
          running.message = '正在连接…';
          if (!turnId) {
            removePicks(selected);
            if (draftRevision === revision) { draft.value = ''; draft.dispatchEvent(new Event('input')); }
          }
          carry.clear(); oneShot = false;
          renderConversation({ follow: !turnId || atBottom() }); sync();
        },
        onText: value => {
          const follow = atBottom();
          running.text = value; running.message = '正在回复…';
          const bubble = feed.querySelector(`[data-chat-reply="${running.id}"]`);
          if (bubble) bubble.textContent = value;
          if (follow) scrollBottom();
          sync();
        },
        onThinking: () => { if (!running.text) { running.message = '正在思考…'; sync(); } },
        onMemoryUpdate: turn => {
          if (disposed || !turns.some(item => item.id === turn.id)) return;
          replaceTurn(turn);
          sync();
          void refreshSpend?.();
        },
        onWindowPressure: beforeTurnId => {
          if (organizing || disposed) return;
          pressureStarted = true;
          void organize({ automatic: true, beforeTurnId: gapTurnId || beforeTurnId });
        },
      });
      if (!result) return;
      replaceTurn(result);
      completed = selectedReply(result)?.status === 'done';
    } catch (error) { lastMessage = controller.signal.aborted ? '已停止' : error.message || '聊天暂时不可用'; }
    finally {
      if (controller.signal.aborted) removePicks(selected);
      running = null;
      if (!disposed) { sync(); renderConversation({ follow: atBottom() }); queuePreview(); }
      void refreshSpend?.();
      if (!pressureStarted && (completed || gapTurnId)) void organize({ automatic: true, beforeTurnId: gapTurnId });
      notifyIdle();
    }
  }

  async function refresh() {
    try {
      const [newSettings, newConnections] = await Promise.all([deepTalkSettings(), deepTalkConnections()]);
      if (disposed) return;
      settings = newSettings; connections = newConnections; updateModels();
    } catch (error) { toast(error.message); }
  }

  const stopToolOnLeave = () => { if (running?.toolPending) running.controller.abort('leave'); };
  const releaseDraftImages = () => { stopToolOnLeave(); removePicks([...picks]); };
  updateModels(); renderConversation();
  ownerDocument.defaultView?.addEventListener('pagehide', releaseDraftImages);
  ownerDocument.addEventListener('visibilitychange', resumeOrganization);
  const close = () => {
    disposed = true;
    clearTimeout(organizeTimer);
    ownerDocument.removeEventListener('visibilitychange', resumeOrganization);
    ownerDocument.defaultView?.removeEventListener('pagehide', releaseDraftImages);
    removePicks([...picks]);
    historyImages?.abort();
    imageViewer?.close();
    media.dispose();
    drawer?.close();
  };
  close.mounted = () => { scrollBottom(); resumeOrganization(); };
  close.show = refresh;
  close.busy = busy;
  close.background = () => { stopToolOnLeave(); drawer?.close(); };
  close.onIdle = callback => { idleListeners.add(callback); return () => idleListeners.delete(callback); };
  return close;
}
