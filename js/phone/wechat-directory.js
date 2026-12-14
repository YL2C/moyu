import { aiLabel } from './phone-actions.js';
import { isHostContact, isHiddenHostContact, isWechatDirectoryContact } from './model.js';
import { el } from '../util.js';
import { phoneIcon } from './icons.js';
import { triggerProactiveCheck, previewMessage } from './wechat-service.js';
import { avatar, connectionPicker, editInput, fileInput, formatTime, labelField, persistWithImages, textButton, threadAvatar } from './wechat-dom.js';

export function threadName(thread, names) {
  const other = thread.memberIds.find(id => id !== thread.ownerIdentityId);
  return thread.type === 'private' ? names.get(other)?.displayName || thread.title : thread.title;
}

export async function renderChatList(env) {
  const { adapters, space, names, threads, history, signal, run, status, highlight, highlightThread } = env;
  const list = el('div', { class: 'wechat-chat-list' });
  const ordered = [...threads].sort((a, b) => Number(Boolean(b.pinnedAt)) - Number(Boolean(a.pinnedAt)) ||
    (b.lastMessageAt ?? 0) - (a.lastMessageAt ?? 0));
  const last = await Promise.all(ordered.map(thread => thread.lastMessageId
    ? adapters.storage.read('message', space.id, thread.lastMessageId) : null));
  ordered.forEach((thread, index) => {
    const title = threadName(thread, names);
    list.append(el('button', { type: 'button', class: 'chat-item' + (thread.pinnedAt ? ' chat-pinned' : ''),
      'data-thread-id': thread.id, 'data-proactive-highlight': thread.id === highlight ? '' : null,
      onclick: () => { highlightThread(null); history.push({ name: 'chat', id: thread.id }); } },
    threadAvatar(thread, names, 'chat-avatar', { media: adapters.media, signal }),
    el('span', { class: 'chat-info' },
      el('span', { class: 'chat-name' }, title, thread.pinnedAt && el('span', { class: 'chat-pin-mark', title: '已置顶' }, phoneIcon('pin'))),
      el('span', { class: 'chat-last-msg' }, previewMessage(last[index]))),
    el('span', { class: 'chat-meta' }, el('time', { class: 'chat-time' }, formatTime(thread.lastMessageAt)),
      thread.unreadCount > 0 && el('span', { class: 'chat-badge', 'aria-label': '未读 ' + thread.unreadCount }, Math.min(thread.unreadCount, 99)))));
  });
  const proactive = el('button', { type: 'button', class: 'wechat-proactive', 'data-ai-action': 'wechat-proactive',
      onclick: () => run(async signal => {
        const rows = await triggerProactiveCheck({ adapters, space, signal });
        if (rows === null) {
          status('暂时没有人主动联系');
          return;
        }
        highlightThread(rows[0].threadId);
        await history.refresh();
        status('收到 ' + rows.length + ' 条新消息');
      }, { action: 'wechat-proactive', cancellable: true }) }, aiLabel('主动来信'));
  if (!ordered.length) return el('div', { class: 'wechat-empty wechat-empty-list' },
    phoneIcon('chat'), el('p', {}, '暂无聊天'), proactive);
  if (highlight) {
    const target = list.querySelector('[data-proactive-highlight]');
    requestAnimationFrame(() => { if (!signal.aborted) target?.scrollIntoView({ block: 'nearest' }); });
    const timer = setTimeout(() => {
      target?.removeAttribute('data-proactive-highlight');
      highlightThread(null);
    }, 2500);
    signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
  }
  return el('section', { class: 'wechat-list-page' }, list, proactive);
}

const collation = new Intl.Collator('zh-Hans-u-co-pinyin');
const initials = [...'ABCDEFGHJKLMNOPQRSTWXYZ'];
const boundaries = [...'阿芭擦搭蛾发噶哈击喀垃妈拿哦啪期然撒塌挖昔压匝'];
function sectionFor(name) {
  const latin = name.normalize('NFD').replace(/\p{Mark}/gu, '')[0]?.toUpperCase() || '';
  if (/^[A-Z]$/.test(latin)) return latin;
  if (!/^\p{Script=Han}/u.test(name)) return '#';
  return initials[Math.max(0, boundaries.findLastIndex(value => collation.compare(name, value) >= 0))];
}

export function renderContacts(env) {
  const { adapters, names, space, threads, history, signal } = env;
  const scroller = el('div', { class: 'contacts-scrollable' });
  const functions = el('div', { class: 'contacts-functions' });
  const list = el('div', { class: 'contacts-list' });
  const links = [
    ['add', '新建联系人', () => history.push({ name: 'contact' })],
    ['globe', '添加跨世界联系人', () => history.push({ name: 'cross-contact' })],
    ['group', '发起群聊', () => history.push({ name: 'thread' })],
  ];
  for (const [icon, title, open] of links) functions.append(el('button', { type: 'button', class: 'function-item', onclick: open },
    el('span', { class: 'function-icon' }, phoneIcon(icon)), el('span', { class: 'function-name' }, title)));
  scroller.append(functions, list);
  const groups = threads.filter(thread => thread.type === 'group');
  if (groups.length) list.append(el('div', { class: 'contacts-group' }, el('div', { class: 'group-letter' }, '群聊'),
    ...groups.map(thread => el('button', { type: 'button', class: 'contact-item',
      onclick: () => history.push({ name: 'thread', id: thread.id }) },
    threadAvatar(thread, names, 'contact-avatar', { media: adapters.media, signal }),
    el('span', { class: 'contact-name' }, thread.title)))));
  const grouped = new Map();
  const sorted = [...names.values()].filter(item => isWechatDirectoryContact(item, space))
    .sort((a, b) => collation.compare(a.displayName, b.displayName));
  for (const row of sorted) {
    const section = sectionFor(row.displayName);
    if (!grouped.has(section)) grouped.set(section, []);
    grouped.get(section).push(row);
  }
  const index = el('nav', { class: 'contacts-index', 'aria-label': '联系人字母索引' });
  for (const letter of [...grouped.keys()].sort((a, b) => a === '#' ? 1 : b === '#' ? -1 : a.localeCompare(b))) {
    const section = el('div', { class: 'contacts-group' }, el('div', { class: 'group-letter' }, letter));
    for (const row of grouped.get(letter)) section.append(el('button', { type: 'button', class: 'contact-item', 'aria-label': row.displayName,
      onclick: () => history.push({ name: 'contact', id: row.id }) },
    avatar(row, 'contact-avatar', { media: adapters.media, signal }), el('span', { class: 'contact-name' }, row.displayName)));
    index.append(textButton(letter, () => section.scrollIntoView({ block: 'start' }), 'contacts-index-letter'));
    list.append(section);
  }
  return el('section', { class: 'wechat-contacts' }, scroller, grouped.size > 0 && index);
}

async function sourcePicker(context, space, name, crossWorld, signal) {
  const source = el('select', { 'aria-label': '故事角色' });
  const story = el('select', { 'aria-label': '来源故事' }, el('option', { value: '' }, '选择其他故事'));
  let entities = [];
  let request = 0;
  const fill = async storyId => {
    const stamp = ++request;
    source.disabled = true;
    entities = [];
    source.replaceChildren(el('option', { value: '' }, '请选择角色'));
    let rows;
    try { rows = storyId ? await context.listEntities(storyId) : []; }
    catch (error) {
      if (signal.aborted || stamp !== request) return;
      source.replaceChildren(el('option', { value: '' }, '无法读取角色'));
      return;
    }
    if (signal.aborted || stamp !== request) return;
    entities = crossWorld ? rows : rows.filter(item => item.sourceType === 'card');
    source.replaceChildren(el('option', { value: '' }, crossWorld ? '请选择角色' : '自定义联系人'),
      ...entities.map(item => el('option', { value: item.id },
        item.name + (crossWorld && item.sourceType === 'protagonist' ? '（主角）' : ''))));
    source.disabled = !entities.length;
  };
  if (crossWorld) {
    const stories = await context.listStories(space.hostStoryId);
    story.append(...stories.map(item => el('option', { value: item.id }, item.title)));
    story.addEventListener('change', () => { void fill(story.value); });
    await fill('');
  } else await fill(space.hostStoryId);
  source.addEventListener('change', () => { if (!name.value.trim()) name.value = entities.find(item => item.id === source.value)?.name || ''; });
  return {
    fields: [crossWorld && labelField('来源故事', story), (crossWorld || entities.length > 0) && labelField('故事角色', source)],
    selection: () => ({ storyId: crossWorld ? story.value : space.hostStoryId, entity: entities.find(item => item.id === source.value) }),
  };
}

export async function renderContact(env, id, { crossWorld = false, canMessage = true } = {}) {
  const { adapters, space, names, history, run, signal } = env;
  const prior = names.get(id);
  if (id && !prior) throw new Error('联系人已不存在');
  const name = editInput(prior?.displayName, { maxlength: 100, required: true, 'aria-label': '昵称' });
  const note = el('textarea', { maxlength: 1000, rows: 3, 'aria-label': '关系备注' }, prior?.relationNote);
  const relation = el('select', { 'aria-label': '关系模式' },
    ...[['story', '沿用故事关系'], ['stranger', '路人'], ['custom', '自定义关系']].map(([value, title]) => el('option', { value }, title)));
  relation.value = prior?.relationMode || (crossWorld ? 'stranger' : 'custom');
  const pick = fileInput('联系人头像');
  const line = await connectionPicker(adapters.api, { value: prior?.roleConnectionId, spaceId: space.id, placeholder: '跟随 Phone 默认' });
  const picker = !prior ? await sourcePicker(adapters.context, space, name, crossWorld, signal) : null;
  const origin = prior?.sourceBinding ? await adapters.context.resolveContact({
    host: space.hostStoryId ? { storyId: space.hostStoryId } : null, contact: prior,
  }) : null;
  const form = el('form', { class: 'wechat-form' },
    el('div', { class: 'wechat-profile-header' }, avatar(prior, 'contact-avatar', { media: adapters.media, signal }),
      el('strong', {}, prior?.displayName || (crossWorld ? '添加跨世界联系人' : '新建联系人'))),
    origin && el('p', { class: 'wechat-muted', role: 'status' },
      origin.status === 'unavailable' ? '来源故事或冻结节点已不可用，可按现有昵称与关系继续聊天。' :
      origin.status === 'frozen' ? '正在使用已冻结的人物资料。' : '已绑定冻结来源。'),
    ...(picker?.fields ?? []), labelField('昵称', name), labelField('关系模式', relation), labelField('关系备注', note),
    labelField('联系人头像', pick), line.node,
    el('button', { class: 'wechat-primary', type: 'submit' }, '保存联系人'),
    prior && isHostContact(prior, space) && prior.id !== space.phoneIdentityId &&
      textButton(isHiddenHostContact(prior, space) ? '恢复同步' : '从通讯录隐藏', () => run(async () => {
        await adapters.storage.setHostContactHidden(space.id, prior.id, !isHiddenHostContact(prior, space));
        await history.back();
      })),
    canMessage && prior && prior.id !== space.phoneIdentityId && textButton('发消息', () => run(async () => {
      const thread = await adapters.storage.ensurePrivateThread(space.id, prior.id, { expectedIdentity: space.phoneIdentityId });
      history.push({ name: 'chat', id: thread.id });
    })));
  form.addEventListener('submit', event => {
    event.preventDefault();
    void run(async () => {
      const displayName = name.value.trim();
      if (!displayName) throw new Error('请输入昵称');
      const selected = picker?.selection();
      if (crossWorld && !selected?.entity) throw new Error('请选择其他故事和角色');
      const sourceType = selected?.entity?.sourceType ?? prior?.sourceType ?? 'custom';
      const binding = selected?.entity ? await adapters.context.bindSource({
        storyId: selected.storyId, sourceType, entityId: selected.entity.id, hostStoryId: space.hostStoryId,
      }) : prior?.sourceBinding || null;
      await persistWithImages([...(pick.files || [])], { media: adapters.media, signal: env.life }, async images =>
        adapters.storage.put('contact', { ...prior, schemaVersion: 1, id: prior?.id || crypto.randomUUID(), spaceId: space.id,
          displayName, relationNote: note.value, relationMode: relation.value,
          sourceBinding: binding, sourceStoryId: binding?.sourceStoryId ?? prior?.sourceStoryId ?? null,
          sourceEntityId: binding?.sourceEntityId ?? prior?.sourceEntityId ?? null, sourceType,
          roleConnectionId: line.field.value || null, avatarAssetId: images[0]?.assetId ?? prior?.avatarAssetId ?? null },
          { preserveDisplayName: prior?.displayName === displayName }));
      history.back();
    });
  });
  return form;
}

export async function renderThreadSettings(env, id) {
  const { adapters, space, names, history, run, signal, threads } = env;
  const prior = threads.find(row => row.id === id);
  if (id && !prior) throw new Error('会话已不存在');
  const group = !prior || prior.type === 'group';
  const owner = prior?.ownerIdentityId || space.phoneIdentityId;
  const title = editInput(prior?.title, { maxlength: 100, required: group, 'aria-label': '群聊名称' });
  const members = [...names.values()].filter(row => row.id !== owner &&
    (prior?.memberIds.includes(row.id) || group && !isHiddenHostContact(row, space))).map(row => {
    const existing = prior?.memberIds.includes(row.id);
    const box = el('input', { type: 'checkbox', checked: existing === true, disabled: existing === true, 'aria-label': row.displayName });
    return { row, box };
  });
  const pinned = el('input', { type: 'checkbox', checked: Boolean(prior?.pinnedAt), 'aria-label': '置顶聊天' });
  const line = await connectionPicker(adapters.api, { value: prior?.roleConnectionId, spaceId: space.id, threadId: id,
    placeholder: group ? '跟随 Phone 默认' : '跟随联系人 / Phone 默认' });
  const form = el('form', { class: 'wechat-form' }, group && labelField('群聊名称', title),
    el('fieldset', { class: 'wechat-members' }, el('legend', {}, group ? '群成员' : '聊天成员'),
      el('div', { class: 'wechat-member' }, avatar(names.get(owner), 'contact-avatar', { media: adapters.media, signal }),
        el('span', {}, (names.get(owner)?.displayName || '我') + '（当前身份）')),
      ...members.map(({ row, box }) => el('label', { class: 'wechat-member' },
        avatar(row, 'contact-avatar', { media: adapters.media, signal }), el('span', {}, row.displayName), group && box))),
    prior && labelField('置顶聊天', pinned), line.node,
    el('button', { type: 'submit', class: 'wechat-primary' }, prior ? '保存聊天资料' : '创建群聊'),
    prior && textButton('打开会话', () => history.push({ name: 'chat', id: prior.id })));
  form.addEventListener('submit', event => {
    event.preventDefault();
    void run(async () => {
      if (group && !title.value.trim()) throw new Error('请输入群聊名称');
      const memberIds = group ? [owner, ...members.filter(item => item.box.checked).map(item => item.row.id)] : prior.memberIds;
      if (memberIds.length < 2) throw new Error('请至少选择一位群成员');
      const row = await adapters.storage.put('thread', { ...prior, schemaVersion: 1, spaceId: space.id,
        id: prior?.id || crypto.randomUUID(), title: group ? title.value.trim() : prior.title,
        type: group ? 'group' : 'private', ownerIdentityId: owner, memberIds,
        roleConnectionId: line.field.value || null, pinnedAt: pinned.checked ? prior?.pinnedAt || Date.now() : null }, { expectedIdentity: owner });
      if (prior) history.back();
      else history.replace({ name: 'chat', id: row.id });
    });
  });
  return form;
}
