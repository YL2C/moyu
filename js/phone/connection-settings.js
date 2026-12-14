import { el } from '../util.js';
import { settingError } from './phone-controls.js';

export async function renderPhoneConnectionSettings(root, { api, storage, spaceId, signal }) {
  const [options, resolved] = await Promise.all([api.listConnections(), api.resolveConnection({ spaceId })]);
  signal.throwIfAborted();
  const field = el('select', { 'aria-label': 'Phone 默认模型/线路' },
    el('option', { value: '' }, '跟随宿主故事（默认）'));
  for (const { id, label, model } of options) {
    field.append(el('option', { value: id }, label === model ? label : label + ' · ' + model));
  }
  const fixedId = resolved.policy.mode === 'fixed' ? resolved.policy.connectionId : null;
  const unavailable = fixedId && !options.some(option => option.id === fixedId);
  if (unavailable) field.append(el('option', { value: fixedId, disabled: true }, '原线路已不可用'));
  field.value = fixedId ?? '';

  const status = el('p', { role: 'status', 'aria-live': 'polite' });
  const save = el('button', { type: 'button' }, '保存 Phone 线路');
  const canSave = () => !field.value || options.some(option => option.id === field.value);
  function showEffective(result) {
    const connection = result.connection;
    const name = connection && (connection.label === connection.model ? connection.label : connection.label + ' · ' + connection.model);
    const warning = result.unavailable.some(item => item.source === 'phone');
    status.textContent = warning ? '原线路已不可用 · ' + (result.hostStoryId ? '当前跟随宿主故事' : '当前跟随墨游默认连接')
      + (name ? ' · ' + name : '') : name ? '当前线路 · ' + name : '墨游暂无可用线路';
  }
  showEffective(resolved);
  save.disabled = !canSave();
  field.addEventListener('change', () => { save.disabled = !canSave(); });
  save.addEventListener('click', async () => {
    if (signal.aborted || !canSave()) return;
    const selected = field.value;
    field.disabled = save.disabled = true;
    try {
      if (selected && !(await api.listConnections()).some(option => option.id === selected)) {
        throw new Error('所选线路已不可用，请重新选择');
      }
      signal.throwIfAborted();
      await storage.updateSpace(spaceId, { apiConnection: selected
        ? { mode: 'fixed', connectionId: selected } : { mode: 'host', connectionId: null } });
      const current = await api.resolveConnection({ spaceId });
      if (!signal.aborted) showEffective(current);
    } catch (error) {
      if (!signal.aborted) settingError(status, error);
    } finally {
      field.disabled = false;
      save.disabled = !canSave();
    }
  });
  root.append(el('label', {}, 'Phone 默认模型/线路', field), save, status);
}
