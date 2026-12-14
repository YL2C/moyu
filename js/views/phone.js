import { el } from '../util.js';
import { createPhoneApiAdapter } from '../phone/api-adapter.js';
import { createPhoneImageAdapter } from '../phone/image-adapter.js';
import { createPhoneContextAdapter } from '../phone/context-adapter.js';
import { createPhoneMediaAdapter } from '../phone/media-adapter.js';
import { createPhoneStorageAdapter } from '../phone/storage-adapter.js';
import { renderPhoneShell } from '../phone/shell.js';

// Re-entering a busy space must share the original subscriptions and media cache.
const sessions = new Map();
function sessionFor(spaceId, context, storage) {
  const existing = sessions.get(spaceId);
  if (existing) {
    storage.dispose();
    return existing;
  }
  const services = new AbortController();
  const media = createPhoneMediaAdapter();
  let leases = 0;
  function retainServices() {
    leases++;
    return () => {
      if (--leases) return;
      sessions.delete(spaceId);
      services.abort();
      storage.dispose();
      media.dispose();
    };
  }
  const images = createPhoneImageAdapter({ storage, media, spaceId, signal: services.signal, retainServices });
  const adapters = { api: createPhoneApiAdapter({ images }), context, media, storage, retainServices };
  sessions.set(spaceId, adapters);
  return adapters;
}

export async function render(container, { storyId, returnTo }) {
  const controller = new AbortController();
  const context = createPhoneContextAdapter();
  const storage = createPhoneStorageAdapter({ context });
  const leave = target => { location.hash = target; };
  let cleanup, release;
  try {
    const host = storyId && await context.readHost(storyId);
    if (storyId && !host) throw new Error('找不到宿主故事');
    const spaceId = await storage.warmSpace({ hostStoryId: storyId, signal: controller.signal });
    const adapters = sessionFor(spaceId, context, storage);
    release = adapters.retainServices();
    await adapters.storage.syncHostContacts(await adapters.storage.readSpace(spaceId), controller.signal);
    cleanup = renderPhoneShell(container, { adapters, spaceId, hostStoryId: storyId, title: host?.title || '自由空间',
      returnToMoyu: () => leave(returnTo || (storyId ? '#/play/' + encodeURIComponent(storyId) : '#/')),
      signal: controller.signal });
  } catch (error) {
    if (!release) storage.dispose();
    container.append(el('div', { class: 'moyu-phone-root' },
      el('div', { class: 'moyu-phone-unavailable' },
        el('p', { role: 'status' }, error.message),
        el('button', { type: 'button', onclick: () => leave('#/') }, '‹ 墨游'),
        storyId ? el('button', { type: 'button', onclick: () => leave('#/phone') }, '进入自由空间') : null)));
  }
  return () => { controller.abort(); cleanup?.(); release?.(); };
}
