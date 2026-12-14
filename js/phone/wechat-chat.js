import { aiLabel } from './phone-actions.js';
import { el } from '../util.js';
import { phoneIcon } from './icons.js';
import { avatar, editInput, fileInput, formatTime, iconButton, labelField, messageMedia, persistWithImages, textButton } from './wechat-dom.js';
import { generateChatReply, makeOutgoing, previewMessage, replyTaskKey } from './wechat-service.js';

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
  if (!rows.length) messages.append(el('p', { class: 'wechat-empty' }, '发送一条消息，开始这段对话。'));
  let lastTime = -Infinity;
  const known = new Map(rows.map(item => [item.id, item]));
  const quoted = await Promise.all(rows.map(row => row.replyToId
    ? known.get(row.replyToId) || storage.read('message', space.id, row.replyToId) : null));
  const replyBar = el('div', { class: 'wechat-reply-bar' });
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
    const mine = row.senderId === thread.ownerIdentityId || row.direction === 'outgoing';
    const contact = names.get(row.senderId);
    const quote = quoted[index];
    const content = el('div', { class: 'message-content' },
      !mine && thread.type === 'group' && el('span', { class: 'wechat-message-nick' }, contact?.displayName || '未知'),
      messageBody(row, env),
      quote && el('blockquote', { class: 'wechat-quote' }, (names.get(quote.senderId)?.displayName || '消息') + '：' + previewMessage(quote)));
    content.append(iconButton('reply', '引用消息', () => { route.reply = row; updateReplyBar(); text.focus(); }, 'wechat-quote-button'));
    messages.append(el('article', { class: 'chat-message ' + (mine ? 'message-right' : 'message-left'), 'data-message-id': row.id, 'data-new-content': row.id === route.highlight ? '' : null },
      avatar(contact, 'message-avatar', { media: adapters.media, signal }), content));
  });
  const latestOutgoing = rows.findLast(row => row.origin === 'user');
  const awaiting = latestOutgoing && !rows.some(row => row.id.startsWith('reply-' + latestOutgoing.id + '-'));
  const readHere = () => env.isChatReading(thread.id);
  async function playReply(reference, taskSignal) {
    env.startReply(reference.id);
    try {
      const replies = await generateChatReply({ adapters, space, thread, reference, signal: taskSignal, isReading: readHere });
      route.highlight = replies.at(-1)?.id;
    } finally {
      env.endReply(reference.id);
      if (readHere() || env.isChatList()) await history.refresh();
    }
  }
  if (awaiting && !env.replyInProgress(latestOutgoing.id)) {
    const key = replyTaskKey(space.id, latestOutgoing.id);
    const task = await adapters.api.getTextTask(key);
    const canResume = ['running', 'pending', 'done'].includes(task?.state);
    messages.append(el('button', { class: 'wechat-older', type: 'button', 'data-ai-action': 'wechat-retry',
      onclick: () => run(taskSignal => playReply(latestOutgoing, taskSignal), { action: 'wechat-retry' })
    }, aiLabel(canResume ? '接回回复' : '重试回复')));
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
  const accessory = el('div', { class: 'wechat-chat-extra', hidden: true });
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
  const form = el('form', { class: 'chat-input-area' }, replyBar,
    el('div', { class: 'chat-input-bar' },
      iconButton('image', '上传图片', () => { accessory.hidden = false; inputFile.click(); }, 'input-btn'),
      inputFile, text, iconButton('add', '更多消息样式', () => { accessory.hidden = !accessory.hidden; }, 'input-btn'),
      el('button', { class: 'chat-send-btn', type: 'submit', 'data-ai-action': 'wechat-reply' }, aiLabel('发送'))),
    accessory);
  form.addEventListener('submit', event => {
    event.preventDefault();
    void run(async taskSignal => {
      const body = text.value.trim();
      let kind = type.value;
      const file = kind === 'text' ? route.file : null;
      const payment = (kind === 'packet' || kind === 'transfer') && amount.value.trim();
      if (!body && !file && !payment) throw new Error('请输入消息');
      if (file) kind = 'image';
      const reference = await persistWithImages(file ? [file] : [], { media: adapters.media, signal: env.life }, async media => {
        const row = makeOutgoing({ space, thread, body, replyToId: route.reply?.id, media, type: kind,
          amount: kind === 'packet' || kind === 'transfer' ? amount.value.trim() : undefined,
          durationSeconds: kind === 'voice' ? Math.min(60, Math.max(1, Number.parseInt(duration.value, 10) || 5)) : undefined });
        await storage.appendMessage(row);
        return row;
      });
      Object.assign(route, { draft: '', reply: null, file: null, type: 'text', amount: '', duration: '5' });
      env.startReply(reference.id);
      await history.refresh();
      await playReply(reference, taskSignal);
    }, { action: 'wechat-reply' });
  });
  const output = el('div', { class: 'chat-room' }, messages, form);
  requestAnimationFrame(() => {
    const position = route.scrollFromBottom;
    delete route.scrollFromBottom;
    if (!signal.aborted) messages.scrollTop = position == null ? messages.scrollHeight : messages.scrollHeight - position;
  });
  return output;
}
