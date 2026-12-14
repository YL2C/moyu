import { el } from '../util.js';
import { phoneIcon } from './icons.js';

export function settingError(status, error) {
  const message = error?.message || '操作失败';
  status.textContent = message;
  status.dispatchEvent(new CustomEvent('phone:action-error', { bubbles: true, detail: message }));
}

export function settingSection(title) {
  return el('section', { class: 'setting-section' }, title && el('h2', { class: 'setting-section-title' }, title));
}

export function skinPhoneControls(root) {
  for (const select of root.querySelectorAll('select:not(.phone-native-select)')) skinSelect(select);
  for (const label of root.querySelectorAll('label:has(> input[type=checkbox]):not(.toggle-switch):not([data-phone-toggle])')) {
    const input = label.querySelector(':scope > input[type=checkbox]');
    if (label.classList.contains('wechat-member')) continue;
    label.dataset.phoneToggle = '';
    label.classList.add('setting-toggle');
    input.after(el('span', { class: 'toggle-slider', 'aria-hidden': 'true' }));
    const slider = input.nextElementSibling;
    const switchBox = el('span', { class: 'toggle-switch' });
    input.before(switchBox);
    switchBox.append(input, slider);
  }
  for (const label of root.querySelectorAll('.setting-section label, .phone-social-form > label, .wechat-form > label')) {
    if (label.closest('.toggle-switch') || label.dataset.phoneToggle != null) continue;
    label.classList.add('setting-item');
  }
}

function skinSelect(select) {
  const name = select.getAttribute('aria-label') || select.closest('label')?.firstChild?.textContent?.trim() || '选择';
  const wrap = el('span', { class: 'phone-picker', 'data-no-swipe': '' });
  select.before(wrap);
  wrap.append(select);
  select.classList.add('phone-native-select');
  select.tabIndex = -1;
  select.setAttribute('aria-hidden', 'true');
  const value = el('span', { class: 'setting-value' });
  const options = el('span', { class: 'phone-picker-options', role: 'listbox', 'aria-label': name, hidden: true });
  const opener = el('button', { type: 'button', class: 'phone-picker-current', 'aria-label': '选择' + name,
    'aria-haspopup': 'listbox', 'aria-expanded': 'false' }, value, phoneIcon('chevron'));
  let outside;
  function close() {
    outside?.abort();
    outside = undefined;
    options.hidden = true;
    opener.setAttribute('aria-expanded', 'false');
    options.replaceChildren();
  }
  function update() {
    value.textContent = select.selectedOptions[0]?.textContent || name;
    opener.disabled = select.disabled;
  }
  function populate() {
    options.replaceChildren(...[...select.options].map(option => el('button', {
      type: 'button', role: 'option', class: 'setting-item', disabled: option.matches(':disabled'),
      'aria-selected': String(option.selected), onclick: event => {
        event.preventDefault();
        if (select.disabled || option.matches(':disabled') || option.closest('select') !== select) return close();
        select.value = option.value;
        update();
        close();
        select.dispatchEvent(new Event('input', { bubbles: true }));
        select.dispatchEvent(new Event('change', { bubbles: true }));
        if (!event.detail) opener.focus({ preventScroll: true });
      },
    }, option.label)));
  }
  opener.addEventListener('click', event => {
    event.preventDefault();
    if (!options.hidden) return close();
    populate();
    options.hidden = false;
    opener.setAttribute('aria-expanded', 'true');
    outside = new AbortController();
    const { signal } = outside;
    const doc = wrap.ownerDocument;
    doc.addEventListener('click', event => {
      if (!event.composedPath().includes(wrap)) close();
    }, { capture: true, signal });
    const removal = new MutationObserver(() => { if (!wrap.isConnected) close(); });
    removal.observe(doc.body, { childList: true, subtree: true });
    signal.addEventListener('abort', () => removal.disconnect(), { once: true });
    // Touch activation may blur the focused element before the option receives click.
    if (!event.detail) (options.querySelector('[aria-selected=true]:not([disabled])') ??
      options.querySelector('button:not([disabled])'))?.focus({ preventScroll: true });
  });
  wrap.addEventListener('keydown', event => {
    if (options.hidden) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
      opener.focus({ preventScroll: true });
    }
    if (['ArrowDown', 'ArrowUp'].includes(event.key)) {
      const rows = [...options.querySelectorAll('button:not([disabled])')];
      const index = rows.indexOf(wrap.ownerDocument.activeElement);
      const next = index < 0 ? (event.key === 'ArrowDown' ? 0 : rows.length - 1)
        : (index + (event.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length;
      rows[next]?.focus();
      event.preventDefault();
    }
  });
  select.addEventListener('change', update);
  new MutationObserver(update).observe(select, { childList: true, subtree: true, attributes: true });
  wrap.append(opener, options);
  update();
}
