import { el } from '../util.js';
import { phoneIcon } from './icons.js';
import { avatar, editInput, fileInput, formatTime, iconButton, labelField, messageMedia, persistWithImages, textButton } from './wechat-dom.js';
import { generateChatReply, makeOutgoing, previewMessage, repliesToMessage, replyTaskKey } from './wechat-service.js';

const pageSize = 30;
const cardTypes = { packet: '红包', transfer: '转账', voice: '语音' };

function messageBody(row, env) {
  const label = cardTypes[row.type];
  if (row.type === 'image') return el('div', { class: 'wechat-photo-message' },
    ...row.media.map((item, index) => messageMedia(item, {
      media: env.adapters.media, signal: env.signal, images: env.adapters.api.images,
      ref: { kind: 'message', spaceId: row.spaceId, threadId: row.threadId, id: row.id, createdAt: row.createdAt, index },
    })),
    row.text && el('div', { class: 'message-text' }, row.text));
  if (row.type === 'voice') return el('details', { class: 'message-voice' },
    el('summary', { style: { minWidth: Math.min(170, 65 + (row.durationSeconds || 0) * 3) + 'px' } },
      phoneIcon('voice'), String(row.durationSeconds ?? '—') + '″'),
    row.text && el('div', { class: 'wechat-voice-text' }, row.text));
  if (row.type === 'packet' || row.type === 'transfer') return el('div', { class: 'message-' + (row.type === 'packet' ? 'redpacket' : 'transfer') },
    el('div', { class: 'rp-main' }, el('span', { class: 'rp-icon' }, phoneIcon(row.type)),
      el('div', { class: 'rp-content' }, el('strong', { class: 'rp-title' }, row.amount || label),
        el('div', { class: 'rp-subtitle' }, row.text))),
    el('div', { class: 'rp-footer' }, '剧情' + label));
  return el('div', { class: 'message-text' }, row.text);
}

export async function renderChat(env, route) {
  const { adapters, space, signal, names, history, run } = env;
  const { storage } = adapters;
  const thread = await storage.read('thread', space.id, route.id);
  if (!thread || thread.ownerIdentityId !== space.phoneIdentityId) throw new Error('这条会话属于其他手机身份');
  if (thread.unreadCount && !document.hidden && env.isCurrent(route) && !signal.aborted) await storage.markRead(space.id, thread.id, { expectedIdentity: space.phoneIdentityId });
  const query = { spaceId: space.id, threadId: thread.id, reverse: true, limit: pageSize };
  const page = await storage.list('message', query, signal);
  const rows = [...new Map([...(route.older || []), ...page.items].map(row => [row.id, row])).values()]
    .sort((a, b) => a.createdAt - b.createdAt || (encodeURIComponent(a.id) < encodeURIComponent(b.id) ? -1 : 1));
  const cursor = route.older ? route.cursor : page.nextCursor;
  route.visibleRows = rows;
  const messages = el('div', { class: 'chat-messages', 'aria-label': '聊天消息' });
  if (cursor) messages.append(textButton('查看更多消息', () => void run(async () => {
    const older = await storage.list('message', { ...query, cursor }, env.life);
    route.older = [...older.items, ...rows];
    route.cursor = older.nextCursor;
    route.scrollFromBottom = messages.scrollHeight - messages.scrollTop;
    await history.refresh();
  }), 'wechat-older'));
  if (!rows.length) messages.append(el('div', { class: 'wechat-empty wechat-chat-empty' },
    phoneIcon('chat'), el('p', {}, '发送一条消息，开始这段对话。')));
  let lastTime = -Infinity;
  const known = new Map(rows.map(item => [item.id, item]));
  const quoted = await Promise.all(rows.map(row => row.replyToId
    ? known.get(row.replyToId) || storage.read('message', space.id, row.replyToId) : null));
  const replyBar = el('div', { class: 'active-quote-bar wechat-reply-bar' });
  const text = el('textarea', { class: 'chat-input', rows: 1, maxlength: 4000, placeholder: '输入消息', 'aria-label': '输入消息' }, route.draft || '');
  const updateReplyBar = () => {
    const row = route.reply;
    replyBar.hidden = !row;
    replyBar.replaceChildren(row ? el('span', {}, (names.get(row.senderId)?.displayName || '消息') + '：' + previewMessage(row)) : '',
      row ? iconButton('close', '取消引用', () => { route.reply = null; updateReplyBar(); }) : '');
  };
  updateReplyBar();
  rows.forEach((row, index) => {
    if (row.createdAt - lastTime >= 300_000) messages.append(el('div', { class: 'message-time-divider' },
      el('time', { class: 'time-divider-text' }, formatTime(row.createdAt, { date: true }))));
    lastTime = row.createdAt;
    const mine = row.senderId === thread.ownerIdentityId;
    const contact = names.get(row.senderId);
    const quote = quoted[index];
    const portrait = avatar(contact, 'message-avatar', { media: adapters.media, signal });
    const content = el('div', { class: 'message-content' },
      !mine && thread.type === 'group' && el('span', { class: 'message-sender wechat-message-nick' }, contact?.displayName || '未知'),
      el('div', { class: 'message-bubble', tabindex: '0', 'aria-haspopup': 'menu', 'data-no-swipe': '' }, messageBody(row, env)),
      quote && el('blockquote', { class: 'wechat-quote' }, (names.get(quote.senderId)?.displayName || '消息') + '：' + previewMessage(quote)));
    messages.append(el('article', { class: 'chat-message ' + (mine ? 'message-right' : 'message-left'), 'data-message-id': row.id },
      !mine && portrait, content, mine && portrait));
  });
  const latestOutgoing = rows.findLast(row => row.origin === 'user');
  const latestReply = latestOutgoing && rows.findLast(row => repliesToMessage(row, latestOutgoing.id));
  const readHere = () => env.isChatReading(thread.id);
  async function playReply(reference, taskSignal, afterReplyAt) {
    env.startReply(replyTaskKey(space.id, reference.id, afterReplyAt), thread);
    try {
      await history.refresh();
      await generateChatReply({ adapters, space, thread, reference, afterReplyAt, signal: taskSignal, isReading: readHere });
    } finally {
      env.endReply(thread);
      if (readHere() || env.isChatList()) await history.refresh();
    }
  }
  const activeKey = env.activeReplyKey(thread.id);
  let retry;
  if (latestOutgoing) {
    const afterReplyAt = latestReply?.createdAt;
    const key = replyTaskKey(space.id, latestOutgoing.id, afterReplyAt);
    const task = activeKey ? null : await adapters.api.getTextTask(key);
    const canResume = ['running', 'pending', 'done'].includes(task?.state);
    const label = canResume ? '接回回复' : latestReply ? '重新生成回复' : '重试回复';
    retry = iconButton('refresh', label,
      () => run(taskSignal => playReply(latestOutgoing, taskSignal, afterReplyAt), { quiet: true, cancellable: true }),
      'input-btn wechat-retry');
    retry.disabled = !!activeKey;
  }
  const inputFile = fileInput('上传聊天图片');
  inputFile.hidden = true;
  const fileStatus = el('span', { class: 'wechat-muted' }, route.file?.name);
  const removeFile = textButton('移除图片', () => {
    route.file = null;
    inputFile.value = '';
    fileStatus.textContent = '';
    removeFile.hidden = true;
  }, 'wechat-inline');
  removeFile.hidden = !route.file;
  inputFile.addEventListener('change', () => {
    route.file = inputFile.files[0];
    fileStatus.textContent = route.file?.name || '';
    removeFile.hidden = !route.file;
  });
  text.addEventListener('input', () => { route.draft = text.value; });
  const accessory = el('div', { class: 'more-panel wechat-chat-extra', hidden: true });
  const type = el('select', { 'aria-label': '消息样式' },
    el('option', { value: 'text' }, '文字或图片'), ...Object.entries(cardTypes).map(([value, label]) => el('option', { value }, label)));
  type.value = route.type || 'text';
  const amount = editInput(route.amount || '', { maxlength: 32, placeholder: '剧情金额', 'aria-label': '剧情金额' });
  const duration = editInput(route.duration || '5', { type: 'number', min: 1, max: 60, 'aria-label': '语音秒数' });
  function updateAccessory() {
    amount.hidden = !['packet', 'transfer'].includes(type.value);
    duration.hidden = type.value !== 'voice';
  }
  type.addEventListener('change', () => { route.type = type.value; updateAccessory(); });
  amount.addEventListener('input', () => { route.amount = amount.value; });
  duration.addEventListener('input', () => { route.duration = duration.value; });
  updateAccessory();
  accessory.append(labelField('消息样式', type), amount, duration, fileStatus, removeFile);
  if (route.type && route.type !== 'text' || route.file) accessory.hidden = false;
  const send = activeKey ? iconButton('stop', '停止回复', () => {
    env.cancelAction();
    void adapters.api.cancelTextTask(activeKey).catch(error => env.status(error.message, true));
  }, 'input-btn chat-send-btn') :
    el('button', { class: 'input-btn chat-send-btn', type: 'submit', 'aria-label': '发送' }, phoneIcon('send'));
  const form = el('form', { class: 'chat-input-area' }, accessory, replyBar,
    el('div', { class: 'chat-input-bar' },
      el('div', { class: 'chat-input-tools' }, retry,
        iconButton('image', '上传图片', () => { accessory.hidden = false; inputFile.click(); }, 'input-btn'), inputFile),
      el('div', { class: 'chat-input-wrapper' }, text),
      el('div', { class: 'chat-input-tools' },
        iconButton('add', '更多消息样式', () => { accessory.hidden = !accessory.hidden; }, 'input-btn'), send)));
  form.addEventListener('submit', event => {
    event.preventDefault();
    void run(async taskSignal => {
      const body = text.value.trim();
      let kind = type.value;
      const file = kind === 'text' ? route.file : null;
      const payment = (kind === 'packet' || kind === 'transfer') && amount.value.trim();
      if (!body && !file && !payment) throw new Error('请输入消息');
      if (file) kind = 'image';
      const reference = await persistWithImages(file ? [file] : [], { media: adapters.media, signal: taskSignal }, async media => {
        const row = makeOutgoing({ space, thread, body, replyToId: route.reply?.id, media, type: kind,
          amount: kind === 'packet' || kind === 'transfer' ? amount.value.trim() : undefined,
          durationSeconds: kind === 'voice' ? Math.min(60, Math.max(1, Number.parseInt(duration.value, 10) || 5)) : undefined });
        await storage.appendMessage(row, { signal: taskSignal });
        return row;
      });
      Object.assign(route, { draft: '', reply: null, file: null, type: 'text', amount: '', duration: '5' });
      await playReply(reference, taskSignal);
    }, { quiet: true, cancellable: true });
  });
  const output = el('div', { class: 'chat-room' }, messages, form);
  bindMessageMenu(output, messages, signal, id => {
    route.reply = known.get(id);
    updateReplyBar();
    text.focus();
  });
  requestAnimationFrame(() => {
    const position = route.scrollFromBottom;
    delete route.scrollFromBottom;
    if (!signal.aborted) messages.scrollTop = position == null ? messages.scrollHeight : messages.scrollHeight - position;
  });
  return output;
}

// chat-view.js 10889–11021 and 15136–15271. Resolve original menu targets by message ID.
function bindMessageMenu(room, messages, signal, quote) {
  let menu, timer, start, held;
  const bubble = event => event.target.closest('.message-bubble');
  const clear = () => { clearTimeout(timer); start = null; };
  const close = () => { menu?.remove(); menu = null; };
  function open(target, focus = false) {
    const id = target?.closest('[data-message-id]')?.dataset.messageId;
    if (!id) return;
    close();
    const button = textButton('引用消息', () => { close(); quote(id); }, 'msg-action-btn');
    menu = el('div', { class: 'message-action-menu wechat-message-action-menu', 'data-no-swipe': '' },
      el('div', {}, button));
    room.append(menu);
    const edge = room.getBoundingClientRect();
    const anchor = target.getBoundingClientRect();
    menu.style.left = Math.max(8, Math.min(anchor.left - edge.left, edge.width - menu.offsetWidth - 8)) + 'px';
    menu.style.top = Math.max(4, anchor.top - edge.top - menu.offsetHeight - 4) + 'px';
    if (focus) button.focus({ preventScroll: true });
  }
  messages.addEventListener('touchstart', event => {
    clear();
    held = false;
    const target = bubble(event);
    if (!target || event.touches.length !== 1 || event.target.closest('button, input, select, a')) return;
    const { clientX: x, clientY: y } = event.touches[0];
    start = { x, y };
    timer = setTimeout(() => { held = true; open(target); }, 500);
  }, { passive: true, signal });
  messages.addEventListener('touchmove', event => {
    const touch = event.touches[0];
    if (start && (event.touches.length !== 1 || Math.abs(touch.clientX - start.x) > 10 || Math.abs(touch.clientY - start.y) > 10)) clear();
  }, { passive: true, signal });
  messages.addEventListener('touchend', event => {
    clear();
    if (held) event.preventDefault();
    held = false;
  }, { passive: false, signal });
  messages.addEventListener('touchcancel', clear, { signal });
  messages.addEventListener('contextmenu', event => {
    const target = bubble(event);
    if (target) { event.preventDefault(); open(target); }
  }, { signal });
  messages.addEventListener('dblclick', event => { open(bubble(event)); }, { signal });
  messages.addEventListener('keydown', event => {
    const target = bubble(event);
    if (event.target === target && ['Enter', ' ', 'ContextMenu'].includes(event.key)) { event.preventDefault(); open(target, true); }
  }, { signal });
  document.addEventListener('pointerdown', event => {
    if (menu && !event.composedPath().includes(menu)) close();
  }, { capture: true, signal });
  room.addEventListener('keydown', event => { if (event.key === 'Escape') close(); }, { signal });
  messages.addEventListener('scroll', close, { passive: true, signal });
  signal.addEventListener('abort', () => { clear(); close(); }, { once: true });
}
