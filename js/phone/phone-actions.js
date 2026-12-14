import { el } from '../util.js';
import { phoneTasks, rememberFailure, takeFailure } from './session-tasks.js';
import { takeCommunityFailure, communityRefreshJob, observeCommunityRefresh, startCommunityRefresh } from './community-service.js';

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

function communityErrorMessage(error) {
  const message = errorMessage(error);
  const completion = error?.completion;
  if (!completion) return message;
  const { reason, sse, endMarker, textChars, outputTokens, maxTokens } = completion;
  const finish = reason ?? (endMarker ? '收到结束标记' : sse ? '未收到流结束' : '未报告');
  return message + '（结束 ' + finish + ' · 正文 ' + textChars + ' 字符 · ' +
    (outputTokens === null ? '上游未报输出用量 · 上限 ' + maxTokens : '输出 ' + outputTokens + ' / ' + maxTokens) + ' token）';
}

export function createPhoneActions(root, life, className, retainServices) {
  const text = el('span', { role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' });
  const close = el('button', { type: 'button', class: 'phone-feedback-close', 'aria-label': '关闭提示', hidden: true,
    onclick: () => { banner.hidden = true; } }, '×');
  const cancel = el('button', { type: 'button', class: 'phone-feedback-close', hidden: true,
    onclick: () => current?.controller?.abort() }, '取消');
  const banner = el('div', { class: className + ' phone-feedback', hidden: true }, text, close, cancel);
  let current, sessionKey;
  function reconnect(key, refresh) {
    sessionKey = key;
    const failure = takeFailure(key);
    if (failure) feedback(failure, true);
    const job = phoneTasks.wechat.get(key);
    if (!job || current === job) return;
    current = job;
    root.setAttribute('aria-busy', 'true');
    if (job.generating) {
      cancel.hidden = false;
      feedback('生成中…');
    }
    job.onTyping = () => { if (!life.aborted && current === job) void refresh(); };
    job.done.then(() => {
      if (life.aborted || current !== job) return;
      current = undefined;
      cancel.hidden = true;
      root.removeAttribute('aria-busy');
      feedback('');
      sync();
      void refresh();
    });
  }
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

  async function run(operation, { action, quiet = false, cancellable = false } = {}) {
    if (current || life.aborted) return;
    const controller = cancellable ? new AbortController() : null;
    const key = cancellable && sessionKey;
    if (key && phoneTasks.wechat.has(key)) return;
    const release = key && retainServices?.();
    const signal = controller?.signal ?? life;
    let finish;
    const job = current = { action, generating: !!action && !quiet, controller,
      done: new Promise(resolve => { finish = resolve; }) };
    if (key) phoneTasks.wechat.set(key, job);
    root.setAttribute('aria-busy', 'true');
    if (current.generating) feedback('生成中…');
    else feedback('');
    cancel.hidden = !cancellable || quiet;
    sync();
    try {
      await operation(signal);
      if (signal.aborted) feedback('操作已取消', true);
      else if (text.textContent === '生成中…') { banner.hidden = true; text.textContent = ''; }
    } catch (error) {
      if (key && (life.aborted || sessionKey !== key)) rememberFailure(key, errorMessage(error));
      else if (!life.aborted) feedback(errorMessage(error), true);
    } finally {
      if (key) phoneTasks.wechat.delete(key);
      finish();
      if (release) release();
      current = undefined;
      cancel.hidden = true;
      root.removeAttribute('aria-busy');
      sync();
    }
  }
  return { banner, feedback, run, sync, reconnect, get task() { return current; }, isBusy: () => !!current, cancel: () => current?.controller?.abort() };
}

export const aiLabel = text => el('span', { 'data-ai-label': text }, text);

export function createCommunityRefreshControls(root, life, className, {
  adapters, spaceId, platform, readSpace, isList, onBatch, unit, readTopic = () => '', readTopicPosts,
}) {
  const text = el('span', { role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' });
  const close = el('button', { type: 'button', class: 'phone-feedback-close', 'aria-label': '关闭提示',
    onclick: () => clear() }, '×');
  const cancel = el('button', { type: 'button', class: 'phone-feedback-close',
    onclick: () => job()?.cancel() }, '取消');
  const banner = el('div', { class: className + ' phone-feedback' }, text, close, cancel);
  const job = () => communityRefreshJob(readSpace(), platform, readTopic());
  let timer;
  let notice;

  function clear() {
    clearTimeout(timer);
    notice = undefined;
    banner.remove();
  }
  function sync() {
    if (life.aborted || !isList()) return clear();
    const pending = !!job();
    const buttons = [...root.querySelectorAll('[data-community-refresh]')];
    if (!buttons.length) return;
    const failure = takeCommunityFailure(readSpace(), platform, readTopic());
    if (failure) {
      clearTimeout(timer);
      notice = { text: communityErrorMessage(failure), error: true };
    }
    for (const button of buttons) {
      button.disabled = pending;
      const label = button.querySelector('[data-ai-label]');
      if (label) label.textContent = pending ? (button.dataset.refreshBusyLabel || '生成中…') : label.dataset.aiLabel;
    }
    if (!pending && !notice) return banner.remove();
    const header = buttons[0].closest('header');
    if (header.nextElementSibling !== banner) header.after(banner);
    banner.dataset.error = String(!pending && !!notice?.error);
    text.textContent = pending ? '生成中…' : notice.text;
    close.hidden = pending;
    cancel.hidden = !pending;
  }
  observeCommunityRefresh(spaceId, platform, ({ identity, topic, pending, batch, error }) => {
    const matches = identity === readSpace()?.phoneIdentityId && topic === readTopic();
    if (batch) onBatch(batch, matches);
    if (!matches) return;
    clear();
    if (!isList()) return;
    if (!pending) {
      notice = error ? { text: communityErrorMessage(error), error: true }
        : { text: '已刷新 ' + batch.posts.length + ' 条' + unit };
      if (!error) timer = setTimeout(clear, 2500);
    }
    sync();
  }, life);
  life.addEventListener('abort', clear, { once: true });
  return { clear, sync, isBusy: () => !!job(), start() {
    const space = readSpace();
    if (!life.aborted && space && isList()) startCommunityRefresh({ adapters, space, platform, topic: readTopic(), topicPosts: readTopicPosts?.() });
  } };
}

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
