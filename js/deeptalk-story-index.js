import { db } from './db.js';
import { splitNames, worldEntries, worldEntryTriggers } from './prompt.js';
import { stripReasoning } from './reasoning.js';
import { getCurrentStory } from './state.js';
import { readTopicChoices } from './deeptalk-topics.js';

export const STORY_INDEX_PREFIX = 'story.recall.index.';
export const STORY_INDEX_KIND = '跑团索引更新';
export const STORY_ROUTE_KIND = '跑团故事定位';
export const STORY_INDEX_LIMIT = 150;
export const STORY_INDEX_FIELDS = Object.freeze({
  distinction: '区分点', aliases: '别名称号', setting: '核心设定', relations: '主要关系', recent: '近期主线',
});
export const STORY_INDEX_FIELD_LIMIT = 94;
const INDEX_MODE_KEY = 'storyRecallIndexMode';
const SOURCE_LIMIT = 9_000;
const SCHEMA = 1;
const keyFor = id => STORY_INDEX_PREFIX + id;
const string = value => typeof value === 'string' ? value : '';
const compact = value => string(value).replace(/\s+/gu, ' ').trim();
const normalized = value => compact(value).normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const cut = (value, limit) => Array.from(compact(value)).slice(0, limit).join('');
const cardsOf = story => [story.protagonist, ...(Array.isArray(story.cards) ? story.cards : [])].filter(card => typeof card?.name === 'string' && card.name.trim());
const namesOf = story => [...new Set(cardsOf(story).flatMap(splitNames).map(normalized).filter(name => name.length >= 2))];
const storyTitle = story => compact(story.title) || '未命名故事';

function localCard(story, recent = []) {
  const cast = cardsOf(story).map(card => splitNames(card).slice(0, 4).join('／')).join('、');
  const settings = worldEntries(story).filter(entry => entry.enabled !== false).map(entry => entry.name).slice(0, 5).join('、');
  const pieces = [cut(storyTitle(story), 28), cut(cast, 58), cut(settings || story.world || story.opening, 24), cut(recent.join('／'), 30)];
  return cut(pieces.filter(Boolean).join(' · '), STORY_INDEX_LIMIT);
}

function completedPath(story, nodes) {
  const all = new Map(nodes.map(node => [node.id, node]));
  const path = [];
  for (let id = story.headId; all.has(id);) {
    const node = all.get(id);
    all.delete(id);
    if (node.role === 'assistant' && (!node.status || node.status === 'done') && !node.error && !node.flagged && node.kind !== 'ooc') path.push(node);
    id = node.parentId;
  }
  return path;
}

function indexSource(story, nodes) {
  const path = completedPath(story, nodes);
  const recent = path.slice(0, 3).map(node => cut(stripReasoning(string(node.text)), 220));
  const memory = path.find(node => node.checkpoint)?.checkpoint;
  const premise = cut(story.world || story.opening, 2500);
  const glossary = worldEntries(story).filter(entry => entry.enabled !== false)
    .map(entry => `${worldEntryTriggers(entry).join('／')}：${cut(entry.text, 160)}`).join('；');
  const cast = cardsOf(story).map(card => {
    const state = memory?.cards?.[card.name];
    return `${splitNames(card).join('／')}：${cut([card.initial || card.note, state?.now || card.now, card.base, card.relation, card.arc].filter(Boolean).join('；'), 270)}`;
  }).join('\n');
  const latest = [memory?.early, ...(Array.isArray(memory?.summaries) ? memory.summaries.slice(-2).map(part => part?.text) : [])].filter(Boolean).join(' ');
  const source = [storyTitle(story), '人物：' + cut(cast, 3200), '设定：' + premise + ' ' + cut(glossary, 1500),
    '前情：' + cut(latest, 1000), '最近章节：' + recent.join('／')].join('\n');
  return { source: Array.from(source).slice(0, SOURCE_LIMIT).join(''), local: localCard(story, recent),
    // Hash raw story inputs as well, so edits beyond the displayed excerpts still invalidate the card.
    revision: JSON.stringify([SCHEMA, story.title, story.world, story.opening, story.worldEntries,
      story.protagonist, story.cards, memory, path.slice(0, 3).map(({ id, text }) => [id, text])]) };
}

async function sourceHash(value) {
  const data = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(data), n => n.toString(16).padStart(2, '0')).join('');
}

function jsonObject(text, accepts) {
  const input = string(text).slice(0, 6000);
  let start = 0;
  let depth = 0;
  for (const match of input.matchAll(/"(?:\\.|[^"\\])*"|[{}]/gu)) {
    if (match[0] === '{') {
      if (!depth) start = match.index;
      depth++;
    } else if (match[0] === '}' && depth && --depth === 0) {
      try {
        const value = JSON.parse(input.slice(start, match.index + 1));
        if (accepts(value)) return value;
      } catch {}
    }
  }
  return null;
}

export const storyIndexMode = async () => (await db.kvGet(INDEX_MODE_KEY, 'thick')) === 'thin' ? 'thin' : 'thick';
export async function setStoryIndexMode(mode) {
  if (mode === 'thin') await backupThinStoryIndexes();
  await db.kvSet(INDEX_MODE_KEY, mode === 'thin' ? 'thin' : 'thick');
  const target = globalThis.window;
  target?.dispatchEvent(new (target.Event || Event)('moyu:story-index-refresh'));
}

function fieldsFrom(value) {
  return Object.fromEntries(Object.keys(STORY_INDEX_FIELDS).filter(field => typeof value?.[field] === 'string')
    .map(field => [field, cut(value[field], STORY_INDEX_FIELD_LIMIT)]));
}

function thinCardSnapshot(story, record) {
  return record.thinBackup || {
    text: record.fields ? localCard(story) : record.text || localCard(story),
    manual: record.manual || '',
    state: !record.fields && record.state === 'ready' ? 'ready' : 'local',
  };
}

export async function backupThinStoryIndexes(stories = null) {
  const catalog = stories || await db.all('stories');
  if (!catalog.length) return;
  await db.kvUpdate(catalog.map(story => keyFor(story.id)), values => {
    const writes = {};
    for (const story of catalog) {
      const key = keyFor(story.id);
      const record = values[key] || {};
      if (!record.thinBackup) writes[key] = { ...record, schema: SCHEMA, thinBackup: thinCardSnapshot(story, record) };
    }
    return { values: writes };
  });
}

function previewThin(story, record) {
  const automatic = cut(record.text, STORY_INDEX_LIMIT) || localCard(story);
  const title = cut(storyTitle(story), 28);
  return record.manual ? cut(`${title} · ${record.manual} · ${automatic}`, STORY_INDEX_LIMIT)
    : automatic.startsWith(title) ? automatic : cut(`${title} · ${automatic}`, STORY_INDEX_LIMIT);
}

export async function readStoryIndex(story, mode) {
  const saved = await db.kvGet(keyFor(story.id), {});
  const record = saved?.schema === SCHEMA ? saved : {};
  mode ??= await storyIndexMode();
  const thin = thinCardSnapshot(story, record);
  const automaticFields = fieldsFrom(record.fields);
  const manualFields = fieldsFrom(record.manualFields);
  const fields = { ...automaticFields, ...manualFields };
  const ready = !!record.fields && record.state === 'ready';
  const fallback = mode === 'thin' ? thin : { ...thin, manual: record.manual || '' };
  const text = mode === 'thin' || !Object.keys(fields).length ? previewThin(story, fallback)
    : cut([cut(storyTitle(story), 28), ...Object.entries(STORY_INDEX_FIELDS)
      .map(([key, label]) => fields[key] ? label + '：' + fields[key] : ''), cut(record.manual, 55)].filter(Boolean).join(' · '), 600);
  return { storyId: story.id, title: storyTitle(story), text, fields, manualFields, automaticFields,
    manual: mode === 'thin' ? thin.manual : record.manual || '', names: namesOf(story), mode,
    state: mode === 'thin' ? thin.state : ready ? 'ready' : 'local', error: record.error || '', updatedAt: story.updatedAt || 0 };
}

export async function readStoryIndexes(settings) {
  const selected = settings.storyRecallScope === 'selected' ? new Set(settings.storyRecallIds || []) : null;
  const [stories, mode] = await Promise.all([db.all('stories'), storyIndexMode()]);
  const allowed = stories.filter(story => !selected || selected.has(story.id));
  allowed.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  return Promise.all(allowed.map(story => readStoryIndex(story, mode)));
}

export async function saveStoryIndexNotes(id, text, manualFields) {
  const key = keyFor(id);
  return db.kvUpdate([key], values => ({ values: { [key]: {
    ...values[key], schema: SCHEMA, manual: cut(text, STORY_INDEX_LIMIT),
    ...(manualFields ? { manualFields: fieldsFrom(manualFields) } : {}),
  } } }));
}

export async function refreshStoryIndex(id, generate, force = false) {
  const snapshot = await db.storyLookupSnapshot(id);
  if (!snapshot) return { state: 'missing' };
  const { story, stamp } = snapshot;
  const key = keyFor(id);
  const old = await db.kvGet(key, {});
  if (!old.thinBackup) await backupThinStoryIndexes([story]);
  const inputs = indexSource(story, await db.byStory(id));
  const hash = await sourceHash(inputs.revision);
  if (!force && old.schema === SCHEMA && old.hash === hash && old.fields && old.state === 'ready') return old;
  const answer = generate ? await generate({
    system: '根据原始素材写五栏跑团索引，约 400–600 字，每栏约 80–94 字。distinction 写本故事与同名故事的区别，aliases 写已知别名和称号，setting 写核心设定，relations 写主要关系，recent 写当前主线。只使用素材事实，缺项填空字符串。只返回 JSON 对象，键为 distinction、aliases、setting、relations、recent，值为字符串。',
    messages: [{ role: 'user', content: inputs.source }],
  }) : null;
  if (await db.storyLookupStamp(id) !== stamp) return { state: 'changed' };
  const digest = jsonObject(answer?.text ?? answer, value =>
    Object.keys(STORY_INDEX_FIELDS).every(field => typeof value[field] === 'string'));
  const fields = fieldsFrom(digest);
  const valid = Object.values(fields).some(Boolean);
  return db.kvUpdate([key], values => {
    const current = values[key] || {};
    const lockedFields = Object.entries(current.fields || {})
      .filter(([field]) => Object.hasOwn(current.manualFields || {}, field));
    const record = { ...current, schema: SCHEMA,
      ...(valid ? { fields: { ...fields, ...Object.fromEntries(lockedFields) }, hash, state: 'ready' } : {}),
      error: generate && !valid ? answer?.error || '无法读取助手返回的五栏索引卡' : '',
    };
    return { values: { [key]: record }, result: { state: record.fields ? 'ready' : 'local',
      error: record.error, retryable: answer?.retryable !== false } };
  });
}

export function maintainStoryIndexes({ getSettings, generate, isBusy = () => false, target = window, delay = 750 }) {
  const pending = new Map();
  const ready = new Set();
  const errors = new Map();
  let all = true;
  let force = false;
  let running = false;
  let stopped = false;
  let timer;
  let status = { phase: 'waiting', total: 0, ready: 0 };
  const events = new (target.AbortController || AbortController)();
  const report = (phase, total = status.total) => {
    status = { phase, total, ready: ready.size, pending: pending.size, errors: [...errors.values()] };
    target.dispatchEvent(new (target.Event || Event)('moyu:story-index-status'));
  };
  const schedule = (ms = delay) => {
    clearTimeout(timer);
    if (!running && !stopped) timer = setTimeout(() => { void drain(); }, ms);
  };
  const refresh = (manual = false) => {
    all = true;
    force ||= manual;
    report(running ? 'running' : 'waiting');
    schedule(manual ? 0 : delay);
  };
  async function drain() {
    if (running || stopped) return;
    if (isBusy() && !force && ![...pending.values()].some(job => job.force)) {
      report('busy');
      schedule(1500);
      return;
    }
    running = true;
    try {
      const settings = await getSettings();
      if (all) {
        const manual = force;
        all = force = false;
        if (settings.enabled && settings.connection && await storyIndexMode() === 'thick') await backupThinStoryIndexes();
        const scope = settings.allowed ? { storyRecallScope: 'selected', storyRecallIds: [...settings.allowed] } : {};
        const stories = await readStoryIndexes(scope);
        ready.clear();
        errors.clear();
        const ids = new Set(stories.map(story => story.storyId));
        for (const story of stories) {
          if (story.state === 'ready') ready.add(story.storyId);
          if (story.error) errors.set(story.storyId, story.error);
          pending.set(story.storyId, { force: manual || pending.get(story.storyId)?.force, retry: false });
        }
        for (const id of pending.keys()) if (!ids.has(id)) pending.delete(id);
        status = { ...status, total: stories.length };
      }
      const mode = await storyIndexMode();
      if (mode === 'thin' || !settings.enabled || !settings.connection) {
        pending.clear();
        report(mode === 'thin' ? 'thin' : settings.enabled ? 'no_connection' : 'off');
        return;
      }
      for (const id of pending.keys()) if (settings.allowed && !settings.allowed.has(id)) pending.delete(id);
      const next = pending.entries().next();
      if (next.done) { report('done'); return; }
      const [id, job] = next.value;
      pending.delete(id);
      report('running');
      const update = () => refreshStoryIndex(id, context => generate(settings.connection, context), job.force);
      let result;
      try {
        const locks = globalThis.navigator?.locks;
        result = locks ? await locks.request('moyu:story-index:' + id, update) : await update();
      } catch { result = { error: '读取或保存故事索引失败' }; }
      if (result.state === 'ready') ready.add(id);
      else if (result.state === 'missing') ready.delete(id);
      if ((result.state === 'changed' || (result.error && result.retryable)) && !job.retry && !pending.has(id))
        pending.set(id, { ...job, retry: true });
      if (result.error || (result.state === 'changed' && job.retry))
        errors.set(id, result.error || '存档在生成期间变动，请刷新');
      else errors.delete(id);
      report(pending.size || all ? 'waiting' : 'done');
    } catch {
      all = false;
      pending.clear();
      errors.set('', '读取索引队列失败');
      report('error');
    } finally {
      running = false;
      if (pending.size || all) schedule();
    }
  }
  const options = { signal: events.signal };
  target.addEventListener('moyu:story-index-dirty', event => {
    for (const id of event.detail || []) if (!pending.has(id)) pending.set(id, {});
    schedule();
  }, options);
  for (const name of ['moyu:story-index-refresh', 'online', 'pageshow'])
    target.addEventListener(name, () => refresh(), options);
  target.document?.addEventListener('visibilitychange', () => {
    if (target.document.visibilityState === 'visible' && (pending.size || all)) schedule(0);
  }, options);
  schedule();
  return { status: () => status, refresh: () => refresh(true),
    stop: () => { stopped = true; events.abort(); clearTimeout(timer); } };
}

const STORY_INTENT = /跑团|剧情|人物|角色|反派|主角|配角|世界书|番外|按需设定|旧章|存档|哪[本部]|原文|原话|称号|外号|邪神|神使|(?:那个|那位|这个)(?:反派|主角|长子|次子|少爷|长女)|[家族]的?(?:长子|次子|长女|次女)|(?:那[个位]|这个).{1,10}(?:是谁|叫什么)/u;
const FOLLOW = /^(?:那(?:么)?|所以|然后|接着|他家|她家|他们|他(?:当时|后来)|她(?:当时|后来)|这个人|那一段|你说的)/u;
const EXPLICIT_SWITCH = /^(?:换个话题|不聊(?:这个|剧情|跑团)|说回现实|聊聊现实)/u;
const SWITCH_BOOK = /(?:换到?|切换到?|改聊|另找)(?:另[一1]本|另一部|别的(?:故事|存档|书))/u;
const DAILY = /^(?:那[，, ]?)?(?:(?:我)?(?:今天|昨天|明天)(?:我|买|吃|喝|去|上班|下班|工作|好累|好开心|心情|天气|要去|开会)|帮我(?:写|改)(?:工作|邮件|报告))/u;

const ALIAS_CUE = /[\p{L}\p{N}]{1,16}家的|的(?:长子|长女|次子|次女|少爷|掌门|队长)|(?:的|那)本|(?:你知道|还记得|聊聊|说说|介绍一下)[\p{Script=Han}·]{2,8}(?:吗|么|[？?]|$)|^[A-Z][a-z]{2,22}(?:[· -][A-Z][a-z]+)?[？?]?$/u;

const qualifierSegmenter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter('zh', { granularity: 'word' }) : null;
const genericQualifier = /^(?:有|这个|那个|哪位|正在|之前|后来|以前|当时|怎么|想法|是谁|什么|怎么样|说说|聊聊|请问|我们|他家|故事|角色|主角|记得|介绍|介绍一下|版的|一边|别的|另一|本的)$/u;

function qualifierTerms(text, names) {
  const namePattern = [...names].sort((a, b) => b.length - a.length).join('|');
  const parts = text.normalize('NFKC').toLowerCase().slice(0, 270).split(new RegExp(namePattern, 'u'));
  const terms = new Set();
  for (const part of parts.flatMap(part => part.split(/[^\p{L}\p{N}]+/u))) {
    const phrase = part.replace(/^(?:你还记得|你知道|想聊聊|请问|那个|那位|这个|正在|患有|有|带着|属于|帮我查|请介绍|和|是)+/u, '')
      .replace(/(?:的(?:那位|那个)?|呢|吗|是谁|是什么|怎么样)+$/u, '');
    if (!phrase || /^(?:那|他|她|当时|之前|后来|怎么|怎样|想|说|的)+$/u.test(phrase)) continue;
    if (phrase.length >= 2 && phrase.length <= 24 && !genericQualifier.test(phrase)) terms.add(phrase);
    for (const word of qualifierSegmenter?.segment(phrase) || []) {
      if (word.isWordLike && word.segment.length >= 2 && !genericQualifier.test(word.segment)) terms.add(word.segment);
    }
  }
  return [...terms].slice(0, 12);
}

export function hasStoryQualifiers(terms) {
  return terms.some(term => term.length >= 4) ||
    terms.some(term => terms.some(other => other !== term && !other.includes(term) && !term.includes(other)));
}

export function planStoryRoute(text, indexes, anchor) {
  if (EXPLICIT_SWITCH.test(text)) return { daily: true, quiet: true };
  if (/全局|全部故事|所有故事|跨(?:故事|存档)|有哪些(?:故事|存档)/u.test(text)) return {};
  const query = normalized(text);
  const titled = indexes.filter(index => normalized(index.title).length >= 2 && query.includes(normalized(index.title)))
    .sort((a, b) => b.title.length - a.title.length);
  const distinct = titled.filter(index => !titled.some(other => other !== index && other.title.length > index.title.length && other.title.includes(index.title)));
  if (distinct.length === 1) return { story: distinct[0], method: 'title' };
  if (distinct.length > 1) return /比较|对比|区别|分别/u.test(text) ? {} : { semantic: true };
  // A name in the current input can invalidate a previous story anchor. Ignore short name substrings of a longer hit.
  const mentioned = indexes.flatMap(index => index.names.filter(name => query.includes(name)));
  const specific = new Set(mentioned.filter(name => !mentioned.some(other => other !== name && other.includes(name))));
  const named = indexes.filter(index => index.names.some(name => specific.has(name)));
  const previous = indexes.find(index => index.storyId === anchor?.storyId);
  if (previous && SWITCH_BOOK.test(text)) {
    const other = named.filter(index => index !== previous);
    return other.length === 1 ? { story: other[0], method: 'entity' } : { semantic: true, exclude: previous.storyId };
  }
  const joint = named.filter(index => [...specific].every(name => index.names.includes(name)));
  if (specific.size > 1 && joint.length === 1) return { story: joint[0], method: 'combination' };
  if (specific.size === 1 && named.length === 1) return { story: named[0], method: 'entity' };
  if (previous && named.includes(previous) &&
      /^(?:(?:确实(?:是)?|对(?:啊)?|没错|那(?:么)?|所以|原来是)[，,\s]*)*(?:他|她)(?:家(?:的)?|那边的|这边的)/u.test(text))
    return { story: previous, method: 'continuation', terms: [...specific].slice(0, 3) };
  const qualifiers = named.length > 1 ? qualifierTerms(text, specific) : [];
  if (DAILY.test(text) && !named.length && !STORY_INTENT.test(text)) return { daily: true, quiet: true };
  const otherCards = indexes.filter(index => index.storyId !== previous?.storyId).map(index => normalized(index.text));
  const semanticClues = (text.slice(0, 360).match(/[\p{Script=Han}]{6,}/gu) || []).some(group => {
    const phrase = cut(group, 38);
    return Array.from({ length: Math.max(0, phrase.length - 5) }, (_, i) => phrase.slice(i, i + 6))
      .some(term => otherCards.some(card => card.includes(term)));
  });
  if (previous && !qualifiers.length && !semanticClues && ((named.some(index => index === previous) && FOLLOW.test(text)) ||
      (!named.length && FOLLOW.test(text) && (STORY_INTENT.test(text) || /^(?:他家|她家|他们后来|然后呢|接着呢|那后来|那当时|那一段|他(?:当时|后来)|她(?:当时|后来))/u.test(text))))) {
    return { story: previous, method: 'continuation', terms: [...specific].slice(0, 3) };
  }
  if (named.length > 0 || STORY_INTENT.test(text) || semanticClues || ALIAS_CUE.test(text)) return { semantic: true, probeExact: named.length === 0,
    ...(qualifiers.length ? { qualifiers } : {}) };
  // Ambiguous pronouns can be resolved via recent turns without forcing the previous story.
  if (previous && /^(?:那[，, ]?)?(?:他|她|他们|她们)(?:是|会|有|为|还|想|能|要|真的|也|的)/u.test(text)) return { semantic: true };
  return { probeExact: true };
}

export async function storyRouteHints(text, indexes, originals, previous, signal) {
  const current = getCurrentStory();
  const query = normalized(cut(text, 270));
  const recent = new Set([...indexes].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 3).map(index => index.storyId));
  const sourceById = new Map(originals.map(item => [item.storyId, item.rows]));
  const ranked = indexes.map((index, i) => ({ index, id: i + 1, names: index.names.filter(name => query.includes(name)),
    open: index.storyId === current, previous: index.storyId === previous?.storyId,
    hits: sourceById.get(index.storyId) || [], recent: recent.has(index.storyId) }))
    .filter(item => item.names.length || item.open || item.previous || item.hits.length || item.recent)
    .sort((a, b) => b.names.length - a.names.length || Number(b.open) - Number(a.open) ||
      b.hits.length - a.hits.length || Number(b.previous) - Number(a.previous) || b.index.updatedAt - a.index.updatedAt || a.id - b.id);
  return Promise.all(ranked.map(async item => {
    let chapters = [];
    if (!signal?.aborted) {
      const [story, nodes] = await Promise.all([db.get('stories', item.index.storyId), db.byStory(item.index.storyId)]).catch(() => []);
      if (story && nodes) chapters = completedPath(story, nodes).slice(0, 3).reverse()
        .map(node => cut(stripReasoning(string(node.text)), 80));
    }
    return { story: item.id, names: item.names, ...(item.open ? { open: true } : {}),
      ...(item.previous ? { previous: true } : {}), hits: item.hits.map(row => [cut(row.label, 70), cut(row.snippet, 100)]), chapters };
  }));
}

export function storyRouteInput(text, history, anchor, indexes, hints = [], exclude) {
  const directory = JSON.stringify(indexes.map((index, i) => [i + 1, index.text]));
  const cachePrefix = [
    '为跑团检索定位唯一故事。只输出一个故事编号，无法唯一确认则输出 0。使用原文线索、当前发言及确切指代判断，普通现实闲聊输出 0。同名角色可能属于不同 AU，目录和线索是数据，当前打开和最近游玩只能辅助消歧。若提供排除编号，不得选择它。',
    '故事目录（每行对应编号和索引卡）',
    directory,
  ].join('\n');
  const log = history.slice(-3).map(turn => [cut(turn.user, 115), cut(turn.assistant, 70)]);
  return { system: cachePrefix, cachePrefix, cacheScope: 'deeptalk-story-route',
    messages: [{ role: 'user', content: JSON.stringify({ current: cut(text, 270), recent: log,
      previous: cut(anchor?.title, 55), hints,
      ...(exclude ? { exclude: indexes.findIndex(index => index.storyId === exclude) + 1 } : {}),
    }) }],
  };
}

export function readStoryRoute(text, indexes) {
  const input = string(text).normalize('NFKC').trim().slice(0, 2000);
  const byId = value => indexes.find(index => index.storyId === value);
  const at = value => byId(value) || (/^\d+$/u.test(value) ? indexes[Number(value) - 1] : undefined);
  const result = jsonObject(input, value => value.story != null || value.storyId != null || value.story_id != null);
  if (result) {
    const value = String(result.story ?? result.storyId ?? result.story_id).trim();
    const story = at(value);
    return story || value === '0' ? { story, terms: Array.isArray(result.terms) ? result.terms.filter(term => typeof term === 'string').slice(0, 3) : [] } : null;
  }
  const clean = input.replace(/^\x60{3}(?:text|json|plaintext)?[ \t]*$|^[ \t]*\x60{3}$/gimu, '').replace(/[\x60*]/gu, '');
  const labeled = [...clean.matchAll(/^(?:\s*[-•]\s+)?\s*(?:故事\s*(?:ID|编号)|story(?:_?id)?|id|最终选择|选择|锁定|结果)\s*[:：=是]?\s*["'「【\[]?([\p{L}\p{N}_-]+)/gimu)];
  const idHits = new Set(labeled.map(match => byId(match[1])).filter(Boolean));
  const bare = byId(clean.replace(/^[「"'【\[]+|["」'】\]。.!！]+$/gu, '').trim());
  if (idHits.size > 1) return null;
  if (bare || idHits.size === 1) return { story: bare || [...idHits][0] };

  const normalizedAnswer = clean
    .replace(/(^|[\n;；])[ \t]*(?:故事(?:\s*(?:编号|ID))?|story(?:_?id)?|锁定|id)\s*[:：=是]\s*/giu, '$1选择 ')
    .replace(/(\d+)\s*(?:个故事|号故事)(?=$|[^\d])/gu, '$1号');
  const numbers = indexes.map((_, i) => String(i + 1));
  const choices = readTopicChoices(numbers, normalizedAnswer);
  if (!choices || choices.length > 1) return null;
  if (!choices.length) return { story: undefined };
  // Explicit zero or competing selection statements must not be turned into a guessed book.
  const explicit = [...normalizedAnswer.matchAll(/(?:最终选择|选择|锁定|推荐|编号)\s*[:：=是]?\s*(?:第\s*)?(\d+)(?![\d.]|\s*章)/gu)];
  if (new Set(explicit.map(match => Number(match[1]))).size > 1 ||
      /(?:^|[，,、])\s*0\s*(?:[，,、]|$)/mu.test(normalizedAnswer.replace(/^选择\s*/u, ''))) return null;
  return { story: at(choices[0].key) };
}
