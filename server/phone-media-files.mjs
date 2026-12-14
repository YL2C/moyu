import { constants } from 'node:fs';
import { mkdir, open, readdir, rename, lstat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';

export const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;
export const MAX_EDGE = 8192;
export const MAX_PIXELS = 32 * 1024 * 1024;
export const MEDIA_ID = /^[a-f0-9]{48}$/;
export const mediaError = (status, code, message) => Object.assign(new Error(message), { status, code });
const tooLarge = () => mediaError(413, 'size_limit', '媒体文件超过大小上限');
const invalid = () => mediaError(415, 'invalid_image', '仅支持有效的 JPEG、PNG 和 WebP 图片');

export async function readBounded(stream, maxBytes, signal) {
  signal.throwIfAborted();
  const declared = stream.headers?.['content-length'];
  if (declared !== undefined && (!/^\d+$/.test(declared) || Number(declared) > maxBytes)) throw tooLarge();
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    function cleanup() {
      stream.off('data', onData).off('end', onEnd).off('error', onError).off('close', onClose);
      signal.removeEventListener('abort', onAbort);
    }
    function onData(chunk) {
      size += chunk.length;
      if (size > maxBytes) {
        stream.pause();
        cleanup();
        reject(tooLarge());
        return;
      }
      chunks.push(chunk);
    }
    function onEnd() { cleanup(); resolve(Buffer.concat(chunks, size)); }
    function onError(error) { cleanup(); reject(error); }
    function onClose() { onError(mediaError(400, 'interrupted', '媒体传输已中断')); }
    function onAbort() { stream.pause(); onError(signal.reason); }
    stream.on('data', onData).once('end', onEnd).once('error', onError).once('close', onClose);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export async function readMultipart(req, maxBytes, signal) {
  const type = req.headers['content-type'];
  if (!/^multipart\/form-data\s*;/i.test(type || '')) throw mediaError(415, 'multipart_required', '请用 multipart 上传图片');
  const buffer = await readBounded(req, maxBytes + 16 * 1024, signal);
  let fields;
  try { fields = [...(await new Response(buffer, { headers: { 'Content-Type': type } }).formData()).entries()]; }
  catch { throw mediaError(400, 'invalid_multipart', '无法读取上传表单'); }
  signal.throwIfAborted();
  if (fields.length !== 1 || fields[0][0] !== 'file' || typeof fields[0][1] === 'string')
    throw mediaError(400, 'file_required', '上传需要一个 file 字段');
  const file = fields[0][1];
  if (file.size > maxBytes) throw tooLarge();
  return Buffer.from(await file.arrayBuffer());
}

const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
function dimensions(width, height) {
  if (!width || !height) throw invalid();
  if (width > MAX_EDGE || height > MAX_EDGE || width * height > MAX_PIXELS)
    throw mediaError(413, 'dimensions_limit', '图片像素尺寸超过上限');
  return { width, height };
}
function pngSize(buffer) {
  if (buffer.length < 45 || buffer.toString('ascii', 12, 16) !== 'IHDR' || buffer.readUInt32BE(8) !== 13) throw invalid();
  const size = dimensions(buffer.readUInt32BE(16), buffer.readUInt32BE(20));
  let hasData = false;
  for (let pos = 8; pos + 12 <= buffer.length;) {
    const length = buffer.readUInt32BE(pos);
    const type = buffer.toString('ascii', pos + 4, pos + 8);
    const end = pos + length + 12;
    if (end > buffer.length) throw invalid();
    if (type === 'IDAT' && length) hasData = true;
    if (type === 'acTL' || type === 'fcTL' || type === 'fdAT')
      throw mediaError(415, 'animated_image', '暂不支持动画 PNG');
    if (type === 'IEND' && length === 0 && end === buffer.length && hasData) return size;
    pos = end;
  }
  throw invalid();
}
function jpegSize(buffer) {
  if (buffer.length < 12 || buffer.readUInt16BE(buffer.length - 2) !== 0xffd9) throw invalid();
  let size;
  for (let pos = 2; pos + 4 <= buffer.length;) {
    if (buffer[pos++] !== 255) throw invalid();
    while (buffer[pos] === 255) pos++;
    const marker = buffer[pos++];
    if (pos + 2 > buffer.length) throw invalid();
    const length = buffer.readUInt16BE(pos);
    if (length < 2 || pos + length > buffer.length - 2) throw invalid();
    if (marker === 0xda) {
      if (size && length >= 6 && pos + length < buffer.length - 2) return size;
      throw invalid();
    }
    if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
      if (length < 8 || size) throw invalid();
      size = dimensions(buffer.readUInt16BE(pos + 5), buffer.readUInt16BE(pos + 3));
    }
    pos += length;
  }
  throw invalid();
}
function webpSize(buffer) {
  if (buffer.length < 26 || buffer.readUInt32LE(4) + 8 !== buffer.length) throw invalid();
  let framed;
  let image;
  let pos = 12;
  for (; pos + 8 <= buffer.length;) {
    const kind = buffer.toString('ascii', pos, pos + 4);
    const length = buffer.readUInt32LE(pos + 4);
    const start = pos + 8;
    pos = start + length + (length % 2);
    if (pos > buffer.length) throw invalid();
    if (kind === 'ANIM' || kind === 'ANMF') throw mediaError(415, 'animated_image', '暂不支持动画 WebP');
    if (kind === 'VP8X') {
      if (length !== 10 || framed || buffer[start] & 2) throw invalid();
      framed = dimensions(1 + buffer.readUIntLE(start + 4, 3), 1 + buffer.readUIntLE(start + 7, 3));
    } else if (kind === 'VP8 ') {
      if (image || length < 10 || buffer.readUIntBE(start + 3, 3) !== 0x9d012a) throw invalid();
      image = dimensions(buffer.readUInt16LE(start + 6) & 0x3fff, buffer.readUInt16LE(start + 8) & 0x3fff);
    } else if (kind === 'VP8L') {
      if (image || length < 5 || buffer[start] !== 0x2f) throw invalid();
      const bits = buffer.readUInt32LE(start + 1);
      image = dimensions(1 + (bits & 0x3fff), 1 + ((bits >>> 14) & 0x3fff));
    }
  }
  if (pos !== buffer.length || !image || framed && (framed.width !== image.width || framed.height !== image.height)) throw invalid();
  return image;
}
export function inspectImage(buffer) {
  let mime;
  let size;
  if (buffer.subarray(0, 8).equals(pngSignature)) {
    mime = 'image/png'; size = pngSize(buffer);
  } else if (buffer[0] === 255 && buffer[1] === 216) {
    mime = 'image/jpeg'; size = jpegSize(buffer);
  } else if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') {
    mime = 'image/webp'; size = webpSize(buffer);
  } else throw invalid();
  return { mime, ...size, bytes: buffer.length };
}

export async function openMediaStore(directory, maxBytes) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await lstat(directory);
  if (!stat.isDirectory() || stat.mode & 0o077) throw new Error('媒体目录须为独立的 0700 目录');
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isFile() || !/^\.upload-[a-f0-9]{48}$/.test(entry.name)) continue;
    const file = join(directory, entry.name);
    if (Date.now() - (await lstat(file)).mtimeMs > 60 * 60 * 1000) await unlink(file);
  }
  const location = id => {
    if (!MEDIA_ID.test(id)) throw mediaError(400, 'invalid_id', '媒体编号格式无效');
    return join(directory, id);
  };
  // Existing assets and fallback originals have extensionless names.
  async function storedPath(id) {
    const legacy = location(id);
    const webp = legacy + '.webp';
    try {
      if (!(await lstat(webp)).isFile()) throw mediaError(404, 'missing', '媒体不存在');
      return webp;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return legacy;
    }
  }
  return {
    async put(buffer, signal) {
      if (buffer.length > maxBytes) throw tooLarge();
      const metadata = inspectImage(buffer);
      const assetId = randomBytes(24).toString('hex');
      const temp = join(directory, '.upload-' + assetId);
      let handle;
      let created = false;
      try {
        signal.throwIfAborted();
        handle = await open(temp, 'wx', 0o600);
        created = true;
        await handle.writeFile(buffer, { signal });
        await handle.sync();
        await handle.close();
        handle = null;
        signal.throwIfAborted();
        await rename(temp, location(assetId) + (metadata.mime === 'image/webp' ? '.webp' : ''));
        created = false;
        return { assetId, ...metadata };
      } finally {
        if (handle) await handle.close();
        if (created) await unlink(temp).catch(() => {});
      }
    },
    async get(id) {
      let file;
      try {
        file = await open(await storedPath(id), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const st = await file.stat();
        if (!st.isFile()) throw mediaError(404, 'missing', '媒体不存在');
        if (st.size > maxBytes) throw tooLarge();
        const buffer = await file.readFile();
        return { buffer, ...inspectImage(buffer) };
      } catch (error) {
        if (['ENOENT', 'ELOOP'].includes(error.code)) throw mediaError(404, 'missing', '媒体不存在');
        throw error;
      } finally { await file?.close(); }
    },
    async delete(id) {
      const file = await storedPath(id);
      try {
        if (!(await lstat(file)).isFile()) throw mediaError(404, 'missing', '媒体不存在');
        await unlink(file);
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    },
  };
}
