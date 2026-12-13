import https from 'node:https';
import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { mediaError, readBounded } from './phone-media-files.mjs';

const excluded = new BlockList();
for (const [ip, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 3],
]) excluded.addSubnet(ip, bits, 'ipv4');
const global = new BlockList();
global.addSubnet('2000::', 3, 'ipv6');
for (const [ip, bits] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20],
]) excluded.addSubnet(ip, bits, 'ipv6');

export function publicMediaAddress(address) {
  const ip = isIP(address);
  if (ip === 4) return !excluded.check(address, 'ipv4');
  return ip === 6 && global.check(address, 'ipv6') && !excluded.check(address, 'ipv6');
}

const forbidden = () => mediaError(422, 'source_forbidden', '媒体来源须为公网 HTTPS 地址');
const upstream = () => mediaError(502, 'source_failed', '无法从媒体来源读取图片');

function abortable(promise, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
}

export async function importMediaBytes(raw, { maxBytes, signal, resolve = lookup, request = https.get }) {
  if (typeof raw !== 'string' || raw.length > 4000 || /[\u0000-\u0020\u007f]/.test(raw)) throw forbidden();
  let url;
  try { url = new URL(raw); } catch { throw forbidden(); }
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash || raw.includes('#') ||
      !host || !isIP(host) && (!host.includes('.') || /(^|\.)(localhost|local|internal|home|lan|onion)$/i.test(host)))
    throw forbidden();
  signal.throwIfAborted();
  let addresses;
  try {
    addresses = isIP(host) ? [{ address: host, family: isIP(host) }] :
      await abortable(resolve(host, { all: true, verbatim: true }), signal);
  } catch {
    signal.throwIfAborted();
    throw upstream();
  }
  if (!addresses.length || addresses.some(row => row.family !== isIP(row.address) || !publicMediaAddress(row.address))) throw forbidden();
  const pin = addresses[0];
  const response = await new Promise((resolveResponse, reject) => {
    const req = request(url, { agent: false, signal, headers: { 'Accept-Encoding': 'identity' },
      lookup: (_host, options, done) => options.all ? done(null, [pin]) : done(null, pin.address, pin.family) }, resolveResponse);
    req.once('error', () => reject(signal.aborted ? signal.reason : upstream()));
  });
  try {
    if (response.statusCode >= 300 && response.statusCode < 400)
      throw mediaError(422, 'redirect_forbidden', '媒体导入不跟随重定向');
    if (response.statusCode !== 200 || !['identity', undefined].includes(response.headers['content-encoding'])) throw upstream();
    return await readBounded(response, maxBytes, signal);
  } catch (error) {
    signal.throwIfAborted();
    if (error.code === 'size_limit' || error.code === 'redirect_forbidden') throw error;
    throw upstream();
  } finally { response.destroy(); }
}
