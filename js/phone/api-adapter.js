import { getConnections, resolveConnection } from '../state.js';
import { db } from '../db.js';
import { streamWithRetry } from '../api.js';
import { getRelay } from '../relay.js';
import { getTask, resumeTask, startTask, stopTask } from '../background.js';
import { computeCost, normalizeUsage, recordUsage } from '../cost.js';

function phoneTaskKey(key) {
  if (typeof key !== 'string' || !key.trim()) throw new Error('Phone 任务编号无效');
  return 'phone.' + key;
}
async function connection(request) {
  const id = request.connectionId || request.roleConnectionId;
  const story = request.hostStoryId ? await db.get('stories', request.hostStoryId) : null;
  const conn = (id && (await getConnections()).find(item => item.id === id)) || await resolveConnection(story);
  if (!conn) throw new Error('请先配置墨游 API 连接');
  return conn;
}
// Adapter methods are available for later Phone screens. Step 0 never calls them from its routes.
export function createPhoneApiAdapter() {
  return {
    async streamText(request, { signal, onText, onProgress } = {}) {
      const conn = await connection(request);
      const { system, messages, maxTokens, hostStoryId, requestId } = request;
      const result = await streamWithRetry(conn, { system, messages, maxTokens, signal, onText, onProgress, direct: true },
        { requestKind: '手机', storyId: hostStoryId ?? '' });
      const usage = normalizeUsage(result.usage, { outChars: result.text.length,
        inChars: (system?.length || 0) + messages.reduce((n, row) => n + row.content.length, 0) });
      const cost = computeCost(usage, result.route || conn);
      await recordUsage({ kind: '手机', storyId: hostStoryId ?? '', model: conn.model, usage, cost, requestId });
      return { text: result.text, usage, cost };
    },
    async startTextTask(key, request) {
      const conn = await connection(request);
      if (!conn.viaRelay || !(await getRelay())?.on) throw new Error('请为这条连接启用服务器转发');
      const { system, messages, maxTokens, hostStoryId } = request;
      return startTask(phoneTaskKey(key), { conn, system, messages, maxTokens, kind: '手机', storyId: hostStoryId ?? '' });
    },
    getTextTask: key => getTask(phoneTaskKey(key)),
    resumeTextTask: key => resumeTask(phoneTaskKey(key)),
    cancelTextTask: async key => { await stopTask(phoneTaskKey(key)); },
  };
}
