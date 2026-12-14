import { db } from '../db.js';
import { PHONE_META, hostKey, identityKey, recordKey, indexKey, recordPrefix, normalizePhoneRecord, phoneImageField, isPhoneImageSlot, automaticImages, isHostContact, isHiddenHostContact } from './model.js';

function readOnly(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) readOnly(child);
    Object.freeze(value);
  }
  return value;
}

function requireIdentity(space, expected) {
  if (expected !== undefined && space.phoneIdentityId !== expected) throw new Error('手机身份已切换，请重新打开后再操作');
}

const requireValue = value => {
  if (!value) throw new Error('找不到本手机空间的数据');
  return value;
};
const contactKey = (spaceId, id) => recordKey('contact', { spaceId, id });
const threadKey = (spaceId, id) => recordKey('thread', { spaceId, id });
const pageKey = (kind, query) => JSON.stringify([query.spaceId, kind, query.threadId ?? null, query.cursor ?? null, query.limit ?? 50, query.reverse === true]);
async function stableId(prefix, source) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(source));
  return prefix + Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}
function privateThread(spaceId, id, owner, guest) {
  return normalizePhoneRecord('thread', { schemaVersion: 1, id, spaceId, type: 'private',
    ownerIdentityId: owner, memberIds: [owner, guest.id], title: guest.displayName });
}
const followsHost = row => Boolean(row.sourceProfile) || row.id.startsWith('host-card-') ||
  row.sourceType === 'protagonist' && !row.sourceBinding;

const postAuthors = row => [row.author, ...row.likes, ...row.comments.map(comment => comment.author),
  ...(row.visibleContactIds ?? []), ...(row.collectedBy ?? [])].filter(id => id != null);

export function createPhoneStorageAdapter({ context }) {
  const spaces = new Map();
  const pages = new Map();
  const observers = new Map();
  const imageInsertObservers = new Set();
  const bus = typeof window !== 'undefined' && typeof BroadcastChannel === 'function' ? new BroadcastChannel('moyu.phone.v1') : null;
  let revision = 0;
  let disposed = false;
  function invalidate(spaceId) {
    revision++;
    if (spaceId) spaces.delete(spaceId); else spaces.clear();
    for (const key of pages.keys()) if (!spaceId || JSON.parse(key)[0] === spaceId) pages.delete(key);
  }
  async function reload(spaceIds) {
    const stamp = revision;
    await Promise.all(spaceIds.map(async id => {
      const current = await db.kvGet(identityKey(id));
      if (!disposed && stamp === revision && current) spaces.set(id, readOnly(normalizePhoneRecord('space', current)));
    }));
  }
  function notify(spaceId, readyPostId) {
    for (const [id, set] of observers) if (!spaceId || id === spaceId)
      for (const callback of set) callback(readyPostId);
  }
  const onUpdate = ({ data }) => {
    const { spaceId, readyPostId } = typeof data === 'string' ? { spaceId: data } : data ?? {};
    if (typeof spaceId !== 'string') return;
    const warm = spaces.has(spaceId) || observers.has(spaceId);
    invalidate(spaceId);
    if (warm) void reload([spaceId]).catch(() => {}).finally(() => { if (!disposed) notify(spaceId, readyPostId); });
  };
  const onRestore = () => {
    const spaceIds = [...new Set([...spaces.keys(), ...observers.keys()])];
    invalidate(null);
    void reload(spaceIds).catch(() => {}).finally(() => { if (!disposed) notify(null); });
  };
  bus?.addEventListener('message', onUpdate);
  globalThis.window?.addEventListener('moyu:story-index-refresh', onRestore);

  async function warmPage(kind, query, signal) {
    const stamp = revision;
    const prefix = recordPrefix(kind, query.spaceId, query.threadId);
    const page = await db.kvPrefixPage(prefix, query);
    signal?.throwIfAborted();
    if (disposed || stamp !== revision) return;
    pages.set(pageKey(kind, query), readOnly({ items: page.items.map(([, record]) => record), nextCursor: page.nextCursor }));
  }
  async function warmSpace({ hostStoryId, signal }) {
    signal?.throwIfAborted();
    const mapping = hostKey(hostStoryId);
    let spaceId = await db.kvGet(mapping);
    if (!spaceId) {
      const host = await context.readHost(hostStoryId);
      if (hostStoryId && !host) throw new Error('找不到宿主故事');
      const candidate = crypto.randomUUID();
      const identity = crypto.randomUUID();
      const now = Date.now();
      const isProtagonist = !!host?.protagonist;
      const space = normalizePhoneRecord('space', { schemaVersion: 1, id: candidate, hostStoryId, phoneIdentityId: identity,
        timelineMode: hostStoryId ? 'story' : 'realtime', createdAt: now, updatedAt: now });
      const owner = normalizePhoneRecord('contact', { schemaVersion: 1, id: identity, spaceId: candidate,
        displayName: host?.protagonist?.name || '我', sourceType: isProtagonist ? 'protagonist' : 'custom',
        ...(isProtagonist && { sourceProfile: { name: host.protagonist.name } }),
        sourceStoryId: isProtagonist ? hostStoryId : null, sourceEntityId: isProtagonist ? 'protagonist' : null,
        relationMode: 'custom' });
      signal?.throwIfAborted();
      spaceId = await db.kvUpdate([mapping], stored => stored[mapping] ? { values: {}, result: stored[mapping] } :
        { values: { [mapping]: candidate, [identityKey(candidate)]: space, [contactKey(candidate, identity)]: owner,
          [PHONE_META]: { schemaVersion: 1 } }, result: candidate });
    }
    const stamp = revision;
    const [space] = await Promise.all([
      db.kvGet(identityKey(spaceId)),
      warmPage('contact', { spaceId }, signal),
      warmPage('thread', { spaceId }, signal),
    ]);
    signal?.throwIfAborted();
    if (!disposed && stamp === revision) spaces.set(spaceId, readOnly(normalizePhoneRecord('space', requireValue(space))));
    return spaceId;
  }

  async function commit(spaceId, reads, update) {
    const key = identityKey(spaceId);
    let space, inserted, changed, readyPostId;
    const result = await db.kvUpdate([...new Set([key, ...reads])], values => {
      requireValue(values[key]);
      const change = update(values);
      space = change.values[key] ?? values[key];
      inserted = change.inserted;
      readyPostId = change.readyPostId;
      changed = Object.keys(change.values).length > 0;
      return change;
    });
    if (disposed || !changed) return result;
    invalidate(spaceId);
    spaces.set(spaceId, readOnly(normalizePhoneRecord('space', space)));
    notify(spaceId, readyPostId);
    if (!disposed) bus?.postMessage(readyPostId ? { spaceId, readyPostId } : spaceId);
    for (const { kind, row } of inserted ? (Array.isArray(inserted) ? inserted : [inserted]) : []) {
      if (!automaticImages(space.prefs, row.platform ?? 'wechat')) continue;
      row[phoneImageField(row)].forEach((item, index) => {
        if (isPhoneImageSlot(item) && item.generationStatus === 'idle')
          for (const observer of imageInsertObservers) observer({ kind, spaceId, id: row.id,
            threadId: row.threadId, platform: row.platform, createdAt: row.createdAt, ratio: item.ratio, index });
      });
    }
    return result;
  }

  async function imageUpdate(ref, update) {
    const { kind, spaceId, index } = ref;
    if (!['message', 'post'].includes(kind) || !Number.isInteger(index) || index < 0) throw new Error('图片槽位无效');
    const key = recordKey(kind, ref);
    return commit(spaceId, [key], values => {
      const row = values[key];
      const field = phoneImageField(row);
      const item = row?.[field]?.[index];
      const next = isPhoneImageSlot(item) && update(item, values[identityKey(spaceId)]);
      if (!next) return { values: {}, result: null };
      const media = row[field].map((original, position) => position === index ? next : original);
      const saved = normalizePhoneRecord(kind, { ...row, [field]: media });
      const result = saved[field][index];
      return { values: { [key]: saved }, result,
        ...(kind === 'post' && result.assetId && result.assetId !== item.assetId && { readyPostId: saved.id }) };
    });
  }

  async function syncHostContacts(space, signal) {
    if (!space?.hostStoryId || !context.hostContacts) return;
    const sources = await context.hostContacts(space.hostStoryId);
    if (!sources.length) return;
    const seen = new Map();
    let cursor = null;
    do {
      const page = await db.kvPrefixPage(recordPrefix('contact', space.id), { cursor, limit: 200 });
      for (const [, contact] of page.items) {
        if (!isHostContact(contact, space)) continue;
        const prior = seen.get(contact.sourceEntityId);
        if (!prior || !followsHost(prior) && followsHost(contact)) seen.set(contact.sourceEntityId, contact);
      }
      cursor = page.nextCursor;
    } while (cursor);
    const candidates = await Promise.all(sources.map(async row => {
      const id = seen.get(row.sourceEntityId)?.id ?? await stableId('host-card-', row.sourceEntityId);
      return normalizePhoneRecord('contact', { ...row, schemaVersion: 1, id, spaceId: space.id,
        sourceStoryId: space.hostStoryId, relationMode: 'story' });
    }));
    signal?.throwIfAborted();
    return commit(space.id, candidates.map(row => contactKey(space.id, row.id)), values => {
      signal?.throwIfAborted();
      const latest = values[identityKey(space.id)];
      const updated = {};
      if (latest.hostStoryId !== space.hostStoryId) return { values: updated };
      for (const row of candidates) {
        const key = contactKey(space.id, row.id);
        if (isHiddenHostContact(row, latest)) continue;
        const prior = values[key];
        if (!prior) {
          updated[key] = row;
          continue;
        }
        if (!isHostContact(prior, latest) || !followsHost(prior)) continue;
        const oldName = prior.sourceProfile?.name ?? prior.sourceBinding?.profileAtFreeze?.match(/^【角色卡·([^】]+)】/u)?.[1];
        const next = normalizePhoneRecord('contact', { ...prior,
          displayName: prior.displayName === oldName ? row.displayName : prior.displayName,
          sourceProfile: row.sourceProfile, sourceBinding: row.sourceBinding });
        if (JSON.stringify(next) !== JSON.stringify(prior)) updated[key] = next;
      }
      return { values: updated };
    });
  }

  async function appendMessages(messages, { incrementUnread = false, signal, proactive } = {}) {
    if (!messages.length) return;
    const rows = messages.map(message => normalizePhoneRecord('message', message));
    const { spaceId, threadId } = rows[0];
    const thread = threadKey(spaceId, threadId);
    const keys = [thread];
    if (proactive) keys.push(contactKey(spaceId, proactive.owner), contactKey(spaceId, proactive.sender));
    const writes = rows.map(row => {
      if (row.spaceId !== spaceId || row.threadId !== threadId) throw new Error('批次聊天会话不一致');
      const key = recordKey('message', row);
      const index = indexKey('message', row);
      const sender = contactKey(spaceId, row.senderId);
      const reply = row.replyToId ? indexKey('message', { spaceId, id: row.replyToId }) : null;
      keys.push(key, index, sender, ...(reply ? [reply] : []));
      return { row, key, index, sender, reply };
    });
    return commit(spaceId, keys, values => {
      signal?.throwIfAborted();
      let prior = values[thread];
      if (proactive) {
        const space = values[identityKey(spaceId)];
        requireIdentity(space, proactive.owner);
        requireValue(values[contactKey(spaceId, proactive.owner)]);
        const guest = requireValue(values[contactKey(spaceId, proactive.sender)]);
        if (isHiddenHostContact(guest, space)) throw new Error('发信人已从通讯录隐藏');
        prior ??= privateThread(spaceId, threadId, proactive.owner, guest);
        if (prior.type !== 'private' || prior.ownerIdentityId !== proactive.owner) throw new Error('主动来信会话身份不一致');
      }
      requireValue(prior);
      const updated = { ...prior };
      const result = {};
      const inserted = [];
      for (const { row, key, index, sender, reply } of writes) {
        if (row.direction === 'outgoing') {
          requireIdentity(values[identityKey(spaceId)], prior.ownerIdentityId);
          if (row.senderId !== prior.ownerIdentityId) throw new Error('发言身份不属于该会话');
        }
        requireValue(values[sender]);
        if (!prior.memberIds.includes(row.senderId)) throw new Error('发言人不属于该会话');
        if (reply && !(result[reply] ?? values[reply])?.startsWith(recordPrefix('message', spaceId, threadId)))
          throw new Error('引用的消息不属于该会话');
        const existing = result[index] ?? values[index];
        if (existing === key) continue;
        if (existing) throw new Error('Phone 消息编号已用于其他记录');
        if (updated.lastMessageAt === null || row.createdAt > updated.lastMessageAt ||
          row.createdAt === updated.lastMessageAt && key > recordKey('message', { ...row, id: updated.lastMessageId })) {
          updated.lastMessageAt = row.createdAt;
          updated.lastMessageId = row.id;
        }
        updated.unreadCount += Number(incrementUnread === true);
        result[key] = row;
        result[index] = key;
        inserted.push({ kind: 'message', row });
      }
      if (inserted.length) result[thread] = updated;
      return { values: result, result: updated, inserted };
    });
  }

  return {
    warmSpace, warmPage, syncHostContacts, appendMessages,
    async appendProactiveMessages(spaceId, owner, sender, rows, signal) {
      if (owner === sender) throw new Error('发信人不能是当前手机身份');
      const threadId = await stableId('private-', JSON.stringify([owner, sender]));
      const messages = rows.map(row => ({ ...row, spaceId, threadId, senderId: sender }));
      await appendMessages(messages, { incrementUnread: true, signal, proactive: { owner, sender } });
      return messages;
    },
    async setHostContactHidden(spaceId, contactId, hidden) {
      const target = contactKey(spaceId, contactId);
      const key = identityKey(spaceId);
      return commit(spaceId, [target], values => {
        const space = values[key];
        const contact = requireValue(values[target]);
        if (!isHostContact(contact, space)) throw new Error('只能隐藏宿主故事角色');
        if (space.phoneIdentityId === contactId && hidden) throw new Error('请先切换手机身份');
        const ids = new Set(space.hiddenHostCards ?? []);
        if (hidden) ids.add(contact.sourceEntityId);
        else ids.delete(contact.sourceEntityId);
        return { values: { [key]: { ...space, hiddenHostCards: [...ids] } } };
      });
    },
    async putCommunityBatch({ spaceId, identity, platform, batchId, posts, hot, signal }) {
      if (!posts.length) throw new Error('社区帖子批次为空');
      const rows = posts.map(post => normalizePhoneRecord('post', { ...post, spaceId, platform, batchId }));
      const keys = rows.flatMap(row => [recordKey('post', row), indexKey('post', row)]);
      if (new Set(keys).size !== keys.length) throw new Error('社区帖子编号重复');
      const refs = [...new Set([identity, ...rows.flatMap(postAuthors)])].map(id => contactKey(spaceId, id));
      const spaceKey = identityKey(spaceId);
      return commit(spaceId, [...keys, ...refs], values => {
        signal?.throwIfAborted();
        for (const key of refs) requireValue(values[key]);
        if (keys.some(key => values[key])) throw new Error('这个社区批次已保存');
        const output = {};
        rows.forEach((row, i) => {
          output[keys[i * 2]] = row;
          output[keys[i * 2 + 1]] = keys[i * 2];
        });
        if (hot) output[spaceKey] = normalizePhoneRecord('space', { ...values[spaceKey], weiboHot: { batchId, entries: hot } });
        return { values: output, result: rows, inserted: rows.map(row => ({ kind: 'post', row })) };
      });
    },
    subscribeNewImageSlots(listener) {
      imageInsertObservers.add(listener);
      return () => imageInsertObservers.delete(listener);
    },
    async readImageSlot(ref) {
      const row = await db.kvGet(recordKey(ref.kind, ref));
      return row?.[phoneImageField(row)]?.[ref.index] ?? null;
    },
    beginImageGeneration(ref, { attemptId, startedAt, aspectRatio, automatic }) {
      return imageUpdate(ref, (item, space) => {
        const idle = item.generationStatus === 'idle' || item.generationStatus === 'placeholder' || item.generationStatus === null;
        if (item.assetId || (automatic ? !idle || !automaticImages(space.prefs, ref.platform ?? 'wechat') : !idle && item.generationStatus !== 'error')) return null;
        return { ...item, generationStatus: 'generating', generationAttemptId: attemptId, generationStartedAt: startedAt, generationAspectRatio: aspectRatio };
      });
    },
    finishImageGeneration(ref, attemptId, { assetId, error, width, height, signal }) {
      return imageUpdate(ref, item => {
        if (item.generationStatus !== 'generating' || item.generationAttemptId !== attemptId || signal?.aborted) return null;
        const ratio = Number.isInteger(width) && width > 0 && Number.isInteger(height) && height > 0 ? width / height : item.ratio;
        return assetId ? { ...item, assetId, ratio, generationStatus: 'ready' }
          : { ...item, assetId: null, generationStatus: 'error', generationError: error };
      });
    },
    async read(kind, spaceId, id) {
      if (kind === 'contact' || kind === 'thread') return await db.kvGet(recordKey(kind, { spaceId, id }), null);
      const key = await db.kvGet(indexKey(kind, { spaceId, id }));
      return key ? db.kvGet(key, null) : null;
    },
    async list(kind, query, signal) {
      const page = await db.kvPrefixPage(recordPrefix(kind, query.spaceId, query.threadId), query);
      signal?.throwIfAborted();
      return readOnly({ items: page.items.map(([, record]) => record), nextCursor: page.nextCursor });
    },
    async interactWithPost(post, { author, like, comment, collect, expectedIdentity }) {
      const key = recordKey('post', post);
      const authorKey = contactKey(post.spaceId, author);
      return commit(post.spaceId, [key, authorKey], values => {
        requireIdentity(values[identityKey(post.spaceId)], expectedIdentity);
        requireValue(values[authorKey]);
        const current = requireValue(values[key]);
        if (current.platform === 'moments' && current.author !== author &&
            (current.visibility === 'private' || current.visibility === 'selected' && !current.visibleContactIds.includes(author)))
          throw new Error('这条朋友圈不可互动');
        let likes = current.likes;
        if (like === true) likes = [...new Set([...likes, author])];
        if (like === false) likes = likes.filter(id => id !== author);
        if (comment?.replyToId && !current.comments.some(row => row.id === comment.replyToId))
          throw new Error('这条评论已不可回复');
        const comments = comment && !current.comments.some(row => row.id === comment.id)
          ? [...current.comments, { ...comment, author }] : current.comments;
        let collection;
        if (typeof collect === 'boolean') {
          if (current.platform !== 'rednote') throw new Error('只有小红书笔记支持收藏');
          const prior = current.collectedBy ?? [];
          const has = prior.includes(author);
          if (has !== collect) collection = {
            collectedBy: collect ? [...prior, author] : prior.filter(id => id !== author),
            collectCount: Math.max(0, current.collectCount + (collect ? 1 : -1)),
          };
        }
        const updated = normalizePhoneRecord('post', { ...current, likes, comments, ...collection,
          ...(comments !== current.comments && current.commentCount != null &&
            { commentCount: Math.max(current.commentCount, current.comments.length) + 1 }) });
        return { values: { [key]: updated }, result: updated };
      });
    },
    async repostWeibo(post, { author, text, id, createdAt }) {
      const { spaceId } = post;
      const sourceKey = recordKey('post', post);
      const authorKey = contactKey(spaceId, author);
      const row = normalizePhoneRecord('post', { schemaVersion: 1, platform: 'weibo', spaceId,
        id, createdAt, author, text, repostOf: post.id });
      const key = recordKey('post', row);
      const index = indexKey('post', row);
      return commit(spaceId, [sourceKey, authorKey, key, index], values => {
        requireIdentity(values[identityKey(spaceId)], author);
        requireValue(values[authorKey]);
        const source = requireValue(values[sourceKey]);
        if (source.platform !== 'weibo' || sourceKey === key) throw new Error('这条微博不可转发');
        if (values[index] === key && values[key]?.repostOf === source.id && values[key].author === author)
          return { values: {}, result: values[key] };
        if (values[index] || values[key]) throw new Error('Phone 帖子编号已用于其他记录');
        return { values: { [sourceKey]: { ...source, reposts: source.reposts + 1 }, [key]: row, [index]: key }, result: row };
      });
    },
    async switchIdentity(spaceId, contactId) {
      const target = contactKey(spaceId, contactId);
      const key = identityKey(spaceId);
      return commit(spaceId, [target], values => {
        requireValue(values[target]);
        const space = { ...values[key], phoneIdentityId: contactId, updatedAt: Date.now() };
        return { values: { [key]: space }, result: space };
      });
    },
    async createIdentity(spaceId, displayName) {
      if (!displayName.trim()) throw new Error('请输入马甲名称');
      const contact = normalizePhoneRecord('contact', { schemaVersion: 1, spaceId, id: crypto.randomUUID(),
        displayName: displayName.trim(), sourceType: 'custom', relationMode: 'custom' });
      const key = identityKey(spaceId);
      return commit(spaceId, [], values => {
        const space = { ...values[key], phoneIdentityId: contact.id, updatedAt: Date.now() };
        return { values: { [key]: space, [contactKey(spaceId, contact.id)]: contact }, result: space };
      });
    },
    async ensurePrivateThread(spaceId, contactId, { ownerIdentityId, expectedIdentity } = {}) {
      const current = requireValue(await db.kvGet(identityKey(spaceId)));
      const owner = ownerIdentityId ?? current.phoneIdentityId;
      if (contactId === owner) throw new Error('请选择一位联系人');
      const id = await stableId('private-', JSON.stringify([owner, contactId]));
      const key = threadKey(spaceId, id);
      const refs = [contactKey(spaceId, owner), contactKey(spaceId, contactId)];
      return commit(spaceId, [key, ...refs], values => {
        requireIdentity(values[identityKey(spaceId)], expectedIdentity);
        if (values[key]) return { values: {}, result: values[key] };
        const row = privateThread(spaceId, id, owner, requireValue(values[refs[1]]));
        requireValue(values[refs[0]]);
        return { values: { [key]: row }, result: row };
      });
    },
    getSpace: id => spaces.get(id),
    async readSpace(id) {
      const space = await db.kvGet(identityKey(id));
      return space ? readOnly(normalizePhoneRecord('space', space)) : null;
    },
    getPage: (kind, query) => pages.get(pageKey(kind, query)),
    subscribe(spaceId, listener) {
      const set = observers.get(spaceId) ?? new Set();
      observers.set(spaceId, set);
      set.add(listener);
      return () => { set.delete(listener); if (!set.size) observers.delete(spaceId); };
    },
    async updateSpace(id, patch) {
      const key = identityKey(id);
      return commit(id, [], values => {
        const prior = values[key];
        const space = normalizePhoneRecord('space', { ...prior,
          wallpaperAssetId: Object.hasOwn(patch, 'wallpaperAssetId') ? patch.wallpaperAssetId : prior.wallpaperAssetId,
          apiConnection: Object.hasOwn(patch, 'apiConnection') ? patch.apiConnection : prior.apiConnection,
          timelineMode: patch.timelineMode ?? prior.timelineMode, prefs: patch.prefs ? { ...prior.prefs, ...patch.prefs } : prior.prefs, updatedAt: Date.now() });
        return { values: { [key]: space }, result: space };
      });
    },
    async put(kind, record, { expectedIdentity, preserveDisplayName } = {}) {
      if (!['contact', 'thread', 'post'].includes(kind)) throw new Error('请使用专用 Phone 写入方法');
      const row = normalizePhoneRecord(kind, record);
      const key = recordKey(kind, row);
      const contacts = kind === 'thread' ? row.memberIds : kind === 'post'
        ? postAuthors(row) : [];
      const refs = contacts.map(id => contactKey(row.spaceId, id));
      const index = kind === 'post' ? indexKey(kind, row) : null;
      return commit(row.spaceId, [key, ...refs, ...(index ? [index] : [])], values => {
        requireIdentity(values[identityKey(row.spaceId)], expectedIdentity);
        for (const ref of refs) requireValue(values[ref]);
        const contact = kind === 'contact' && values[key];
        if (contact?.sourceProfile) {
          row.sourceProfile = contact.sourceProfile;
          row.sourceBinding = contact.sourceBinding;
          if (preserveDisplayName) row.displayName = contact.displayName;
        }
        if (index && values[index] && values[index] !== key) throw new Error('Phone 帖子时间不能改变');
        if (kind === 'thread') {
          const previous = values[key];
          if (previous && (previous.ownerIdentityId !== row.ownerIdentityId || previous.type !== row.type))
            throw new Error('不能更改会话身份或类型');
          if (previous && previous.memberIds.some(id => !row.memberIds.includes(id)))
            throw new Error('会话历史仍可能引用这些成员');
          row.lastMessageId = previous?.lastMessageId ?? null;
          row.lastMessageAt = previous?.lastMessageAt ?? null;
          row.unreadCount = previous?.unreadCount ?? 0;
        }
        return { values: { [key]: row, ...(index && { [index]: key }) }, result: row,
          inserted: kind === 'post' && !values[key] ? { kind, row } : null };
      });
    },
    appendMessage: (message, options) => appendMessages([message], options),
    async markRead(spaceId, threadId, { expectedIdentity } = {}) {
      const key = threadKey(spaceId, threadId);
      await commit(spaceId, [key], values => {
        requireIdentity(values[identityKey(spaceId)], expectedIdentity);
        return { values: { [key]: { ...requireValue(values[key]), unreadCount: 0 } } };
      });
    },
    dispose() {
      disposed = true;
      bus?.close();
      globalThis.window?.removeEventListener('moyu:story-index-refresh', onRestore);
      observers.clear();
      imageInsertObservers.clear();
      invalidate(null);
    },
  };
}
