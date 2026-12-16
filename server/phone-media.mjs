import sharp from 'sharp';
import http from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { isAbsolute } from 'node:path';
import { stat } from 'node:fs/promises';
import { MAX_PIXELS, inspectImage, openMediaStore, readBounded, readMultipart, mediaError, DEFAULT_MAX_BYTES, MEDIA_ID } from './phone-media-files.mjs';
import { importMediaBytes } from './phone-media-fetch.mjs';

export const MEDIA_VERSION = '1.0.1';

// Limit decoding separately from HTTP concurrency on the 384 MiB media host.
sharp.cache(false);
sharp.concurrency(1);
let encoding = Promise.resolve();
function prepareImage(buffer, maxBytes, signal) {
  const input = inspectImage(buffer); // Reject invalid types and dimensions before decoding.
  if (input.mime === 'image/webp' && Math.max(input.width, input.height) <= 1024) return buffer;
  const job = encoding.then(async () => {
    signal.throwIfAborted();
    try {
      const webp = await sharp(buffer, { limitInputPixels: MAX_PIXELS })
        .autoOrient()
        .resize(1024, 1024, { fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 82 }).toBuffer();
      if (webp.length <= maxBytes && inspectImage(webp).mime === 'image/webp') return webp;
    } catch {
      console.warn('Phone media WebP conversion failed, preserving validated original');
    }
    return buffer;
  });
  encoding = job.then(() => {}, () => {});
  return job;
}

const digest = value => createHash('sha256').update(value).digest();
const json = (res, code, payload) => res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(payload));
const timeoutError = () => mediaError(504, 'timeout', '媒体操作已超时');

export async function createMediaServer({ token, origins = [], directory, maxBytes = DEFAULT_MAX_BYTES,
  timeoutMs = 20_000, maxConcurrent = Number(process.env.MEDIA_MAX_CONCURRENT ?? 24), resolve, request } = {}) {
  if (!/^[\x21-\x7e]{32,256}$/.test(token || '')) throw new Error('MEDIA_TOKEN 需要至少 32 个非空白 ASCII 字符');
  if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1)
    throw new Error('MEDIA_MAX_CONCURRENT 须为正整数');
  if (!directory || !isAbsolute(directory)) throw new Error('MEDIA_DIR 须为绝对路径');
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 32 * 1024 * 1024)
    throw new Error('MEDIA_MAX_BYTES 须大于 0 且不超过 32 MiB');
  if (!Array.isArray(origins) || origins.some(value => {
    try { const url = new URL(value); return url.origin !== value || !['https:', 'http:'].includes(url.protocol); }
    catch { return true; }
  })) throw new Error('MEDIA_ORIGINS 须填写完整来源，不带路径');
  const allowed = new Set(origins);
  const secret = digest('Bearer ' + token);
  const store = await openMediaStore(directory, maxBytes);
  let active = 0;
  const server = http.createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Vary', 'Origin');
    const origin = req.headers.origin;
    if (origin && !allowed.has(origin)) return json(res, 403, { code: 'origin', message: '不允许该来源' });
    if (origin) res.setHeader('Access-Control-Allow-Origin', origin);
    if (req.url === '/health' && req.method === 'GET') {
      const ok = await stat(directory).then(stat => stat.isDirectory(), () => false);
      return json(res, ok ? 200 : 503, { ok, version: MEDIA_VERSION });
    }
    const assetPrefix = '/media/assets/';
    const asset = req.url.startsWith(assetPrefix) ? req.url.slice(assetPrefix.length) : undefined;
    const vision = req.url === '/media/assets?profile=vision';
    const create = req.url === '/media/assets' || vision;
    const importUrl = req.url === '/media/import';
    if (asset === undefined && !create && !importUrl) return json(res, 404, { code: 'missing', message: '接口不存在' });
    if (req.method === 'OPTIONS') {
      if (!origin) return json(res, 400, { code: 'origin_required', message: '缺少来源' });
      res.setHeader('Access-Control-Allow-Methods', create || importUrl ? 'POST, OPTIONS' : 'GET, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
      res.writeHead(204).end();
      return;
    }
    if (!timingSafeEqual(digest(req.headers.authorization || ''), secret))
      return json(res, 401, { code: 'auth', message: '媒体口令不正确' });
    if (active >= maxConcurrent) return json(res, 503, { code: 'busy', message: '媒体服务繁忙' });
    const controller = new AbortController();
    const onClose = () => { if (!res.writableEnded) controller.abort(); };
    res.once('close', onClose);
    const timer = setTimeout(() => controller.abort(timeoutError()), timeoutMs);
    active++;
    try {
      const signal = controller.signal;
      if ((create || importUrl) && req.method === 'POST') {
        let buffer;
        if (create) buffer = await readMultipart(req, maxBytes, signal);
        else {
          if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || ''))
            throw mediaError(415, 'json_required', '请传入 JSON');
          const body = await readBounded(req, 8192, signal);
          let input;
          try { input = JSON.parse(body.toString('utf8')); } catch { throw mediaError(400, 'invalid_json', '导入参数无效'); }
          buffer = await importMediaBytes(input?.url, { maxBytes, signal, resolve, request });
        }
        let prepared = buffer;
        if (vision) {
          const { mime, width, height } = inspectImage(buffer);
          if (!['image/jpeg', 'image/webp'].includes(mime) || Math.max(width, height) > 1536)
            throw mediaError(415, 'vision_format', 'Vision 图片须为最长边不超过 1536px 的 JPEG 或 WebP');
        } else prepared = await prepareImage(buffer, maxBytes, signal);
        const metadata = await store.put(prepared, signal);
        if (!res.destroyed) json(res, 201, metadata);
      } else if (asset !== undefined && (req.method === 'GET' || req.method === 'DELETE')) {
        if (!MEDIA_ID.test(asset)) throw mediaError(400, 'invalid_id', '媒体编号格式无效');
        if (req.method === 'DELETE') {
          await store.delete(asset);
          json(res, 200, { ok: true });
        } else {
          const image = await store.get(asset);
          signal.throwIfAborted();
          res.writeHead(200, { 'Content-Type': image.mime, 'Content-Length': image.bytes }).end(image.buffer);
        }
      } else json(res, 405, { code: 'method', message: '不支持此请求方法' });
    } catch (error) {
      if (res.destroyed) return;
      if (!req.complete) res.setHeader('Connection', 'close');
      if (error.status) json(res, error.status, { code: error.code, message: error.message });
      else if (controller.signal.reason?.status)
        json(res, controller.signal.reason.status, { code: controller.signal.reason.code, message: controller.signal.reason.message });
      else json(res, 500, { code: 'internal', message: '媒体操作失败' });
    } finally {
      clearTimeout(timer);
      res.off('close', onClose);
      active--;
    }
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 25_000;
  return server;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const server = await createMediaServer({ token: process.env.MEDIA_TOKEN,
    origins: (process.env.MEDIA_ORIGINS || '').split(',').map(origin => origin.trim()).filter(Boolean),
    directory: process.env.MEDIA_DIR || '/var/lib/moyu-phone-media',
    maxBytes: process.env.MEDIA_MAX_BYTES === undefined ? DEFAULT_MAX_BYTES : Number(process.env.MEDIA_MAX_BYTES) });
  server.listen(8790, process.argv.includes('--container') ? '0.0.0.0' : '127.0.0.1');
  const stop = () => server.close();
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
