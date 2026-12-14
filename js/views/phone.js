import { el } from '../util.js';
import { createPhoneApiAdapter } from '../phone/api-adapter.js';
import { createPhoneImageAdapter } from '../phone/image-adapter.js';
import { createPhoneContextAdapter } from '../phone/context-adapter.js';
import { createPhoneMediaAdapter } from '../phone/media-adapter.js';
import { createPhoneStorageAdapter } from '../phone/storage-adapter.js';
import { renderPhoneShell } from '../phone/shell.js';

export async function render(container, { storyId, returnTo }) {
  const controller = new AbortController();
  const context = createPhoneContextAdapter();
  const media = createPhoneMediaAdapter();
  const storage = createPhoneStorageAdapter({ context });
  const leave = target => { location.hash = target; };
  let cleanup;
  try {
    const host = storyId && await context.readHost(storyId);
    if (storyId && !host) throw new Error('找不到宿主故事');
    const spaceId = await storage.warmSpace({ hostStoryId: storyId, signal: controller.signal });
    await storage.syncHostContacts(await storage.readSpace(spaceId), controller.signal);
    const images = createPhoneImageAdapter({ storage, media, spaceId, signal: controller.signal });
    const adapters = { api: createPhoneApiAdapter({ images }), context, media, storage };
    cleanup = renderPhoneShell(container, { adapters, spaceId, title: host?.title || '自由空间',
      returnToMoyu: () => leave(returnTo || (storyId ? '#/play/' + encodeURIComponent(storyId) : '#/')),
      signal: controller.signal });
  } catch (error) {
    container.append(el('div', { class: 'moyu-phone-root' },
      el('div', { class: 'moyu-phone-unavailable' },
        el('p', { role: 'status' }, error.message),
        el('button', { type: 'button', onclick: () => leave(returnTo || '#/') }, '‹ 墨游'),
        storyId ? el('button', { type: 'button', onclick: () => leave('#/phone') }, '进入自由空间') : null)));
  }
  return () => { controller.abort(); cleanup?.(); storage.dispose(); media.dispose(); };
}
