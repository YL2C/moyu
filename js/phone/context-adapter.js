import { db } from '../db.js';
import { protagonistState } from '../protagonist.js';
import { latestCheckpoint } from '../prompt.js';
import { guestEntities, guestPackages, guestPath, isGuestChapter, readGuestSource } from '../story-guests.js';

const stable = node => node.role === 'assistant' ? isGuestChapter(node) : !node.status || node.status === 'done';

export function createPhoneContextAdapter() {
  return {
    async readHost(storyId) {
      if (storyId === null) return null;
      const { story, path, complete } = await db.storyPathSnapshot(storyId);
      if (!story) return null;
      const index = complete ? path.findLastIndex(stable) : -1;
      const current = path.slice(0, index + 1);
      const checkpoint = latestCheckpoint(current);
      return { storyId, title: story.title || '未命名故事', nodeId: current.at(-1)?.id ?? null,
        protagonist: story.protagonist
          ? { name: story.protagonist.name?.trim() || '我', state: protagonistState(story.protagonist, current) } : null,
        checkpoint: checkpoint ? { nodeId: checkpoint.node.id, early: checkpoint.mem.early || '', upTo: checkpoint.mem.upTo } : null };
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
        mappings: Object.fromEntries(Object.entries(saved?.mappings ?? {}).flatMap(([key, value]) => value?.name ? [[key, value.name]] : [])) };
    },
    async resolveContact({ host, contact }) {
      const result = { name: contact.displayName, relationMode: contact.relationMode, relationNote: contact.relationNote };
      const binding = contact.sourceBinding;
      if (!binding) return { ...result, status: 'local' };
      const source = await readGuestSource(binding.sourceStoryId);
      const available = guestPath(source, binding).status === 'ready';
      const story = host?.storyId ? await db.get('stories', host.storyId) : null;
      const snapshot = binding.snapshotRef && guestPackages(story).find(row => row.enabled !== false && row.id === binding.snapshotRef &&
        row.sourceStoryId === binding.sourceStoryId && row.sourceEntityId === binding.sourceEntityId &&
        row.sourceCutoffNodeId === binding.sourceCutoffNodeId)?.snapshot;
      return { ...result, status: available ? 'ready' : snapshot ? 'frozen' : 'unavailable',
        ...(snapshot && { frozenText: snapshot.text }) };
    },
  };
}
