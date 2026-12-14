import { watchFailure, imageFailureKey } from './session-tasks.js';
import { skinPhoneControls } from './phone-controls.js';
import { el } from '../util.js';
import { phoneIcon } from './icons.js';
import { allDirectoryRows, bindSwipeBack, byId, iconButton, syncForm, textButton } from './wechat-dom.js';
import { renderChatList, renderContact, renderContacts, renderThreadSettings, threadName } from './wechat-directory.js';
import { renderChat } from './wechat-chat.js';
import { renderDiscover, renderMomentComposer, renderMomentRole, renderMoments } from './wechat-moments.js';

import { aiLabel, createCommunityRefreshControls, createPhoneActions } from './phone-actions.js';

const tabs = [['chats', '微信', 'chat'], ['contacts', '通讯录', 'contacts'], ['discover', '发现', 'discover']];
const pageTitles = {
  chats: '微信', contacts: '通讯录', discover: '发现', chat: '微信', contact: '联系人资料',
  thread: '聊天资料', 'cross-contact': '添加跨世界联系人', moments: '朋友圈', 'moment-compose': '发表动态', 'moment-role': '角色互动', sync: '同步回主故事',
};

export function mountWechat(root, { adapters, spaceId, signal: life, onExit }) {
  const routes = [{ name: 'chats' }];
  const headerLeft = el('div', { class: 'wechat-header-left' });
  const headingText = el('span', { class: 'wechat-header-title-text', 'aria-live': 'polite' });
  const heading = el('h1', { class: 'wechat-header-title' }, headingText);
  const headerRight = el('div', { class: 'wechat-header-right' });
  const header = el('header', { class: 'wechat-header' }, headerLeft, heading, headerRight);
  const actions = createPhoneActions(root, life, 'wechat-feedback', adapters.retainServices);
  const { banner, feedback: status, run, isBusy } = actions;
  const content = el('main', { class: 'wechat-content', tabindex: '-1', 'aria-label': '微信内容' });
  const nav = el('nav', { class: 'wechat-tabbar', 'aria-label': '微信栏目' });
  const typingFor = id => actions.task?.typing?.id === id ? actions.task.typing : null;
  let view;
  let activeSpace;
  header.append(banner);
  root.replaceChildren(header, content, nav);
  const current = () => routes.at(-1);
  function syncTitle() {
    const typing = current().name === 'chat' && typingFor(current().id);
    headingText.textContent = typing ? typing.type === 'group' ? '群聊成员正在输入…' : '对方正在输入…' : heading.dataset.title;
  }
  const refresh = createCommunityRefreshControls(root, life, 'wechat-feedback', {
    adapters, spaceId, platform: 'moments', readSpace: () => activeSpace, isList: () => current().name === 'moments', unit: '动态',
    onBatch(batch, sameIdentity) {
      if (current().name !== 'moments') return;
      if (sameIdentity) {
        current().highlight = batch.posts[0].id;
        current().scrollTop = 0;
      }
      void paint();
    },
  });
  const isCurrent = route => !life.aborted && current() === route;
  const isChatReading = id => !life.aborted && !document.hidden && current().name === 'chat' && current().id === id;
  const history = {
    push(route) { refresh.clear(); routes.push(route); status(''); return paint(); },
    replace(route) { refresh.clear(); routes.splice(-1, 1, route); status(''); return paint(); },
    back() {
      if (routes.length === 1) { onExit(); return; }
      refresh.clear();
      routes.pop();
      status('');
      return paint();
    },
    refresh: () => paint(),
  };
  function chrome(route, env) {
    const { names, threads, space } = env;
    const inTabs = routes.length === 1;
    const thread = threads.find(row => row.id === route.id);
    root.classList.toggle('wechat-main-shell', inTabs);
    if (inTabs) root.dataset.wechatMainView = route.name;
    else delete root.dataset.wechatMainView;
    header.classList.toggle('wechat-header-chatlist-glass', inTabs);
    header.classList.toggle('moments-header-style', route.name === 'moments');
    heading.dataset.title = route.name === 'chat' && thread ? threadName(thread, names)
      : route.name === 'thread' && !route.id ? '发起群聊'
      : route.name === 'contact' && !route.id ? '新建联系人' : pageTitles[route.name];
    syncTitle();
    headerLeft.replaceChildren(iconButton('back', inTabs ? '退出微信' : '微信内返回', history.back, 'wechat-back-btn'));
    headerRight.replaceChildren();
    if (route.name === 'chats' || route.name === 'contacts') {
      const menu = el('div', { class: 'wechat-header-menu', hidden: true },
        textButton('新建联系人', () => history.push({ name: 'contact' })),
        textButton('添加跨世界联系人', () => history.push({ name: 'cross-contact' })),
        textButton('发起群聊', () => history.push({ name: 'thread' })));
      headerRight.append(iconButton('add', '微信菜单', () => { menu.hidden = !menu.hidden; }), menu);
    }
    if (route.name === 'chat' && thread) {
      headerRight.append(iconButton('more', '聊天资料', () => history.push({ name: 'thread', id: thread.id })));
      if (space.hostStoryId) headerRight.prepend(iconButton('story', '同步回主故事', () => {
        const rows = current().visibleRows;
        if (!rows?.length) return status('当前没有可以同步的消息', true);
        history.push({ name: 'sync', kind: 'chat', rows: rows.slice(-30) });
      }));
    }
    if (route.name === 'moments') {
      headerRight.append(el('button', { type: 'button', class: 'wechat-header-btn phone-refresh-button',
        'aria-label': '刷新', 'data-community-refresh': '', onclick: refresh.start }, phoneIcon('refresh'), aiLabel('刷新')),
        iconButton('spark', '角色发朋友圈', () => history.push({ name: 'moment-role' })),
        iconButton('camera', '发朋友圈', () => history.push({ name: 'moment-compose' })));
    }
    const unread = threads.reduce((sum, row) => sum + row.unreadCount, 0);
    nav.hidden = !inTabs;
    nav.replaceChildren(...tabs.map(([name, title, icon]) => el('button', { type: 'button',
      class: 'wechat-tab' + (name === route.name ? ' active' : ''), 'aria-label': title, 'aria-current': name === route.name ? 'page' : null,
      onclick: () => { routes[0] = { name }; status(''); void paint(); } },
    phoneIcon(icon), el('span', {}, title), name === 'chats' && unread > 0 &&
      el('span', { class: 'tab-badge', 'aria-label': '微信未读 ' + unread }, Math.min(unread, 99)))));
  }

  async function paint(syncContacts = true) {
    if (life.aborted) return;
    view?.abort();
    view = new AbortController();
    const signal = AbortSignal.any([life, view.signal]);
    const route = current();
    try {
      const space = await adapters.storage.readSpace(spaceId);
      if (!space) throw new Error('此手机空间已不可用，请返回桌面后重试');
      signal.throwIfAborted();
      activeSpace = space;
      actions.reconnect(JSON.stringify(['wechat', spaceId, space.phoneIdentityId]), history.refresh);
      if (syncContacts && route.name === 'contacts') await adapters.storage.syncHostContacts(space, signal);
      const [contacts, allThreads] = await Promise.all([
        allDirectoryRows(adapters.storage, 'contact', spaceId, signal),
        allDirectoryRows(adapters.storage, 'thread', spaceId, signal),
      ]);
      const names = byId(contacts);
      const threads = allThreads.filter(thread => thread.ownerIdentityId === space.phoneIdentityId);
      const navigation = {
        push: next => isCurrent(route) && history.push(next),
        replace: next => isCurrent(route) && history.replace(next),
        back: () => isCurrent(route) && history.back(),
        refresh: history.refresh,
      };
      const env = { adapters, space, names, threads, history: navigation, life, signal, taskSignal: life,
        refreshMoments: refresh.start, isBusy: () => isBusy() || refresh.isBusy(), highlightMoment: id => {
          const feed = routes.at(-2);
          if (feed?.name === 'moments') { feed.highlight = id; feed.scrollTop = 0; }
        }, isChatReading, isCurrent, isChatList: () => !life.aborted && current().name === 'chats', run, status,
        updateMoment(post) {
          const feed = routes.find(item => item.name === 'moments');
          if (feed?.older) feed.older = feed.older.map(item => item.id === post.id ? post : item);
        },
        cancelAction: actions.cancel,
        highlight: route.highlight, highlightThread: id => { route.highlight = id; },
        startReply(key, thread) {
          actions.task.typing = { id: thread.id, key, type: thread.type };
          actions.task.onTyping?.();
          syncTitle();
        },
        endReply() { actions.task.typing = null; syncTitle(); },
        activeReplyKey: id => typingFor(id)?.key };
      let page;
      switch (route.name) {
        case 'chats': page = await renderChatList(env); break;
        case 'contacts': page = renderContacts(env); break;
        case 'discover': page = renderDiscover(env); break;
        case 'chat': page = await renderChat(env, route); break;
        case 'contact': page = await renderContact(env, route.id); break;
        case 'cross-contact': page = await renderContact(env, null, { crossWorld: true }); break;
        case 'thread': page = await renderThreadSettings(env, route.id); break;
        case 'moments': page = await renderMoments(env, route); break;
        case 'moment-compose': page = renderMomentComposer(env); break;
        case 'moment-role': page = await renderMomentRole(env, route.id); break;
        case 'sync':
          page = await syncForm({ ...env, context: adapters.context, hostStoryId: space.hostStoryId,
            kind: route.kind, rows: route.rows });
          break;
      }
      if (signal.aborted) return;
      chrome(route, env);
      content.dataset.wechatPage = route.name;
      if (page.matches('form, .wechat-form, .phone-social-form')) {
        page.classList.add('phone-form-skin');
        skinPhoneControls(page);
      }
      content.replaceChildren(page);
      actions.sync();
      watchFailure(imageFailureKey(spaceId, route.name === 'moments' ? 'moments' : 'wechat'), message => status(message, true), signal);
      refresh.sync();
    } catch (error) {
      if (signal.aborted) return;
      refresh.clear();
      heading.dataset.title = pageTitles[route.name];
      syncTitle();
      headerLeft.replaceChildren(iconButton('back', '微信内返回', history.back));
      status(error.message, true);
      content.replaceChildren();
    }
  }

  const unsubscribe = adapters.storage.subscribe(spaceId, () => {
    const next = adapters.storage.getSpace(spaceId)?.phoneIdentityId;
    if (next && activeSpace && next !== activeSpace.phoneIdentityId) {
      refresh.clear();
      routes.splice(0, routes.length, { name: 'chats' });
      void paint();
    } else if (!isBusy() && ['chats', 'contacts'].includes(current().name)) void paint(false);
  });
  life.addEventListener('abort', unsubscribe, { once: true });
  bindSwipeBack(root, { canGoBack: () => routes.length > 1, back: history.back, signal: life });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    const route = current();
    if (route.name === 'chat') void adapters.storage.read('thread', spaceId, route.id).then(thread => {
      if (isCurrent(route) && thread?.unreadCount) return paint();
    }).catch(error => status(error.message, true));
    else if (route.name === 'chats' && !isBusy()) void paint();
  }, { signal: life });
  void paint();
}
