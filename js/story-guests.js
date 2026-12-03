import { db } from './db.js';
import { applyCardState, cardText, protagonistText, splitNames } from './prompt.js';
import { parseReply } from './parse.js';
import { uid } from './util.js';

const SNAPSHOT_LIMIT = 1450;
// Charge UTF-8 bytes, including the separator before each fixed block.
export const GUEST_FIXED_LIMIT = 6000;
export const GUEST_FIXED_TOTAL = 12000;
const fixedEncoder = new TextEncoder();
export const guestFixedCost = text => text ? fixedEncoder.encode('\n\n' + text).length : 0;
const fold = value => String(value || '').normalize('NFKC').trim().toLowerCase();
const textLength = text => Array.from(text).length;
const cardSections = text => text.split(text.startsWith('【角色卡·')
  ? /\n(?=〔)/u : /\n(?=名字：|性别：|当前·|写到主角时)|\n{2,}/u).filter(Boolean);

function frozenCard(text) {
  const sections = [];
  let size = 0;
  for (const section of cardSections(text)) {
    const cost = textLength(section) + (sections.length ? 1 : 0);
    if (size + cost > SNAPSHOT_LIMIT) continue;
    sections.push(section);
    size += cost;
  }
  return sections.join('\n');
}
const cleanNames = names => [...new Set(names.map(value => String(value || '').trim()).filter(Boolean))];
const explicitNames = row => cleanNames([row.name, ...(row.aliases || [])]);
const belongsTo = (name, names) => names.some(value => fold(value) === fold(name));
const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const latin = /^[\x00-\x7f]+$/u;
export const guestPackages = story => Array.isArray(story?.guestPackages) ? story.guestPackages : [];

export function guestEntities(story) {
  const entries = (story?.cards || []).filter(card => card.name?.trim()).map(card => ({
    id: 'card:' + (card.id || fold(card.name)), name: card.name.trim(), names: cleanNames(splitNames(card)),
  }));
  if (story?.protagonist?.name?.trim()) {
    entries.unshift({ id: 'protagonist', name: story.protagonist.name.trim(), names: cleanNames(splitNames(story.protagonist)) });
  }
  return entries;
}

function matches(text, names) {
  const sorted = cleanNames(names).sort((a, b) => b.length - a.length);
  const spans = [];
  for (const name of sorted) {
    const expression = new RegExp(escape(name), 'giu');
    for (const match of text.matchAll(expression)) {
      const start = match.index;
      const end = start + match[0].length;
      const before = text[start - 1] || '';
      const after = text[end] || '';
      if (Array.from(name).length === 1) {
        const field = /(?:角色卡·|名字[：:])$/u.test(text.slice(Math.max(0, start - 5), start));
        const quoted = /^[「『“"'（(]$/u.test(before) && /^[」』”"'）)]$/u.test(after);
        if (!field && !quoted) continue;
      }
      if (latin.test(name) && (/[a-z\d_]/i.test(before) || /[a-z\d_]/i.test(after))) continue;
      if (spans.some(other => start < other.end && end > other.start)) continue;
      spans.push({ name, start, end });
    }
  }
  return spans;
}

function rewrite(text, replacements) {
  let cursor = 0;
  let result = '';
  for (const { start, end, value } of replacements.sort((a, b) => a.start - b.start)) {
    result += text.slice(cursor, start) + value;
    cursor = end;
  }
  return result + text.slice(cursor);
}

const localNames = story => guestEntities(story).flatMap(entity => entity.names);
const collides = (entity, names) => entity.names.some(name => belongsTo(name, names));
const sourceName = (entity, mappings) => mappings[entity.id]?.name || entity.name;

export function guestQuery(text, story, guest) {
  const names = localNames(story);
  const sourceNames = guest.entities.flatMap(entity => entity.names);
  const local = matches(text, names);
  const mapped = guest.entities.flatMap(entity => {
    const mapping = guest.mappings[entity.id];
    return mapping ? explicitNames(mapping).map(name => ({ name, canonical: entity.name })) : [];
  });
  const spans = matches(text, mapped.map(row => row.name)).filter(span =>
    !local.some(current => span.start < current.end && span.end > current.start));
  return rewrite(text, [
    ...local.filter(span => belongsTo(span.name, sourceNames)).map(span => ({ ...span, value: '当前故事另一角色' })),
    ...spans.map(span => ({ ...span, value: mapped.find(row => fold(row.name) === fold(span.name)).canonical })),
  ]);
}

function resolvedEntities(guest, current) {
  const entities = new Map(guest.entities.map(entity => [entity.id, entity]));
  for (const entity of current) {
    const frozen = entities.get(entity.id);
    entities.set(entity.id, frozen ? { ...frozen, names: cleanNames([...frozen.names, ...entity.names]) } : entity);
  }
  return [...entities.values()];
}

export function mapGuestMaterial(text, story, guest, current = []) {
  const ours = [...localNames(story), ...occupiedByOtherGuest(story, guest)];
  const entities = resolvedEntities(guest, current);
  const conflicts = new Map();
  const replacements = [];
  for (const span of matches(text, [...entities.flatMap(entity => entity.names), ...ours])) {
    const owners = entities.filter(entity => belongsTo(span.name, entity.names));
    const targeted = owners.length === 1 ? owners[0] : null;
    const mapped = targeted && guest.mappings[targeted.id]?.name;
    if (mapped && !belongsTo(mapped, ours)) {
      replacements.push({ ...span, value: mapped });
    } else if (mapped || belongsTo(span.name, ours) || owners.some(entity => collides(entity, ours))) {
      const entity = targeted || { id: 'name:' + fold(span.name), name: span.name, names: [span.name] };
      conflicts.set(entity.id, entity);
    } else if (owners.length > 1 && owners.some(entity => guest.mappings[entity.id])) {
      for (const entity of owners) conflicts.set(entity.id, entity);
    }
  }
  return { text: conflicts.size ? '' : rewrite(text, replacements), conflicts: [...conflicts.values()] };
}

const completed = node => (!node.status || node.status === 'done') && !node.error && !node.flagged && !node.relayJob;
export const isGuestChapter = node => node.role === 'assistant' && node.kind !== 'ooc' && !!node.text?.trim() && completed(node);

export async function readGuestSource(id) {
  const { story, path, stamp, complete } = await db.storyPathSnapshot(id);
  if (!story) return { status: 'source_unavailable' };
  if (!complete) return { status: 'history_changed' };
  return { status: 'ready', story, stamp, path };
}

export function guestPath(source, guest) {
  if (source.status !== 'ready') return source;
  if (source.story.id !== guest.sourceStoryId) return { status: 'history_changed' };
  const cutoff = source.path.findIndex(node => node.id === guest.sourceCutoffNodeId);
  if (cutoff < 0) return { status: 'history_changed' };
  return { ...source, path: source.path.slice(0, cutoff + 1) };
}

export function guestCheckpoint(path) {
  let chapters = 0;
  let result;
  for (const node of path) {
    if (!isGuestChapter(node)) continue;
    chapters++;
    if (Number.isInteger(node.checkpoint?.upTo) && node.checkpoint.upTo <= chapters) {
      result = { node, mem: node.checkpoint };
    }
  }
  return result;
}

function experiences(path, memory, entity) {
  const chapters = path.filter(isGuestChapter);
  const rows = [...(memory?.irreversible || []), ...chapters.slice(-16).map(node => parseReply(node.text).title)];
  return cleanNames(rows.filter(value => typeof value === 'string' && matches(value, entity.names).length))
    .filter(value => textLength(value) <= 56).slice(-5);
}

export function freezeGuest(source, entityId, previous) {
  const head = source.path?.at(-1);
  if (source.status !== 'ready' || !head || !completed(head)) {
    throw new Error('来源尚无可冻结的稳定节点');
  }
  const { story, path } = source;
  const entities = guestEntities(story);
  const entity = entities.find(item => item.id === entityId);
  if (!entity) throw new Error('找不到来源角色');
  const memory = guestCheckpoint(path)?.mem;
  const card = (story.cards || []).find(item => 'card:' + (item.id || fold(item.name)) === entity.id);
  const ambiguous = entities.filter(item => fold(item.name) === fold(entity.name)).length > 1;
  const text = card ? cardText(applyCardState(card, ambiguous ? null : memory)) : protagonistText(story, path);
  const keyExperiences = experiences(path, memory, entity);
  const manual = (previous?.entities || []).filter(item => item.id.startsWith('name:') && previous.mappings[item.id]);
  const frozenEntities = [...entities, ...manual.filter(item => !entities.some(row => row.id === item.id))];
  return {
    id: previous?.id || uid(),
    enabled: previous?.enabled !== false,
    sourceStoryId: story.id,
    sourceTitle: story.title || '未命名故事',
    sourceEntityId: entity.id,
    sourceHeadIdAtFreeze: story.headId,
    sourceCutoffNodeId: head.id,
    sourceCutoffCreatedAt: head.createdAt ?? null,
    sourceCutoffTurn: path.filter(isGuestChapter).length,
    sourceUnfinishedNodeIds: path.filter(node => node.role === 'assistant' && node.kind !== 'ooc' && !completed(node)).map(node => node.id),
    entities: frozenEntities,
    mappings: Object.fromEntries(Object.entries(previous?.mappings || {}).filter(([id]) => frozenEntities.some(item => item.id === id))),
    snapshot: { text: frozenCard(text), keyExperiences },
    pendingConflicts: [],
  };
}

function occupiedByOtherGuest(story, guest) {
  return guestPackages(story).filter(row => row.id !== guest.id).flatMap(row =>
    row.entities.flatMap(entity => {
      if (row.sourceStoryId === guest.sourceStoryId && guest.entities.some(item => item.id === entity.id)) return [];
      return row.mappings[entity.id] ? explicitNames(row.mappings[entity.id]) :
        entity.id === row.sourceEntityId ? entity.names : [];
    }));
}

export function guestConflicts(story, guest) {
  const occupied = [...localNames(story), ...occupiedByOtherGuest(story, guest)];
  const required = guest.entities.filter(entity => collides(entity, occupied) && !guest.mappings[entity.id]?.name);
  return [...new Map([...required, ...(guest.pendingConflicts || []).filter(row => !guest.mappings[row.id]?.name)]
    .map(entity => [entity.id, entity])).values()];
}

export function validateGuest(story, guest) {
  if (story.id === guest.sourceStoryId) throw new Error('不能邀请当前故事自己的角色');
  const occupied = [...localNames(story), ...occupiedByOtherGuest(story, guest)];
  const assigned = new Map();
  for (const entity of guest.entities) {
    const mapping = guest.mappings[entity.id];
    if (!mapping?.name) continue;
    for (const name of explicitNames(mapping)) {
      const key = fold(name);
      if (belongsTo(name, occupied) || (assigned.has(key) && assigned.get(key) !== entity.id) ||
          guest.entities.some(other => other.id !== entity.id && belongsTo(name, other.names) && !guest.mappings[other.id]?.name)) {
        throw new Error('当前故事称呼重复 · ' + name);
      }
      assigned.set(key, entity.id);
    }
  }
  const missing = guestConflicts(story, guest);
  if (missing.length) throw new Error('请先设置当前故事称呼 · ' + missing.map(row => row.name).join('、'));
  if (![guest.sourceTitle, guest.snapshot.text, ...guest.snapshot.keyExperiences].every(text => !mapGuestMaterial(text, story, guest).conflicts.length)) {
    throw new Error('冻结资料中还有未处理的名称冲突');
  }
  return guest;
}

export function guestDisplayName(guest) {
  const entity = guest.entities.find(item => item.id === guest.sourceEntityId);
  return entity ? sourceName(entity, guest.mappings) : '客串角色';
}

export function guestFixedBlock(story, guest, remaining = GUEST_FIXED_LIMIT) {
  const entity = guest.entities.find(item => item.id === guest.sourceEntityId);
  if (!entity || !guest.enabled) return { text: '', conflicts: [] };
  const title = mapGuestMaterial(guest.sourceTitle, story, guest);
  const fixed = mapGuestMaterial(guest.snapshot.text, story, guest);
  const experiences = guest.snapshot.keyExperiences.map(value => mapGuestMaterial(value, story, guest));
  const conflicts = [...title.conflicts, ...fixed.conflicts, ...experiences.flatMap(row => row.conflicts)];
  const unresolved = guestConflicts(story, guest).filter(item => item.id === entity.id);
  if (unresolved.length || !fixed.text) return { text: '', conflicts: [...conflicts, ...unresolved] };
  const display = guestDisplayName(guest);
  const local = localNames(story);
  const limit = Math.min(remaining, GUEST_FIXED_LIMIT);
  const mappings = guest.entities.flatMap(item => {
    const name = guest.mappings[item.id]?.name;
    return name && !belongsTo(name, local)
      ? [{ id: item.id, name, line: '来源中的「' + item.name + '」在当前故事称为「' + name + '」' }]
      : [];
  });
  const headings = [
    '【只读客串资料｜' + (title.text || '独立来源故事') + '】',
    '来访角色：' + display + '。资料截至第 ' + guest.sourceCutoffTurn + ' 章。来源经历属于独立故事，当前故事中发生的事只属于当前故事。',
  ];
  const names = mappings.map(row => row.name);
  const card = [];
  const index = [];
  const assemble = (sections, evidence) => {
    const used = matches([...headings, ...sections, ...evidence].join('\n'), names).map(span => span.name);
    const legend = mappings.filter(row => row.id === entity.id || belongsTo(row.name, used)).map(row => row.line);
    return [...headings, ...legend, ...sections,
      ...(evidence.length ? ['关键经历：' + evidence.join('；')] : [])].join('\n');
  };
  let text = assemble(card, index);
  if (guestFixedCost(text) > limit) return { text: '', conflicts };
  for (const section of cardSections(fixed.text)) {
    const next = assemble([...card, section], index);
    if (guestFixedCost(next) > limit) continue;
    card.push(section);
    text = next;
  }
  for (const { text: experience } of experiences) {
    if (!experience) continue;
    const next = assemble(card, [...index, experience]);
    if (guestFixedCost(next) > limit) continue;
    index.push(experience);
    text = next;
  }
  return { text, conflicts };
}
