import { connLabel, getConnections, getDefaultConnId } from '../state.js';
import { db } from '../db.js';
import { guessFormat, normalizeUrl, streamWithRetry } from '../api.js';
import { getRelay } from '../relay.js';
import { clearTask, getTask, resumeTask, startTask, stopTask } from '../background.js';
import { computeCost, normalizeUsage, recordUsage } from '../cost.js';
import { identityKey, normalizePhoneConnection, recordKey } from './model.js';

function phoneTaskKey(key) {
  if (typeof key !== 'string' || !key.trim()) throw new Error('Phone 任务编号无效');
  return 'phone.' + key;
}

function usable(connection) {
  if (typeof connection.model !== 'string' || !connection.model.trim() ||
      typeof connection.apiKey !== 'string' || !connection.apiKey.trim()) return false;
  try {
    const base = connection.baseUrl?.trim() || '';
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(base) && !/^https?:\/\//i.test(base)) return false;
    const endpoint = new URL(normalizeUrl(guessFormat(connection), base, connection));
    return ['http:', 'https:'].includes(endpoint.protocol) && !endpoint.username && !endpoint.password;
  } catch { return false; }
}

const describe = connection => ({ id: connection.id, label: connLabel(connection), model: connection.model });

const finishReasons = new Set(['stop', 'end_turn', 'stop_sequence', 'completed', 'length', 'max_tokens',
  'max_output_tokens', 'max_completion_tokens', 'content_filter', 'safety', 'blocked', 'prohibited_content',
  'recitation', 'refusal', 'tool_calls', 'function_call', 'pause_turn', 'error', 'other']);
function safeFinishReason(reason) {
  if (typeof reason !== 'string' || !reason.trim()) return null;
  const code = reason.trim().toLowerCase();
  return finishReasons.has(code) ? code : 'unknown';
}

async function selectConnection({ spaceId, threadId }) {
  const [space, thread, connections, defaultId] = await Promise.all([
    spaceId ? db.kvGet(identityKey(spaceId)) : null,
    spaceId && threadId ? db.kvGet(recordKey('thread', { spaceId, id: threadId })) : null,
    getConnections(),
    getDefaultConnId(),
  ]);
  const hostStoryId = space?.hostStoryId ?? null;
  // Resolve the other party from the persisted private thread. A contact ID
  // supplied by another feature never makes it a private conversation.
  const privateContactId = thread?.type === 'private'
    ? thread.memberIds.find(id => id !== thread.ownerIdentityId) : null;
  const [contact, story] = await Promise.all([
    space && privateContactId ? db.kvGet(recordKey('contact', { spaceId, id: privateContactId })) : null,
    hostStoryId ? db.get('stories', hostStoryId) : null,
  ]);
  const policy = normalizePhoneConnection(space?.apiConnection);
  const available = connections.filter(usable);
  const unavailable = [];
  const priorities = [
    ['thread', thread?.roleConnectionId],
    ['contact', contact?.roleConnectionId],
    ['phone', policy.mode === 'fixed' ? policy.connectionId : null],
    ['host', story?.connectionId],
    ['default', defaultId],
  ];
  for (const [source, id] of priorities) {
    if (!id) continue;
    const connection = available.find(item => item.id === id);
    if (connection) return { connection, source, unavailable, hostStoryId, policy };
    unavailable.push({ source, id });
  }
  return { connection: available[0] ?? null, source: available.length ? 'default' : null, unavailable, hostStoryId, policy };
}

const credentials = Symbol('Phone model credentials');

export function createPhoneApiAdapter({ images } = {}) {
  async function requireConnection(request) {
    const result = await adapter.resolveConnection(request, credentials);
    if (!result.connection) throw new Error('请先配置墨游 API 连接');
    return result;
  }
  const adapter = {
    images,
    async listConnections() {
      return (await getConnections()).filter(usable).map(describe);
    },
    async resolveConnection(input, access) {
      const result = await selectConnection(input);
      if (access === credentials) return result;
      const { connection, ...resolution } = result;
      return { ...resolution, connection: connection ? describe(connection) : null };
    },
    async streamText(request, { signal, onText, onProgress, singleRequest = false, reportCompletion = false } = {}) {
      const { connection: conn, hostStoryId } = await requireConnection(request);
      const { system, messages, maxTokens, requestId } = request;
      let sse = false, endMarker = false, eventReason;
      function completion(result, error) {
        const providerUsage = result?.usage ?? error?.usage;
        const count = providerUsage?.completion_tokens ?? providerUsage?.output_tokens ?? providerUsage?.candidatesTokenCount;
        const detail = typeof error?.detail === 'string' && ['empty', 'blocked', 'refusal'].includes(error.kind)
          ? /^结束原因：([\w-]{1,48})$/.exec(error.detail)?.[1] : null;
        return { sse, endMarker, reason: safeFinishReason(result?.finish ?? eventReason ?? detail),
          truncated: result?.truncated === true, flagged: result?.flagged === true,
          textChars: (result?.text ?? error?.partial ?? '').length, maxTokens,
          outputTokens: Number.isSafeInteger(count) && count >= 0 ? count : null };
      }
      let result;
      try {
        result = await streamWithRetry(conn, { system, messages, maxTokens, signal, onText, onProgress, direct: !singleRequest,
          ...(reportCompletion && { retainErrorUsage: true, onStreamEvent(event) {
            sse = true;
            if (event === null || event?.type === 'message_stop') endMarker = true;
            eventReason = event?.choices?.[0]?.finish_reason ?? event?.delta?.stop_reason ??
              event?.candidates?.[0]?.finishReason ?? eventReason;
          } }) }, { requestKind: '手机', storyId: hostStoryId ?? '', ...(singleRequest && { retries: 0, allowCompatibilityRetry: false }) });
      } catch (error) {
        if (reportCompletion) error.completion = completion(null, error);
        throw error;
      }
      const usage = normalizeUsage(result.usage, { outChars: result.text.length,
        inChars: (system?.length || 0) + messages.reduce((n, row) => n + row.content.length, 0) });
      const cost = computeCost(usage, result.route || conn);
      await recordUsage({ kind: '手机', storyId: hostStoryId ?? '', model: conn.model, usage, cost, requestId });
      return { text: result.text, usage, cost, ...(reportCompletion && { completion: completion(result) }) };
    },
    async startTextTask(key, request) {
      const { connection: conn, hostStoryId } = await requireConnection(request);
      if (!conn.viaRelay || !(await getRelay())?.on) throw new Error('请为这条连接启用服务器转发');
      const { system, messages, maxTokens } = request;
      return startTask(phoneTaskKey(key), { conn, system, messages, maxTokens, kind: '手机', storyId: hostStoryId ?? '' });
    },
    async generateText(key, request, { signal, resume = false, singleRequest = false, reportCompletion = false } = {}) {
      if (singleRequest) return adapter.streamText(request, { signal, singleRequest, reportCompletion });
      const existing = await getTask(phoneTaskKey(key));
      if (resume || ['done', 'pending', 'running'].includes(existing?.state)) {
        signal?.throwIfAborted();
        return phoneTaskResult(existing?.state === 'done' ? existing : await adapter.resumeTextTask(key));
      }
      const selection = await requireConnection(request);
      signal?.throwIfAborted();
      if (selection.connection.viaRelay && (await getRelay())?.on) {
        signal?.throwIfAborted();
        return phoneTaskResult(await adapter.startTextTask(key, request));
      }
      return adapter.streamText(request, { signal });
    },
    getTextTask: key => getTask(phoneTaskKey(key)),
    clearTextTask: key => clearTask(phoneTaskKey(key)),
    resumeTextTask: key => resumeTask(phoneTaskKey(key)),
    cancelTextTask: async key => { await stopTask(phoneTaskKey(key)); },
  };
  return adapter;
}

function phoneTaskResult(task) {
  if (task?.state === 'done') return { text: task.text, fromRelay: true };
  const error = new Error(task?.error || '还没有可接回的回复');
  error.canResume = task?.state === 'pending' || task?.state === 'running';
  throw error;
}
