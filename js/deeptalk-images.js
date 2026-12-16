import { uid } from './util.js';

export const MAX_VISION_IMAGES = 4;
export const VISION_IMAGE_BYTES = Math.floor(1.15 * 1024 ** 2);
export const VISION_BODY_BYTES = 1.8 * 1024 ** 2;
export const VISION_LINE_REQUIRED = '请切换到支持图片输入的线路。';
export const visionPlaceholder = count => `[用户发送了 ${count} 张图片]`;

const encodings = [[1536, .88], [1536, .72], [1280, .66], [1024, .60], [768, .54], [512, .45]];
const rasterError = () => new Error('无法解码这张图片。SVG 不受支持；若此浏览器无法读取 HEIC / HEIF，请先转成 JPEG 或 WebP。');
const safeMime = mime => mime === 'image/jpeg' || mime === 'image/webp';

async function decodeRaster(blob) {
  const head = new Uint8Array(await blob.slice(0, 32).arrayBuffer());
  const ascii = (start, end) => String.fromCharCode(...head.subarray(start, end));
  const isoImage = ascii(4, 8) === 'ftyp' && /^(?:avif|avis|heic|heix|hevc|hevx|mif1|msf1)$/.test(ascii(8, 12));
  if (!(head[0] === 0xff && head[1] === 0xd8 || ascii(1, 8) === 'PNG\r\n\x1a\n' ||
    ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP' ||
    /^GIF8[79]a$/.test(ascii(0, 6)) || ascii(0, 2) === 'BM' ||
    ascii(0, 4) === 'II*\0' || ascii(0, 4) === 'MM\0*' || isoImage)) throw rasterError();

  try {
    const bitmap = await createImageBitmap(blob, { imageOrientation: 'from-image' });
    return { source: bitmap, width: bitmap.width, height: bitmap.height, release: () => bitmap.close() };
  } catch {
    // Some Safari releases support more camera formats through the image element.
    const url = URL.createObjectURL(blob.slice(0, blob.size));
    const image = new Image();
    const release = () => { image.removeAttribute('src'); URL.revokeObjectURL(url); };
    try {
      image.src = url;
      await image.decode();
      return { source: image, width: image.naturalWidth, height: image.naturalHeight, release };
    } catch {
      release();
      throw rasterError();
    }
  }
}

async function normalizeImage(file, edge, quality, signal) {
  signal?.throwIfAborted();
  const image = await decodeRaster(file);
  const canvas = document.createElement('canvas');
  try {
    signal?.throwIfAborted();
    const scale = Math.min(1, edge / Math.max(image.width, image.height));
    canvas.width = Math.max(1, Math.round(scale * image.width));
    canvas.height = Math.max(1, Math.round(scale * image.height));
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) throw new Error('无法处理图片，请减少图片数量后重试。');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(image.source, 0, 0, canvas.width, canvas.height);
    const encode = mime => new Promise(resolve => canvas.toBlob(resolve, mime, quality));
    let blob = await encode('image/webp');
    if (blob?.type !== 'image/webp') blob = await encode('image/jpeg');
    signal?.throwIfAborted();
    if (!safeMime(blob?.type)) throw new Error('无法将图片编码为 JPEG 或 WebP。');
    return { blob, width: canvas.width, height: canvas.height };
  } finally {
    image.release();
    canvas.width = canvas.height = 1;
  }
}

export async function visionThumbnail(file, signal) {
  const { blob } = await normalizeImage(file, 192, .68, signal);
  return blob;
}

export async function deleteVisionUploads(media, attachments) {
  await Promise.allSettled(attachments.map(({ assetId }) => media.delete(assetId)));
}

export async function uploadVisionImages(media, files, signal) {
  if (files.length > MAX_VISION_IMAGES) throw new Error('一次最多发送 4 张图片。');
  if (!await media.getSettings()) throw new Error('请先在这台设备配置 Phone 媒体服务，再发送图片。');
  // Normalize all selections before any upload so an unreadable file leaves no assets.
  const normalized = [];
  for (const file of files) normalized.push(await normalizeImage(file, ...encodings[0], signal));
  const attachments = [];
  try {
    for (const { blob, width, height } of normalized) {
      signal?.throwIfAborted();
      // Finish an in-flight upload so cancellation can delete the returned ID.
      const asset = await media.upload(blob, { profile: 'vision' });
      attachments.push({ id: uid(), type: 'image', assetId: asset.assetId, mime: asset.mime, width: asset.width, height: asset.height });
      if (!safeMime(asset.mime) || asset.width !== width || asset.height !== height)
        throw new Error('媒体服务未保留图片规格，请更新媒体服务的 Vision 支持后重试。');
    }
    signal?.throwIfAborted();
    return attachments;
  } catch (error) {
    await deleteVisionUploads(media, attachments);
    throw error;
  }
}

export function visionSelection(anchor, history, historyIds, currentIndex) {
  const seen = new Set();
  const groups = [];
  const indices = new Map(historyIds.map((id, index) => [id, index * 2]));
  for (const [turn, index] of [[anchor, currentIndex], ...history.slice(-2).reverse().map(row => [row, indices.get(row.id)])]) {
    if (index == null || !turn.attachments?.length) continue;
    const attachments = [];
    for (const item of turn.attachments) {
      if (seen.size >= MAX_VISION_IMAGES) break;
      if (item.type !== 'image' || !item.assetId || seen.has(item.assetId)) continue;
      seen.add(item.assetId);
      attachments.push(item);
    }
    if (attachments.length) groups.push({ index, attachments });
  }
  return groups;
}

export async function readVisionImages(media, selection, signal, onMissing) {
  const images = [];
  for (const { index, attachments } of selection) {
    for (const { assetId } of attachments) {
      signal?.throwIfAborted();
      try {
        const blob = await media.readImage(assetId, { signal });
        if (!safeMime(blob.type)) throw rasterError();
        images.push({ index, blob });
      } catch {
        signal?.throwIfAborted();
        onMissing(index);
      }
    }
  }
  return images;
}

async function imagePart(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const chunks = [];
  // Multiples of three keep padding confined to the last chunk.
  for (let start = 0; start < bytes.length; start += 24576)
    chunks.push(btoa(String.fromCharCode(...bytes.subarray(start, start + 24576))));
  return { type: 'image_url', image_url: { url: `data:${blob.type};base64,${chunks.join('')}` } };
}

export async function fitVisionRequest(images, build, fitsRelay, signal) {
  for (const encoding of [null, ...encodings.slice(1)]) {
    const encoded = [];
    let bytes = 0;
    for (const { index, blob } of images) {
      signal?.throwIfAborted();
      const image = encoding ? (await normalizeImage(blob, ...encoding, signal)).blob : blob;
      bytes += image.size;
      if (bytes > VISION_IMAGE_BYTES) break;
      encoded.push({ index, blob: image });
    }
    if (bytes > VISION_IMAGE_BYTES) continue;
    const parts = new Map();
    for (const { index, blob } of encoded) {
      if (!parts.has(index)) parts.set(index, []);
      parts.get(index).push(await imagePart(blob));
    }
    const body = JSON.stringify(build(parts));
    signal?.throwIfAborted();
    if (new TextEncoder().encode(body).length < VISION_BODY_BYTES && fitsRelay(body)) return body;
  }
  throw new Error('图片请求超过大小上限，请减少图片数量或缩短本轮文字后重试。');
}
