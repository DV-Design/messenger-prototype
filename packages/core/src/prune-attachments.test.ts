import { describe, expect, it } from 'vitest';
import { createDeviceIdentity, type DirectoryUser } from './directory.js';
import { MessengerClient } from './messenger.js';

const alice = createDeviceIdentity(n => new Uint8Array(n).fill(81));
const bob = createDeviceIdentity(n => new Uint8Array(n).fill(82));
const bobUser: DirectoryUser = { userId: bob.userId, publicKey: bob.publicKey, username: 'bob', displayName: 'Bob', online: false, lastSeen: 1 };

describe('files left without a record', () => {
  it('are removed after the next start; files in the history stay', async () => {
    let state: string | null = null;
    const plain = new Map<string, Uint8Array>();
    const options = () => ({ serverUrl: 'https://example.com', identity: alice, username: 'alice', displayName: 'Alice',
      loadState: async () => state, saveState: async (value: string) => { state = value; },
      savePlainAttachment: async (key: string, data: Uint8Array) => { plain.set(key, data.slice()); }, loadPlainAttachment: async (key: string) => plain.get(key) ?? null,
      deleteAttachment: async (key: string) => { plain.delete(key); },
      pruneAttachments: async (keep: ReadonlySet<string>) => { for (const key of [...plain.keys()]) if (!keep.has(key)) plain.delete(key); } });
    const first = new MessengerClient(options());
    const id = await first.addContact(bobUser);
    await first.sendFile(id, { name: 'photo.jpg', mime: 'image/jpeg', data: new Uint8Array([1, 2, 3]) });
    const kept = first.getSnapshot().conversations[0]!.files[0]!.blobKey!;
    first.disconnect();
    // A crash after a file was written but before its record was saved.
    plain.set('ab'.repeat(32), new Uint8Array([7]));
    const second = new MessengerClient(options());
    expect(second.getSnapshot().conversations).toEqual([]);
    await second.getFileData(id, 'missing');
    expect([...plain.keys()]).toEqual([kept]);
    second.disconnect();
  });
});
