import { uid } from './util.js';

// The original snapshot remains readable by .56. The timeline wraps old rows
// so its metadata cannot replace even an unrecognized field in an old row.
export const TIMELINE_VERSION = 1;
export const TIMELINE_LIMIT = 12;
const SNAPSHOT_BUDGET = 640; // Four old 150-character quotes plus labels.

export function memoryDay(at, utcOffsetMinutes, dayStartsAt = 0) {
  if (!Number.isFinite(at) || !Number.isFinite(new Date(at).getTime())) return '';
  const date = new Date(at);
  if (Number.isFinite(utcOffsetMinutes)) {
    const local = new Date(at + (utcOffsetMinutes - dayStartsAt * 60) * 60000);
    return local.toISOString().slice(0, 10);
  }
  if (date.getHours() < dayStartsAt) date.setDate(date.getDate() - 1);
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map((value, index) => String(value).padStart(index === 0 ? 4 : 2, '0')).join('-');
}

export function shortMemoryDay(day) {
  return day ? day.slice(5).replace('-', '/') : '日期未知';
}

export function migrateTimeline(memory) {
  if (!Array.isArray(memory.snapshot) || memory.snapshot.some(entry =>
    !entry || typeof entry !== 'object' || typeof entry.label !== 'string' || typeof entry.quote !== 'string')) {
    throw new Error('旧版近期脉络格式无法校验');
  }
  const timeline = memory.snapshot.map((entry, index) => ({
    id: `legacy-${index}`, day: memoryDay(entry.at), entry: { ...entry },
  }));
  if (timeline.length !== memory.snapshot.length || timeline.some(({ entry }, index) => {
    const original = memory.snapshot[index];
    return Object.keys(entry).length !== Object.keys(original).length ||
      Object.entries(original).some(([key, value]) => !Object.hasOwn(entry, key) || !Object.is(entry[key], value));
  })) throw new Error('迁移后的旧记忆字段不一致');
  return { ...memory, timeline, timelineVersion: TIMELINE_VERSION, migratedTimelineCount: timeline.length };
}

export function appendTimeline(timeline, entries) {
  const identity = entry => JSON.stringify([entry.turnId, entry.label, entry.quote]);
  const seen = new Set(timeline.map(row => identity(row.entry)));
  const rows = [...timeline];
  for (const entry of entries) {
    const key = identity(entry);
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push({ id: uid(), day: entry.day || memoryDay(entry.at), entry });
  }
  return rows;
}

export function timelineGroups(timeline) {
  const ranked = timeline.filter(row => !row.excluded).sort((a, b) =>
    Number(!!(b.pinned ?? b.entry.pinned)) - Number(!!(a.pinned ?? a.entry.pinned)) ||
    (b.entry.at ?? -Infinity) - (a.entry.at ?? -Infinity));
  const counts = new Map();
  const recent = [], history = [];
  for (const row of ranked) {
    const label = row.entry.label;
    const count = counts.get(label) || 0;
    (count < TIMELINE_LIMIT ? recent : history).push(row);
    counts.set(label, count + 1);
  }
  return { recent, history };
}

export function snapshotText(memory) {
  if (!Array.isArray(memory.timeline) || memory.timelineLegacyView) {
    return (Array.isArray(memory.snapshot) ? memory.snapshot : [])
      .filter(entry => entry && !entry.sensitiveTopics?.length && !entry.manualOnly)
      .map(entry => `${entry.label}：${entry.quote}`).join('\n');
  }
  const { recent } = timelineGroups(memory.timeline);
  const lines = [];
  let chars = 0;
  for (const { day, entry } of recent) {
    if (entry.manualOnly || entry.sensitiveTopics?.length) continue;
    const line = `${entry.label}：${[shortMemoryDay(day), entry.text || entry.quote, entry.meaning].filter(Boolean).join('｜')}`;
    const size = line.length + (lines.length ? 1 : 0);
    if (chars + size > SNAPSHOT_BUDGET) break;
    lines.push(line);
    chars += size;
  }
  return lines.join('\n');
}
