const paths = {
  chat: 'M20 11a8 7 0 0 1-8 7H9l-4 3 1-5a7 7 0 1 1 14-5zM8 10h.01m4 0h.01m4 0h.01',
  refresh: 'M20 10a8 8 0 1 0-2 8m2-14v6h-6',
  spark: 'M12 2l1.7 5.3L19 9l-5.3 1.7L12 16l-1.7-5.3L5 9l5.3-1.7L12 2zm7 12 1 2.9 3 1-3 1L19 22l-1-3.1-3-1 3-1L19 14zM5 15v6m-3-3h6',
  globe: 'M22 12a10 10 0 1 0-20 0 10 10 0 0 0 20 0zM2 12h20M12 2a16 16 0 0 1 0 20 16 16 0 0 1 0-20z',
  contacts: 'M5 3h14a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H5zm-2 4h4m-4 5h4m-4 5h4m2 0a4 4 0 0 1 8 0m-2-7a2 2 0 1 1-4 0 2 2 0 0 1 4 0z',
  discover: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zm4-14-2 6-6 2 2-6z',
  more: 'M5 12h.01m6.99 0h.01m6.99 0h.01',
  add: 'M12 5v14M5 12h14',
  close: 'm6 6 12 12M18 6 6 18',
  pin: 'm9 9 1-5h4l1 5 3 4v1H6v-1zm3 5v7',
  chevron: 'm9 6 6 6-6 6',
  group: 'M16 20H3v-2a4 4 0 0 1 4-4h5a4 4 0 0 1 4 4zm2-6a4 4 0 0 1 4 4v2M13 8a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0zm3-3a3 3 0 0 1 0 6',
  image: 'M3 4h18v16H3zm0 13 5-5 4 4 4-6 5 5M8 8h.01',
  camera: 'M3 6h4l2-3h6l2 3h4v14H3zm13 6a4 4 0 1 0-8 0 4 4 0 0 0 8 0z',
  voice: 'M3 12h2m3-4a6 6 0 0 1 0 8m4-12a12 12 0 0 1 0 16',
  packet: 'M5 3h14v18H5zm0 4c4 5 10 5 14 0M12 11v4',
  transfer: 'M4 8h16l-4-4m4 12H4l4 4',
  heart: 'M12 20 4 12a5 5 0 0 1 8-6 5 5 0 0 1 8 6z',
  comment: 'M4 4h16v12H9l-5 4z',
  reply: 'M11 5 4 12l7 7v-5a9 9 0 0 1 9 4 10 10 0 0 0-9-10z',
  search: 'M15 15l5 5m-4-10a6 6 0 1 1-12 0 6 6 0 0 1 12 0z',
  send: 'M3 11 21 3l-7 18-3-7zm8 3L21 3',
  stop: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0ZM9 9h6v6H9z',
  story: 'M5 3h14v18H5zm3 5h8m-8 4h8m-8 4h4',

  collect: 'm12 3 2.8 5.8 6.4.9-4.6 4.5 1.1 6.4-5.7-3-5.7 3 1.1-6.4L2.8 9.7l6.4-.9z',
  repost: 'M4 10V6h14l-3-3m3 3-3 3m5 5v4H6l3 3m-3-3 3-3',
  verify: 'M12 2l3 2 4 .5 1 4 2 3-2 3-1 4-4 .5-3 2-3-2-4-.5-1-4-2-3 2-3 1-4L9 4zm-4 10 3 3 5-6',
  back: 'M15 18l-6-6 6-6',
  wifi: 'M3 9a14 14 0 0 1 18 0M6 12a9 9 0 0 1 12 0m-9 3a5 5 0 0 1 6 0m-3 3h.01',
  battery: 'M21 10v4M3 7h15a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1zm2 3v4h11v-4z',
  rednote: 'M12 7c-2-2-4-2-8-2v13c4 0 6 0 8 2 2-2 4-2 8-2V5c-4 0-6 0-8 2zm0 0v13M7 9h2m6 0h2m-2 4h2',
};
export function phoneIcon(name) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.7');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', paths[name]);
  svg.append(path);
  return svg;
}
