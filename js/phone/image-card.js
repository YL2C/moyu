import { skinPhoneControls } from './phone-controls.js';
import { el } from '../util.js';
import { isPhoneImageSlot, phoneImageErrors, phoneImageRatios, phoneImageAspect } from './model.js';

export function renderPhoneImageCard(container, initial, { images, ref, signal, renderImage }) {
  if (!images || !isPhoneImageSlot(initial)) {
    container.textContent = initial.description || '图片';
    if (initial.assetId) renderImage(initial.assetId, signal);
    return;
  }

  let current = '';
  let image;
  let selected = initial.generationAspectRatio ?? phoneImageAspect(initial.ratio) ?? '1:1';
  const feedback = el('span', { role: 'status', class: 'phone-image-feedback' });
  const showError = () => {
    if (!signal.aborted) {
      feedback.textContent = '无法更新图片状态，请重试';
      container.dispatchEvent(new CustomEvent('phone:action-error', { bubbles: true, detail: feedback.textContent }));
    }
  };
  function update(slot) {
    if (!slot) {
      image?.abort();
      container.replaceChildren('此图片已不存在');
      return;
    }
    const state = slot.assetId ? 'ready' : slot.generationStatus === 'placeholder' ? 'idle' : slot.generationStatus || 'idle';
    const revision = [state, slot.generationAttemptId, slot.assetId, slot.generationError].join('|');
    if (revision === current) return;
    const wasGenerating = current.startsWith('generating|');
    current = revision;
    image?.abort();
    selected = slot.generationAspectRatio ?? selected;
    container.classList.add('phone-image-card');
    container.dataset.imageState = state;
    const description = el('span', { class: 'phone-image-description' }, slot.description);
    if (state === 'ready') {
      container.replaceChildren(description);
      image = new AbortController();
      renderImage(slot.assetId, AbortSignal.any([signal, image.signal]));
      return;
    }

    const invoke = (label, action) => el('button', { type: 'button', class: 'phone-image-action', onclick: event => {
      const button = event.currentTarget;
      button.disabled = true;
      feedback.textContent = '';
      void action().catch(() => { if (current === revision) showError(); }).finally(() => { button.disabled = false; });
    } }, label);
    feedback.textContent = state === 'error' ? phoneImageErrors[slot.generationError] ?? phoneImageErrors.generation_failed :
      state === 'generating' ? '正在生成… 取消将停止等待，供应商仍可能计费。' : '';
    if (wasGenerating && state === 'error' && ['cancelled', 'interrupted'].includes(slot.generationError))
      container.dispatchEvent(new CustomEvent('phone:action-error', { bubbles: true, detail: feedback.textContent }));
    if (state === 'generating') {
      container.replaceChildren(description, feedback, invoke('取消', () => images.cancel(ref, slot.generationAttemptId)));
      return;
    }
    const ratio = el('select', { 'aria-label': '图片比例', onchange: event => { selected = event.currentTarget.value; } },
      ...phoneImageRatios.map(value => el('option', { value }, value)));
    ratio.value = selected;
    container.replaceChildren(description, feedback, el('div', { class: 'phone-image-controls' }, ratio,
      invoke(state === 'error' ? '重试' : '生成', () => images.start(ref, { aspectRatio: ratio.value }))));
    skinPhoneControls(container);
  }
  update(initial);
  images.watch(ref, { signal, onChange: update, onError: showError });
}
