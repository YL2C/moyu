// 只有页面能读取连接及私钥。交给 relay 的候选只含序号、生成地址和短期令牌。
import { db } from './db.js';
import { parseServiceAccount, resolveVertex, vertexBaseUrl } from './vertex.js';
import { APP_VERSION, menu } from './util.js';
import { tryVertex, vertexEndpoint } from '../server/vertex-policy.mjs';

export const modelId = model => String(model || '').trim().replace(/^google\//, '');
export const slotName = slot => 'ABCD'[slot] || '—';

export function sameVertexModel(primary, other) {
  return other?.format === 'vertex' && other.id !== primary.id && !!modelId(primary.model) &&
    modelId(primary.model) === modelId(other.model);
}

const cooldownKey = route => 'moyu.vertex.cool.' + JSON.stringify([route.id, route.model, route.region]);
function cooling(route) {
  try { return Number(localStorage.getItem(cooldownKey(route))) > Date.now(); }
  catch { return false; }
}

function snapshot(conn, slot) {
  const { id, region = 'global', model, priceMode, pricePerCall, priceIn, priceOut, priceCache, priceCacheWrite, currency } = conn;
  return { slot, id, region, model, priceMode, pricePerCall, priceIn, priceOut, priceCache, priceCacheWrite, currency };
}

export async function prepareRoutes(primary, signal, backgroundRetry = false) {
  const ids = Array.isArray(primary.vertexBackups) ? primary.vertexBackups.slice(0, 3) : [];
  const list = ids.length ? await db.all('connections') : [];
  const candidates = [primary, ...ids.map(id => list.find(c => c.id === id))];
  const seen = new Set();
  const routes = [];
  for (const [slot, conn] of candidates.entries()) {
    if (slot && (!sameVertexModel(primary, conn) || !conn.apiKey)) continue;
    const info = snapshot(conn, slot);
    if (!backgroundRetry && cooling(info)) continue;
    try {
      const sa = parseServiceAccount(conn.apiKey);
      const url = vertexBaseUrl(sa, conn.region) + '/chat/completions';
      if (!slot && !vertexEndpoint(url)) return null; // 旧连接指定的自定义 API 地址。
      if (!vertexEndpoint(url) || seen.has(url)) continue;
      seen.add(url);
      routes.push({ slot, info, conn, url });
    } catch (error) {
      if (!slot) throw error;
    }
  }
  if (!routes.length) return [];
  const tokens = new Map();
  const getToken = async conn => {
    const ctrl = new AbortController();
    const abort = () => ctrl.abort();
    const timer = setTimeout(abort, 12_000);
    signal?.addEventListener('abort', abort, { once: true });
    try {
      signal?.throwIfAborted();
      return (await resolveVertex(conn, ctrl.signal, backgroundRetry ? 32 * 60 : undefined)).apiKey;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    }
  };
  const prepared = await Promise.all(routes.map(async route => {
    try {
      const key = route.conn.apiKey;
      if (!tokens.has(key)) tokens.set(key, getToken(route.conn));
      return { slot: route.slot, info: route.info, url: route.url, token: await tokens.get(key) };
    } catch (error) {
      if (signal?.aborted || !route.slot) throw error;
      return null;
    }
  }));
  return prepared.filter(Boolean);
}

export function reportRoute(stats, trace, relay, onProgress) {
  if (relay && /^\d+\.\d+\.\d+$/.test(relay.version)) {
    stats.relay = { version: relay.version, running: Number(relay.running), cached: Number(relay.cached) };
  }
  if (!Array.isArray(trace?.attempts)) return;
  const attempts = trace.attempts.slice(-8).filter(a => Number.isInteger(a?.slot) && a.slot >= 0 && a.slot < 4);
  if (!attempts.length) return;
  stats.attempts = attempts.map(({ slot, status }) => ({ slot, status: Number(status) || 0 }));
  stats.retryEnded = trace.retryEnded === true;
  stats.exhausted = trace.exhausted === true;
  stats.hard = trace.hard === true;
  const last = attempts.at(-1);
  stats.slot = last.slot;
  for (const attempt of attempts) {
    const route = stats.routes?.find(r => r.slot === attempt.slot);
    if (!route) continue;
    if (attempt.status === 429 && attempt.coolUntil > Date.now()) {
      try {
        const key = cooldownKey(route);
        const previous = Number(localStorage.getItem(key)) || 0;
        if (last.slot === attempt.slot && last.status >= 200 && last.status < 300) {
          if (previous <= attempt.coolUntil) localStorage.removeItem(key);
        } else if (previous < attempt.coolUntil) localStorage.setItem(key, String(attempt.coolUntil));
      } catch {}
    }
  }
  if (onProgress) onProgress({ slot: last.slot, status: last.status,
    count: Number(trace.count) || attempts.length, waitUntil: Number(trace.waitUntil) || 0 });
}

export function retryStatus({ slot, status, count, waitUntil }) {
  const seconds = Math.max(0, Math.ceil((waitUntil - Date.now()) / 1000));
  if (seconds) return '连接 ' + slotName(slot) + ' · HTTP ' + status + ' · ' + seconds + ' 秒后自动重试';
  return count > 1 || slot ? '正在使用连接 ' + slotName(slot) + ' · 第 ' + count + ' 次' : '';
}

export function diagnostic(conn, stats, error) {
  const relay = stats.relay;
  const model = /^[\w./:-]{1,90}$/.test(conn?.model) ? modelId(conn.model) : '—';
  const path = stats.attempts?.map(a => slotName(a.slot) + (a.status ? ' ' + a.status : '')).join(' → ');
  return [APP_VERSION, stats.viaRelay ? 'Relay ' + (relay?.version || '—') : '直连',
    model, path || (conn?.format === 'vertex' && error.kind !== 'cooldown' ? slotName(stats.slot ?? 0) : ''),
    stats.viaRelay && '运行 ' + (relay?.running ?? '—') + ' · 缓存 ' + (relay?.cached ?? '—'),
    error.status && 'HTTP ' + error.status, stats.hard ? '配额或计费限制' : error.kind,
  ].filter(Boolean).join(' · ');
}

export function directVertex(routes, init, submit, report, limit) {
  return tryVertex(routes, route => {
    submit();
    const headers = new Headers(init.headers);
    headers.set('Authorization', 'Bearer ' + route.token);
    return fetch(route.url, { ...init, headers, redirect: 'error' });
  }, async res => {
    const raw = await res.text();
    return { raw, retryAfter: res.headers.get('retry-after'), replay: new Response(raw, { status: 429 }) };
  }, { signal: init.signal, report, maxAttempts: limit });
}

export async function chooseAnotherModel(conn, signal) {
  if (signal?.aborted || typeof document === 'undefined') return;
  const choices = (await db.all('connections')).filter(c => c.format === 'vertex' && c.apiKey && c.model &&
    modelId(c.model) !== modelId(conn.model));
  if (!choices.length || signal?.aborted) return;
  const picked = await menu('同模型连接已尝试完，是否仅本轮换模型？', [
    ...choices.map(c => ({ key: c.id, label: c.name || c.model, hint: c.model + ' · ' + (c.region || 'global') })),
    { key: '', label: '稍后再试' },
  ], { signal });
  if (picked && !signal?.aborted) return choices.find(c => c.id === picked);
}
