import { phoneImageField } from './model.js';

const clip = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : '';
const requiredPlatform = platform => {
  if (!['weibo', 'rednote'].includes(platform)) throw new Error('Phone 社交应用无效');
};

export async function listSocialPosts(storage, { spaceId, platform, cursor, limit = 20 }, signal) {
  requiredPlatform(platform);
  const page = await storage.list('post', { spaceId, cursor, limit, reverse: true }, signal);
  return { items: page.items.filter(post => post.platform === platform), nextCursor: page.nextCursor };
}

export function socialTopics(value, body = '') {
  const labels = Array.isArray(value) ? value : String(value ?? '').split(/[，,\n]/u);
  const tags = [...body.matchAll(/#([^#\n]{1,40})#/gu)].map(match => match[1]);
  return [...new Set([...labels, ...tags].map(label => clip(label, 46).replace(/^#+|#+$/g, '').trim()).filter(Boolean))].slice(0, 12);
}

export function weiboTrends(posts) {
  const topics = new Map();
  for (const post of posts) {
    for (const topic of post.topics) {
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

function responseObject(value) {
  const clean = String(value ?? '').trim().replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/gi, '');
  try {
    const result = JSON.parse(clean);
    if (result === null || (result && !Array.isArray(result) && typeof result === 'object')) return result;
  } catch {}
  throw new Error('角色回复格式不正确，请重试');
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
  const result = responseObject(text);
  if (!result) return false;
  const body = clip(result.text, 4000);
  const media = imageDescriptions(result);
  if (action === 'post' && (body || media.length || clip(result.title, 120))) {
    const title = clip(result.title, 120) || clip(body.split('\n')[0], 42) || '图片笔记';
    await publishSocialPost(storage, { space, platform, author: contactId, text: body, title: platform === 'rednote' ? title : null,
      topics: result.topics, media, verified: result.verified === true,
      hotRank: Number.isSafeInteger(result.hotRank) && result.hotRank > 0 && result.hotRank <= 50 ? result.hotRank : null });
  } else if (action === 'like' && result.like === true) {
    await storage.interactWithPost(post, { author: contactId, like: true, expectedIdentity: space.phoneIdentityId });
  } else if (action === 'comment' && body) {
    await storage.interactWithPost(post, { author: contactId, expectedIdentity: space.phoneIdentityId,
      comment: { id: crypto.randomUUID(), text: body, createdAt: Date.now() } });
  } else return false;
  return true;
}
