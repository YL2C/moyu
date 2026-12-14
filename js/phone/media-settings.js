import { el } from '../util.js';
import { settingError } from './phone-controls.js';

export async function renderMediaSettings(root, { media, storage, spaceId, signal, onWallpaper }) {
  const config = await media.getSettings();
  signal.throwIfAborted();
  const address = el('input', { type: 'url', autocomplete: 'off', placeholder: 'https://media.example.com' });
  const token = el('input', { type: 'password', autocomplete: 'off' });
  const file = el('input', { type: 'file', accept: 'image/jpeg,image/png,image/webp' });
  const status = el('p', { role: 'status', 'aria-live': 'polite' });
  address.value = config?.url ?? '';
  token.value = config?.token ?? '';
  let busy = false;
  const act = operation => async event => {
    if (busy || signal.aborted) return;
    busy = true;
    event.currentTarget.disabled = true;
    const button = event.currentTarget;
    status.textContent = '处理中…';
    try {
      const message = await operation();
      if (!signal.aborted) status.textContent = message;
    } catch (error) {
      if (!signal.aborted) settingError(status, error);
    } finally { button.disabled = false; busy = false; }
  };
  root.append(
    el('label', {}, '媒体服务 HTTPS 地址', address),
    el('label', {}, '独立媒体口令', token),
    el('button', { type: 'button', onclick: act(async () => {
      const url = address.value;
      const secret = token.value;
      await media.saveSettings(url.trim() || secret.trim() ? { url, token: secret } : null);
      await onWallpaper();
      return '已保存本机媒体设置';
    }) }, '保存媒体设置'),
    el('label', {}, '选择壁纸图片', file),
    el('button', { type: 'button', onclick: act(async () => {
      if (!file.files?.length) throw new Error('请先选择一张图片');
      const asset = await media.upload(file.files[0], { signal });
      try {
        await storage.updateSpace(spaceId, { wallpaperAssetId: asset.assetId });
      } catch (error) {
        await media.delete(asset.assetId).catch(() => {});
        throw error;
      }
      await onWallpaper();
      return '已设置壁纸';
    }) }, '上传壁纸'),
    el('button', { type: 'button', onclick: act(async () => {
      await storage.updateSpace(spaceId, { wallpaperAssetId: null });
      await onWallpaper();
      return '已恢复默认壁纸';
    }) }, '恢复默认壁纸'),
    status,
  );
}
