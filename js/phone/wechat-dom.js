import { el } from '../util.js';
import { phoneIcon } from './icons.js';
import { renderPhoneImageCard } from './image-card.js';
import { previewMessage, syncSelection } from './wechat-service.js';

export const byId = rows => new Map(rows.map(row => [row.id, row]));
export const textButton = (label, click, name = 'wechat-action') =>
  el('button', { type: 'button', class: name, onclick: click }, label);
export const iconButton = (icon, label, click, name = 'wechat-header-btn') =>
  el('button', { type: 'button', class: name, 'aria-label': label, title: label, onclick: click }, phoneIcon(icon));
export const labelField = (label, node) => el('label', {}, label, node);
export function editInput(value = '', attrs = {}) { return el('input', { ...attrs, value }); }
export function fileInput(label, { multiple = false } = {}) {
  return el('input', { type: 'file', accept: 'image/jpeg,image/png,image/webp', multiple, 'aria-label': label });
}
export function formatTime(value, { date = false } = {}) {
  if (value == null) return '';
  const time = new Date(value);
  if (!Number.isFinite(+time)) return '';
  return new Intl.DateTimeFormat('zh-CN', !date && time.toDateString() === new Date().toDateString()
    ? { hour: '2-digit', minute: '2-digit', hour12: false }
    : { month: 'numeric', day: 'numeric', ...(date && { hour: '2-digit', minute: '2-digit', hour12: false }) }).format(time);
}

export async function allDirectoryRows(storage, kind, spaceId, signal) {
  const items = [];
  let cursor = null;
  do {
    const page = await storage.list(kind, { spaceId, cursor, limit: 100 }, signal);
    if (!page) break;
    items.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return items;
}

export function showImage(container, assetId, { media, signal, description = '', replace = false }) {
  if (!assetId || signal.aborted) return;
  const report = reason => {
    if (replace && !signal.aborted)
      container.dispatchEvent(new CustomEvent('phone:action-error', { bubbles: true, detail: '图片读取失败：' + reason }));
  };
  const mount = (handle, cached) => {
    if (signal.aborted) { handle.release(); return; }
    signal.addEventListener('abort', handle.release, { once: true });
    const image = el('img', { src: handle.url, alt: description, loading: cached ? 'eager' : 'lazy' });
    const fallback = replace ? [...container.childNodes] : [];
    image.addEventListener('error', () => {
      if (!signal.aborted && replace && image.parentNode === container) container.replaceChildren(...fallback);
      else image.remove();
      if (!signal.aborted) {
        media.invalidateImage?.(assetId, handle.url);
        report('媒体图片无法解码');
      }
      handle.release();
    }, { once: true });
    if (replace) container.replaceChildren(image);
    else container.append(image);
  };
  const cached = media.acquireCachedImage?.(assetId);
  if (cached) mount(cached, true);
  else void media.acquireImage(assetId, { signal }).then(handle => mount(handle, false)).catch(error => report(error.message));
}
export function avatar(contact, style, env) {
  const label = contact?.displayName || '未知';
  const node = el('span', { class: style, 'aria-hidden': 'true' }, label.slice(0, 1));
  const assetId = contact?.avatarAssetId ?? contact?.sourceProfile?.avatarAssetId;
  if (assetId) showImage(node, assetId, env);
  return node;
}
export function threadAvatar(thread, contacts, style, env) {
  if (thread.type !== 'group') return avatar(contacts.get(thread.memberIds.find(id => id !== thread.ownerIdentityId)), style, env);
  return el('span', { class: style + ' wechat-group-avatar', 'aria-hidden': 'true' },
    ...thread.memberIds.slice(0, 4).map(id => avatar(contacts.get(id), 'wechat-group-tile', env)));
}
export function messageMedia(item, env) {
  const body = el('div', { class: 'moment-img-placeholder' });
  renderPhoneImageCard(body, item, { ...env, renderImage: (assetId, signal) =>
    showImage(body, assetId, { media: env.media, signal, description: item.description || '图片', replace: true }) });
  return body;
}
export async function persistWithImages(files, { media, signal }, persist) {
  const uploaded = [];
  try {
    for (const file of files) {
      const result = await media.upload(file, { signal });
      uploaded.push({ type: 'image', assetId: result.assetId, description: '',
        ratio: result.width && result.height ? result.width / result.height : null, generationStatus: 'ready' });
    }
    return await persist(uploaded);
  } catch (error) {
    await Promise.allSettled(uploaded.map(item => media.delete(item.assetId)));
    throw error;
  }
}

export async function connectionPicker(api, { value, placeholder, spaceId, threadId }) {
  const [connections, result] = await Promise.all([api.listConnections(), api.resolveConnection({ spaceId, threadId })]);
  const field = el('select', { 'aria-label': '使用模型/线路' }, el('option', { value: '' }, placeholder));
  const available = connections.some(item => item.id === value);
  for (const item of connections) field.append(el('option', { value: item.id },
    item.label === item.model ? item.label : item.label + ' · ' + item.model));
  if (value && !available) field.append(el('option', { value, disabled: true }, '原线路已不可用'));
  field.value = value ?? '';
  const warning = value && !available ? el('p', { class: 'wechat-muted', role: 'status' },
    '原线路已不可用，当前使用' + (threadId ? result.connection?.label || '默认线路' : ' Phone 默认线路')) : null;
  return { field, node: el('div', {}, labelField('使用模型/线路', field), warning) };
}

export async function syncForm({ kind, rows, context, hostStoryId, names, history, status, run }) {
  const host = await context.readHost(hostStoryId);
  if (!host?.nodeId) return el('p', { class: 'wechat-empty' }, '当前没有可同步的主线节点。');
  const fields = rows.slice(-30).map(row => {
    const input = el('input', { type: 'checkbox' });
    const author = row.actor?.nickname || names.get(row.senderId ?? row.author)?.displayName || '联系人';
    const preview = kind === 'moments' ? row.text || row.media[0]?.description || '[图片]' : previewMessage(row);
    return { row, input, text: author + '：' + preview };
  });
  const area = el('textarea', { rows: 6, maxlength: 2000, 'aria-label': '摘要' });
  const updateSummary = () => {
    area.value = fields.filter(item => item.input.checked).map(item => item.text).join('\n').slice(0, 2000);
  };
  fields.forEach(item => item.input.addEventListener('change', updateSummary));
  fields.at(-1)?.input && (fields.at(-1).input.checked = true);
  updateSummary();
  const id = crypto.randomUUID();
  return el('div', { class: 'wechat-form' }, el('p', {}, '同步至「' + host.title + '」的当前主线。'),
    ...fields.map(item => labelField(item.text, item.input)), labelField('可编辑摘要', area),
    textButton('确认同步', () => run(async () => {
      const chosen = fields.filter(item => item.input.checked).map(item => item.row);
      await syncSelection({ context, host, kind, rows: chosen, text: area.value, id });
      history.back();
      status('已同步至当前主线');
    })));
}

export function bindSwipeBack(root, { canGoBack, back, signal }) {
  let swipe;
  const candidates = 'input, textarea, select, button, label, a, [contenteditable], [data-no-swipe]';
  const clear = () => { swipe = null; };
  root.addEventListener('pointerdown', event => {
    if (!canGoBack() || !event.isPrimary || event.button !== 0 || event.target.closest(candidates) ||
        event.clientX - root.getBoundingClientRect().left > 25) return;
    swipe = { id: event.pointerId, x: event.clientX, y: event.clientY, horizontal: false };
  }, { signal });
  root.addEventListener('pointermove', event => {
    if (!swipe || event.pointerId !== swipe.id) return;
    const dx = event.clientX - swipe.x;
    const dy = Math.abs(event.clientY - swipe.y);
    if (!swipe.horizontal && (dy > 12 && dy > dx || dx < -10)) { clear(); return; }
    if (dx > 13 && dx > dy * 1.4 && !swipe.horizontal) {
      swipe.horizontal = true;
      try { root.setPointerCapture(event.pointerId); } catch {}
    }
  }, { signal });
  root.addEventListener('pointerup', event => {
    if (!swipe || swipe.id !== event.pointerId) return;
    const dx = event.clientX - swipe.x;
    const dy = Math.abs(event.clientY - swipe.y);
    if (swipe.horizontal && dx >= 64 && dx > dy * 1.45 && canGoBack()) back();
    clear();
  }, { signal });
  root.addEventListener('pointercancel', clear, { signal });
  root.addEventListener('lostpointercapture', clear, { signal });
}
