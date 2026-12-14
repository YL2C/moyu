import { el } from '../util.js';

function errorMessage(error, aborted) {
  const message = error?.message || '操作失败';
  const code = error?.code || error?.kind || '';
  if (aborted || error?.name === 'AbortError' || code === 'aborted') return '操作已取消';
  if (code === 'phone_format') return message;
  if (code === 'media_transfer_failed' || /媒体.*(失败|HTTP)|转存/u.test(message)) return '媒体转存失败：' + message;
  if (/network|timeout/.test(code) || error?.name === 'TypeError' && /fetch|network/i.test(message)) return '网络错误：' + message;
  if (/auth|cooldown|config/.test(code) || /API 连接|线路|配置.*API/u.test(message)) return '线路不可用：' + message;
  if (error?.status || /rate|server|upstream|service/.test(code)) return '模型服务错误：' + message;
  return message;
}

export function createPhoneActions(root, life, className) {
  const text = el('span', { role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' });
  const close = el('button', { type: 'button', class: 'phone-feedback-close', 'aria-label': '关闭提示', hidden: true,
    onclick: () => { banner.hidden = true; } }, '×');
  const cancel = el('button', { type: 'button', class: 'phone-feedback-close', hidden: true,
    onclick: () => current?.controller.abort() }, '取消');
  const banner = el('div', { class: className + ' phone-feedback', hidden: true }, text, close, cancel);
  let current;
  root.addEventListener('phone:action-error', event => { feedback(event.detail, true); }, { signal: life });

  function feedback(message, error = false) {
    if (life.aborted || !message && current?.generating) return;
    text.textContent = message ?? '';
    banner.hidden = !message;
    banner.dataset.error = String(error);
    close.hidden = !error;
  }

  function sync() {
    for (const button of root.querySelectorAll('[data-ai-action]')) {
      const label = button.querySelector('[data-ai-label]');
      const loading = current?.generating && current.action === button.dataset.aiAction;
      if (current && !button.disabled) {
        button.disabled = true;
        button.dataset.phoneDisabled = '';
      } else if (!current && Object.hasOwn(button.dataset, 'phoneDisabled')) {
        button.disabled = false;
        delete button.dataset.phoneDisabled;
      }
      if (label) label.textContent = loading ? '生成中…' : label.dataset.aiLabel;
    }
  }

  async function run(operation, options = {}) {
    if (current || life.aborted) return;
    const controller = new AbortController();
    const { action, signal: routeSignal, cancellable } = options;
    const signal = AbortSignal.any([life, controller.signal, ...(routeSignal ? [routeSignal] : [])]);
    const job = { controller, action, generating: !!action };
    current = job;
    root.setAttribute('aria-busy', 'true');
    cancel.hidden = !cancellable;
    if (action) feedback('生成中…');
    else feedback('');
    sync();
    try {
      signal.throwIfAborted();
      await operation(signal);
      if (signal.aborted) feedback('操作已取消', true);
      else if (text.textContent === '生成中…') { banner.hidden = true; text.textContent = ''; }
    } catch (error) {
      if (!life.aborted) feedback(errorMessage(error, signal.aborted), true);
    } finally {
      current = undefined;
      cancel.hidden = true;
      root.removeAttribute('aria-busy');
      sync();
    }
  }
  return { banner, feedback, run, sync, isBusy: () => !!current };
}

export const aiLabel = text => el('span', { 'data-ai-label': text }, text);

export function bindPullRefresh(container, { enabled, refresh, signal }) {
  let start;
  const reset = () => {
    start = undefined;
    delete container.dataset.pullReady;
  };
  container.addEventListener('touchstart', event => {
    reset();
    const point = event.touches[0];
    if (!enabled() || container.scrollTop > 0 || event.touches.length !== 1 ||
        point.clientX < container.getBoundingClientRect().left + 28 ||
        event.target.closest('button,input,textarea,select,a,[data-no-swipe],.rn-comments,.weibo-comment-thread')) return;
    start = { x: point.clientX, y: point.clientY, distance: 0 };
  }, { passive: true, signal });
  container.addEventListener('touchmove', event => {
    if (!start) return;
    const point = event.touches[0];
    if (event.touches.length !== 1 || container.scrollTop > 0) return reset();
    const dx = Math.abs(point.clientX - start.x);
    const dy = point.clientY - start.y;
    if (dy < -8 || dx > 14 && dx > dy * 0.65) return reset();
    start.distance = dy;
    if (dy >= 76 && dy > dx * 1.6) container.dataset.pullReady = '';
    else delete container.dataset.pullReady;
  }, { passive: true, signal });
  container.addEventListener('touchend', () => {
    const trigger = start?.distance >= 76 && Object.hasOwn(container.dataset, 'pullReady') && enabled();
    reset();
    if (trigger) refresh();
  }, { passive: true, signal });
  container.addEventListener('touchcancel', reset, { passive: true, signal });
}
