import { el } from '../util.js';
import { phoneIcon } from './icons.js';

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
  const wrap = el('span', { class: 'phone-picker' });
  select.before(wrap);
  wrap.append(select);
  select.classList.add('phone-native-select');
  select.tabIndex = -1;
  select.setAttribute('aria-hidden', 'true');
  const value = el('span', { class: 'setting-value' });
  const options = el('div', { class: 'phone-picker-options', role: 'listbox', 'aria-label': name, hidden: true });
  const opener = el('button', { type: 'button', class: 'phone-picker-current', 'aria-label': '选择' + name,
    'aria-haspopup': 'listbox', 'aria-expanded': 'false' }, value, phoneIcon('chevron'));
  function close() {
    options.hidden = true;
    opener.setAttribute('aria-expanded', 'false');
  }
  function update() {
    value.textContent = select.selectedOptions[0]?.textContent || name;
    opener.disabled = select.disabled;
    if (!options.hidden) populate();
  }
  function populate() {
    options.replaceChildren(...[...select.options].map(option => el('button', {
      type: 'button', role: 'option', class: 'setting-item', disabled: option.disabled,
      'aria-selected': String(option.selected), onclick: () => {
        select.value = option.value;
        select.dispatchEvent(new Event('input', { bubbles: true }));
        select.dispatchEvent(new Event('change', { bubbles: true }));
        close();
        opener.focus();
      },
    }, option.label)));
  }
  opener.addEventListener('click', () => {
    if (!options.hidden) return close();
    populate();
    options.hidden = false;
    opener.setAttribute('aria-expanded', 'true');
    options.querySelector('[aria-selected=true]:not([disabled]), button:not([disabled])')?.focus();
  });
  wrap.addEventListener('keydown', event => {
    if (event.key === 'Escape') { close(); opener.focus(); }
    if (!options.hidden && ['ArrowDown', 'ArrowUp'].includes(event.key)) {
      const rows = [...options.querySelectorAll('button:not([disabled])')];
      const index = rows.indexOf(document.activeElement);
      rows[(index + (event.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length]?.focus();
      event.preventDefault();
    }
  });
  wrap.addEventListener('focusout', event => { if (!wrap.contains(event.relatedTarget)) close(); });
  select.addEventListener('change', update);
  new MutationObserver(update).observe(select, { childList: true, subtree: true, attributes: true });
  wrap.append(opener, options);
  update();
}
