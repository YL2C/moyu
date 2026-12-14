// PWA registration and refresh. Reloading is the caller's responsibility.
export const PWA_UPDATE_FAILED = '更新失败，当前版本仍可继续使用';
const DIAGNOSTIC_KEY = 'moyu-yl2c-personal.pwa-update';

function workerStates(registration, workers) {
  return {
    active: registration?.active?.state ?? null,
    waiting: registration?.waiting?.state ?? null,
    installing: registration?.installing?.state ?? null,
    controller: workers?.controller?.state ?? null,
  };
}

function record(stage, registration, workers, error) {
  const state = { stage, time: Date.now(), ...workerStates(registration, workers) };
  if (error) {
    state.error = ['Error', 'TypeError', 'SecurityError', 'InvalidStateError', 'AbortError', 'TimeoutError'].includes(error.name)
      ? error.name : 'Error';
    console.warn('[墨游 PWA]', stage, error.message, state);
  }
  try { localStorage.setItem(DIAGNOSTIC_KEY, JSON.stringify(state)); } catch {}
}

export async function registerPwa(workers = globalThis.navigator?.serviceWorker, page = globalThis.location) {
  if (!workers || !(page?.protocol === 'https:' || ['localhost', '127.0.0.1'].includes(page?.hostname))) return null;
  try {
    return await workers.register('sw.js', { updateViaCache: 'none' });
  } catch (error) {
    record('register-failed', null, workers, error);
    return null;
  }
}

function updateAndWaitForController(workers, registration, timeoutMs) {
  return new Promise((resolve, reject) => {
    const before = registration.active;
    const listeners = new AbortController();
    const { signal } = listeners;
    const observed = new Set();
    let target;
    let checked = false;
    const timer = setTimeout(() => finish(new Error('等待新版接管页面超时')), timeoutMs);

    function finish(error) {
      if (signal.aborted) return;
      clearTimeout(timer);
      listeners.abort();
      error ? reject(error) : resolve();
    }
    function check() {
      const next = registration.installing ?? registration.waiting ??
        (registration.active !== before ? registration.active : null);
      if (next && !observed.has(next)) {
        target = next;
        observed.add(next);
        next.addEventListener('statechange', check, { signal });
      }
      if (target?.state === 'redundant') return finish(new Error('新版 Service Worker 安装失败'));
      const active = registration.active;
      if (checked && active && (target ?? active) === active &&
          active.state === 'activated' && workers.controller === active) finish();
    }
    // Subscribe before update() so a short-lived installing worker cannot be missed.
    registration.addEventListener('updatefound', check, { signal });
    workers.addEventListener('controllerchange', check, { signal });
    check();
    Promise.resolve().then(() => registration.update()).then(() => {
      checked = true;
      check();
    }, finish);
  });
}

export async function checkPwaUpdate(workers = globalThis.navigator?.serviceWorker, { timeoutMs = 30000 } = {}) {
  let registration;
  try {
    if (!workers) throw new Error('当前浏览器未提供 Service Worker');
    registration = await workers.getRegistration() ?? await registerPwa(workers);
    if (!registration) throw new Error('没有可用的 Service Worker 注册');
    await updateAndWaitForController(workers, registration, timeoutMs);
    record('controlled', registration, workers);
  } catch (error) {
    record('update-failed', registration, workers, error);
    throw new Error(PWA_UPDATE_FAILED);
  }
}

function readWorkerVersion(worker) {
  if (!worker) return Promise.resolve(null);
  return new Promise(resolve => {
    const { port1, port2 } = new MessageChannel();
    const timer = setTimeout(() => finish(null), 800);
    function finish(version) {
      clearTimeout(timer);
      port1.close();
      resolve(version);
    }
    port1.onmessage = ({ data }) => finish(typeof data?.version === 'string' ? data.version : null);
    try { worker.postMessage({ type: 'moyu:pwa-version' }, [port2]); }
    catch { finish(null); }
  });
}

export async function readPwaStatus(workers = globalThis.navigator?.serviceWorker) {
  const registration = await workers?.getRegistration().catch(() => null);
  const version = await readWorkerVersion(workers?.controller);
  const state = workerStates(registration, workers);
  let lastStage;
  try { lastStage = JSON.parse(localStorage.getItem(DIAGNOSTIC_KEY))?.stage; } catch {}
  return { ...state, version, lastStage };
}
