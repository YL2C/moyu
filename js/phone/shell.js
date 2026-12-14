import { createPhoneActions } from './phone-actions.js';
import { settingError, settingSection, skinPhoneControls } from './phone-controls.js';
import { el } from '../util.js';
import { phoneIcon } from './icons.js';
import { renderPhoneConnectionSettings } from './connection-settings.js';
import { renderImageSettings } from './image-settings.js';
import { renderMediaSettings } from './media-settings.js';
import { mountWechat } from './wechat.js';
import { mountPhoneSocial } from './social-app.js';
import { renderIdentitySettings, renderPhoneContacts } from './identity-settings.js';
import { communityRefreshCount, communityRefreshMax } from './model.js';

const images = {
  wechat: new URL('../../assets/phone/wechat.png', import.meta.url).href,
  weibo: new URL('../../assets/phone/weibo.png', import.meta.url).href,
  settings: new URL('../../assets/phone/settings.png', import.meta.url).href,
};
const apps = [['wechat', '微信'], ['weibo', '微博'], ['rednote', '小红书'], ['settings', '设置']];

export function renderPhoneShell(container, { adapters, spaceId, hostStoryId, title, returnToMoyu, signal }) {
  const { media, storage } = adapters;
  const screen = el('main', { class: 'moyu-phone-screen' });
  const clock = el('time', { class: 'moyu-phone-clock' });
  const wallpaper = el('div', { class: 'moyu-phone-wallpaper', 'aria-hidden': 'true' });
  const back = el('button', { class: 'moyu-phone-back', type: 'button', onclick: returnToMoyu },
    phoneIcon('back'), '墨游');
  const home = el('button', { class: 'moyu-phone-home', type: 'button', 'aria-label': '返回手机桌面', onclick: renderHome });
  const chrome = el('div', { class: 'moyu-phone-chrome' }, back);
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
    clock.textContent = formatClock.format(now);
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
    delete shell.dataset.phoneApp;
    home.hidden = true;
    const grid = el('div', { class: 'moyu-phone-grid app-grid' });
    for (const [id, label] of apps) {
      const icon = images[id] ? el('img', { src: images[id], alt: '' }) : phoneIcon('rednote');
      grid.append(el('button', { type: 'button', class: 'moyu-phone-app app-icon', onclick: () => openApp(id, label) },
        el('span', { class: 'moyu-phone-app-icon app-icon-bg custom-icon', 'data-app': id }, icon), el('span', { class: 'app-name' }, label)));
    }
    screen.replaceChildren(el('div', { class: 'moyu-phone-desktop home-screen home-layout-icons' },
      el('div', { class: 'moyu-phone-clock-stack time-display' }, clock, date, el('div', { class: 'moyu-phone-space' }, title)),
      grid));
  }
  async function openApp(id, label) {
    panel?.abort();
    panel = new AbortController();
    const life = AbortSignal.any([panel.signal, signal]);
    shell.dataset.phoneApp = id;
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
    const view = el('section', { class: 'moyu-phone-panel settings-app' }, el('header', { class: 'app-header yzp-settings-header' },
      el('button', { type: 'button', 'aria-label': '返回手机桌面', class: 'app-back-btn', onclick: renderHome }, phoneIcon('back')),
      el('h1', {}, label)));
    const body = el('div', { class: 'moyu-phone-panel-body app-body yzp-settings-body' });
    const actions = createPhoneActions(view, life, 'phone-social-feedback');
    view.querySelector('header').append(actions.banner);
    body.addEventListener('click', event => {
      if (event.target.closest('button')) actions.feedback('');
    }, { capture: true, signal: life });
    view.append(body);
    screen.replaceChildren(view);
    try {
      if (id === 'contacts') {
        const contacts = settingSection('通讯录');
        body.append(contacts);
        await renderPhoneContacts(contacts, { adapters, spaceId, signal: life });
        skinPhoneControls(contacts);
        return;
      }
      const connections = settingSection('模型线路');
      const mediaPanel = settingSection('媒体服务与壁纸');
      const image = settingSection();
      const identity = settingSection();
      const community = settingSection('社区刷新条数');
      body.append(connections, mediaPanel, image, identity, community);
      await renderPhoneConnectionSettings(connections, { api: adapters.api, storage, spaceId, signal: life });
      await renderMediaSettings(mediaPanel, { media, storage, spaceId, signal: life, onWallpaper: refreshWallpaper });
      if (adapters.api.images) await renderImageSettings(image, { images: adapters.api.images, storage, spaceId, signal: life });
      await renderIdentitySettings(identity, { storage, spaceId, signal: life, openContacts: () => openApp('contacts', '全局联系人管理') });
      const space = await storage.readSpace(spaceId);
      if (space && !life.aborted) renderCommunitySettings(community, { storage, space, life });
      skinPhoneControls(body);
    }
    catch (error) { if (!life.aborted) actions.feedback(error.message, true); }
  }

  renderHome();
  adapters.api.images?.subscribeFailures?.(({ app, message }) => {
    if (shell.dataset.phoneApp === (app === 'moments' ? 'wechat' : app))
      screen.firstElementChild?.dispatchEvent(new CustomEvent('phone:action-error', { detail: message }));
  }, signal);
  adapters.context.watchHostContacts?.(hostStoryId, { signal, refresh: async () => {
    await storage.syncHostContacts(await storage.readSpace(spaceId), signal);
  }, onError: error => screen.querySelector('.wechat-app')?.dispatchEvent(new CustomEvent('phone:action-error', { detail: error.message })) });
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

function renderCommunitySettings(panel, { storage, space, life }) {
  const submit = el('button', { type: 'submit' }, '保存刷新条数');
  const status = el('p', { role: 'status' });
  const fields = Object.fromEntries([['weibo', '微博'], ['rednote', '小红书'], ['moments', '朋友圈']].map(([app, name]) => {
    const field = el('select', { 'aria-label': name + '刷新条数' },
      ...Array.from({ length: communityRefreshMax }, (_, i) => el('option', { value: i + 1 }, (i + 1) + ' 条')));
    field.value = String(communityRefreshCount(space.prefs, app));
    return [app, { name, field }];
  }));
  panel.append(el('form', { onsubmit: async event => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    try {
      const communityRefreshCounts = Object.fromEntries(Object.entries(fields).map(([app, { field }]) => [app, Number(field.value)]));
      await storage.updateSpace(space.id, { prefs: { communityRefreshCounts } });
      status.textContent = '已保存刷新条数';
    } catch (error) {
      if (!life.aborted) settingError(status, error);
    } finally { submit.disabled = false; }
  } }, ...Object.values(fields).map(({ name, field }) => el('label', {}, el('span', {}, name + '刷新条数'), field)), submit, status));
}
