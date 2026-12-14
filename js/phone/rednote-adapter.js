import { el } from '../util.js';
import { phoneIcon } from './icons.js';
import { formatTime, textButton } from './wechat-dom.js';
import { phoneImageField } from './model.js';

const galleryOf = post => post?.[phoneImageField(post)] || [];
export function rednoteCover(post) {
  const images = galleryOf(post);
  return images.find(item => item.assetId) ?? images[0];
}

function gallery(post, ui) {
  const media = galleryOf(post);
  if (!media.length) return null;
  const track = el('div', { class: 'rn-track', tabindex: 0, 'aria-label': '笔记图片画廊', 'data-no-swipe': '' },
    ...media.slice(0, 9).map((item, index) =>
      el('div', { class: 'rn-slide' }, el('figure', { class: 'sl-media' }, ui.image(post, item, index)))));
  const count = track.children.length;
  if (count === 1) return el('section', { class: 'rn-gallery' }, track);
  const current = el('b', {}, 1);
  const dots = [];
  let index = 0;
  function select(next) {
    index = Math.max(0, Math.min(count - 1, next));
    track.scrollTo({ left: track.clientWidth * index });
    sync();
  }
  function sync() {
    current.textContent = String(index + 1);
    ui.setGalleryIndex(index);
    dots.forEach((dot, i) => dot.setAttribute('aria-current', String(index === i)));
  }
  for (let i = 0; i < count; i++) dots.push(el('button', { type: 'button', 'aria-label': '第 ' + (i + 1) + ' 张图',
    onclick: () => select(i) }));
  track.addEventListener('scroll', () => {
    if (!track.clientWidth) return;
    index = Math.max(0, Math.min(count - 1, Math.round(track.scrollLeft / track.clientWidth)));
    sync();
  }, { passive: true, signal: ui.signal });
  track.addEventListener('keydown', event => {
    if (event.target !== track || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
    event.preventDefault();
    select(index + (event.key === 'ArrowRight' ? 1 : -1));
  }, { signal: ui.signal });
  index = Math.min(count - 1, ui.galleryIndex);
  sync();
  if (index > 0) requestAnimationFrame(() => { if (!ui.signal.aborted) select(index); });
  return el('section', { class: 'rn-gallery' }, track, el('span', { class: 'rn-counter' }, current, '/' + count),
    el('div', { class: 'rn-dots' }, dots));
}

function commentSection(post, ui) {
  const byId = new Map(post.comments.map(comment => [comment.id, comment]));
  const roots = [];
  const replies = new Map();
  for (const row of post.comments) {
    let root = row;
    const visited = new Set([row.id]);
    while (byId.has(root.replyToId) && !visited.has(root.replyToId)) {
      root = byId.get(root.replyToId);
      visited.add(root.id);
    }
    if (root === row || root.replyToId && visited.has(root.replyToId)) roots.push(row);
    else {
      if (!replies.has(root.id)) replies.set(root.id, []);
      replies.get(root.id).push(row);
    }
  }
  function render(row, nested = false) {
    const parent = byId.get(row.replyToId);
    return el('section', { class: nested ? 'rn-reply' : 'rn-comment' },
      ui.authorAvatar(row, 'soc-avatar'),
      el('div', { class: 'rn-comment-main' },
        el('div', { class: 'rn-comment-name' }, ui.authorName(row),
          (row.author !== null ? row.author === post.author : row.actor?.nickname !== '匿名用户' && row.actor?.nickname === post.actor?.nickname) && el('span', { class: 'rn-author' }, '作者')),
        el('div', { class: 'rn-comment-body' },
          nested && parent && el('span', { class: 'rn-reply-to' }, '回复 ' + ui.authorName(parent) + '：'), row.text),
        el('div', { class: 'rn-comment-meta' }, el('time', {}, formatTime(row.createdAt, { date: true })),
          textButton('回复', () => ui.focusComment(row), 'rn-reply-to')),
        !nested && el('div', { class: 'rn-reply-list' }, ...(replies.get(row.id) || []).map(row => render(row, true)))));
  }
  return el('section', { class: 'rn-comments social-comment-scroll' },
    el('div', { class: 'rn-comments-title' }, '共 ' + Math.max(post.commentCount ?? 0, post.comments.length) + ' 条评论'),
    textButton('说点什么…', () => ui.focusComment(), 'rn-entry'), ui.commentForm, ...roots.map(row => render(row)));
}

function tool(name, label, value, toggle, pressed) {
  return el('button', { type: 'button', class: 'rn-tool', 'aria-label': label,
    'aria-pressed': pressed === undefined ? null : String(pressed), onclick: toggle }, phoneIcon(name), el('span', {}, value));
}

export const RednoteAdapter = {
  renderTopic(posts, ui) {
    return feedCards(posts, ui);
  },
  renderFeed(posts, ui, route) {
    const visible = route.tab === 'mine' ? posts.filter(post => post.author === ui.identity)
      : route.tab === 'saved' ? posts.filter(post => post.collectedBy?.includes(ui.identity)) : posts;
    const tabs = [['discover', '发现'], ['mine', '我的'], ['saved', '收藏']];
    return el('div', { class: 'rn-feed' },
      el('nav', { class: 'rn-feed-tabs', 'aria-label': '小红书频道' }, ...tabs.map(([tab, name]) =>
        textButton(name, () => ui.tab(tab), tab === route.tab ? 'active' : ''))),
      feedCards(visible, ui));
  },
  renderNote(post, ui) {
    const liked = post.likes.includes(ui.identity);
    const collected = post.collectedBy?.includes(ui.identity) || false;
    return el('article', { class: 'social-rednote', 'data-platform': 'rednote', 'data-post-id': post.id },
      el('div', { class: 'rn-header' },
        ui.authorAvatar(post, 'soc-avatar'), el('b', { class: 'rn-owner' }, ui.authorName(post), post.actor?.title && el('small', {}, post.actor.title)),
        textButton('角色互动', () => ui.role(post.id), 'rn-follow')),
      gallery(post, ui),
      el('section', { class: 'rn-note' }, el('h2', { class: 'rn-title' }, post.title),
        el('p', { class: 'rn-text' }, post.text),
        post.tags.length > 0 && el('div', { class: 'rn-tags' }, ...post.tags.map(tag =>
          textButton('#' + tag, () => ui.openTopic(tag), 'rn-tag'))),
        el('time', { class: 'rn-meta' }, formatTime(post.publishedAt ?? post.createdAt, { date: true }))),
      commentSection(post, ui),
      el('footer', { class: 'rn-toolbar' },
        tool('comment', '写评论', '说点什么…', () => ui.focusComment()),
        tool('heart', liked ? '取消点赞' : '点赞', (post.likeCount ?? 0) + post.likes.length, () => ui.like(post, !liked), liked),
        tool('collect', collected ? '取消收藏' : '收藏笔记', post.collectCount, () => ui.collect(post, !collected), collected),
        tool('comment', '查看评论', Math.max(post.commentCount ?? 0, post.comments.length), () => ui.focusComment())));
  },
};

function feedCards(posts, ui) {
  return el('div', { class: 'rn-feed-results' }, el('div', { class: 'rn-feed-grid' }, ...posts.map(post => {
    const image = rednoteCover(post);
    return el('button', { type: 'button', class: 'rn-feed-card', onclick: () => ui.openPost(post.id), 'aria-label': '查看笔记 ' + post.title, 'data-post-id': post.id, 'data-new-content': ui.highlight === post.id ? '' : null },
      image && ui.thumbnail(post, image), el('strong', {}, post.title),
      el('span', { class: 'rn-card-meta' }, ui.authorAvatar(post, 'soc-avatar'), ui.authorName(post),
        el('span', { class: 'rn-card-count' }, phoneIcon('heart'), (post.likeCount ?? 0) + post.likes.length)));
  })), !posts.length && el('p', { class: 'rn-unavailable' }, '还没有笔记。'), ui.more);
}
