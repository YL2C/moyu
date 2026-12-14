import { aiLabel, bindPullRefresh } from './phone-actions.js';
import { isHiddenHostContact } from './model.js';
import { el } from '../util.js';
import { phoneIcon } from './icons.js';
import { avatar, editInput, fileInput, formatTime, iconButton, labelField, messageMedia, persistWithImages, textButton } from './wechat-dom.js';
import { triggerMomentsReaction } from './wechat-service.js';

const visibleTo = (post, identityId) => post.author === identityId || post.visibility === 'all' ||
  post.visibility === 'selected' && post.visibleContactIds.includes(identityId);

export function renderDiscover({ history }) {
  return el('div', { class: 'wechat-discover contacts-functions' },
    el('button', { type: 'button', class: 'function-item', onclick: () => history.push({ name: 'moments' }) },
      el('span', { class: 'function-icon' }, phoneIcon('discover')),
      el('span', { class: 'function-name' }, '朋友圈'), phoneIcon('chevron')));
}

function postView(post, env) {
  const { names, adapters, space, history, signal, run } = env;
  const identityId = space.phoneIdentityId;
  const name = id => names.get(id)?.displayName || '未知联系人';
  const authorName = row => row.actor?.nickname || name(row.author);
  const replying = el('form', { class: 'wechat-moment-reply', hidden: true });
  const input = editInput('', { maxlength: 1500, required: true, placeholder: '评论', 'aria-label': '评论内容' });
  let replyToId = null;
  const activate = comment => {
    replyToId = comment?.id ?? null;
    input.placeholder = comment ? '回复 ' + authorName(comment) : '评论';
    replying.hidden = false;
    input.focus();
  };
  replying.append(input, el('button', { type: 'submit', class: 'wechat-primary' }, '发送评论'));
  replying.addEventListener('submit', event => {
    event.preventDefault();
    void run(async () => {
      if (!input.value.trim()) throw new Error('请输入评论');
      const updated = await adapters.storage.interactWithPost(post, { author: identityId, expectedIdentity: identityId,
        comment: { id: crypto.randomUUID(), text: input.value.trim(), replyToId, createdAt: Date.now() } });
      env.updateMoment(updated);
      await history.refresh();
    });
  });
  const liked = post.likes.includes(identityId);
  const menu = el('div', { class: 'action-popup', hidden: true },
    textButton(liked ? '取消点赞' : '点赞', () => void run(async () => {
      const updated = await adapters.storage.interactWithPost(post, { author: identityId, expectedIdentity: identityId, like: !liked });
      env.updateMoment(updated);
      await history.refresh();
    }), 'action-popup-btn'),
    textButton('评论', () => { menu.hidden = true; activate(); }, 'action-popup-btn'),
    textButton('角色互动', () => history.push({ name: 'moment-role', id: post.id }), 'action-popup-btn'),
    space.hostStoryId && textButton('同步', () => history.push({ name: 'sync', kind: 'moments', rows: [post] }), 'action-popup-btn'));
  const commentIndex = new Map(post.comments.map(comment => [comment.id, comment]));
  const likes = post.likes.map(name);
  if (post.likeCount) likes.push(post.likeCount + ' 次点赞');
  const interactions = likes.length || post.comments.length ? el('div', { class: 'moment-interactions' },
    likes.length > 0 && el('div', { class: 'interaction-likes' }, phoneIcon('heart'), el('span', { class: 'like-names' }, likes.join('、'))),
    post.comments.length > 0 && el('div', { class: 'interaction-comments' }, ...post.comments.map(comment => {
      const parent = commentIndex.get(comment.replyToId);
      return el('div', { class: 'comment-row' },
        el('strong', { class: 'comment-author' }, authorName(comment)),
        parent && el('span', { class: 'comment-reply' }, ' 回复 ', el('strong', {}, authorName(parent))),
        '：' + comment.text, textButton('回复', () => activate(comment), 'wechat-inline'));
    }))) : null;
  return el('article', { class: 'moment-item', 'data-post-id': post.id, 'data-new-content': env.highlight === post.id ? '' : null },
    el('div', { class: 'moment-avatar-col' }, avatar(post.actor ? { displayName: post.actor.nickname } : names.get(post.author),
      'moment-avatar', { media: adapters.media, signal })),
    el('div', { class: 'moment-content-col' },
      el('strong', { class: 'moment-author' }, authorName(post)),
      post.text && el('div', { class: 'moment-text' }, post.text),
      post.media.length > 0 && el('div', { class: 'moment-images ' + (post.media.length === 1 ? 'single' : 'grid') },
        ...post.media.slice(0, 9).map((item, index) => messageMedia(item, {
          media: adapters.media, signal, images: adapters.api.images,
          ref: { kind: 'post', spaceId: post.spaceId, id: post.id, platform: post.platform, createdAt: post.createdAt, index },
        }))),
      post.location && el('div', { class: 'moments-location' }, post.location),
      el('div', { class: 'moment-footer' }, el('time', { class: 'moment-time' }, formatTime(post.publishedAt ?? post.createdAt, { date: true })),
        post.visibility !== 'all' && el('span', { class: 'moment-time' }, post.visibility === 'private' ? '仅自己可见' : '部分可见'),
        el('div', { class: 'wechat-moment-actions' }, menu,
          iconButton('more', '动态操作', () => { menu.hidden = !menu.hidden; }, 'moment-action-btn'))),
      interactions, replying));
}

export async function renderMoments(env, route) {
  const { adapters, space, names, signal, history, run } = env;
  const query = { spaceId: space.id, reverse: true, limit: 20 };
  const page = await adapters.storage.list('post', query, signal);
  const all = [...new Map([...(route.older || []), ...page.items].map(item => [item.id, item])).values()]
    .sort((a, b) => b.createdAt - a.createdAt || (encodeURIComponent(a.id) > encodeURIComponent(b.id) ? -1 : 1));
  const rows = all.filter(post => post.platform === 'moments' && visibleTo(post, space.phoneIdentityId));
  const cursor = route.older ? route.cursor : page.nextCursor;
  const owner = names.get(space.phoneIdentityId);
  const feed = el('div', { class: 'moments-feed' }, ...rows.map(row => postView(row, { ...env, highlight: route.highlight })));
  const screen = el('section', { class: 'moments-page' },
    el('div', { class: 'moments-header' }, el('div', { class: 'moments-cover' }),
      el('div', { class: 'moments-profile' }, el('strong', { class: 'moments-name' }, owner?.displayName || '我'),
        avatar(owner, 'moments-own-avatar', { media: adapters.media, signal }))),
    feed, !rows.length && el('p', { class: 'wechat-empty' }, '还没有动态。'),
    cursor && textButton('查看更多动态', () => void run(async () => {
      const next = await adapters.storage.list('post', { ...query, cursor }, env.life);
      route.older = [...all, ...next.items];
      route.cursor = next.nextCursor;
      route.scrollTop = screen.scrollTop;
      await history.refresh();
    }), 'wechat-older'));
  bindPullRefresh(screen, { enabled: () => !env.isBusy() && env.isCurrent(route), refresh: env.refreshMoments, signal });
  screen.addEventListener('scroll', () => { route.scrollTop = screen.scrollTop; }, { passive: true, signal });
  requestAnimationFrame(() => { if (!signal.aborted) screen.scrollTop = route.scrollTop || 0; });
  return screen;
}

export function renderMomentComposer(env) {
  const { adapters, names, space, history, run } = env;
  const input = el('textarea', { rows: 5, maxlength: 3500, placeholder: '这一刻的想法…', 'aria-label': '朋友圈正文' });
  const files = fileInput('朋友圈图片', { multiple: true });
  const location = editInput('', { maxlength: 100, 'aria-label': '所在位置' });
  const visibility = el('select', { 'aria-label': '谁可以看' }, el('option', { value: 'all' }, '公开'),
    el('option', { value: 'private' }, '仅自己可见'), el('option', { value: 'selected' }, '部分可见'));
  const choices = [...names.values()].filter(row => row.id !== space.phoneIdentityId)
    .map(row => ({ row, field: el('input', { type: 'checkbox' }) }));
  const audience = el('fieldset', { class: 'wechat-moment-visibility-options', hidden: true },
    el('legend', {}, '可见联系人'), ...choices.map(({ row, field }) => el('label', { class: 'wechat-moment-visibility-contact' }, field, el('span', { class: 'wechat-moment-visibility-name' }, row.displayName))));
  visibility.addEventListener('change', () => { audience.hidden = visibility.value !== 'selected'; });
  const form = el('form', { class: 'wechat-form' }, input, labelField('图片（最多 9 张）', files),
    labelField('所在位置', location), labelField('谁可以看', visibility), audience,
    el('button', { type: 'submit', class: 'wechat-primary' }, '发表'));
  form.addEventListener('submit', event => {
    event.preventDefault();
    void run(async () => {
      const selected = [...files.files];
      const text = input.value.trim();
      if (selected.length > 9) throw new Error('每条动态最多发送九张图');
      if (!(text || selected.length)) throw new Error('请输入文字或添加图片');
      const visibleContactIds = choices.filter(item => visibility.value === 'selected' && item.field.checked).map(item => item.row.id);
      if (visibility.value === 'selected' && !visibleContactIds.length) throw new Error('请选择可见联系人');
      await persistWithImages(selected, { media: adapters.media, signal: env.life }, media =>
        adapters.storage.put('post', { schemaVersion: 1, id: crypto.randomUUID(), platform: 'moments',
          spaceId: space.id, author: space.phoneIdentityId, text, createdAt: Date.now(), media,
          location: location.value.trim() || null, visibility: visibility.value, visibleContactIds }, { expectedIdentity: space.phoneIdentityId }));
      history.back();
    });
  });
  return form;
}

export async function renderMomentRole(env, id) {
  const { adapters, space, names, history, status, run } = env;
  const post = id ? await adapters.storage.read('post', space.id, id) : null;
  if (id && !post) throw new Error('动态已不存在');
  const eligible = [...names.values()].filter(row => row.id !== space.phoneIdentityId && !isHiddenHostContact(row, space) && (!post || visibleTo(post, row.id)));
  if (!eligible.length) return el('p', { class: 'wechat-empty' }, '没有可参与互动的联系人。');
  const people = el('select', { 'aria-label': '互动角色' },
    ...eligible.map(row => el('option', { value: row.id }, row.displayName)));
  const actions = post ? [['comment', '评论'], ['like', '点赞']] : [['post', '发布新动态']];
  const action = el('select', { 'aria-label': '互动方式' },
    ...actions.map(([value, label]) => el('option', { value }, label)));
  return el('div', { class: 'wechat-form' }, labelField('互动角色', people), labelField('互动方式', action),
    el('button', { type: 'button', class: 'wechat-primary', 'data-ai-action': 'moments-role',
      onclick: () => run(async signal => {
        const sent = await triggerMomentsReaction({ adapters, space, post, action: action.value, contactId: people.value, signal });
        if (sent?.id && post) env.updateMoment(sent);
        else if (sent?.id) env.highlightMoment(sent.id);
        await history.back();
        status(sent ? '角色已互动' : '角色没有互动');
      }, { action: 'moments-role' }) }, aiLabel('触发角色互动')));
}
