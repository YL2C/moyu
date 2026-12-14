import { phoneImageApps } from './model.js';

const endpointPath = '/v1/images/generations';
const square = { '1:1': '1024x1024' };
const gptSizes = { ...square, '3:4': '1024x1536', '4:3': '1536x1024', '9:16': '1024x1536', '16:9': '1536x1024' };
const dalle3Sizes = { ...square, '3:4': '1024x1792', '4:3': '1792x1024', '9:16': '1024x1792', '16:9': '1792x1024' };
const fluxSizes = { ...square, '3:4': '768x1024', '4:3': '1024x768', '9:16': '720x1280', '16:9': '1280x720' };
const kolorsSizes = { ...square, '3:4': '768x1024', '9:16': '720x1280' };
const compatibleModels = new Map([
  ['gpt-image-1', gptSizes], ['gpt-image-1-mini', gptSizes], ['gpt-image-1.5', gptSizes], ['dall-e-3', dalle3Sizes],
]);
const siliconFlowModels = new Map([
  ['kwai-kolors/kolors', kolorsSizes], ['black-forest-labs/flux.1-schnell', fluxSizes], ['black-forest-labs/flux.1-dev', fluxSizes],
]);
const maxBytes = 8 * 1024 * 1024;

function imageFailure(code, message) {
  return Object.assign(new Error(message), { code });
}

function httpsUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password) return url;
  } catch {}
  return null;
}

export function normalizeImageConfig({ provider, baseUrl, apiKey, model }) {
  if (provider !== 'openai' && provider !== 'siliconflow') throw new Error('请选择生图供应商');
  const url = httpsUrl(baseUrl?.trim());
  if (!url || url.search || url.hash) throw new Error('请输入不带凭证、参数和锚点的 HTTPS 生图地址');
  const key = apiKey?.trim();
  if (!key || !/^[\x21-\x7e]{1,4096}$/.test(key)) throw new Error('请输入有效的生图 API Key');
  const name = model?.trim();
  if (!name || name.length > 256) throw new Error('请输入有效的生图模型名');
  return { provider, baseUrl: url.href.replace(/\/+$/, ''), model: name, apiKey: key };
}

function imageEndpoint(baseUrl) {
  if (baseUrl.endsWith(endpointPath)) return baseUrl;
  if (baseUrl.endsWith('/v1')) return baseUrl + '/images/generations';
  return baseUrl + endpointPath;
}

function imageSize(provider, model, ratio) {
  const models = provider === 'siliconflow' ? siliconFlowModels : compatibleModels;
  const sizes = models.get(model.toLowerCase()) ?? square;
  const size = Object.hasOwn(sizes, ratio) && sizes[ratio];
  if (!size) throw imageFailure('unsupported_aspect_ratio', '当前生图模型不支持所选比例，请选择支持的比例（例如 1:1）');
  return size;
}

function inlineImage(value) {
  if (value.length > 4 * Math.ceil(maxBytes / 3) || !/^[A-Za-z0-9+/]+={0,2}$/.test(value))
    throw imageFailure('invalid_image_response', '生图服务返回的图片数据无效或超过 8 MiB');
  let bytes;
  try { bytes = Uint8Array.from(atob(value), char => char.charCodeAt(0)); }
  catch { throw imageFailure('invalid_image_response', '生图服务返回的图片编码无效'); }
  const starts = header => header.every((byte, index) => byte === bytes[index]);
  let type;
  if (starts([137, 80, 78, 71, 13, 10, 26, 10])) type = 'image/png';
  else if (starts([255, 216, 255])) type = 'image/jpeg';
  else if (starts([82, 73, 70, 70]) && bytes.subarray(8, 12).join(',') === '87,69,66,80') type = 'image/webp';
  if (!type || bytes.length > maxBytes) throw imageFailure('invalid_image_response', '生图服务返回的图片类型或大小不受支持');
  return new Blob([bytes], { type });
}

function readImage(result, provider) {
  const image = (provider === 'siliconflow' ? result?.images : result?.data)?.[0];
  if (typeof image?.url === 'string' && httpsUrl(image.url)) return { url: image.url };
  if (provider === 'openai' && typeof image?.b64_json === 'string') return { blob: inlineImage(image.b64_json) };
  throw imageFailure('invalid_image_response', '生图服务没有返回可转存的 HTTPS 图片或图片数据');
}

// A signed CDN URL may disallow browser reads. Keep server-side import as the
// fallback, without sending the provider key or media token to the CDN.
async function downloadGeneratedImage(url, signal) {
  const host = new URL(url).hostname;
  if (!host.includes('.') || /(?:\.local|\.localhost|\.\d+)\.?$/.test(host)) return null;
  try {
    const response = await fetch(url, {
      mode: 'cors', credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer',
      signal: AbortSignal.any([AbortSignal.timeout(20_000), ...(signal ? [signal] : [])]),
    });
    const type = response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
    if (!response.ok || !['image/jpeg', 'image/webp', 'image/png', 'application/octet-stream'].includes(type) ||
        Number(response.headers.get('Content-Length')) > maxBytes) {
      await response.body?.cancel();
      return null;
    }
    const reader = response.body.getReader();
    const chunks = [];
    let bytes = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return bytes ? new Blob(chunks, { type }) : null;
      if ((bytes += value.byteLength) > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}

async function compressGeneratedImage(source) {
  let bitmap, canvas;
  try {
    bitmap = await createImageBitmap(source);
    const scale = Math.min(1, 1024 / Math.max(bitmap.width, bitmap.height));
    canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext('2d');
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    for (const [type, quality] of [['image/webp', 0.82], ['image/jpeg', 0.85]]) {
      // Unsupported encoders can silently return PNG.
      const blob = await new Promise(resolve => canvas.toBlob(resolve, type, quality)).catch(() => null);
      if (blob?.type === type && blob.size) return blob;
    }
  } catch {
    // A decode or canvas failure must not discard an already paid-for image.
  } finally {
    bitmap?.close();
    if (canvas) canvas.width = canvas.height = 0;
  }
  return source;
}

export function createPhoneImageProvider({ getConfig, getStyles, media }) {
  return async function generatePhoneImage({ app, prompt, aspectRatio = '1:1', references = [], signal }) {
    if (!Array.isArray(references) || references.length)
      throw imageFailure('unsupported_reference_images', '当前生图模型未启用参考图');
    if (!phoneImageApps.includes(app) || typeof prompt !== 'string' || !prompt.trim())
      throw imageFailure('invalid_image_prompt', '请输入有效的图片描述');
    signal?.throwIfAborted();
    if (!(await media.getSettings())) throw imageFailure('media_not_configured', '请先在手机设置配置 Phone 媒体服务');
    const config = await getConfig();
    if (!config) throw imageFailure('provider_not_configured', '请先在手机设置配置生图供应商和 API Key');
    const { provider, model, baseUrl, apiKey } = config;
    const size = imageSize(provider, model, aspectRatio);
    const style = (await getStyles())?.[app];
    const styled = [style?.prefix, prompt, style?.suffix].map(value => value?.trim()).filter(Boolean).join('\n');
    const limit = model.toLowerCase() === 'dall-e-2' ? 1000 : 5000;
    if (styled.length > limit) throw imageFailure('invalid_image_prompt', '图片描述和风格预设合计过长');
    const body = { model, prompt: styled, [provider === 'siliconflow' ? 'image_size' : 'size']: size };
    const requestSignal = AbortSignal.any([AbortSignal.timeout(120_000), ...(signal ? [signal] : [])]);
    requestSignal.throwIfAborted();
    let result;
    try {
      const response = await fetch(imageEndpoint(baseUrl), {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
        body: JSON.stringify(body), signal: requestSignal,
        cache: 'no-store', redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer',
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw imageFailure('image_provider_http', '生图服务返回 HTTP ' + response.status);
      }
      try { result = await response.json(); }
      catch { throw imageFailure('invalid_image_response', '生图服务返回了无法读取的结果'); }
      requestSignal.throwIfAborted();
    } catch (error) {
      signal?.throwIfAborted();
      if (requestSignal.aborted) throw imageFailure('image_provider_timeout', '等待生图服务响应超时');
      if (error?.code) throw error;
      throw imageFailure('image_provider_network', '无法连接生图服务，请检查地址、网络和浏览器跨域权限');
    }
    signal?.throwIfAborted();
    const { url, blob } = readImage(result, provider);
    try {
      // Return the permanent asset even when a late transfer completes. The slot owner uses it for cleanup.
      if (typeof createImageBitmap !== 'function' || typeof document === 'undefined')
        return url ? await media.importUrl(url, { signal }) : await media.upload(blob, { signal });
      const source = blob ?? await downloadGeneratedImage(url, signal);
      signal?.throwIfAborted();
      if (!source) return await media.importUrl(url, { signal });
      const file = await compressGeneratedImage(source);
      signal?.throwIfAborted();
      return await media.upload(file, { signal });
    } catch (error) {
      signal?.throwIfAborted();
      const reason = Number.isInteger(error?.status) ? error.message : error?.name === 'TimeoutError' ? '媒体服务响应超时' :
        '请检查媒体服务地址、网络和跨域权限';
      throw imageFailure('media_transfer_failed', '图片已生成，转存到 Phone 媒体服务失败：' + reason);
    }
  };
}
