import { el } from '../util.js';
import { phoneIcon } from './icons.js';
import { allDirectoryRows, avatar, bindSwipeBack, byId, editInput, fileInput, iconButton, labelField,
  messageMedia, persistWithImages, showImage, textButton } from './wechat-dom.js';
import { listSocialPosts, publishSocialPost, triggerSocialRole } from './social-service.js';
import { renderWeiboFeed, renderWeiboPost } from './weibo-view.js';
import { RednoteAdapter } from './rednote-adapter.js';

export function mountPhoneSocial(root, { platform, adapters, spaceId, signal: life, onExit }) {
  const { storage } = adapters;
  const weibo = platform === 'weibo';
  const name = weibo ? '微博' : '小红书';
  const routes = [{ name: 'feed', tab: 'discover' }];
  const bar = el('header', { class: weibo ? 'weibo-nav-bar' : 'rn-app-bar' });
  const status = el('p', { class: 'phone-social-feedback', role: 'status', hidden: true });
  const content = el('main', { class: 'phone-social-content' });
  const feed = { items: [], cursor: null, ready: false };
  let view;
  let busy = false;
  let identity;
  root.append(bar, status, content);

  const current = () => routes.at(-1);
  const push = route => {
    current().scrollTop = root.scrollTop;
    routes.push(route);
    return paint(0);
  };
  const back = async () => {
    if (routes.length === 1) return onExit();
    const previous = routes.pop();
    const route = current();
    if (previous.name === 'post') {
      const fresh = await storage.read('post', spaceId, previous.id).catch(() => null);
      if (fresh) updateFeedPost(fresh);
    }
    if (current() === route) return paint(route.scrollTop ?? 0);
  };
  function feedback(message, error = false) {
    if (life.aborted) return;
    status.textContent = message;
    status.hidden = !message;
    status.dataset.error = String(error);
  }
  async function run(operation) {
    if (busy || life.aborted) return;
    busy = true;
    root.setAttribute('aria-busy', 'true');
    feedback('');
    try { await operation(); }
    catch (error) { if (error.name !== 'AbortError') feedback(error.message, true); }
    finally { busy = false; root.removeAttribute('aria-busy'); }
  }

  async function loadPage(signal) {
    const { items, nextCursor } = await listSocialPosts(storage, {
      spaceId, platform, cursor: feed.ready ? feed.cursor : null,
    }, signal);
    feed.items = [...new Map([...feed.items, ...items].map(post => [post.id, post])).values()];
    feed.cursor = nextCursor;
    feed.ready = true;
  }
  function resetFeed() {
    Object.assign(feed, { items: [], cursor: null, ready: false });
  }
  function updateFeedPost(post) {
    feed.items = feed.items.map(item => item.id === post.id ? post : item);
  }
  async function saved(post) {
    if (post) updateFeedPost(post);
    return paint();
  }
  const openPost = (id, comment = false) => push({ name: 'post', id, comment });
  const openTopic = topic => push({ name: 'topic', topic });
  const openCompose = () => push({ name: 'publish' });
  const openRole = id => push({ name: 'role', id: typeof id === 'string' ? id : undefined });

  function header(route, ui) {
    const atHome = routes.length === 1;
    bar.hidden = !weibo && route.name === 'post';
    const title = route.name === 'topic' ? '#' + route.topic + '#'
      : route.name === 'publish' ? (weibo ? '发微博' : '发布笔记')
      : route.name === 'repost' ? '转发微博'
      : route.name === 'role' ? '角色互动' : name;
    bar.replaceChildren(
      el('div', { class: weibo ? 'weibo-nav-left' : 'rn-app-left' },
        iconButton('back', atHome ? '退出' + name : name + '返回', back, 'phone-social-icon')),
      el('h1', { class: weibo ? 'weibo-nav-title' : 'rn-app-title' }, title),
      el('div', { class: weibo ? 'weibo-nav-right' : 'rn-app-right' },
        atHome && iconButton('contacts', '角色发帖', openRole, 'phone-social-icon'),
        atHome && iconButton('add', weibo ? '发微博' : '发布笔记', openCompose, 'phone-social-icon')));
    bar.dataset.identity = ui.name(ui.identity);
  }

  async function paint(scrollTop = root.scrollTop) {
    if (life.aborted) return;
    view?.abort();
    view = new AbortController();
    const signal = AbortSignal.any([view.signal, life]);
    const route = current();
    feedback('');
    try {
      const [space, contacts] = await Promise.all([
        storage.readSpace(spaceId), allDirectoryRows(storage, 'contact', spaceId, signal),
      ]);
      if (!space) throw new Error('手机空间已不可用');
      signal.throwIfAborted();
      if ((route.name === 'feed' || route.name === 'topic') && !feed.ready) await loadPage(signal);
      const names = byId(contacts);
      const ui = {
        identity: space.phoneIdentityId, signal, back, openPost, openTopic,
        galleryIndex: route.galleryIndex ?? 0, setGalleryIndex: index => { route.galleryIndex = index; },
        name: id => names.get(id)?.displayName || '未知联系人',
        avatar: (id, className) => avatar(names.get(id), className, { media: adapters.media, signal }),
        image: (post, item, index) => messageMedia(item, { media: adapters.media, images: adapters.api.images, signal,
          ref: { kind: 'post', spaceId, id: post.id, platform, createdAt: post.createdAt, index } }),
        thumbnail: item => {
          const thumb = el('span', { class: 'rn-card-photo' }, item.description || '图片');
          showImage(thumb, item.assetId, { media: adapters.media, signal, description: item.description || '图片' });
          return thumb;
        },
        source: id => feed.items.find(item => item.id === id),
        publish: openCompose, role: openRole,
        tab: tab => { routes[0] = { name: 'feed', tab }; return paint(0); },
        repost: id => push({ name: 'repost', id }),
        like: (post, like) => run(async () => saved(await storage.interactWithPost(post, {
          author: space.phoneIdentityId, expectedIdentity: space.phoneIdentityId, like,
        }))),
        collect: (post, collect) => run(async () => saved(await storage.interactWithPost(post, {
          author: space.phoneIdentityId, expectedIdentity: space.phoneIdentityId, collect,
        }))),
        more: feed.cursor && textButton('查看更多', () => run(async () => { await loadPage(life); await paint(); }), 'phone-social-more'),
      };
      const viewFor = weibo ? renderWeiboFeed : RednoteAdapter.renderFeed;
      const post = route.id ? await storage.read('post', spaceId, route.id) : null;
      if (route.id && post?.platform !== platform) throw new Error('帖子已不可用');
      let page;
      if (route.name === 'feed') {
        page = viewFor(feed.items, ui, route);
        if (!weibo) page.prepend(el('div', { class: 'rn-current-owner' }, ui.avatar(ui.identity, 'soc-avatar'), ui.name(ui.identity)));
      } else if (route.name === 'topic') {
        const list = feed.items.filter(post => (weibo ? post.topics : post.tags).includes(route.topic));
        page = weibo ? el('div', { class: 'weibo-topic-page' },
          el('div', { class: 'weibo-topic-header' }, el('strong', { class: 'weibo-topic-tag' }, '#' + route.topic + '#')),
          ...list.map(post => renderWeiboPost(post, ui)), !list.length && el('p', { class: 'weibo-empty' }, '当前页没有匹配微博。'), ui.more)
          : RednoteAdapter.renderTopic(list, ui);
      } else if (route.name === 'post') {
        Object.assign(ui, comments(ui.name, input => run(async () => saved(await storage.interactWithPost(post, {
          author: space.phoneIdentityId, expectedIdentity: space.phoneIdentityId, comment: input,
        })))));
        const source = post.repostOf ? await storage.read('post', spaceId, post.repostOf) : null;
        page = weibo ? renderWeiboPost(post, ui, { detail: true, source }) : RednoteAdapter.renderNote(post, ui);
        if (route.comment) {
          route.comment = false;
          requestAnimationFrame(() => { if (!signal.aborted) ui.focusComment(); });
        }
      } else if (route.name === 'role') {
        page = roleForm({ contacts, space, post, run, act: async fields => {
          const changed = await triggerSocialRole({ adapters, space, platform, post, signal: life, ...fields });
          resetFeed();
          if (current() === route) await back();
          feedback(changed ? '角色已互动' : '角色没有互动');
        } });
      } else {
        page = composer({ weibo, post, ui, run, submit: async ({ title, body, tags, files }) => {
          if (post) {
            await storage.repostWeibo(post, { author: space.phoneIdentityId, id: crypto.randomUUID(), text: body, createdAt: Date.now() });
          } else {
            await persistWithImages(files, { media: adapters.media, signal: life }, media =>
              publishSocialPost(storage, { space, platform, title, text: body, topics: tags, media }));
          }
          resetFeed();
          if (current() === route) await back();
          feedback(post ? '已转发' : '已发布');
        } });
      }
      if (signal.aborted) return;
      identity = space.phoneIdentityId;
      header(route, ui);
      content.dataset.socialPage = route.name;
      content.replaceChildren(page);
      root.scrollTop = scrollTop;
    } catch (error) {
      if (signal.aborted) return;
      bar.hidden = false;
      bar.replaceChildren(iconButton('back', name + '返回', back, 'phone-social-icon'), el('strong', {}, name));
      feedback(error.message, true);
      content.replaceChildren();
    }
  }

  const unsubscribe = storage.subscribe(spaceId, () => {
    const next = storage.getSpace(spaceId)?.phoneIdentityId;
    if (identity && next && next !== identity) {
      routes.splice(0, routes.length, { name: 'feed', tab: 'discover' });
      void paint(0);
    }
  });
  life.addEventListener('abort', unsubscribe, { once: true });
  bindSwipeBack(root, { canGoBack: () => routes.length > 1, back, signal: life });
  void paint();
}

function comments(displayName, submit) {
  const field = editInput('', { required: true, maxlength: 1500, placeholder: '写评论', 'aria-label': '评论内容' });
  const form = el('form', { class: 'phone-social-comment-form', hidden: true }, field,
    el('button', { type: 'submit', class: 'phone-social-primary' }, '发送评论'));
  let replyToId = null;
  form.addEventListener('submit', event => {
    event.preventDefault();
    const text = field.value.trim();
    if (text) void submit({ id: crypto.randomUUID(), text, replyToId, createdAt: Date.now() });
  });
  return { commentForm: form, focusComment(parent) {
    replyToId = parent?.id ?? null;
    field.placeholder = parent ? '回复 ' + displayName(parent.author) : '写评论';
    form.hidden = false;
    field.focus();
  } };
}

function roleForm({ contacts, space, post, run, act }) {
  const roles = contacts.filter(contact => contact.id !== space.phoneIdentityId);
  if (!roles.length) return el('p', { class: 'phone-social-feedback' }, '请先在手机联系人中添加角色。');
  const people = el('select', { 'aria-label': '互动角色' },
    ...roles.map(item => el('option', { value: item.id }, item.displayName)));
  const choices = post ? [['comment', '评论'], ['like', '点赞']] : [['post', '发帖']];
  const actions = el('select', { 'aria-label': '互动方式' },
    ...choices.map(([id, name]) => el('option', { value: id }, name)));
  return el('section', { class: 'phone-social-form' },
    labelField('角色', people), labelField('互动方式', actions),
    textButton('触发角色互动', () => run(() => act({ action: actions.value, contactId: people.value })), 'phone-social-primary'));
}

function composer({ weibo, post, ui, run, submit }) {
  const body = el('textarea', { rows: 6, maxlength: 4000, 'aria-label': '正文', placeholder: post ? '转发时说点什么…' : '分享这一刻…' });
  const title = editInput('', { maxlength: 120, required: true, 'aria-label': '笔记标题' });
  const tags = editInput('', { maxlength: 300, 'aria-label': weibo ? '话题' : '标签', placeholder: '用逗号分隔' });
  const files = fileInput('选择配图', { multiple: true });
  const form = el('form', { class: 'phone-social-form' },
    post && el('div', { class: 'weibo-card-preview' }, '@' + ui.name(post.author) + '：' + (post.text || '图片微博').slice(0, 100)),
    !weibo && labelField('笔记标题', title), labelField('正文', body),
    !post && labelField(weibo ? '话题' : '标签', tags), !post && labelField('配图（最多 9 张）', files),
    el('button', { type: 'submit', class: 'phone-social-primary' }, post ? '确认转发' : '发布'));
  form.addEventListener('submit', event => {
    event.preventDefault();
    void run(async () => {
      const selected = post ? [] : [...files.files];
      if (selected.length > 9) throw new Error('每条内容最多添加九张图');
      await submit({ title: title.value, body: body.value, tags: tags.value, files: selected });
    });
  });
  return form;
}
