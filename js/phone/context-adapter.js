import { db } from '../db.js';
import { protagonistState } from '../protagonist.js';
import { cardText, latestCheckpoint } from '../prompt.js';
import { guestEntities, guestPackages, guestPath, isGuestChapter, readGuestSource } from '../story-guests.js';
import { assetPattern } from './model.js';

const stable = node => node.role === 'assistant' ? isGuestChapter(node) : !node.status || node.status === 'done';

function entityProfile(story, entityId) {
  if (entityId === 'protagonist') {
    const protagonist = story.protagonist;
    return [protagonist?.name, protagonist?.aliases, protagonist?.note].filter(Boolean).join('\n').slice(0, 1200);
  }
  const card = story.cards?.find(row => 'card:' + (row.id || row.name?.normalize('NFKC').trim().toLowerCase()) === entityId);
  return card ? cardText(card).slice(0, 1200) : '';
}

export function createPhoneContextAdapter() {
  return {
    async readHost(storyId) {
      if (storyId === null) return null;
      const { story, path, complete } = await db.storyPathSnapshot(storyId);
      if (!story) return null;
      const index = complete ? path.findLastIndex(stable) : -1;
      const current = path.slice(0, index + 1);
      const checkpoint = latestCheckpoint(current);
      return { storyId, headId: story.headId ?? null,
        recent: current.filter(node => typeof node.text === 'string' && node.text.trim()).slice(-8)
          .map(node => ({ role: node.role, text: node.text.slice(-700) })),
        title: story.title || '未命名故事', world: typeof story.world === 'string' ? story.world.slice(0, 2800) : '', nodeId: current.at(-1)?.id ?? null,
        protagonist: story.protagonist
          ? { name: story.protagonist.name?.trim() || '我', state: protagonistState(story.protagonist, current) } : null,
        checkpoint: checkpoint ? { nodeId: checkpoint.node.id, early: checkpoint.mem.early || '', upTo: checkpoint.mem.upTo } : null };
    },
    async synchronize({ host, id, kind, text, sourceIds }) {
      const summary = typeof text === 'string' && text.trim();
      if (!host?.nodeId || !summary || summary.length > 2000 || !['chat', 'moments'].includes(kind) ||
          !Array.isArray(sourceIds) || !sourceIds.length || sourceIds.length > 30 ||
          !sourceIds.every(value => typeof value === 'string' && value.length <= 256) || typeof id !== 'string')
        throw new Error('请选择可以同步的内容和主线位置');
      const saved = await db.appendPhoneSideEvent({ storyId: host.storyId, expectedHeadId: host.headId,
        anchorNodeId: host.nodeId, event: { id, source: 'phone', kind, text: summary,
          sourceIds: [...new Set(sourceIds)], createdAt: Date.now() } });
      return saved.id;
    },
    async listStories(hostStoryId) {
      return (await db.storyLookupCatalog()).map(({ story }) => story).filter(story => story.id !== hostStoryId)
        .map(story => ({ id: story.id, title: story.title || '未命名故事' }))
        .sort((a, b) => a.title.localeCompare(b.title, 'zh-CN'));
    },
    async hostContacts(storyId) {
      const { story, path, complete } = await db.storyPathSnapshot(storyId);
      if (!story) return [];
      const cutoff = complete ? path.findLastIndex(stable) : -1;
      const node = path[cutoff];
      const cards = new Map((story.cards ?? []).filter(card => card.id).map(card => ['card:' + card.id, card]));
      return guestEntities(story).filter(entity => cards.has(entity.id) || entity.id === 'protagonist').map(entity => {
        const source = entity.id === 'protagonist' ? story.protagonist : cards.get(entity.id);
        const profile = entityProfile(story, entity.id);
        return {
          sourceType: entity.id === 'protagonist' ? 'protagonist' : 'card', sourceEntityId: entity.id, displayName: entity.name,
          sourceProfile: { name: entity.name, profile, relation: typeof source?.relation === 'string' ? source.relation.slice(0, 1200) : '',
            avatarAssetId: assetPattern.test(source?.avatarAssetId ?? '') ? source.avatarAssetId : null },
          sourceBinding: { sourceStoryId: storyId, sourceEntityId: entity.id,
            sourceCutoffNodeId: node?.id ?? null, sourceHeadIdAtFreeze: story.headId ?? null,
            sourceCutoffCreatedAt: node?.createdAt ?? null,
            sourceCutoffTurn: cutoff < 0 ? 0 : path.slice(0, cutoff + 1).filter(isGuestChapter).length,
            mappings: {}, profileAtFreeze: profile },
        };
      });
    },
    watchHostContacts(storyId, { signal, refresh, onError }) {
      if (!storyId) return;
      let revision, reading = false;
      async function check(force = false) {
        if (signal.aborted || reading || document.hidden) return;
        reading = true;
        try {
          const next = await db.storyLookupStamp(storyId);
          signal.throwIfAborted();
          if (force || revision !== next) {
            await refresh();
            revision = next;
          }
        } catch (error) { if (!signal.aborted) onError(error); }
        finally { reading = false; }
      }
      window.addEventListener('moyu:story-index-dirty', ({ detail }) => {
        if (detail?.includes(storyId)) void check(true);
      }, { signal });
      window.addEventListener('moyu:story-index-refresh', () => { void check(true); }, { signal });
      document.addEventListener('visibilitychange', () => { void check(); }, { signal });
      const timer = setInterval(check, 4000);
      signal.addEventListener('abort', () => clearInterval(timer), { once: true });
    },
    async listEntities(storyId) {
      const story = await db.get('stories', storyId);
      return guestEntities(story).map(entity => ({ ...entity, sourceType: entity.id === 'protagonist' ? 'protagonist' : 'card' }));
    },
    async bindSource({ storyId, sourceType, entityId, hostStoryId = null }) {
      if (sourceType !== 'card' && sourceType !== 'protagonist') throw new Error('请指定 Phone 联系人来源类型');
      const source = await readGuestSource(storyId);
      if (source.status !== 'ready') throw new Error('Phone 来源故事不可用');
      const sourceEntityId = sourceType === 'protagonist' ? 'protagonist' :
        typeof entityId === 'string' && entityId.startsWith('card:') ? entityId : 'card:' + entityId;
      if (!guestEntities(source.story).some(entity => entity.id === sourceEntityId)) throw new Error('找不到 Phone 来源角色');
      const host = hostStoryId ? await db.get('stories', hostStoryId) : null;
      const saved = guestPackages(host).find(guest => guest.enabled !== false &&
        guest.sourceStoryId === storyId && guest.sourceEntityId === sourceEntityId && guestPath(source, guest).status === 'ready');
      const index = saved ? source.path.findIndex(node => node.id === saved.sourceCutoffNodeId) : source.path.findLastIndex(stable);
      const cutoff = source.path[index];
      if (!cutoff) throw new Error('Phone 来源尚无稳定剧情节点');
      return { sourceStoryId: storyId, sourceEntityId, sourceCutoffNodeId: cutoff.id,
        sourceHeadIdAtFreeze: saved?.sourceHeadIdAtFreeze ?? source.story.headId, sourceCutoffCreatedAt: cutoff.createdAt ?? null,
        sourceCutoffTurn: saved?.sourceCutoffTurn ?? source.path.slice(0, index + 1).filter(isGuestChapter).length,
        snapshotRef: saved?.id ?? null,
        profileAtFreeze: entityProfile(source.story, sourceEntityId),
        mappings: Object.fromEntries(Object.entries(saved?.mappings ?? {}).flatMap(([key, value]) => value?.name ? [[key, value.name]] : [])) };
    },
    async resolveContact({ host, contact }) {
      const result = { name: contact.displayName, relationMode: contact.relationMode, relationNote: contact.relationNote };
      const binding = contact.sourceBinding;
      if (!binding) return { ...result, status: 'local' };
      const source = await readGuestSource(binding.sourceStoryId);
      const frozen = guestPath(source, binding);
      const available = frozen.status === 'ready' || (!binding.sourceCutoffNodeId && source.status === 'ready' &&
        binding.sourceStoryId === host?.storyId && guestEntities(source.story).some(row => row.id === binding.sourceEntityId));
      const story = binding.snapshotRef && contact.relationMode !== 'stranger' && host?.storyId
        ? await db.get('stories', host.storyId) : null;
      const snapshot = story && guestPackages(story).find(row => row.enabled !== false && row.id === binding.snapshotRef &&
        row.sourceStoryId === binding.sourceStoryId && row.sourceEntityId === binding.sourceEntityId &&
        row.sourceCutoffNodeId === binding.sourceCutoffNodeId)?.snapshot;
      const profile = binding.profileAtFreeze || (available && binding.sourceStoryId === host?.storyId && !snapshot
        ? entityProfile(source.story, binding.sourceEntityId) : '');
      return { ...result, status: available ? 'ready' : snapshot ? 'frozen' : 'unavailable',
        ...(contact.sourceProfile?.relation && contact.relationMode === 'story' && { sourceRelation: contact.sourceProfile.relation }),
        ...(profile && { profile }), ...(typeof snapshot?.text === 'string' && { frozenText: snapshot.text }) };
    },
  };
}
