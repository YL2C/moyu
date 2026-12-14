import { formatError, generatedJSON } from './generated-json.js';
import { isHiddenHostContact, phoneImageRatios } from './model.js';
import { socialTopics } from './social-service.js';

const limits = { weibo: [3, 5], rednote: [4, 6], moments: [1, 3] };
const active = new Map();
const string = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : '';
const number = (value, fallback = 0) => {
  const converted = typeof value === 'string' ? Number(value.trim()) : value;
  return Number.isSafeInteger(converted) && converted >= 0 ? Math.min(999999999, converted) : fallback;
};
function range(rows, min, max, label) {
  if (!Array.isArray(rows) || rows.length < min || rows.length > max) throw formatError(label + '数量应为 ' + min + '–' + max);
  return rows;
}

function author(row, roles, platform) {
  if (row?.author != null) {
    if (typeof row.author !== 'string' || !roles.has(row.author) || row.actor != null) throw formatError('作者编号无效');
    return { author: row.author };
  }
  const nickname = string(row?.actor?.nickname, 60);
  if (!nickname || platform === 'moments') throw formatError('缺少可识别的作者');
  return { author: null, actor: { nickname, avatar: string(row.actor.avatar, 100),
    title: string(row.actor.title, 60) || '本地用户', verified: row.actor.verified === true } };
}

function picture(item) {
  const description = string(typeof item === 'string' ? item : item?.description, 350);
  if (!description || /https?:\/\/|data:image\/|base64,|^[A-Za-z0-9+/]{65,}={0,2}$/iu.test(description)) throw formatError('配图必须使用文字描述');
  const ratio = item?.ratio;
  const aspect = phoneImageRatios.includes(ratio) ? ratio : null;
  const [width, height] = aspect ? aspect.split(':').map(Number) : [null, null];
  return { type: 'image', description, generationStatus: 'idle', ratio: aspect ? width / height : null };
}

export function parseCommunityBatch(text, { platform, roleIds, batchId, now = Date.now() }) {
  const roles = new Set(roleIds);
  const result = generatedJSON(text);
  if (!result || typeof result !== 'object' || Array.isArray(result)) throw formatError('缺少社区对象');
  const [min, max] = limits[platform];
  const posts = range(result.posts, min, max, '帖子').map((row, index) => {
    const origin = author(row, roles, platform);
    const body = string(row?.text, 4000);
    const title = string(row?.title, 120);
    if (!body || platform === 'rednote' && !title) throw formatError('帖子正文或笔记标题缺失');
    const topics = socialTopics(row?.topics, body);
    const images = range(row?.images ?? [], platform === 'rednote' ? 1 : 0, 9, '配图').map(picture);
    const canReply = platform !== 'moments' || roles.size > 1;
    const comments = range(row?.comments ?? [], platform === 'weibo' ? 2 : canReply ? 1 : 0, 4, '初始评论')
      .map((comment, ordinal) => {
        const writer = author(comment, roles, platform);
        const text = string(comment?.text, 1200);
        if (!text || platform === 'moments' && writer.author === origin.author) throw formatError('初始评论作者或内容无效');
        return { ...writer, id: batchId + '-comment-' + index + '-' + ordinal, text, createdAt: now + ordinal };
      });
    let likes = [];
    if (platform === 'moments') {
      likes = [...new Set(range(row.likes ?? [], canReply ? 1 : 0, roles.size, '点赞角色'))];
      if (likes.some(id => !roles.has(id) || id === origin.author)) throw formatError('点赞角色编号无效');
    }
    return { schemaVersion: 1, id: batchId + '-' + index, createdAt: now + max - index, ...origin,
      text: body, comments, likes, ...(platform !== 'moments' && { likeCount: number(row.likeCount) }),
      ...(platform === 'rednote' ? { title, tags: topics, gallery: images } : { media: images }),
      ...(platform === 'weibo' && { topics, verified: row.verified === true || origin.actor?.verified === true }) };
  });
  if (platform !== 'moments' && (!posts.some(post => post.actor) || roles.size && !posts.some(post => post.author)))
    throw formatError('广场需要混排路人与故事角色');
  const hot = platform === 'weibo' ? range(result.hot, 5, 8, '热搜').map((row, i) => {
    const title = string(row?.title, 80);
    if (!title) throw formatError('热搜词条缺失');
    const topic = string(row.topic, 60) || title.slice(0, 60);
    const badge = ['热', '爆', '新'].includes(row.badge) ? row.badge : ['爆', '热', '新'][i % 3];
    return { rank: i + 1, title, topic, score: number(row.score, (9 - i) * 1000), badge };
  }) : null;
  if (hot && new Set(hot.map(row => row.title)).size !== hot.length) throw formatError('热搜词条重复');
  return { posts, hot };
}

async function requestBatch({ adapters, space, platform, signal }) {
  const { storage, context, api } = adapters;
  await storage.syncHostContacts(space, signal);
  const [host, page, current] = await Promise.all([
    context.readHost(space.hostStoryId), storage.list('contact', { spaceId: space.id, limit: 200 }, signal),
    storage.readSpace(space.id),
  ]);
  if (!current || current.phoneIdentityId !== space.phoneIdentityId) throw new Error('手机身份已切换');
  const [min, max] = limits[platform];
  const cards = page.items.filter(row => row.id !== space.phoneIdentityId && !isHiddenHostContact(row, current) &&
    (!space.hostStoryId || row.sourceStoryId)).slice(0, 30);
  if (platform === 'moments' && !cards.length) throw new Error('请先添加可参与朋友圈的角色');
  const profiles = await Promise.all(cards.map(async row => {
    const role = await context.resolveContact({ host, contact: row });
    return { id: row.id, ...role, frozenText: role.frozenText?.slice(0, 900) };
  }));
  const batchId = crypto.randomUUID();
  const rules = platform === 'moments'
    ? '只允许使用角色编号 author。每帖的 likes 是其他角色编号数组，comments 是其他角色的短评，多人自然斗嘴。只有一个角色时允许空互动。'
    : '混排故事角色、虚构路人和本地大V/博主。角色行填 author 为候选 ID；路人行用 actor:{nickname,title,avatar,verified}，其中 avatar 是头像描述。评论同样带作者。';
  const layout = platform === 'weibo' ? '并输出 hot 数组（5–8 条），每项是 {title,topic,score,badge}。每帖 2–4 条初始评论，至少部分帖子关联榜单话题。'
    : platform === 'rednote' ? '每条要有 title、topics、至少一张 images 图集占位卡与 1–4 条初始评论。' : '';
  signal.throwIfAborted();
  const output = await api.generateText(batchId, {
    spaceId: space.id, requestId: batchId, maxTokens: 5500,
    system: '一次生成虚构社区的完整批次。只输出 JSON 对象。posts 是 ' + min + '–' + max +
      ' 条帖子，每帖 {author 或 actor,text,title,topics,images,comments,likes,likeCount}。comments 每项含 author 或 actor 及 text。' +
      '图片只返回 description 与 ratio（如 3:4），不返回 URL 或 Base64。' + rules + layout,
    messages: [{ role: 'user', content: JSON.stringify({ platform, world: host?.world || host?.title,
      recent: host?.recent, protagonist: host?.protagonist, identity: page.items.find(row => row.id === space.phoneIdentityId)?.displayName,
      checkpoint: host?.checkpoint?.early?.slice(0, 1600), profiles }) }],
  }, { signal, singleRequest: true });
  signal.throwIfAborted();
  const batch = parseCommunityBatch(output.text, { platform, roleIds: cards.map(card => card.id), batchId });
  const posts = await storage.putCommunityBatch({ spaceId: space.id, identity: space.phoneIdentityId, platform, batchId, signal, ...batch });
  return { posts, hot: batch.hot, batchId };
}

export async function refreshCommunity(input) {
  const { space, platform, signal } = input;
  if (!Object.hasOwn(limits, platform)) throw new Error('社区应用未启用刷新');
  signal.throwIfAborted();
  const key = JSON.stringify([space.id, platform, space.phoneIdentityId]);
  if (active.has(key)) return null;
  const attempt = Symbol(key);
  active.set(key, attempt);
  let cancel;
  const interrupted = new Promise((_, reject) => {
    cancel = () => reject(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
  });
  try {
    const run = () => Promise.race([requestBatch(input), interrupted]);
    const locks = globalThis.navigator?.locks;
    return await (locks ? locks.request('moyu-phone-refresh:' + key, { ifAvailable: true }, lock => lock && run()) : run());
  } finally {
    signal.removeEventListener('abort', cancel);
    if (active.get(key) === attempt) active.delete(key);
  }
}
