import { formatError, generatedJSON } from './generated-json.js';
import { communityRefreshMax, phoneImageField } from './model.js';

const clip = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : '';
const requiredPlatform = platform => {
  if (!['weibo', 'rednote'].includes(platform)) throw new Error('Phone 社交应用无效');
};

export async function listSocialPosts(storage, { spaceId, platform, cursor, limit = 20 }, signal) {
  requiredPlatform(platform);
  const page = await storage.list('post', { spaceId, cursor, limit, reverse: true }, signal);
  return { items: page.items.filter(post => post.platform === platform), nextCursor: page.nextCursor };
}

export function normalizeSocialTopic(value) {
  return typeof value === 'string' ? value.replace(/^[\s#＃]+|[\s#＃]+$/gu, '').slice(0, 60).trim() : '';
}

export function socialTopics(value, body = '') {
  const labels = Array.isArray(value) ? value : String(value ?? '').split(/[，,\n]/u);
  const tags = [...body.replaceAll('＃', '#').matchAll(/(#+)([^#\n]{1,60})\1/gu)].map(match => match[2]);
  return [...new Set([...labels, ...tags].map(normalizeSocialTopic).filter(Boolean))].slice(0, 12);
}

export async function readWeiboHotPosts(storage, { spaceId, board, topic }, signal) {
  if (!board?.entries.some(row => normalizeSocialTopic(row.topic) === topic)) return [];
  // Look up the ranked batch through the existing post ID index even when it is older than the first feed page.
  const posts = await Promise.all(Array.from({ length: communityRefreshMax }, (_, index) =>
    storage.read('post', spaceId, board.batchId + '-' + index)));
  signal.throwIfAborted();
  return posts.filter(post => post?.platform === 'weibo' && post.batchId === board.batchId && socialTopics(post.topics).includes(topic));
}

export function weiboTrends(posts) {
  const topics = new Map();
  for (const post of posts) {
    for (const topic of socialTopics(post.topics)) {
      const entry = topics.get(topic) ?? { topic, score: 0, rank: Infinity };
      entry.score += 1 + post.likes.length + post.comments.length + post.reposts;
      if (post.hotRank > 0) entry.rank = Math.min(entry.rank, post.hotRank);
      topics.set(topic, entry);
    }
  }
  return [...topics.values()].sort((a, b) => a.rank - b.rank || b.score - a.score || a.topic.localeCompare(b.topic, 'zh-CN'));
}

export async function publishSocialPost(storage, { space, platform, author = space.phoneIdentityId,
  title, text, topics, media = [], verified = false, hotRank, expectedIdentity = space.phoneIdentityId }, now = Date.now()) {
  requiredPlatform(platform);
  const body = clip(text, 4000);
  const name = clip(title, 120);
  if (!body && !name && !media.length) throw new Error('请输入内容或添加图片');
  if (platform === 'rednote' && !name) throw new Error('请输入笔记标题');
  const tags = socialTopics(topics, body);
  return storage.put('post', {
    schemaVersion: 1, id: crypto.randomUUID(), platform, spaceId: space.id, author, text: body, createdAt: now,
    ...(platform === 'weibo' ? { media, topics: tags, verified, hotRank } : { title: name, tags, gallery: media }),
  }, { expectedIdentity });
}

function imageDescriptions(result) {
  const list = Array.isArray(result.images) ? result.images : [result.description];
  return list.slice(0, 9).map(item => clip(item, 350)).filter(Boolean)
    .map(description => ({ type: 'image', description, generationStatus: 'idle' }));
}

export async function triggerSocialRole({ adapters, space, platform, contactId, action, post, signal }) {
  requiredPlatform(platform);
  if (!['post', 'like', 'comment'].includes(action) || (action !== 'post' && post?.platform !== platform))
    throw new Error('请选择有效的互动');
  const { context, storage, api } = adapters;
  const contact = await storage.read('contact', space.id, contactId);
  if (!contact || contact.id === space.phoneIdentityId) throw new Error('请选择参与互动的联系人');
  if (action === 'like' && post.likes.includes(contact.id)) return false;
  const host = await context.readHost(space.hostStoryId);
  const role = await context.resolveContact({ host, contact });
  const identity = await storage.read('contact', space.id, space.phoneIdentityId);
  const payload = {
    platform, action, role: { ...role, frozenText: role.frozenText?.slice(0, 1800) },
    identity: identity?.displayName, recent: host?.recent, checkpoint: host?.checkpoint?.early?.slice(0, 1800),
    post: post && { title: post.title, text: post.text, images: post[phoneImageField(post)]?.map(image => image.description),
      comments: post.comments.slice(-8).map(({ text }) => text) },
  };
  const requestId = space.id + '.' + platform + '.' + crypto.randomUUID();
  const { text } = await api.generateText(requestId, {
    spaceId: space.id, requestId, maxTokens: 1100,
    system: '按指定角色口吻参与虚构社交互动。relationMode 为 stranger 时，把用户当作初遇的路人。只输出 JSON 对象或 null。' +
      '发布内容用 title、text、topics（字符串数组）、images（至多九个文字图片描述）。微博可附 verified 和 hotRank。' +
      '点赞用 like:true，评论用 text。贴合指定 action。',
    messages: [{ role: 'user', content: JSON.stringify(payload) }],
  }, { signal });
  signal?.throwIfAborted();
  const result = generatedJSON(text);
  if (result === null) return false;
  if (!result || typeof result !== 'object' || Array.isArray(result)) throw formatError('角色互动需要 JSON 对象');
  const body = clip(result.text, 4000);
  const media = imageDescriptions(result);
  if (action === 'post' && (body || media.length || clip(result.title, 120))) {
    const title = clip(result.title, 120) || clip(body.split('\n')[0], 42) || '图片笔记';
    return publishSocialPost(storage, { space, platform, author: contactId, text: body, title: platform === 'rednote' ? title : null,
      topics: result.topics, media, verified: result.verified === true,
      hotRank: Number.isSafeInteger(result.hotRank) && result.hotRank > 0 && result.hotRank <= 50 ? result.hotRank : null });
  } else if (action === 'like' && result.like === true) {
    await storage.interactWithPost(post, { author: contactId, like: true, expectedIdentity: space.phoneIdentityId });
  } else if (action === 'comment' && body) {
    await storage.interactWithPost(post, { author: contactId, expectedIdentity: space.phoneIdentityId,
      comment: { id: crypto.randomUUID(), text: body, createdAt: Date.now() } });
  } else if (action === 'like' && result.like === false) return false;
  else throw formatError('缺少角色互动内容');
  return true;
}
