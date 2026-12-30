// Deleted chat messages saved per broadcast (keyed by streamId) so they survive reloads and
// stay available in the "Удалённые" tab after a live stream turns into a VOD.

const PREFIX = "deleted:";
const MAX_DELETED_PER_STREAM = 5000;

export const deletedStorageKey = (streamId) => `${PREFIX}${streamId}`;

export function mergeDeletedMessages(existing, incoming) {
  const byId = new Map();
  for (const message of existing) byId.set(message.id, message);
  for (const message of incoming) {
    if (!message?.id) continue;
    byId.set(message.id, message.deleted ? message : { ...message, deleted: true });
  }
  const sorted = [...byId.values()].sort((a, b) => a.sentAt - b.sentAt);
  return sorted.length > MAX_DELETED_PER_STREAM ? sorted.slice(sorted.length - MAX_DELETED_PER_STREAM) : sorted;
}

export async function loadDeletedMessages(streamId) {
  if (!streamId || !globalThis.chrome?.storage?.local) return [];
  const key = deletedStorageKey(streamId);
  const { [key]: messages = [] } = await chrome.storage.local.get(key);
  return Array.isArray(messages) ? messages : [];
}

export async function saveDeletedMessages(streamId, messages) {
  if (!streamId || !messages.length || !globalThis.chrome?.storage?.local) return [];
  const key = deletedStorageKey(streamId);
  const existing = await loadDeletedMessages(streamId);
  const merged = mergeDeletedMessages(existing, messages);
  if (merged.length !== existing.length || merged.some((m, i) => m.id !== existing[i]?.id)) {
    await chrome.storage.local.set({ [key]: merged });
  }
  return merged;
}
