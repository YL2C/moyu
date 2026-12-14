import { phoneTasks, rememberFailure, takeFailure } from './session-tasks.js';
import { formatError, generatedJSON } from './generated-json.js';
import { communityRefreshCount, communityRefreshDefaults, isWechatDirectoryContact, phoneImageRatios, socialInteractionMax } from './model.js';
import { normalizeSocialTopic, socialTopics } from './social-service.js';

const active = new Map();
const keyOf = (space, platform, topic) => JSON.stringify([space.id, platform, space.phoneIdentityId, topic]);
const topicScope = (platform, topic) => platform === 'weibo' ? normalizeSocialTopic(topic) : '';
const trimmedText = value => typeof value === 'string' ? value.trim() : '';
const batchLimits = {
  weibo: { body: 120, title: 32, images: 2, baseTokens: 8192, tokensPerExtraPost: 384 },
  rednote: { body: 160, title: 48, images: 3, baseTokens: 8704, tokensPerExtraPost: 384 },
  moments: { body: 120, title: 32, images: 2, baseTokens: 5632, tokensPerExtraPost: 256 },
};
const shortFields = { comment: 30, nickname: 24, actorTitle: 24, avatar: 40, image: 40, topic: 32 };
const lengthFinishes = new Set(['length', 'max_tokens', 'max_output_tokens', 'max_completion_tokens']);
const normalFinishes = new Set(['stop', 'end_turn', 'stop_sequence', 'completed']);
const interruptedKinds = new Set(['network', 'relay_network', 'timeout']);

function responseFailure(completion, error) {
  if (!completion) return;
  const { reason, sse, endMarker, textChars, truncated, flagged } = completion;
  const failure = (code, message) => Object.assign(new Error(message), { code, completion });
  if (truncated || lengthFinishes.has(reason))
    return failure('phone_output_limit', '生成内容过长被截断，请调小单次刷新条数或重试');
  if (flagged || reason && !normalFinishes.has(reason))
    return failure('phone_provider_finish', '模型以异常状态结束，请重试。');
  if (error ? interruptedKinds.has(error.kind) && (sse || textChars > 0) : sse && !endMarker && !reason)
    return failure('phone_stream_interrupted', '模型返回中途断开，请重试。');
}
const number = (value, fallback = 0) => {
  const converted = typeof value === 'string' ? Number(value.trim()) : value;
  return Number.isSafeInteger(converted) && converted >= 0 ? Math.min(999999999, converted) : fallback;
};
function engagementCount(...values) {
  for (let value of values) {
    if (typeof value === 'string') {
      const match = /^(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?\s*([kKwW千萬万]?)\s*\+?$/.exec(value.trim().normalize('NFKC'));
      if (!match) continue;
      const scale = match[3] ? /[kK千]/.test(match[3]) ? 1000 : 10000 : 1;
      value = Math.round(Number(match[1].replaceAll(',', '') + (match[2] || '')) * scale);
    }
    if (Number.isSafeInteger(value) && value >= 0) return number(value);
  }
  return 0;
}
const rows = value => Array.isArray(value) ? value : value == null ? [] : [value];

const firstText = (...values) => values.map(trimmedText).find(Boolean) || '';

function authorNickname(row) {
  const candidates = [row?.authorName, row?.nickname, row?.displayName, row?.userName, row?.name];
  for (const profile of [row?.author, row?.actor, row?.user, row?.profile, row?.authorName]) {
    candidates.push(profile?.nickname, profile?.name, profile?.displayName, profile?.userName, profile?.authorName);
  }
  // A string author can be a directory ID or a screen name. Never print an unbound authorId.
  candidates.push(row?.author);
  return candidates.map(trimmedText).find(value => value && value !== '匿名用户') || '';
}

function authorResolver(contacts) {
  const byId = new Set(contacts.map(contact => contact.id));
  const byName = new Map();
  for (const contact of contacts) {
    for (const value of [contact.displayName, contact.sourceProfile?.name, contact.relationNote]) {
      const name = trimmedText(value);
      if (!name) continue;
      if (!byName.has(name)) byName.set(name, contact.id);
      else if (byName.get(name) !== contact.id) byName.set(name, null);
    }
  }
  return row => {
    const identifiers = [row?.authorId, row?.author?.id, row?.author].map(trimmedText).filter(Boolean);
    const name = authorNickname(row);
    const author = identifiers.find(id => byId.has(id)) ||
      [name, ...identifiers].map(value => byName.get(value)).find(Boolean);
    if (author) return { author };
    const profile = row?.actor ?? row?.author;
    return { author: null, actor: { nickname: name || '匿名用户', avatar: trimmedText(profile?.avatar),
      title: trimmedText(profile?.title) || '本地用户', verified: !identifiers.length && profile?.verified === true } };
  };
}

function content(row) {
  return firstText(row?.text, row?.content, row?.body);
}

function publishedTime(row) {
  const stamp = row?.createdAt ?? row?.timestamp ?? row?.time;
  const raw = typeof stamp === 'number' ? String(stamp) : trimmedText(stamp);
  if (/^\d{10}$/.test(raw)) return Number(raw) * 1000;
  if (/^\d{13}$/.test(raw)) return Number(raw);
  if (/^\d{4}-\d{2}-\d{2}T/.test(raw)) {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms) && ms >= 0) return ms;
  }
}

function batchComments(value, author, prefix, now) {
  const comments = [];
  const ids = new Map();
  const key = value => Number.isSafeInteger(value) ? String(value) : trimmedText(value);
  for (const [index, row] of rows(value).entries()) {
    const text = trimmedText(row) || content(row);
    if (!text) continue;
    const id = prefix + index;
    const original = key(row?.id ?? row?.commentId);
    if (original) ids.set(original, ids.has(original) ? null : id);
    comments.push({ ...author(row), id, text, createdAt: publishedTime(row) ?? now + index,
      replyToId: key(row?.replyToId ?? row?.replyTo?.id ?? row?.replyTo) });
    if (comments.length === socialInteractionMax) break;
  }
  for (const comment of comments) {
    const parent = ids.get(comment.replyToId);
    comment.replyToId = parent && parent !== comment.id ? parent : null;
  }
  return comments;
}

function pictures(value) {
  return rows(value).flatMap(item => {
    const description = trimmedText(typeof item === 'string' ? item : item?.description) ||
      trimmedText(item?.caption) || trimmedText(item?.alt);
    if (!description || /https?:\/\/|data:image\/|base64,|^[A-Za-z0-9+/]{65,}={0,2}$/iu.test(description)) return [];
    const ratio = trimmedText(item?.ratio ?? item?.aspectRatio).replace('：', ':');
    const [width, height] = (phoneImageRatios.includes(ratio) ? ratio : '3:4').split(':').map(Number);
    return [{ type: 'image', description, generationStatus: 'idle', ratio: width / height }];
  }).slice(0, 9);
}

function rankedTopics(value, posts) {
  const titles = new Set();
  const topics = new Set();
  const result = [];
  for (const row of [...rows(value), ...posts.flatMap(post => post.topics)]) {
    const title = normalizeSocialTopic(typeof row === 'string' ? row : row?.title) || normalizeSocialTopic(row?.topic);
    const topic = normalizeSocialTopic(row?.topic) || title;
    if (!title || titles.has(title) || topics.has(topic)) continue;
    titles.add(title);
    topics.add(topic);
    const rank = result.length + 1;
    const badge = ['热', '爆', '新'].includes(row.badge) ? row.badge : ['爆', '热', '新'][(rank - 1) % 3];
    result.push({ rank, title, topic, score: number(row.score, (10 - rank) * 1000), badge });
    if (result.length === 8) break;
  }
  return result.length ? result : null;
}

export function parseCommunityBatch(text, { platform, contacts = [], batchId, count, topic, now = Date.now() }) {
  const target = topicScope(platform, topic);
  count ??= communityRefreshDefaults[platform];
  const author = authorResolver(contacts);
  const result = generatedJSON(text, { maxLength: Infinity });
  if (!result || typeof result !== 'object' || Array.isArray(result)) throw formatError('缺少社区对象');
  if (!Array.isArray(result.posts)) throw formatError('缺少帖子列表');
  const posts = [];
  for (const row of result.posts) {
    const body = content(row);
    const images = pictures(row?.images ?? row?.gallery);
    const title = platform === 'rednote' ? trimmedText(row?.title) : '';
    if (!body && !title && !images.length) continue;
    const index = posts.length;
    const origin = author(row);
    const labels = [row.topics, row.tags, row.topic].flatMap(rows).flatMap(item =>
      typeof item === 'string' ? socialTopics(item) : firstText(item?.topic, item?.name, item?.title));
    const topics = platform === 'moments' ? [] : socialTopics(labels, body);
    if (target && !topics.includes(target)) topics.unshift(target);
    const comments = batchComments(row.comments, author, batchId + '-comment-' + index + '-', now);
    const likes = platform === 'moments' && Array.isArray(row.likes) ? [...new Set(row.likes
      .map(value => author(typeof value === 'string' ? { author: value } : value).author)
      .filter(id => id && id !== origin.author))].slice(0, socialInteractionMax) : [];
    const likeCount = engagementCount(row.likeCount, row.likes, row.likedCount, row.hearts);
    posts.push({ schemaVersion: 1, id: batchId + '-' + index, createdAt: now + count - index, ...origin,
      // Keep the ordered KV key on local insertion time, independent of fictional dates.
      publishedAt: publishedTime(row), text: body, comments, likes, likeCount, commentCount: number(row.commentCount ?? row.comments),
      ...(platform === 'rednote' ? { title: title || body.split('\n')[0].slice(0, 42) || '图片笔记',
        tags: topics, gallery: images, collectCount: engagementCount(row.collectCount, row.collects, row.favorites, row.stars) } : { media: images }),
      ...(platform === 'weibo' && { topics, reposts: number(row.reposts ?? row.repostCount),
        verified: origin.actor ? origin.actor.verified : row.verified === true }) });
    if (posts.length === count) break;
  }
  if (!posts.length) throw formatError('帖子列表没有有效内容');
  const hot = platform === 'weibo' && !target ? rankedTopics(result.hot, posts) : null;
  return { posts, hot };
}

const rednoteRoleLimit = count => Math.min(2, Math.floor(count / 3));

async function readContacts(storage, spaceId, signal) {
  const contacts = [];
  let cursor;
  do {
    const page = await storage.list('contact', { spaceId, limit: 200, cursor }, signal);
    contacts.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return contacts;
}

async function requestBatch({ adapters, space, platform, topic, topicPosts = [], signal }, interrupted) {
  const { storage, context, api } = adapters;
  const otherPlatform = platform === 'rednote' ? 'weibo' : platform === 'weibo' ? 'rednote' : null;
  const [host, directory, current, recentPage] = await Promise.all([
    context.readHost(space.hostStoryId), readContacts(storage, space.id, signal),
    storage.readSpace(space.id),
    otherPlatform && storage.list('post', { spaceId: space.id, reverse: true, limit: 24 }, signal),
  ]);
  const otherAngles = otherPlatform && recentPage.items
    .filter(row => row.platform === otherPlatform && row.batchId)
    .map(row => firstText(row.title, row.text).slice(0, 48)).filter(Boolean).slice(0, 4);
  if (!current) throw new Error('手机空间已不可用');
  const count = communityRefreshCount(current.prefs, platform);
  const limit = batchLimits[platform];
  const maxTokens = limit.baseTokens + (count - 1) * limit.tokensPerExtraPost;
  const contacts = directory.filter(row => isWechatDirectoryContact(row, current));
  const cards = contacts.filter(row => !space.hostStoryId || row.sourceStoryId).slice(0, 30);
  const profiles = await Promise.all(cards.map(async row => {
    const role = await context.resolveContact({ host, contact: row });
    return { id: row.id, ...role, frozenText: role.frozenText?.slice(0, 900) };
  }));
  const knownAuthors = new Map(directory.map(row => [row.id, row.displayName]));
  const existingPosts = topic ? topicPosts.filter(row => row.platform === 'weibo' && row.spaceId === space.id &&
    socialTopics(row.topics).includes(topic)).slice(0, 8).map(row => ({
    author: row.actor?.nickname || knownAuthors.get(row.author) || '未知作者',
    verified: row.verified === true,
    summary: trimmedText(row.text).slice(0, 220),
  })) : null;
  const batchId = crypto.randomUUID();
  const rules = platform === 'moments'
    ? (cards.length ? '优先用候选角色编号 author。每帖的 likes 是其他角色编号数组，comments 是角色的短评，多人自然斗嘴。只有一个角色时允许空互动。'
      : '没有候选角色，使用 actor:{nickname} 表示虚构作者或评论者，likes 返回空数组。')
    : '角色行填 author 为候选 ID；虚构路人行用 actor:{nickname,title,avatar,verified}，其中 avatar 是头像描述。评论同样带作者。' +
      (platform === 'rednote'
        ? '结合世界观虚构不同的路人、本地博主、探店/校园匿名号或吃瓜网友。至少 ' + (count - rednoteRoleLimit(count)) +
          ' 篇由虚构作者发布，故事角色最多 ' + rednoteRoleLimit(count) + ' 篇，也可以全由路人发布。每篇的初始评论过半必须是虚构路人，可自然穿插少量故事角色。'
        : '有候选且至少生成两条时，至少一条由故事角色发布；其余由虚构作者发布，有两个虚构名额时同时安排普通路人（verified:false）和本地大V（verified:true）。');
  const layout = platform === 'weibo' ? '可填写 reposts 转发数。每帖带 2–4 条初始热评。' + (topic
    ? '所有微博和热评围绕输入的 topic、世界观和近期剧情。按条数容纳不同视角，包括路人吃瓜、本地大V分析、支持和反对意见、补充信息以及故事角色自然参与。' +
      '结合 existingPosts 中的作者和摘要补充新信息和角度，避免重复观点、措辞或素材。正文和评论简短。每帖的 topics 都包含当前词条。只返回 posts。'
    : '输出 hot 数组（5–8 条），每项是 {title,topic,score,badge}。title 和 topic 均不超过 ' + limit.title + ' 字，topic 是互不重复的纯文本话题名。' +
      '每帖 topics 至少包含本轮 hot 中的一个 topic，所有帖子合计必须覆盖热搜前 3 条；帖子数量少时可在同一帖标记多个相关词条。')
    : platform === 'rednote' ? '每条要有 title（最多 ' + limit.title + ' 字）、topics、1–' + limit.images + ' 张 images 图集占位卡与 1–4 条初始评论。' : '';
  const fields = platform === 'moments' ? 'author 或 actor,text,comments,likes 与可选 images' :
    platform === 'rednote' ? 'author 或 actor,title,text,topics,comments,images,likeCount,collectCount' :
    'author 或 actor,text,topics,comments 与可选 likeCount、images、reposts';
  const style = platform === 'weibo'
    ? '微博是公共舆论场。用快节奏的突发速报、热搜讨论、官方或校园通告、匿名墙爆料、实时吃瓜与观点争论呈现公共事件，区分消息来源与猜测。'
    : platform === 'rednote'
      ? '小红书是第一人称个人生活笔记。用图文打卡、探店、路线攻略与避雷、OOTD、物品分享、校园或城市碎片和情绪吐槽呈现亲历细节。' +
        '涉及主线时只写个人生活切面，例如我怎么绕路、偶遇时注意到什么、拍了什么，禁止新闻播报、通告或复述微博热搜。' +
        '每篇必须给出点赞数 likeCount 和收藏数 collectCount，均为非负整数，按热度、实用性自然变化，不要省略或统一填零。'
      : '';
  const brevity = '每条正文 40–' + limit.body + ' 字，每条初始评论 10–' + shortFields.comment + ' 字，只写与帖子有关的内容。' +
    '每帖最多 ' + limit.images + ' 张图，每条配图描述 description 20–' + shortFields.image + ' 字，只写画面与可选 ratio（如 3:4），不返回 URL 或 Base64。' +
    (platform === 'moments' ? '' : '每帖最多 3 个话题，新词条最多 ' + shortFields.topic + ' 字，只填在 topics 中。路人给出 nickname（最多 ' + shortFields.nickname +
      ' 字），title 和 avatar 为可选短字段，分别最多 ' + shortFields.actorTitle + ' 和 ' + shortFields.avatar + ' 字。');
  signal.throwIfAborted();
  const output = await Promise.race([interrupted, api.generateText(batchId, {
    spaceId: space.id, requestId: batchId, maxTokens,
    system: '一次生成虚构社区的完整批次。只输出 JSON 对象。posts 必须恰好有 ' + count +
      ' 条帖子，每帖含 ' + fields + '。comments 每项含作者和 text。' +
      '每个路人帖子和每条路人评论都必须用 actor.nickname 给出符合世界观的自然、具体的网名，禁止使用“匿名用户”或只写编号。' + style + brevity + rules + layout +
      (otherAngles?.length ? 'otherAngles 是另一平台近期内容片段，仅供避重，避免复用相同切入点与措辞。' : '') +
      '故事背景只作参考。直接输出紧凑 JSON，禁止 Markdown 代码围栏、长文、分析过程、字段解释和剧情复述，省略未使用的可选字段。',
    messages: [{ role: 'user', content: JSON.stringify({ platform, ...(otherAngles?.length && { otherAngles }), ...(topic && { topic, existingPosts }), world: host?.world || host?.title,
      recent: host?.recent, protagonist: host?.protagonist, identity: knownAuthors.get(space.phoneIdentityId),
      checkpoint: host?.checkpoint?.early?.slice(0, 1600), profiles }) }],
  }, { signal, singleRequest: true, reportCompletion: true })]).catch(error => {
    throw responseFailure(error?.completion, error) ?? error;
  });
  signal.throwIfAborted();
  const failure = responseFailure(output.completion);
  if (failure) throw failure;
  let batch;
  try {
    batch = parseCommunityBatch(output.text, { platform, contacts, batchId, count, topic });
  } catch (error) {
    if (error.code === 'phone_format') error.completion = output.completion;
    throw error;
  }
  const posts = await storage.putCommunityBatch({ spaceId: space.id, identity: space.phoneIdentityId, platform, batchId, signal, ...batch });
  return { posts, hot: batch.hot, batchId };
}

export async function refreshCommunity(input) {
  const { space, platform, signal } = input;
  const topic = topicScope(platform, input.topic);
  if (!Object.hasOwn(communityRefreshDefaults, platform)) throw new Error('社区应用未启用刷新');
  signal.throwIfAborted();
  const key = keyOf(space, platform, topic);
  if (active.has(key)) return null;
  const attempt = Symbol(key);
  active.set(key, attempt);
  let cancel;
  const interrupted = new Promise((_, reject) => {
    cancel = () => reject(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
  });
  // An abort can occur while loading context, before the upstream request starts.
  void interrupted.catch(() => {});
  try {
    const run = () => requestBatch({ ...input, topic }, interrupted);
    const locks = globalThis.navigator?.locks;
    return await (locks ? locks.request('moyu-phone-refresh:' + key, { ifAvailable: true }, lock => lock && run()) : run());
  } finally {
    signal.removeEventListener('abort', cancel);
    if (active.get(key) === attempt) active.delete(key);
  }
}

const jobs = phoneTasks.community;
export function takeCommunityFailure(space, platform, topic) {
  return space && takeFailure(keyOf(space, platform, topicScope(platform, topic)));
}
const events = new EventTarget();

export function communityRefreshJob(space, platform, topic) {
  return space && jobs.get(keyOf(space, platform, topicScope(platform, topic)));
}

export function observeCommunityRefresh(spaceId, platform, callback, signal) {
  events.addEventListener('refresh', ({ detail }) => {
    if (detail.spaceId === spaceId && detail.platform === platform) callback(detail);
  }, { signal });
}

export function startCommunityRefresh({ adapters, space, platform, topic, topicPosts }) {
  topic = topicScope(platform, topic);
  const key = keyOf(space, platform, topic);
  if (jobs.has(key)) return;
  const controller = new AbortController();
  const release = adapters.retainServices?.();
  const job = { spaceId: space.id, platform, topic, identity: space.phoneIdentityId, cancel: () => controller.abort() };
  jobs.set(key, job);
  const publish = result => events.dispatchEvent(new CustomEvent('refresh', { detail: { ...job, ...result } }));
  publish({ pending: true });
  void (async () => {
    let result;
    try {
      const batch = await refreshCommunity({ adapters, space, platform, topic, topicPosts, signal: controller.signal });
      result = batch ? { batch } : { error: new Error('此社区正在其他页面刷新') };
    } catch (error) {
      result = { error };
    } finally {
      jobs.delete(key);
      release?.();
    }
    if (result.error) rememberFailure(key, result.error);
    publish(result);
  })();
}
