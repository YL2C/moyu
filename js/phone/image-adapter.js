import { phoneImageLocal } from '../db.js';
import { createPhoneImageProvider, normalizeImageConfig } from './image-provider.js';
import { phoneImageAspect, phoneImageErrors } from './model.js';
import { phoneTasks, rememberFailure, imageFailureKey } from './session-tasks.js';

const liveAttempts = phoneTasks.images;
// Claim slots before queuing so queued attempts can be observed and cancelled.
const waiting = [];
let running = 0;
function releasePermit() {
  const next = waiting.shift();
  if (next) next();
  else running--;
}
function acquirePermit(signal) {
  signal.throwIfAborted();
  if (running < 2) {
    running++;
    return Promise.resolve(releasePermit);
  }
  return new Promise((resolve, reject) => {
    function ready() {
      signal.removeEventListener('abort', stop);
      resolve(releasePermit);
    }
    function stop() {
      waiting.splice(waiting.indexOf(ready), 1);
      reject(signal.reason);
    }
    waiting.push(ready);
    signal.addEventListener('abort', stop, { once: true });
  });
}
const leaseMs = 180_000; // Used only by browsers without cross-tab Web Locks.
const lockName = id => 'moyu.phone.image.' + id;
const aborted = () => new DOMException('Image generation stopped', 'AbortError');

export function createPhoneImageAdapter({ storage, media, spaceId, signal, retainServices }) {
  const generatePhoneImage = createPhoneImageProvider({
    getConfig: phoneImageLocal.get,
    getStyles: async () => (await storage.readSpace(spaceId))?.prefs.imageStyles,
    media,
  });
  const locks = globalThis.navigator?.locks;
  const report = (ref, message) => rememberFailure(imageFailureKey(spaceId, slotApp(ref)), message);

  function finish(ref, id, result) {
    return storage.finishImageGeneration(ref, id, result);
  }

  async function run(ref, attemptId, aspectRatio, automatic, signal) {
    const controller = new AbortController();
    const requestSignal = AbortSignal.any([controller.signal, signal]);
    requestSignal.throwIfAborted();
    liveAttempts.set(attemptId, controller);
    let transferred, releaseSlot;
    let unsubscribe;
    let claimed = false;
    let saving = true;
    const interrupt = () => { if (claimed) void finish(ref, attemptId, { error: 'interrupted' }).catch(() => {}); };
    signal.addEventListener('abort', interrupt, { once: true });
    try {
      const slot = await storage.beginImageGeneration(ref, { attemptId, startedAt: Date.now(), aspectRatio, automatic });
      if (!slot) return;
      claimed = true;
      saving = false;
      const verify = async () => {
        try {
          const current = await storage.readImageSlot(ref);
          if (current?.generationAttemptId !== attemptId || current.generationStatus !== 'generating')
            controller.abort(aborted());
        } catch { controller.abort(aborted()); }
      };
      if (automatic) releaseSlot = await acquirePermit(requestSignal);
      unsubscribe = storage.subscribe(spaceId, () => { void verify(); });
      await verify();
      requestSignal.throwIfAborted();
      transferred = await generatePhoneImage({
        app: slotApp(ref), prompt: slot.description, aspectRatio, signal: requestSignal,
      });
      requestSignal.throwIfAborted();
      saving = true;
      const ready = await finish(ref, attemptId, { ...transferred, signal: requestSignal });
      if (ready) {
        transferred = null;
        if (ref.platform === 'rednote') {
          void media.acquireImage(ready.assetId, { signal }).then(handle => handle.release()).catch(error => {
            if (!signal.aborted) report(ref, '图片已保存，但读取失败：' + error.message);
          });
        }
      } else requestSignal.throwIfAborted();
    } catch (error) {
      const code = requestSignal.aborted ? 'interrupted' : saving ? 'image_save_failed' :
        Object.hasOwn(phoneImageErrors, error?.code) ? error.code : 'generation_failed';
      if (!requestSignal.aborted) {
        const reason = code === 'media_transfer_failed' ? error.message : phoneImageErrors[code];
        const detail = code === 'image_save_failed' && error.name === 'QuotaExceededError' ? '（本机存储空间不足）' : '';
        report(ref, reason + detail);
      }
      if (claimed) {
        try { await finish(ref, attemptId, { error: code }); }
        catch { if (!signal.aborted) report(ref, phoneImageErrors.image_save_failed); }
      }
    } finally {
      releaseSlot?.();
      unsubscribe?.();
      signal.removeEventListener('abort', interrupt);
      liveAttempts.delete(attemptId);
      if (transferred?.assetId) await media.delete(transferred.assetId).catch(() => {});
    }
  }

  async function start(ref, { aspectRatio = '1:1', automatic = false } = {}) {
    if (ref.spaceId !== spaceId || signal.aborted) return;
    const attemptId = crypto.randomUUID();
    const work = () => run(ref, attemptId, aspectRatio, automatic, signal);
    const release = retainServices?.();
    try {
      return await (locks ? locks.request(lockName(attemptId), work) : work());
    } finally {
      if (release) release();
    }
  }

  async function recover(ref, slot) {
    const attemptId = slot.generationAttemptId;
    if (liveAttempts.has(attemptId)) return;
    if (locks) {
      await locks.request(lockName(attemptId), { ifAvailable: true }, lock =>
        lock ? finish(ref, attemptId, { error: 'interrupted' }) : null);
    } else if (Date.now() - slot.generationStartedAt >= leaseMs) {
      await finish(ref, attemptId, { error: 'interrupted' });
    }
  }

  function watch(ref, { signal: viewSignal, onChange, onError }) {
    if (viewSignal.aborted) return;
    let version = 0;
    let timer;
    const update = async () => {
      const token = ++version;
      clearTimeout(timer);
      try {
        const slot = await storage.readImageSlot(ref);
        if (viewSignal.aborted || token !== version) return;
        onChange(slot);
        if (slot?.generationStatus !== 'generating') return;
        await recover(ref, slot);
        if (!locks && !viewSignal.aborted && token === version) {
          const remaining = leaseMs - (Date.now() - slot.generationStartedAt);
          if (remaining > 0) timer = setTimeout(update, remaining);
        }
      } catch (error) {
        if (!viewSignal.aborted && token === version) onError(error);
      }
    };
    const unsubscribe = storage.subscribe(spaceId, update);
    viewSignal.addEventListener('abort', () => { unsubscribe(); clearTimeout(timer); }, { once: true });
    void update();
  }

  const unsubscribe = storage.subscribeNewImageSlots(ref => {
    if (ref.spaceId === spaceId)
      void start(ref, { automatic: true, aspectRatio: phoneImageAspect(ref.ratio) }).catch(() => {
        if (!signal.aborted) report(ref, phoneImageErrors.generation_failed);
      });
  });
  signal.addEventListener('abort', unsubscribe, { once: true });

  return {
    generatePhoneImage, start, watch,
    async cancel(ref, attemptId) {
      if (ref.spaceId !== spaceId || !attemptId) return;
      if (await finish(ref, attemptId, { error: 'cancelled' })) liveAttempts.get(attemptId)?.abort(aborted());
    },
    async getSettings() {
      const config = await phoneImageLocal.get();
      if (!config) return null;
      const { provider, baseUrl, model } = config;
      return { provider, baseUrl, model, hasKey: Boolean(config.apiKey) };
    },
    async saveSettings(input) {
      if (input === null) return phoneImageLocal.put(null);
      let apiKey = input.apiKey?.trim();
      if (!apiKey) {
        const prior = await phoneImageLocal.get();
        const source = normalizeImageConfig({ ...input, apiKey: prior?.apiKey });
        if (prior.provider !== source.provider || prior.baseUrl !== source.baseUrl)
          throw new Error('更换生图供应商或地址时，请重新输入 API Key');
        apiKey = prior.apiKey;
      }
      await phoneImageLocal.put(normalizeImageConfig({ ...input, apiKey }));
    },
  };
}

function slotApp(ref) {
  return ref.kind === 'message' ? 'wechat' : ref.platform;
}
