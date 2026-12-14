// phone.v1 permanent key grammar. Segments use percent encoding, including dots.
// meta | host.free | host.story.<story> | space.<space>
// contact.<space>.<id> | thread.<space>.<id>
// message.<space>.<thread>.<time16>.<id> | post.<space>.<time16>.<id>
// index.message.<space>.<id> | index.post.<space>.<id>
export const PHONE_PREFIX = 'phone.v1.';
export const PHONE_META = PHONE_PREFIX + 'meta';
export const isPhoneKey = key => typeof key === 'string' && key.startsWith(PHONE_PREFIX);
export const isPhoneTaskKey = key => typeof key === 'string' && key.startsWith('background.phone.');
export const assetPattern = /^[a-f0-9]{48}$/;
export const phoneImageApps = Object.freeze(['wechat', 'moments', 'weibo', 'rednote']);
export const phoneImageRatios = Object.freeze(['1:1', '3:4', '4:3', '9:16', '16:9']);
export const phoneImageAspect = ratio => phoneImageRatios.find(value => {
  const [width, height] = value.split(':').map(Number);
  return ratio != null && Math.abs(width / height - ratio) < 0.001;
});
export const phoneImageErrors = Object.freeze({
  cancelled: '已停止等待，供应商仍可能计费',
  interrupted: '上次生成被中断',
  media_not_configured: '请先在手机设置配置 Phone 媒体服务',
  provider_not_configured: '请先在手机设置配置生图供应商和 API Key',
  unsupported_aspect_ratio: '当前模型不支持这个比例，请选择其他比例',
  unsupported_reference_images: '当前生图模型未启用参考图',
  invalid_image_prompt: '图片描述或风格预设无效',
  invalid_image_response: '生图服务没有返回有效图片',
  image_provider_network: '无法连接生图服务，请检查网络和跨域权限',
  image_provider_timeout: '等待生图服务响应超时',
  image_provider_http: '生图服务请求失败，请检查配置或稍后重试',
  media_transfer_failed: '图片已生成，转存到 Phone 媒体服务失败',
  image_save_failed: '无法将图片保存到本机存档，请重试',
  generation_failed: '生图未完成，请重试',
});
export const phoneImageField = record => record?.platform === 'rednote' && record.gallery?.length ? 'gallery' : 'media';
export const automaticImages = (prefs, app) => prefs?.imageAutoApps?.[app] ?? (prefs?.imageAuto === true);
export const communityRefreshDefaults = Object.freeze({ weibo: 4, rednote: 5, moments: 4 });
export const communityRefreshMax = 8;
export const socialInteractionMax = 500;
export function communityRefreshCount(prefs, app) {
  const value = prefs?.communityRefreshCounts?.[app];
  return Number.isInteger(value) && value >= 1 && value <= communityRefreshMax ? value : communityRefreshDefaults[app];
}
export const isHostContact = (contact, space) => !!space.hostStoryId && ['card', 'protagonist'].includes(contact?.sourceType) && contact.sourceStoryId === space.hostStoryId;
export const isHiddenHostContact = (contact, space) => isHostContact(contact, space) &&
  (space.hiddenHostCards ?? []).includes(contact.sourceEntityId);
export function isWechatDirectoryContact(contact, space) {
  return typeof contact?.id === 'string' && contact.id.length <= 256 && !!contact.id.trim() &&
    contact.id !== space.phoneIdentityId && typeof contact.displayName === 'string' && !!contact.displayName.trim() &&
    !isHiddenHostContact(contact, space);
}
export const isPhoneImageSlot = item => item?.type === 'image' && !!item.description?.trim();

const id = value => {
  if (typeof value !== 'string' || !value || value.length > 256) throw new Error('Phone 编号无效');
  return value;
};
const segment = value => encodeURIComponent(id(value)).replaceAll('.', '%2E');
const time = value => {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('Phone 时间无效');
  return value;
};
const timeKey = value => String(time(value)).padStart(16, '0');
const memberKinds = ['contact', 'thread', 'message', 'post'];
export const hostKey = host => PHONE_PREFIX + (host === null ? 'host.free' : 'host.story.' + segment(host));
export const identityKey = value => PHONE_PREFIX + 'space.' + segment(value);
export function recordPrefix(kind, spaceId, threadId) {
  if (!memberKinds.includes(kind)) throw new Error('Phone 记录类型不正确');
  const prefix = PHONE_PREFIX + kind + '.' + segment(spaceId) + '.';
  return kind === 'message' ? prefix + segment(threadId) + '.' : prefix;
}
export function recordKey(kind, value) {
  if (kind === 'space') return identityKey(value.id);
  const prefix = recordPrefix(kind, value.spaceId, value.threadId);
  return prefix + (kind === 'message' || kind === 'post' ? timeKey(value.createdAt) + '.' : '') + segment(value.id);
}
export function indexKey(kind, value) {
  if (!['message', 'post'].includes(kind)) throw new Error('Phone 记录类型无索引');
  return PHONE_PREFIX + 'index.' + kind + '.' + segment(value.spaceId) + '.' + segment(value.id);
}

const oneOf = (value, options) => {
  if (!options.includes(value)) throw new Error('Phone 字段取值无效');
  return value;
};
const nullable = (value, check) => value == null ? null : check(value);
const asset = value => {
  if (typeof value !== 'string' || !assetPattern.test(value)) throw new Error('Phone 图片编号无效');
  return value;
};
const text = (value, max = 24000) => {
  if (typeof value !== 'string' || value.length > max) throw new Error('Phone 文本字段无效');
  return value;
};
// Community text is saved verbatim. Length suggestions belong in the prompt.
const socialText = value => text(value, Infinity);
function object(value) {
  if (value && Object.getPrototypeOf(value) === Object.prototype) return value;
  throw new Error('Phone 对象格式无效');
}
function array(value, convert, limit = 500) {
  if (!Array.isArray(value) || value.length > limit) throw new Error('Phone 列表无效');
  return value.map(convert);
}
const names = (value = {}) => Object.fromEntries(Object.entries(object(value)).map(([key, name]) => [id(key), text(name, 256)]));
function binding(value) {
  const { sourceStoryId, sourceEntityId, sourceCutoffNodeId, sourceHeadIdAtFreeze, sourceCutoffTurn,
    sourceCutoffCreatedAt, snapshotRef, mappings, profileAtFreeze } = object(value);
  return { sourceStoryId: id(sourceStoryId), sourceEntityId: id(sourceEntityId),
    sourceCutoffNodeId: nullable(sourceCutoffNodeId, id), sourceHeadIdAtFreeze: nullable(sourceHeadIdAtFreeze, id),
    sourceCutoffTurn: time(sourceCutoffTurn), sourceCutoffCreatedAt: nullable(sourceCutoffCreatedAt, time),
    snapshotRef: nullable(snapshotRef, id), mappings: names(mappings),
    ...(profileAtFreeze && { profileAtFreeze: text(profileAtFreeze, 1200) }) };
}
function media({ type, description, ratio, assetId, generationStatus, generationAttemptId, generationStartedAt, generationError, generationAspectRatio }, descriptionText) {
  if (ratio != null && (typeof ratio !== 'number' || !Number.isFinite(ratio) || ratio <= 0)) throw new Error('Phone 图片比例无效');
  const item = { type: text(type, 64), description: descriptionText(description ?? ''), ratio: ratio ?? null,
    assetId: nullable(assetId, asset), generationStatus: nullable(generationStatus, status => text(status, 64)) };
  if (item.type !== 'image') return item;
  if (item.assetId) item.generationStatus = 'ready';
  else if (isPhoneImageSlot(item) && !['idle', 'generating', 'error'].includes(item.generationStatus)) item.generationStatus = 'idle';
  const attempt = nullable(generationAttemptId, id);
  const started = nullable(generationStartedAt, time);
  if (attempt && started !== null) {
    item.generationAttemptId = attempt;
    item.generationStartedAt = started;
    if (phoneImageRatios.includes(generationAspectRatio)) item.generationAspectRatio = generationAspectRatio;
  } else if (item.generationStatus === 'generating') {
    item.generationStatus = 'error';
    generationError = 'interrupted';
  }
  if (item.generationStatus === 'error') item.generationError = Object.hasOwn(phoneImageErrors, generationError)
    ? generationError : 'generation_failed';
  return item;
}
const mediaList = (value, descriptionText = text) => array(value ?? [], item => media(item, descriptionText), 20);
function socialAuthor(author, actor) {
  if (actor == null) return { author: id(author) };
  if (author != null) throw new Error('社区作者不能同时绑定联系人和路人');
  object(actor);
  const nickname = socialText(actor.nickname).trim();
  if (!nickname) throw new Error('社区作者缺少昵称');
  return { author: null, actor: { nickname, title: socialText(actor.title ?? ''),
    avatar: socialText(actor.avatar ?? ''), verified: actor.verified === true } };
}
function comment({ id: commentId, author, actor, text: body, createdAt, replyToId }) {
  return { id: id(commentId), ...socialAuthor(author, actor), text: socialText(body), createdAt: time(createdAt), replyToId: nullable(replyToId, id) };
}
function hotBoard(value) {
  const { batchId, entries } = object(value);
  return { batchId: id(batchId), entries: array(entries, row => ({
    rank: time(row.rank), title: socialText(row.title), topic: socialText(row.topic),
    score: time(row.score), badge: oneOf(row.badge, ['热', '爆', '新']),
  }), 8) };
}
function postDetails(platform, value) {
  const details = object(value ?? {});
  if (platform === 'moments') return { visibility: details.visibility === 'selected'
    ? 'selected' : oneOf(details.visibility ?? 'all', ['all', 'private']),
    location: nullable(details.location, text), visibleContactIds: array(details.visibleContactIds ?? [], id) };
  if (platform === 'weibo') return { reposts: time(details.reposts ?? 0), topics: array(details.topics ?? [], socialText),
    verified: details.verified === true, hotRank: nullable(details.hotRank, time),
    ...(details.repostOf != null && { repostOf: id(details.repostOf) }) };
  const collectedBy = [...new Set(array(details.collectedBy ?? [], id))];
  return { title: socialText(details.title ?? ''), tags: array(details.tags ?? [], socialText),
    gallery: mediaList(details[phoneImageField(details)], socialText), collectCount: Math.max(time(details.collectCount ?? 0), collectedBy.length),
    collectedBy };
}

export function normalizePhoneConnection(value) {
  if (value === undefined) return { mode: 'host', connectionId: null };
  const { mode, connectionId } = object(value);
  if (mode === 'host') return { mode, connectionId: null };
  if (mode === 'fixed') return { mode, connectionId: id(connectionId) };
  throw new Error('Phone 线路策略无效');
}

function imageStyles(styles) {
  const source = object(styles);
  return Object.fromEntries(phoneImageApps.filter(app => Object.hasOwn(source, app)).map(app => {
    const { prefix, suffix } = object(source[app]);
    return [app, { prefix: text(prefix ?? '', 1500), suffix: text(suffix ?? '', 1500) }];
  }));
}

export function normalizePhoneRecord(kind, value) {
  object(value);
  if (value.schemaVersion !== 1) throw new Error('不支持此 Phone 数据版本');
  const common = { schemaVersion: 1, id: id(value.id) };
  if (kind === 'space') {
    const prefs = object(value.prefs ?? {});
    return { ...common, hostStoryId: nullable(value.hostStoryId, id), phoneIdentityId: id(value.phoneIdentityId),
      wallpaperAssetId: nullable(value.wallpaperAssetId, asset), apiConnection: normalizePhoneConnection(value.apiConnection),
      timelineMode: oneOf(value.timelineMode ?? 'story', ['story', 'realtime']),
      prefs: { ...(typeof prefs.showStatusBar === 'boolean' && { showStatusBar: prefs.showStatusBar }),
        ...(prefs.communityRefreshCounts && { communityRefreshCounts: Object.fromEntries(
          Object.keys(communityRefreshDefaults).map(app => [app, communityRefreshCount(prefs, app)])) }),
        ...(typeof prefs.imageAuto === 'boolean' && { imageAuto: prefs.imageAuto }),
        ...(prefs.imageStyles !== undefined && { imageStyles: imageStyles(prefs.imageStyles) }),
        ...(prefs.imageAutoApps && { imageAutoApps: Object.fromEntries(phoneImageApps.flatMap(app =>
          typeof prefs.imageAutoApps[app] === 'boolean' ? [[app, prefs.imageAutoApps[app]]] : [])) }) },
      ...(value.hiddenHostCards && { hiddenHostCards: [...new Set(array(value.hiddenHostCards, id, 4000))] }),
      ...(value.weiboHot && { weiboHot: hotBoard(value.weiboHot) }),
      createdAt: time(value.createdAt), updatedAt: time(value.updatedAt) };
  }
  const spaceId = id(value.spaceId);
  if (kind === 'contact') {
    const sourceType = oneOf(value.sourceType, ['card', 'protagonist', 'custom']);
    const sourceStoryId = sourceType === 'custom' ? nullable(value.sourceStoryId, id) : id(value.sourceStoryId);
    const sourceEntityId = sourceType === 'protagonist' ? oneOf(value.sourceEntityId, ['protagonist'])
      : sourceType === 'card' ? id(value.sourceEntityId) : nullable(value.sourceEntityId, id);
    const sourceBinding = nullable(value.sourceBinding, binding);
    if (sourceBinding && (sourceBinding.sourceStoryId !== sourceStoryId || sourceBinding.sourceEntityId !== sourceEntityId))
      throw new Error('Phone 联系人来源与冻结引用不一致');
    return { ...common, spaceId, displayName: text(value.displayName, 256), avatarAssetId: nullable(value.avatarAssetId, asset),
      ...(value.sourceProfile && { sourceProfile: { name: text(value.sourceProfile.name, 256),
        profile: text(value.sourceProfile.profile ?? '', 1200), relation: text(value.sourceProfile.relation ?? '', 1200),
        avatarAssetId: nullable(value.sourceProfile.avatarAssetId, asset) } }),
      sourceStoryId, sourceType, sourceEntityId, sourceBinding, nameMappings: names(value.nameMappings),
      relationMode: oneOf(value.relationMode ?? 'story', ['story', 'stranger', 'custom']),
      relationNote: text(value.relationNote ?? ''), roleConnectionId: nullable(value.roleConnectionId, id) };
  }
  if (kind === 'thread') {
    const type = oneOf(value.type, ['private', 'group']);
    const memberIds = array(value.memberIds, id);
    const ownerIdentityId = id(value.ownerIdentityId);
    if (new Set(memberIds).size !== memberIds.length || !memberIds.includes(ownerIdentityId) ||
        memberIds.length < 2 || type === 'private' && memberIds.length !== 2)
      throw new Error('Phone 会话成员或所属身份无效');
    return { ...common, spaceId, type, memberIds, ownerIdentityId, title: text(value.title ?? '', 256),
      lastMessageId: nullable(value.lastMessageId, id), lastMessageAt: nullable(value.lastMessageAt, time),
      unreadCount: time(value.unreadCount ?? 0), pinnedAt: nullable(value.pinnedAt, time), roleConnectionId: nullable(value.roleConnectionId, id) };
  }
  if (kind === 'message') {
    const trigger = value.triggerMeta == null ? null : object(value.triggerMeta);
    return { ...common, spaceId, threadId: id(value.threadId), senderId: id(value.senderId),
      direction: oneOf(value.direction, ['incoming', 'outgoing', 'system']),
      narrativeTime: nullable(value.narrativeTime, t => text(t, 256)), createdAt: time(value.createdAt),
      type: text(value.type, 64), text: text(value.text ?? ''), replyToId: nullable(value.replyToId, id),
      media: mediaList(value.media), status: text(value.status, 64),
      ...(value.durationSeconds != null && { durationSeconds: time(value.durationSeconds) }),
      ...(value.amount != null && { amount: text(value.amount, 48) }),
      origin: oneOf(value.origin, ['user', 'reply', 'proactive', 'system']),
      ...(trigger && { triggerMeta: { triggerId: nullable(trigger.triggerId, id), anchorNodeId: nullable(trigger.anchorNodeId, id) } }) };
  }
  if (kind === 'post') {
    const platform = oneOf(value.platform, ['moments', 'weibo', 'rednote']);
    return { ...common, spaceId, platform, ...socialAuthor(value.author, value.actor), text: socialText(value.text ?? ''),
      media: platform === 'rednote' ? [] : mediaList(value.media, socialText), createdAt: time(value.createdAt),
      likes: array(value.likes ?? [], id, socialInteractionMax),
      comments: array(value.comments ?? [], comment, socialInteractionMax), ...postDetails(platform, value),
      ...(value.batchId && { batchId: id(value.batchId) }),
      ...(value.publishedAt != null && { publishedAt: time(value.publishedAt) }),
      ...(value.commentCount != null && { commentCount: time(value.commentCount) }),
      ...(value.likeCount != null && { likeCount: time(value.likeCount) }) };
  }
  throw new Error('Phone 记录类型不正确');
}

export function portablePhoneRows(entries) {
  const rows = new Map(entries.filter(([key]) => isPhoneKey(key)));
  if (rows.has(PHONE_META) && rows.get(PHONE_META)?.schemaVersion !== 1) throw new Error('Phone 存档版本不正确');
  const clean = new Map(rows.has(PHONE_META) ? [[PHONE_META, { schemaVersion: 1 }]] : []);
  for (const [key, value] of rows) {
    const kind = key.slice(PHONE_PREFIX.length).split('.')[0];
    if (kind === 'meta' || kind === 'host' || kind === 'index') continue;
    const record = normalizePhoneRecord(kind, value);
    if (key !== recordKey(kind, record)) throw new Error('Phone 存档键不匹配');
    clean.set(key, record);
    if (kind === 'space') {
      const host = hostKey(record.hostStoryId);
      if (clean.has(host)) throw new Error('Phone 宿主空间重复');
      clean.set(host, record.id);
    }
    if (kind === 'message' || kind === 'post') {
      const index = indexKey(kind, record);
      if (clean.has(index)) throw new Error('Phone 记录编号重复');
      clean.set(index, key);
    }
  }
  for (const [key, record] of clean) {
    const kind = key.slice(PHONE_PREFIX.length).split('.')[0];
    if (kind === 'space' && !clean.has(recordKey('contact', { spaceId: record.id, id: record.phoneIdentityId })))
      throw new Error('Phone 空间身份缺失');
    if (!memberKinds.includes(kind)) continue;
    if (!clean.has(identityKey(record.spaceId))) throw new Error('Phone 记录空间缺失');
    const contact = id => clean.has(recordKey('contact', { spaceId: record.spaceId, id }));
    const message = id => clean.get(clean.get(indexKey('message', { spaceId: record.spaceId, id })));
    if (kind === 'thread' && (record.memberIds.some(id => !contact(id)) ||
        (record.lastMessageId ? message(record.lastMessageId)?.threadId !== record.id ||
          message(record.lastMessageId)?.createdAt !== record.lastMessageAt : record.lastMessageAt !== null)))
      throw new Error('Phone 会话引用无效');
    if (kind === 'message') {
      const thread = clean.get(recordKey('thread', { spaceId: record.spaceId, id: record.threadId }));
      if (!thread?.memberIds.includes(record.senderId) || !contact(record.senderId) ||
          record.replyToId && message(record.replyToId)?.threadId !== record.threadId)
        throw new Error('Phone 消息引用无效');
    }
    if (kind === 'post' && [record.author, ...record.likes, ...record.comments.map(row => row.author),
      ...(record.visibleContactIds ?? []), ...(record.collectedBy ?? [])].some(id => id != null && !contact(id))) throw new Error('Phone 帖子引用无效');
  }
  return [...clean];
}
