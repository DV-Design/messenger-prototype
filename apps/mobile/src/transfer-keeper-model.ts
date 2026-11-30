/**
 * When to keep the app running for a large file (msg-2we): only while its bytes are moving. A file
 * that waits for the other phone (offline, days) never holds the process or shows a notification.
 */
export interface LargeTransfer { key: string; name: string; size: number; bytes: number; incoming: boolean; active: boolean }
export interface TransferMemory { bytes: number; movedAt: number }
/** No new bytes for this long: the transfer is stalled or over, let the phone sleep. */
export const STALL_MS = 25_000;

export function keepRunning(transfers: readonly LargeTransfer[], memory: Map<string, TransferMemory>, now: number) {
  const moving: LargeTransfer[] = [];
  const seen = new Set<string>();
  for (const item of transfers) {
    seen.add(item.key);
    const before = memory.get(item.key);
    if (!before || item.bytes !== before.bytes) memory.set(item.key, { bytes: item.bytes, movedAt: before ? now : now - STALL_MS });
    const movedAt = memory.get(item.key)!.movedAt;
    if (item.active && item.bytes < item.size && now - movedAt < STALL_MS) moving.push(item);
  }
  for (const key of [...memory.keys()]) if (!seen.has(key)) memory.delete(key);
  if (!moving.length) return undefined;
  const size = moving.reduce((total, item) => total + item.size, 0);
  const bytes = moving.reduce((total, item) => total + item.bytes, 0);
  const percent = Math.max(0, Math.min(99, Math.floor(bytes * 100 / Math.max(1, size))));
  return { count: moving.length, first: moving[0]!, percent };
}
