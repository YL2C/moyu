import { el } from '../util.js';
import { phoneIcon } from './icons.js';
import { renderPhoneConnectionSettings } from './connection-settings.js';
import { renderImageSettings } from './image-settings.js';
import { renderMediaSettings } from './media-settings.js';
import { mountWechat } from './wechat.js';
import { mountPhoneSocial } from './social-app.js';
import { renderIdentitySettings, renderPhoneContacts } from './identity-settings.js';

const images = {
  wechat: new URL('../../assets/phone/wechat.png', import.meta.url).href,
  weibo: new URL('../../assets/phone/weibo.png', import.meta.url).href,
  settings: new URL('../../assets/phone/settings.png', import.meta.url).href,
};
const apps = [['wechat', '微信'], ['weibo', '微博'], ['rednote', '小红书'], ['settings', '设置']];

export function renderPhoneShell(container, { adapters, spaceId, title, returnToMoyu, signal }) {
  const { media, storage } = adapters;
  const screen = el('main', { class: 'moyu-phone-screen' });
  const clock = el('time', { class: 'moyu-phone-clock' });
  const statusTime = el('time');
  const wallpaper = el('div', { class: 'moyu-phone-wallpaper', 'aria-hidden': 'true' });
  const back = el('button', { class: 'moyu-phone-back', type: 'button', onclick: returnToMoyu },
    phoneIcon('back'), '墨游');
  const home = el('button', { class: 'moyu-phone-home', type: 'button', 'aria-label': '返回手机桌面', onclick: renderHome });
  const chrome = el('div', { class: 'moyu-phone-chrome' }, back, el('span', { class: 'moyu-phone-status' },
    statusTime, phoneIcon('wifi'), phoneIcon('battery')));
  const shell = el('div', { class: 'moyu-phone-root' }, wallpaper, chrome, screen, home);
  container.append(shell);
  let panel;
  let wallGeneration = 0;
  let currentWallpaper;
  const formatClock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  const formatDay = new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric', weekday: 'long' });
  const date = el('div', { class: 'moyu-phone-date' });
  const tick = () => {
    const now = new Date();
    clock.textContent = statusTime.textContent = formatClock.format(now);
    date.textContent = formatDay.format(now);
  };
  const interval = setInterval(tick, 15_000);
  tick();

  async function refreshWallpaper() {
    const generation = ++wallGeneration;
    currentWallpaper?.release();
    currentWallpaper = null;
    wallpaper.style.removeProperty('background-image');
    const assetId = storage.getSpace(spaceId)?.wallpaperAssetId;
    if (!assetId || signal.aborted) return;
    try {
      const handle = await media.acquireImage(assetId, { signal });
      if (generation !== wallGeneration || signal.aborted) { handle.release(); return; }
      currentWallpaper = handle;
      wallpaper.style.backgroundImage = 'url("' + handle.url + '")';
    } catch { /* Default wallpaper stays visible when the media service is unavailable. */ }
  }

  function renderHome() {
    panel?.abort();
    home.hidden = true;
    const grid = el('div', { class: 'moyu-phone-grid' });
    for (const [id, label] of apps) {
      const icon = images[id] ? el('img', { src: images[id], alt: '' }) : phoneIcon('rednote');
      grid.append(el('button', { type: 'button', class: 'moyu-phone-app', onclick: () => openApp(id, label) },
        el('span', { class: 'moyu-phone-app-icon', 'data-app': id }, icon), el('span', {}, label)));
    }
    screen.replaceChildren(el('div', { class: 'moyu-phone-desktop' },
      el('div', { class: 'moyu-phone-clock-stack' }, clock, date, el('div', { class: 'moyu-phone-space' }, title)),
      grid));
  }
  async function openApp(id, label) {
    panel?.abort();
    panel = new AbortController();
    const life = AbortSignal.any([panel.signal, signal]);
    home.hidden = false;
    if (id === 'wechat') {
      const view = el('section', { class: 'wechat-app', 'aria-label': '微信应用' });
      screen.replaceChildren(view);
      mountWechat(view, { adapters, spaceId, signal: life, onExit: renderHome });
      return;
    }
    if (id === 'weibo' || id === 'rednote') {
      const view = el('section', { class: id === 'weibo' ? 'weibo-app' : 'rednote-app', 'aria-label': label });
      screen.replaceChildren(view);
      mountPhoneSocial(view, { platform: id, adapters, spaceId, signal: life, onExit: renderHome });
      return;
    }
    const view = el('section', { class: 'moyu-phone-panel' }, el('header', {},
      el('button', { type: 'button', 'aria-label': '返回手机桌面', onclick: renderHome }, phoneIcon('back')),
      el('h1', {}, label)));
    const body = el('div', { class: 'moyu-phone-panel-body' });
    view.append(body);
    screen.replaceChildren(view);
    try {
      if (id === 'contacts') {
        await renderPhoneContacts(body, { adapters, spaceId, signal: life });
        return;
      }
      await renderPhoneConnectionSettings(body, { api: adapters.api, storage, spaceId, signal: life });
      await renderMediaSettings(body, { media, storage, spaceId, signal: life, onWallpaper: refreshWallpaper });
      if (adapters.api.images) await renderImageSettings(body, { images: adapters.api.images, storage, spaceId, signal: life });
      await renderIdentitySettings(body, { storage, spaceId, signal: life, openContacts: () => openApp('contacts', '全局联系人管理') });
    }
    catch (error) { if (!life.aborted) body.textContent = error.message; }
  }

  renderHome();
  void refreshWallpaper();
  // Another tab or a restore invalidates the local cache. Never create a new space on a restore notification.
  const unsubscribe = storage.subscribe(spaceId, () => { void refreshWallpaper(); });
  return () => {
    panel?.abort();
    clearInterval(interval);
    unsubscribe();
    currentWallpaper?.release();
  };
}
