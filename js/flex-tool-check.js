import { guessFormat, normalizeUrl } from './api.js';
import { getRelay, relayFetch } from './relay.js';

const NAME = 'search_memory';
const QUERY = '蓝色纸鹤';
const TOOLS = [{ type: 'function', function: {
  name: NAME,
  description: 'Return a synthetic value when testing the specified phrase.',
  parameters: { type: 'object', properties: { queries: { type: 'array', items: { type: 'string' } } },
    required: ['queries'], additionalProperties: false },
} }];

export function canCheckFlexTools(conn) {
  return !!conn?.apiKey && guessFormat(conn) === 'openai' && /(?:^|\/)gpt-5\.6-sol:flex$/i.test(conn.model || '');
}

async function readCompletion(response) {
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new Error(`接口返回 HTTP ${response.status}`);
  }
  if (!response.headers.get('content-type')?.includes('text/event-stream')) {
    const result = await response.json();
    if (result.error) throw new Error('接口返回了错误');
    return result.choices?.[0]?.message ?? {};
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const tools = new Map();
  let content = '';
  let pending = '';
  function readLine(line) {
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') return;
    let event;
    try { event = JSON.parse(data); }
    catch { throw new Error('接口返回了无法读取的流式数据'); }
    if (event.error) throw new Error('接口返回了流式错误');
    const delta = event.choices?.[0]?.delta;
    if (typeof delta?.content === 'string') content += delta.content;
    for (const part of delta?.tool_calls || []) {
      const index = part.index ?? 0;
      const call = tools.get(index) ?? { id: '', type: 'function', function: { name: '', arguments: '' } };
      if (part.id) call.id ||= part.id;
      if (part.type) call.type = part.type;
      if (part.function?.name) call.function.name += part.function.name;
      if (part.function?.arguments) call.function.arguments += part.function.arguments;
      tools.set(index, call);
    }
  }
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      pending += decoder.decode(next.value, { stream: true });
      const lines = pending.split('\n');
      pending = lines.pop();
      for (const line of lines) readLine(line);
    }
    readLine(pending + decoder.decode());
  } finally {
    await reader.cancel().catch(() => {});
  }
  return { content, tool_calls: [...tools.values()] };
}

export async function checkFlexTools(conn, { signal, onPhase = () => {} } = {}) {
  if (!canCheckFlexTools(conn)) throw new Error('请在 5.6 Flex 的 OpenAI 兼容连接上运行检测。');
  const config = conn.viaRelay ? await getRelay() : null;
  const viaRelay = !!config?.on;
  const stream = conn.stream !== false;
  const url = normalizeUrl('openai', conn.baseUrl);
  const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + conn.apiKey };
  const request = async (messages, toolChoice) => {
    const controller = new AbortController();
    const abort = () => controller.abort('stop');
    const timer = setTimeout(() => controller.abort('timeout'), 90_000);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    try {
      const init = { method: 'POST', headers, signal: controller.signal, redirect: 'error',
        body: JSON.stringify({ model: conn.model, messages, stream, max_completion_tokens: 256,
          reasoning_effort: 'low', tools: TOOLS, tool_choice: toolChoice, parallel_tool_calls: false }) };
      return await readCompletion(await (viaRelay ? relayFetch(url, init, { config }) : fetch(url, init)));
    } catch (error) {
      if (controller.signal.reason === 'stop') throw new Error('检测已停止');
      if (controller.signal.reason === 'timeout') throw new Error('本阶段 90 秒内未完成');
      if (error.message?.startsWith('接口返回')) throw error;
      throw new Error(error.status ? `连接返回 HTTP ${error.status}` : '连接中断或响应无法读取');
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    }
  };
  const messages = [{ role: 'user', content: `这是工具协议测试。请先用 search_memory 查找「${QUERY}」，收到工具结果后，只输出其中的 code。` }];
  onPhase('call');
  const first = await request(messages, 'auto');
  const [call] = first.tool_calls || [];
  let args;
  try { args = JSON.parse(call?.function?.arguments); } catch {}
  if (first.tool_calls?.length !== 1 || !call?.id || call.type !== 'function' || call.function?.name !== NAME ||
      !Array.isArray(args?.queries) || args.queries.length !== 1 || args.queries[0] !== QUERY) {
    throw new Error('没有收到可用的工具调用');
  }
  onPhase('result');
  const code = 'moyu-' + crypto.randomUUID().slice(0, 8);
  const second = await request([...messages, { role: 'assistant', content: first.content || null, tool_calls: [call] },
    { role: 'tool', tool_call_id: call.id, content: JSON.stringify({ code }) }], 'none');
  if (typeof second.content !== 'string' || !second.content.includes(code)) throw new Error('没有收到基于工具结果的回复');
  return { viaRelay, stream };
}
