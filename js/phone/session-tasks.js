// In-memory only. A Phone view may disappear while its adapters still hold a task lease.
export const phoneTasks = {
  community: new Map(),
  images: new Map(),
  wechat: new Map(),
};
const failures = new Map();
const events = new EventTarget();

export function rememberFailure(key, message) {
  failures.set(key, message);
  events.dispatchEvent(new CustomEvent('failure', { detail: key }));
}
export function takeFailure(key) {
  const message = failures.get(key);
  failures.delete(key);
  return message;
}
export function watchFailure(key, show, signal) {
  function flush() {
    const message = takeFailure(key);
    if (message) show(message);
  }
  events.addEventListener('failure', event => {
    if (event.detail === key) flush();
  }, { signal });
  flush();
}
export const imageFailureKey = (spaceId, app) => JSON.stringify(['image', spaceId, app]);
