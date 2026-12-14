import { formatError, generatedJSON } from './generated-json.js';
import { communityRefreshCount, communityRefreshDefaults, isHiddenHostContact, phoneImageRatios } from './model.js';
import { normalizeSocialTopic, socialTopics } from './social-service.js';

const active = new Map();
const keyOf = (space, platform, topic) => JSON.stringify([space.id, platform, space.phoneIdentityId, topic]);
const topicScope = (platform, topic) => platform === 'weibo' ? normalizeSocialTopic(topic) : '';
const string = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : '';
const batchLimits = {
  weibo: { body: 120, title: 32, images: 2, baseTokens: 8192, tokensPerExtraPost: 384 },
  rednote: { body: 160, title: 48, images: 3, baseTokens: 8704, tokensPerExtraPost: 384 },
  moments: { body: 120, title: 32, images: 2, baseTokens: 5632, tokensPerExtraPost: 256 },
};
const shortFields = { comment: 30, nickname: 24, actorTitle: 24, avatar: 40, image: 40, topic: 32 };
const lengthFinishes = new Set(['length', 'max_tokens', 'max_output_tokens', 'max_completion_tokens']);
const normalFinishes = new Set(['stop', 'end_turn', 'stop_sequence', 'completed']);
const interruptedKinds = new Set(['network', 'relay_network', 'timeout']);

function shortText(value, max, label) {
  const text = typeof value === 'string' ? value.trim() : '';
  if ([...text].length > max) throw formatError(label + '超过 ' + max + ' 字');
  return text;
}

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
function range(rows, min, max, label) {
  if (!Array.isArray(rows) || rows.length < min || rows.length > max) throw formatError(label + '数量应为 ' + min + '–' + max);
  return rows;
}

function author(row, roles, platform) {
  if (row?.author != null) {
    if (typeof row.author !== 'string' || !roles.has(row.author) || row.actor != null) throw formatError('作者编号无效');
    return { author: row.author };
  }
  const nickname = shortText(row?.actor?.nickname, shortFields.nickname, '作者昵称');
  if (!nickname || platform === 'moments') throw formatError('缺少可识别的作者');
  return { author: null, actor: { nickname, avatar: shortText(row.actor.avatar, shortFields.avatar, '头像描述'),
    title: shortText(row.actor.title, shortFields.actorTitle, '作者身份') || '本地用户', verified: row.actor.verified === true } };
}

function picture(item) {
  const description = shortText(typeof item === 'string' ? item : item?.description, shortFields.image, '配图描述');
  if (!description || /https?:\/\/|data:image\/|base64,|^[A-Za-z0-9+/]{65,}={0,2}$/iu.test(description)) throw formatError('配图必须使用文字描述');
  const ratio = item?.ratio;
  const aspect = phoneImageRatios.includes(ratio) ? ratio : null;
  const [width, height] = aspect ? aspect.split(':').map(Number) : [null, null];
  return { type: 'image', description, generationStatus: 'idle', ratio: aspect ? width / height : null };
}

export function parseCommunityBatch(text, { platform, roleIds, batchId, count, topic, now = Date.now() }) {
  const target = topicScope(platform, topic);
  const limit = batchLimits[platform];
  count ??= communityRefreshDefaults[platform];
  const roles = new Set(roleIds);
  const result = generatedJSON(text);
  if (!result || typeof result !== 'object' || Array.isArray(result)) throw formatError('缺少社区对象');
  if (!Array.isArray(result.posts) || result.posts.length !== count) throw formatError('帖子必须恰好有 ' + count + ' 条');
  const posts = result.posts.map((row, index) => {
    const origin = author(row, roles, platform);
    const body = shortText(row?.text, limit.body, '帖子正文');
    const title = platform === 'rednote' ? shortText(row?.title, limit.title, '笔记标题') : '';
    if (!body || platform === 'rednote' && !title) throw formatError('帖子正文或笔记标题缺失');
    const tags = platform === 'moments' ? [] : socialTopics(row?.topics, body);
    const topics = range(tags, 0, 3, '帖子话题').map(tag => tag === target ? tag : shortText(tag, shortFields.topic, '话题'));
    if (target && !topics.includes(target)) topics.unshift(target);
    const images = range(row?.images ?? [], platform === 'rednote' ? 1 : 0, limit.images, '配图').map(picture);
    const canReply = platform !== 'moments' || roles.size > 1;
    const comments = range(row?.comments ?? [], platform === 'weibo' ? 2 : canReply ? 1 : 0, 4, '初始评论')
      .map((comment, ordinal) => {
        const writer = author(comment, roles, platform);
        const text = shortText(comment?.text, shortFields.comment, '初始评论');
        if (!text || platform === 'moments' && writer.author === origin.author) throw formatError('初始评论作者或内容无效');
        return { ...writer, id: batchId + '-comment-' + index + '-' + ordinal, text, createdAt: now + ordinal };
      });
    if (platform === 'rednote' && comments.filter(comment => comment.actor).length <= comments.length / 2)
      throw formatError('笔记初始评论应以路人网友为主');
    let likes = [];
    if (platform === 'moments') {
      likes = [...new Set(range(row.likes ?? [], canReply ? 1 : 0, roles.size, '点赞角色'))];
      if (likes.some(id => !roles.has(id) || id === origin.author)) throw formatError('点赞角色编号无效');
    }
    return { schemaVersion: 1, id: batchId + '-' + index, createdAt: now + count - index, ...origin,
      text: body, comments, likes, ...(platform !== 'moments' && { likeCount: number(row.likeCount) }),
      ...(platform === 'rednote' ? { title, tags: topics, gallery: images } : { media: images }),
      ...(platform === 'weibo' && { topics, reposts: number(row.reposts), verified: row.verified === true || origin.actor?.verified === true }) };
  });
  if (platform === 'weibo' && (!posts.some(post => post.actor) || count > 1 && roles.size && !posts.some(post => post.author)))
    throw formatError('广场需要混排路人与故事角色');
  if (platform === 'weibo' && count >= (roles.size ? 3 : 2) &&
      (!posts.some(post => post.actor?.verified === false) || !posts.some(post => post.actor?.verified === true)))
    throw formatError('微博推荐需同时包含路人与本地大V');
  if (platform === 'rednote' && posts.filter(post => post.author).length > rednoteRoleLimit(count))
    throw formatError('这批笔记应以路人和本地博主为主，故事角色最多 ' + rednoteRoleLimit(count) + ' 篇');
  const hot = platform === 'weibo' && !target ? range(result.hot, 5, 8, '热搜').map((row, i) => {
    const title = shortText(normalizeSocialTopic(row?.title), limit.title, '热搜标题');
    if (!title) throw formatError('热搜词条缺失');
    const topic = shortText(normalizeSocialTopic(row.topic), shortFields.topic, '热搜话题') || title;
    const badge = ['热', '爆', '新'].includes(row.badge) ? row.badge : ['爆', '热', '新'][i % 3];
    return { rank: i + 1, title, topic, score: number(row.score, (9 - i) * 1000), badge };
  }) : null;
  if (hot) {
    const ranked = new Set(hot.map(row => row.topic));
    if (ranked.size !== hot.length || new Set(hot.map(row => row.title)).size !== hot.length) throw formatError('热搜词条重复');
    if (posts.some(post => !post.topics.some(topic => ranked.has(topic)))) throw formatError('每条微博都要带本轮热搜话题');
    const linked = new Set(posts.flatMap(post => post.topics));
    if (hot.slice(0, 3).some(row => !linked.has(row.topic))) throw formatError('微博未覆盖热搜榜前三条话题');
  }
  return { posts, hot };
}

const rednoteRoleLimit = count => Math.min(2, Math.floor(count / 3));

async function requestBatch({ adapters, space, platform, topic, topicPosts = [], signal }, interrupted) {
  const { storage, context, api } = adapters;
  const [host, page, current] = await Promise.all([
    context.readHost(space.hostStoryId), storage.list('contact', { spaceId: space.id, limit: 200 }, signal),
    storage.readSpace(space.id),
  ]);
  if (!current) throw new Error('手机空间已不可用');
  const count = communityRefreshCount(current.prefs, platform);
  const limit = batchLimits[platform];
  const maxTokens = limit.baseTokens + (count - 1) * limit.tokensPerExtraPost;
  const cards = page.items.filter(row => row.id !== space.phoneIdentityId && !isHiddenHostContact(row, current) &&
    (!space.hostStoryId || row.sourceStoryId)).slice(0, 30);
  if (platform === 'moments' && !cards.length) throw new Error('请先添加可参与朋友圈的角色');
  const profiles = await Promise.all(cards.map(async row => {
    const role = await context.resolveContact({ host, contact: row });
    return { id: row.id, ...role, frozenText: role.frozenText?.slice(0, 900) };
  }));
  const knownAuthors = new Map(page.items.map(row => [row.id, row.displayName]));
  const existingPosts = topic ? topicPosts.filter(row => row.platform === 'weibo' && row.spaceId === space.id &&
    socialTopics(row.topics).includes(topic)).slice(0, 8).map(row => ({
    author: row.actor?.nickname || knownAuthors.get(row.author) || '未知作者',
    verified: row.verified === true,
    summary: string(row.text, 220),
  })) : null;
  const batchId = crypto.randomUUID();
  const rules = platform === 'moments'
    ? '只允许使用角色编号 author。每帖的 likes 是其他角色编号数组，comments 是其他角色的短评，多人自然斗嘴。只有一个角色时允许空互动。'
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
  const fields = platform === 'moments' ? 'author,text,comments,likes 与可选 images' :
    'author 或 actor,text,topics,comments 与可选 likeCount、images' + (platform === 'rednote' ? '、title' : '、reposts');
  const brevity = '每条正文 40–' + limit.body + ' 字，每条初始评论 10–' + shortFields.comment + ' 字，只写与帖子有关的内容。' +
    '每帖最多 ' + limit.images + ' 张图，每条配图描述 description 20–' + shortFields.image + ' 字，只写画面与可选 ratio（如 3:4），不返回 URL 或 Base64。' +
    (platform === 'moments' ? '' : '每帖最多 3 个话题，新词条最多 ' + shortFields.topic + ' 字，只填在 topics 中。路人给出 nickname（最多 ' + shortFields.nickname +
      ' 字），title 和 avatar 为可选短字段，分别最多 ' + shortFields.actorTitle + ' 和 ' + shortFields.avatar + ' 字。评论者优先只填昵称。');
  signal.throwIfAborted();
  const output = await Promise.race([interrupted, api.generateText(batchId, {
    spaceId: space.id, requestId: batchId, maxTokens,
    system: '一次生成虚构社区的完整批次。只输出 JSON 对象。posts 必须恰好有 ' + count +
      ' 条帖子，每帖含 ' + fields + '。comments 每项含作者和 text。' + brevity + rules + layout +
      '故事背景只作参考。直接输出紧凑 JSON，禁止 Markdown 代码围栏、长文、分析过程、字段解释和剧情复述，省略未使用的可选字段。',
    messages: [{ role: 'user', content: JSON.stringify({ platform, ...(topic && { topic, existingPosts }), world: host?.world || host?.title,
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
    batch = parseCommunityBatch(output.text, { platform, roleIds: cards.map(card => card.id), batchId, count, topic });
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

const jobs = new Map();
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
    publish(result);
  })();
}
