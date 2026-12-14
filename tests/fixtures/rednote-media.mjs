import { createServer } from 'node:https';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { createMediaServer } from '../../server/phone-media.mjs';

const [directory, keyPath, certPath, origin, token] = process.argv.slice(2);
const source = 'https://rednote-cdn.test/picture.png';
const png = await readFile(new URL('../../assets/phone/wechat.png', import.meta.url));
// The external CDN is a fixture. The media routes, auth, importer and disk store are real.
const media = await createMediaServer({
  directory, token, origins: [origin],
  async resolve() { return [{ address: '8.8.8.8', family: 4 }]; },
  request(url, _options, receive) {
    const request = new EventEmitter();
    if (url.href !== source) queueMicrotask(() => request.emit('error', new Error('Unexpected fixture URL')));
    else {
      const response = Readable.from([png]);
      response.statusCode = 200;
      response.headers = { 'content-type': 'image/png' };
      queueMicrotask(() => receive(response));
    }
    return request;
  },
});
const server = createServer({ key: await readFile(keyPath), cert: await readFile(certPath) }, (req, res) => {
  if (req.url !== '/v1/images/generations') return media.emit('request', req, res);
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  if (req.method === 'OPTIONS') return res.writeHead(204).end();
  req.resume();
  res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ images: [{ url: source }] }));
});
server.listen(0, '127.0.0.1', () => console.log(server.address().port));
