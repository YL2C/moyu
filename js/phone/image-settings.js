import { el } from '../util.js';
import { settingError } from './phone-controls.js';
import { phoneImageApps, automaticImages } from './model.js';

const defaults = { siliconflow: 'https://api.siliconflow.cn/v1', openai: 'https://api.openai.com/v1' };
const appLabels = { wechat: '微信', moments: '朋友圈', weibo: '微博', rednote: '小红书' };
const label = (name, control) => el('label', {}, name, control);

export async function renderImageSettings(root, { images, storage, spaceId, signal }) {
  const [config, space] = await Promise.all([images.getSettings(), storage.readSpace(spaceId)]);
  signal.throwIfAborted();
  const prefs = space?.prefs ?? {};
  const provider = el('select', { 'aria-label': '生图供应商' }, el('option', { value: 'siliconflow' }, '硅基流动'),
    el('option', { value: 'openai' }, 'OpenAI 兼容'));
  provider.value = config?.provider ?? 'siliconflow';
  const address = el('input', { type: 'url', value: config?.baseUrl ?? defaults[provider.value],
    autocomplete: 'off', 'aria-label': '生图 API Base URL' });
  const model = el('input', { value: config?.model ?? '', maxlength: 256, autocomplete: 'off', 'aria-label': '生图模型名' });
  const key = el('input', { type: 'password', maxlength: 4096, autocomplete: 'new-password',
    placeholder: config?.hasKey ? '已保存密钥，留空继续使用' : '输入生图 API Key', 'aria-label': '生图 API Key' });
  provider.addEventListener('change', () => {
    if (!address.value.trim() || Object.values(defaults).includes(address.value.trim())) address.value = defaults[provider.value];
  });
  const auto = el('input', { type: 'checkbox', checked: prefs.imageAuto === true, 'aria-label': '新图自动生图' });
  const styles = phoneImageApps.map(app => {
    const style = prefs.imageStyles?.[app];
    const name = appLabels[app];
    const toggle = el('input', { type: 'checkbox', checked: automaticImages(prefs, app), 'aria-label': name + '自动生图' });
    const prefix = el('textarea', { maxlength: 1500, rows: 2, 'aria-label': name + '风格前缀' }, style?.prefix);
    const suffix = el('textarea', { maxlength: 1500, rows: 2, 'aria-label': name + '风格后缀' }, style?.suffix);
    return { app, toggle, prefix, suffix, node: el('fieldset', {}, el('legend', {}, name), label(name + '自动生图', toggle), label('风格前缀', prefix), label('风格后缀', suffix)) };
  });
  let savedAuto = auto.checked;
  let toggledGroup = false;
  auto.addEventListener('change', () => {
    toggledGroup = true;
    for (const style of styles) style.toggle.checked = auto.checked;
  });
  const status = el('p', { role: 'status' });
  const section = el('section', { class: 'phone-image-settings', 'aria-label': '生图配置' });
  let saving = false;
  function button(name, action) {
    return el('button', { type: 'button', onclick: async event => {
      if (saving || signal.aborted) return;
      const node = event.currentTarget;
      node.disabled = saving = true;
      status.textContent = '';
      try {
        const message = await action();
        if (!signal.aborted) status.textContent = message;
      } catch (error) {
        if (!signal.aborted) settingError(status, error);
      } finally { node.disabled = saving = false; }
    } }, name);
  }
  section.append(el('h2', { class: 'setting-section-title' }, '生图配置'), label('供应商', provider), label('API Base URL', address),
    label('API Key', key), label('模型名', model), button('保存本机生图配置', async () => {
      await images.saveSettings({ provider: provider.value, baseUrl: address.value, apiKey: key.value, model: model.value });
      key.value = '';
      key.placeholder = '已保存密钥，留空继续使用';
      return '已保存本机生图配置';
    }), button('清除本机生图配置', async () => {
      await images.saveSettings(null);
      key.value = '';
      key.placeholder = '输入生图 API Key';
      return '已清除本机生图配置';
    }), el('label', { class: 'phone-image-auto' }, auto, '新图自动生图'),
    el('p', { class: 'phone-image-settings-note' }, '开启后，只为此后新出现的 AI 配图发起一次自动生成。'),
    el('details', {}, el('summary', {}, '各应用的生图风格'), ...styles.map(style => style.node)),
    button('保存生图偏好', async () => {
      await storage.updateSpace(spaceId, { prefs: { imageAuto: auto.checked,
        imageAutoApps: Object.fromEntries(styles.map(({ app, toggle }) =>
          [app, auto.checked !== savedAuto && !toggledGroup ? auto.checked : toggle.checked])),
        imageStyles: Object.fromEntries(styles.map(({ app, prefix, suffix }) =>
          [app, { prefix: prefix.value, suffix: suffix.value }])) } });
      if (auto.checked !== savedAuto && !toggledGroup) for (const style of styles) style.toggle.checked = auto.checked;
      savedAuto = auto.checked;
      toggledGroup = false;
      return '已保存生图偏好';
    }), status);
  root.append(section);
}
