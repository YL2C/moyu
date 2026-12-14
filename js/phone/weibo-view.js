import { el } from '../util.js';
import { phoneIcon } from './icons.js';
import { formatTime, textButton } from './wechat-dom.js';
import { normalizeSocialTopic, socialTopics, weiboTrends } from './social-service.js';

function stat(icon, title, count, callback, active = false) {
  return el('button', { type: 'button', class: 'weibo-stat-item' + (active ? ' liked' : ''),
    'aria-label': title, ...(icon === 'heart' && { 'aria-pressed': String(active) }), onclick: callback },
  phoneIcon(icon), el('span', {}, count || title));
}

export function renderWeiboPost(post, ui, { detail = false, source = ui.source(post.repostOf) } = {}) {
  const active = post.likes.includes(ui.identity);
  const topics = socialTopics(post.topics);
  return el('article', { class: 'weibo-post', 'data-post-id': post.id, 'data-new-content': ui.highlight === post.id ? '' : null },
    el('div', { class: 'weibo-post-header' },
      el('div', { class: 'weibo-post-avatar' }, ui.authorAvatar(post, 'weibo-post-avatar-circle')),
      el('div', { class: 'weibo-post-meta' },
        el('div', { class: 'weibo-post-blogger' }, ui.authorName(post),
          post.actor?.title && el('span', { class: 'weibo-post-type' }, post.actor.title),
          post.verified && el('span', { class: 'weibo-post-type', title: '虚构角色认证', 'aria-label': '认证' }, phoneIcon('verify'))),
        el('time', { class: 'weibo-post-time-device' }, formatTime(post.publishedAt ?? post.createdAt, { date: true }))),
      !detail && textButton('打开微博', () => ui.openPost(post.id), 'weibo-open-post')),
    el('div', { class: 'weibo-post-content' }, post.text),
    topics.length > 0 && el('div', { class: 'weibo-post-topics' }, ...topics.map(topic =>
      textButton('#' + topic + '#', () => ui.openTopic(topic), 'weibo-topic-link'))),
    post.repostOf && el('div', { class: 'weibo-card-preview' },
      source ? textButton('@' + ui.authorName(source) + '：' + (source.text || '图片微博').slice(0, 100),
        () => ui.openPost(source.id), 'weibo-topic-link') : '已转发的微博'),
    post.media.length > 0 && el('div', { class: 'weibo-post-images weibo-img-grid-' + Math.min(post.media.length, 9) },
      ...post.media.slice(0, 9).map((item, index) => ui.image(post, item, index))),
    el('div', { class: 'weibo-post-stats' },
      stat('repost', '转发', post.reposts, () => ui.repost(post.id)),
      stat('comment', '评论', Math.max(post.commentCount ?? 0, post.comments.length), () => detail ? ui.focusComment() : ui.openPost(post.id, true)),
      stat('heart', active ? '取消点赞' : '点赞', (post.likeCount ?? 0) + post.likes.length, () => ui.like(post, !active), active)),
    detail && el('section', { class: 'weibo-comment-thread' },
      el('h2', {}, '评论'),
      ...post.comments.map(comment => {
        const parent = post.comments.find(row => row.id === comment.replyToId);
        return el('div', { class: 'weibo-thread-row' },
          ui.authorAvatar(comment, 'weibo-post-avatar-circle'),
          el('div', {},
            el('b', {}, ui.authorName(comment)),
            parent && el('span', { class: 'weibo-post-time-device' }, ' 回复 ' + ui.authorName(parent)),
            el('p', {}, comment.text), textButton('回复', () => ui.focusComment(comment), 'weibo-topic-link')));
      }),
      ui.commentForm, textButton('角色互动', () => ui.role(post.id), 'weibo-action-btn')));
}

export function renderWeiboFeed(posts, ui, route) {
  const tabs = [['hot', '热搜'], ['discover', '推荐'], ['mine', '我的']];
  const selected = tabs.findIndex(([id]) => id === route.tab);
  const profile = el('div', { class: 'weibo-profile-wrapper' },
    ui.avatar(ui.identity, 'weibo-avatar-wrapper'),
    el('div', { class: 'weibo-profile-section' }, el('div', { class: 'weibo-profile-info' },
      el('div', { class: 'weibo-profile-name-row' }, el('strong', { class: 'weibo-nickname' }, ui.name(ui.identity))))));
  const bar = el('nav', { class: 'weibo-tabs', 'aria-label': '微博频道' }, ...tabs.map(([tab, name]) =>
    el('button', { type: 'button', class: 'weibo-tab' + (tab === route.tab ? ' active' : ''),
      'aria-current': tab === route.tab ? 'page' : null, onclick: () => ui.tab(tab) }, name)),
  el('span', { class: 'weibo-tab-indicator', style: { width: '33.333%', transform: 'translateX(' + selected * 100 + '%)' } }));
  if (route.tab === 'hot') {
    const hot = ui.hot?.entries ?? weiboTrends(posts).map(({ topic, score }, i) => ({ title: topic, topic, rank: i + 1, score }));
    const rows = hot.map(({ title, topic, rank, score, badge }) => {
      const label = normalizeSocialTopic(title);
      const target = normalizeSocialTopic(topic) || label;
      return el('button', { type: 'button', class: 'weibo-hot-item', 'aria-label': label,
        onclick: () => ui.openTopic(target) }, el('span', { class: 'weibo-hot-rank' + (rank <= 3 ? ' top3' : '') }, rank),
      el('span', { class: 'weibo-hot-info' }, el('span', { class: 'weibo-hot-title' }, '#' + label + '#'),
      el('span', { class: 'weibo-hot-heat' }, '热度 ' + score)),
      badge && el('span', { class: 'weibo-hot-tag ' + ({ '爆': 'tag-explosive', '热': 'tag-hot', '新': 'tag-new' }[badge]) }, badge), phoneIcon('chevron'));
    });
    return el('div', { class: 'weibo-feed' }, el('div', { class: 'weibo-banner-spacer' }), profile, bar,
      el('div', { class: 'weibo-hot-list' }, ...rows, !rows.length && el('p', { class: 'weibo-empty' }, '还没有热搜话题。')), ui.more);
  }
  const rows = route.tab === 'mine' ? posts.filter(post => post.author === ui.identity) : posts;
  return el('div', { class: 'weibo-feed' }, el('div', { class: 'weibo-banner-spacer' }), profile, bar,
    el('div', { class: 'weibo-tab-content' },
      route.tab === 'mine' && el('button', { type: 'button', class: 'weibo-mypost-compose', onclick: ui.publish },
        phoneIcon('add'), el('span', { class: 'weibo-mypost-compose-input' }, '分享新鲜事…')),
      ...rows.map(post => renderWeiboPost(post, ui)), !rows.length && el('p', { class: 'weibo-empty' }, '还没有微博。'), ui.more));
}
