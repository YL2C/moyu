// 浏览器直连与 relay 共用。只在生成接口明确返回 HTTP 429 时切换。
export const MAX_ATTEMPTS = 3;
export const COOLDOWN_MS = 120_000;

export function vertexEndpoint(value) {
  let url;
  try { url = new URL(value); } catch { return false; }
  const match = url.pathname.match(/^\/v1\/projects\/[\w.-]+\/locations\/([a-z0-9-]+)\/endpoints\/openapi\/chat\/completions$/);
  if (!match || url.protocol !== 'https:' || url.port || url.username || url.password || url.search || url.hash) return false;
  const region = match[1];
  const host = region === 'global' ? 'aiplatform.googleapis.com'
    : ['us', 'eu'].includes(region) ? `aiplatform.${region}.rep.googleapis.com` : `${region}-aiplatform.googleapis.com`;
  return url.hostname === host;
}

export function limitInfo(raw, retryAfter, now) {
  const hard = /billing|insufficient[_ ](?:funds|quota)|daily|per[ _-]?day|quota[_ ]?value["\s:]*0\b|permission_denied|额度用尽|欠费/i.test(raw);
  let delay = 0;
  if (retryAfter) {
    const seconds = Number(retryAfter);
    delay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryAfter) - now;
  }
  const google = raw.match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/);
  return { hard, delay: Math.max(0, delay || 0, google ? Number(google[1]) * 1000 : 0) };
}

function pause(ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, ms);
    function abort() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
}

// 路由已按偏好排序。新线路立即接替，只在无新线路可用时等待后重试最后一条。
export async function tryVertex(routes, send, readLimit, {
  signal, report, now = Date.now, retryMs = 10_000, maxAttempts = MAX_ATTEMPTS,
}) {
  const attempts = [];
  for (let i = 0; i < Math.min(maxAttempts, MAX_ATTEMPTS); i++) {
    signal.throwIfAborted();
    const route = routes[Math.min(i, routes.length - 1)];
    const attempt = { slot: route.slot, status: 0 };
    attempts.push(attempt);
    report({ attempts });
    const response = await send(route);
    attempt.status = response.statusCode ?? response.status;
    if (attempt.status !== 429) {
      report({ attempts });
      return response;
    }
    const { raw, retryAfter, replay } = await readLimit(response);
    const at = now();
    const { hard, delay } = limitInfo(raw, retryAfter, at);
    attempt.coolUntil = at + Math.max(COOLDOWN_MS, delay);
    const wait = i + 1 < routes.length ? 0 : Math.max(retryMs, delay);
    if (hard || i + 1 >= maxAttempts || i + 1 >= MAX_ATTEMPTS || wait > 120_000) {
      report({ attempts, exhausted: !hard, hard });
      return replay;
    }
    report(wait ? { attempts, waitUntil: at + wait } : { attempts });
    if (wait) {
      await pause(wait, signal);
    }
  }
}
