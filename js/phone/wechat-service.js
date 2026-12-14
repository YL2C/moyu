// UI-independent message, proactive and Moments operations.
import { formatError, generatedJSON as json } from './generated-json.js';
import { isHiddenHostContact } from './model.js';

const stamp = () => crypto.randomUUID();
const clipped = (value, length = 1200) => typeof value === 'string' ? value.trim().slice(0, length) : '';
const mediaHint = description => ({ type: 'image', description, assetId: null, generationStatus: 'idle' });
export const previewMessage = message => message?.text || ({
  image: '[图片]', voice: '[语音]', packet: '[红包]', transfer: '[转账]',
}[message?.type] || '暂无消息');

function request(space, fields) {
  return { spaceId: space.id, ...fields };
}
async function castContext(context, host, contacts) {
  return Promise.all(contacts.map(async row => {
    const { frozenText, ...data } = await context.resolveContact({ host, contact: row });
    return { ...data, id: row.id, name: row.displayName, ...(frozenText && { frozenText: frozenText.slice(0, 1800) }) };
  }));
}
function roleContext(host, identity) {
  return { world: host?.title || '', protagonist: host?.protagonist?.name || '',
    identity: identity && { id: identity.id, name: identity.displayName }, recent: host?.recent || [], checkpoint: host?.checkpoint?.early?.slice(0, 1800) || '' };
}

export function makeOutgoing({ space, thread, body, replyToId, media = [], type = 'text', amount, durationSeconds }) {
  return { schemaVersion: 1, spaceId: space.id, threadId: thread.id, id: stamp(), senderId: thread.ownerIdentityId,
    direction: 'outgoing', type, text: body, replyToId, media, status: 'done', origin: 'user', createdAt: Date.now(),
    amount, durationSeconds };
}

const responseType = '按角色口吻回答。identity 是当前手机身份和本轮用户。relationMode 为 stranger 的角色把用户当作初遇的路人，不把宿主剧情或旧关系当作自己知道的事实。用自然口语连发短气泡，通常 2–4 条，一条只说一两句；群聊允许多人自然接话。仅返回 JSON 数组，1–4 条。每条含 senderId、text，可选 type（text/image/voice/packet/transfer）、description（图片占位）、durationSeconds、amount、replyToId。引用编号须来自对话。红包与转账为虚构展示，不涉及真实账款。';
function incoming(space, thread, output, contacts, history, reference, kind, serial) {
  const type = ['image', 'voice', 'packet', 'transfer'].includes(output.type) ? output.type : 'text';
  const text = clipped(output.text);
  const description = clipped(output.description, 300);
  const sender = contacts.find(contact => contact.id === output.senderId);
  if (!sender || !text && !(type === 'image' && description)) return null;
  return { schemaVersion: 1, id: kind + '-' + reference.id + '-' + serial, spaceId: space.id, threadId: thread.id,
    senderId: sender.id, direction: 'incoming', type, text, createdAt: reference.createdAt + serial + 1,
    replyToId: history.some(msg => msg.id === output.replyToId) ? output.replyToId : null,
    media: type === 'image' ? [mediaHint(description || text)] : [], status: 'done', origin: kind,
    durationSeconds: type === 'voice' && Number.isInteger(output.durationSeconds) ? Math.min(60, Math.max(1, output.durationSeconds)) : undefined,
    amount: clipped(output.amount, 32) || undefined,
    ...(kind === 'proactive' && { triggerMeta: { triggerId: reference.id, anchorNodeId: reference.anchorNodeId } }) };
}

export function replyTaskKey(spaceId, messageId) {
  return spaceId + '.reply.' + messageId;
}
export async function generateChatReply({ adapters, space, thread, reference, signal, resume = false, isReading = () => false }) {
  const { storage, api, context } = adapters;
  const contacts = (await Promise.all(thread.memberIds.filter(id => id !== thread.ownerIdentityId)
    .map(id => storage.read('contact', space.id, id)))).filter(Boolean);
  if (!contacts.length) throw new Error('会话没有可回复的联系人');
  const host = await context.readHost(space.hostStoryId);
  const cast = await castContext(context, host, contacts);
  const page = await storage.list('message', { spaceId: space.id, threadId: thread.id, reverse: true, limit: 28 }, signal);
  const history = page.items.filter(row => row.createdAt <= reference.createdAt || row.id === reference.id).slice().reverse();
  if (!history.some(row => row.id === reference.id)) history.push(reference);
  const identity = await storage.read('contact', space.id, thread.ownerIdentityId);
  const payload = { ...roleContext(host, identity), group: thread.type === 'group', cast,
    chat: history.map(row => ({ id: row.id, senderId: row.senderId, text: previewMessage(row).slice(0, 480),
      replyToId: row.replyToId })) };
  const key = replyTaskKey(space.id, reference.id);
  const response = await api.generateText(key, request(space, { requestId: key,
    threadId: thread.id,
    maxTokens: 1600, system: responseType, messages: [{ role: 'user', content: JSON.stringify(payload) }] }), { signal, resume });
  signal?.throwIfAborted();
  const parsed = json(response.text);
  if (!Array.isArray(parsed) || !parsed.length || parsed.length > 4) throw formatError('需要 1–4 条微信消息');
  const rows = parsed.map((item, index) => {
    if (!contacts.some(contact => contact.id === item?.senderId)) throw formatError('微信发信人不属于当前会话');
    if (typeof item.text === 'string' && item.text.trim().length > 300) throw formatError('单条微信消息太长，请改用短气泡');
    const row = incoming(space, thread, item, contacts, history, reference, 'reply', index);
    if (!row) throw formatError('微信消息缺少内容');
    return row;
  });
  await storage.appendMessages(rows, { incrementUnread: !isReading(), signal });
  return rows;
}

export async function triggerProactiveCheck({ adapters, space, signal, triggerId = stamp(), now = Date.now() }) {
  const { storage, context, api } = adapters;
  const page = await storage.list('contact', { spaceId: space.id, limit: 200 }, signal);
  const contacts = page.items.filter(row => row.id !== space.phoneIdentityId && !isHiddenHostContact(row, space)).slice(0, 50);
  if (!contacts.length) throw new Error('请先添加联系人');
  const host = await context.readHost(space.hostStoryId);
  const cast = await castContext(context, host, contacts);
  const identity = await storage.read('contact', space.id, space.phoneIdentityId);
  const key = space.id + '.proactive.' + triggerId;
  const output = json((await api.generateText(key, request(space, { requestId: key, maxTokens: 600,
    system: '判断当前是否有人会主动给用户发微信。用户是 identity 指定的手机身份。relationMode 为 stranger 的角色只以路人身份联系用户。返回 JSON null 或一个对象，含 senderId、text、可选 type、description。senderId 只能来自候选联系人。',
    messages: [{ role: 'user', content: JSON.stringify({ ...roleContext(host, identity), cast }) }] }), { signal })).text);
  signal?.throwIfAborted();
  if (output === null) return null;
  const sender = contacts.find(row => row.id === output?.senderId);
  if (!sender || !clipped(output.text) && !clipped(output.description)) throw new Error('主动来信没有有效的发信人或内容');
  const thread = await storage.ensurePrivateThread(space.id, sender.id, { ownerIdentityId: space.phoneIdentityId });
  const row = incoming(space, thread, output, contacts, [], { id: triggerId, createdAt: now, anchorNodeId: host?.nodeId }, 'proactive', 0);
  if (row) await storage.appendMessage(row, { incrementUnread: true, signal });
  return row;
}

export async function triggerMomentsReaction({ adapters, space, post, contactId, action, signal }) {
  const { storage, context, api } = adapters;
  const contact = await storage.read('contact', space.id, contactId);
  if (!contact || contact.id === space.phoneIdentityId) throw new Error('请选一位联系人');
  if (post && (post.visibility === 'private' && post.author !== contactId ||
      post.visibility === 'selected' && post.author !== contactId && !post.visibleContactIds.includes(contactId)))
    throw new Error('该角色看不到这条朋友圈');
  if (action === 'like' && post?.likes.includes(contactId)) return;
  const host = await context.readHost(space.hostStoryId);
  const [role] = await castContext(context, host, [contact]);
  const id = stamp();
  const key = space.id + '.moments.' + id;
  const identity = await storage.read('contact', space.id, space.phoneIdentityId);
  const payload = { ...roleContext(host, identity), role, action, post: post && { text: post.text, comments: post.comments.slice(-8) } };
  const result = json((await api.generateText(key, request(space, { requestId: key, maxTokens: 700,
    system: '以指定角色互动。只返回 JSON null（无需互动）或 {like:true,text:"评论或新动态",description:"可选图片描述"}。按 action 执行。',
    messages: [{ role: 'user', content: JSON.stringify(payload) }] }), { signal })).text);
  signal?.throwIfAborted();
  if (result === null) return false;
  if (!result || typeof result !== 'object' || Array.isArray(result)) throw formatError('朋友圈互动需要 JSON 对象');
  const text = clipped(result.text);
  const description = clipped(result.description, 300);
  if (action === 'post' && (text || description)) {
    return storage.put('post', { schemaVersion: 1, id, spaceId: space.id, author: contact.id,
      platform: 'moments', text, media: description ? [mediaHint(description)] : [], createdAt: Date.now() });
  } else if (post && (action === 'like' && result.like === true || action === 'comment' && text)) {
    await storage.interactWithPost(post, { author: contact.id, like: action === 'like' ? true : undefined,
      comment: action === 'comment' ? { id, text, createdAt: Date.now() } : undefined });
  } else if (action === 'like' && result.like === false) return false;
  else throw formatError('缺少角色互动内容');
  return true;
}

export async function syncSelection({ context, host, kind, rows, text, id = stamp() }) {
  return context.synchronize({ host, id, kind, text, sourceIds: rows.map(row => row.id) });
}
