import { settingError, skinPhoneControls } from './phone-controls.js';
import { isHiddenHostContact } from './model.js';
import { el } from '../util.js';
import { allDirectoryRows, byId, editInput, labelField, textButton } from './wechat-dom.js';
import { renderContact } from './wechat-directory.js';

function actions(status, signal) {
  let busy = false;
  return async operation => {
    if (busy || signal.aborted) return;
    busy = true;
    status.textContent = '';
    try { await operation(); }
    catch (error) { if (!signal.aborted) settingError(status, error); }
    finally { busy = false; }
  };
}

export async function renderIdentitySettings(root, { storage, spaceId, signal, openContacts }) {
  const [space, contacts] = await Promise.all([
    storage.readSpace(spaceId), allDirectoryRows(storage, 'contact', spaceId, signal),
  ]);
  signal.throwIfAborted();
  const select = el('select', { 'aria-label': '手机身份' }, ...contacts.map(contact => el('option', { value: contact.id }, contact.displayName)));
  select.value = space.phoneIdentityId;
  const name = editInput('', { 'aria-label': '马甲名称', maxlength: 100 });
  const status = el('p', { role: 'status' });
  const run = actions(status, signal);
  const switched = id => {
    select.value = id;
    select.dispatchEvent(new Event('change'));
    status.textContent = '当前手机身份已切换为「' + select.selectedOptions[0].textContent + '」';
  };
  root.append(el('section', { class: 'phone-identity-settings' }, el('h2', { class: 'setting-section-title' }, '手机身份'),
    labelField('当前身份', select), textButton('切换身份', () => run(async () => {
      const space = await storage.switchIdentity(spaceId, select.value);
      switched(space.phoneIdentityId);
    })),
    labelField('新马甲', name), textButton('创建并切换', () => run(async () => {
      const label = name.value.trim();
      const space = await storage.createIdentity(spaceId, label);
      select.append(el('option', { value: space.phoneIdentityId }, label));
      name.value = '';
      switched(space.phoneIdentityId);
    })),
    textButton('全局联系人管理', openContacts), status));
}

export async function renderPhoneContacts(root, { adapters, spaceId, signal }) {
  const { storage } = adapters;
  let current;
  const screen = el('div', { class: 'phone-identity-settings' });
  const status = el('p', { role: 'status' });
  const run = actions(status, signal);
  root.append(screen, status);
  async function show(route = {}) {
    current?.abort();
    current = new AbortController();
    const viewSignal = AbortSignal.any([current.signal, signal]);
    const [space, contacts] = await Promise.all([
      storage.readSpace(spaceId), allDirectoryRows(storage, 'contact', spaceId, viewSignal),
    ]);
    if (viewSignal.aborted) return;
    if (route.id || route.add) {
      const form = await renderContact({
        adapters, space, names: byId(contacts), history: { back: () => show() }, run, signal: viewSignal, life: signal,
      }, route.id, { crossWorld: route.add === 'cross', canMessage: false });
      if (!viewSignal.aborted) {
        screen.replaceChildren(textButton('返回通讯录', () => run(show)), form);
        skinPhoneControls(form);
      }
      return;
    }
    screen.replaceChildren(
      textButton('添加跨世界联系人', () => run(() => show({ add: 'cross' }))),
      textButton('新建联系人', () => run(() => show({ add: 'custom' }))),
      ...contacts.map(contact => textButton(contact.displayName + (isHiddenHostContact(contact, space) ? '（已隐藏）' : ''), () => run(() => show({ id: contact.id })))),
    );
  }
  await show();
}
