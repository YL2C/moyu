import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { APP_VERSION } from '../js/util.js';
import { checkPwaUpdate, PWA_UPDATE_FAILED, readPwaStatus, registerPwa } from '../js/pwa-update.js';

function worker(version, state = 'activated') {
  return Object.assign(new EventTarget(), {
    state,
    postMessage(_message, [port]) { port.postMessage({ version }); port.close(); },
    change(next) { this.state = next; this.dispatchEvent(new Event('statechange')); },
  });
}

function fixture() {
  const old = worker('0.6.16-personal.75-phone-v1.1.3');
  const registration = Object.assign(new EventTarget(), {
    active: old, waiting: null, installing: null, async update() {},
  });
  const workers = Object.assign(new EventTarget(), { controller: old, async getRegistration() { return registration; } });
  return { old, registration, workers };
}

test('升级 v1.1.3 → v1.1.6 直到新版 activated 且真正接管才允许刷新', async () => {
  const { old, registration, workers } = fixture();
  const next = worker('0.6.16-personal.75-phone-v1.1.6', 'installing');
  const started = Promise.withResolvers();
  registration.update = async () => {
    registration.installing = next;
    registration.dispatchEvent(new Event('updatefound'));
    started.resolve();
  };
  let reloads = 0;
  const updating = checkPwaUpdate(workers, { timeoutMs: 1000 }).then(() => reloads++);
  await started.promise;
  registration.installing = null;
  registration.waiting = next;
  next.change('installed');
  registration.waiting = null;
  registration.active = next;
  next.change('activated');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reloads, 0);
  assert.equal(workers.controller, old);
  assert.equal((await readPwaStatus(workers)).version, '0.6.16-personal.75-phone-v1.1.3');
  workers.controller = next;
  workers.dispatchEvent(new Event('controllerchange'));
  await updating;
  assert.equal(reloads, 1);
  assert.equal((await readPwaStatus(workers)).version, '0.6.16-personal.75-phone-v1.1.6');
});

test('脚本下载失败或安装失败时给中文错误，保留旧 worker 并且不会刷新', async t => {
  t.mock.method(console, 'warn', () => {});
  const { old, registration, workers } = fixture();
  let reloads = 0;
  registration.update = async () => { throw new TypeError('Script … sw.js load failed'); };
  await assert.rejects(checkPwaUpdate(workers).then(() => reloads++), { message: PWA_UPDATE_FAILED });
  registration.update = async () => {
    const next = worker(APP_VERSION, 'installing');
    registration.installing = next;
    registration.dispatchEvent(new Event('updatefound'));
    registration.installing = null;
    next.change('redundant');
  };
  await assert.rejects(checkPwaUpdate(workers).then(() => reloads++), { message: PWA_UPDATE_FAILED });
  assert.equal(reloads, 0);
  assert.equal(registration.active, old);
  assert.equal(workers.controller, old);
});

test('启动注册失败记录本地诊断，主动检查失败时保留中文提示', async t => {
  const diagnostics = new Map();
  const oldStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true, value: { getItem: key => diagnostics.get(key), setItem: (key, value) => diagnostics.set(key, value) },
  });
  t.after(() => {
    if (oldStorage) Object.defineProperty(globalThis, 'localStorage', oldStorage);
    else delete globalThis.localStorage;
  });
  const warning = t.mock.method(console, 'warn', () => {});
  const workers = { async register() { throw new TypeError('Script load failed'); },
    async getRegistration() { throw new TypeError('Script load failed'); } };
  assert.equal(await registerPwa(workers, new URL('https://yl2c.github.io/moyu/')), null);
  assert.equal((await readPwaStatus(workers)).lastStage, 'register-failed');
  await assert.rejects(checkPwaUpdate(workers), { message: PWA_UPDATE_FAILED });
  assert.equal((await readPwaStatus(workers)).lastStage, 'update-failed');
  assert.equal(warning.mock.callCount(), 2);
});

test('检查无新版时，仅已接管的活动 worker 可以刷新', async t => {
  t.mock.method(console, 'warn', () => {});
  const { workers } = fixture();
  await checkPwaUpdate(workers);
  workers.controller = null;
  await assert.rejects(checkPwaUpdate(workers, { timeoutMs: 20 }), { message: PWA_UPDATE_FAILED });
});

test('统一版本覆盖 SW 缓存、HTML 静态资源和 manifest 图标，预缓存路径均存在', async () => {
  execFileSync(process.execPath, [fileURLToPath(new URL('../scripts/sync-pwa-version.mjs', import.meta.url)), '--check']);
  const root = new URL('../', import.meta.url);
  const sw = await readFile(new URL('sw.js', root), 'utf8');
  assert.ok(sw.includes(`const APP_VERSION = '${APP_VERSION}';`));
  assert.match(sw, /const CACHE = CACHE_PREFIX \+ APP_VERSION;/);
  const html = await readFile(new URL('index.html', root), 'utf8');
  const manifest = JSON.parse(await readFile(new URL('manifest.webmanifest', root), 'utf8'));
  const tags = [...html.matchAll(/<(?:link|script)\b[^>]*\b(?:href|src)="([^"]+)"/g)].map(match => match[1]);
  assert.ok(tags.length > 8);
  for (const path of [...tags, ...manifest.icons.map(icon => icon.src)]) {
    assert.equal(new URL(path, root).searchParams.get('v'), APP_VERSION);
  }
  const assets = [...sw.slice(0, sw.indexOf('function assetRequest')).matchAll(/'(\.\/[^']*)'/g)];
  for (const [, path] of assets) await access(new URL(path, root));
});
