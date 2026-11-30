import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { createDeviceIdentity, MessengerClient, type DeviceIdentity } from '@messenger/core';
import { createSignalingServer } from '../src/server.js';
import { ContactPolicy, NEW_CHATS_FIRST_DAY, NEW_CHATS_PER_DAY } from '../src/contact-policy.js';

const id = (n: number) => n.toString(16).padStart(64, '0');
function policy(now = () => 1_000_000_000_000) {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE moderation_reports (id INTEGER PRIMARY KEY, created_at INTEGER, reporter_id TEXT, target_id TEXT, target_kind TEXT, conversation_id TEXT, reason TEXT, details TEXT, status TEXT)`);
  return { db, rules: new ContactPolicy(db, now) };
}

describe('new chats, as in Telegram', () => {
  it('limits new people a day, fewer on the first day; known people and started chats are never limited', () => {
    let now = 1_000_000_000_000;
    const { rules } = policy(() => now);
    const sender = id(1);
    for (let n = 0; n < NEW_CHATS_PER_DAY + 1; n++) rules.replaceLinks(id(100 + n), []);
    for (let n = 0; n < NEW_CHATS_PER_DAY; n++) expect(rules.reach(sender, id(100 + n), 0)).toBe('ok');
    expect(rules.reach(sender, id(100 + NEW_CHATS_PER_DAY), 0)).toBe('limited');
    // A chat already started goes on; someone who has the sender in contacts is always reachable.
    expect(rules.reach(sender, id(100), 0)).toBe('ok');
    rules.replaceLinks(id(999), [sender]);
    expect(rules.reach(sender, id(999), 0)).toBe('ok');
    // A recipient whose contacts the server has not seen yet is not counted.
    expect(rules.reach(sender, id(998), 0)).toBe('ok');
    // The next day it opens again.
    now += 24 * 60 * 60 * 1000 + 1;
    expect(rules.reach(sender, id(100 + NEW_CHATS_PER_DAY), 0)).toBe('ok');
    // A day-old account starts fewer.
    const fresh = id(2);
    for (let n = 0; n < NEW_CHATS_FIRST_DAY; n++) expect(rules.reach(fresh, id(100 + n), now - 1000)).toBe('ok');
    expect(rules.reach(fresh, id(100 + NEW_CHATS_FIRST_DAY), now - 1000)).toBe('limited');
  });

  it('three different people reporting spam stop new chats for 30 days', () => {
    let now = 1_000_000_000_000;
    const { db, rules } = policy(() => now);
    const spammer = id(1);
    rules.replaceLinks(id(50), []); rules.replaceLinks(id(51), [spammer]);
    const report = (reporter: number, reason = 'spam') => db.prepare("INSERT INTO moderation_reports (created_at, reporter_id, target_id, target_kind, reason) VALUES (?, ?, ?, 'user', ?)").run(now, id(reporter), spammer, reason);
    report(10); report(10); report(11, 'other'); report(12, 'harassment');
    expect(rules.reach(spammer, id(50), 0)).toBe('ok');
    report(13);
    expect(rules.reach(spammer, id(60), 0)).toBe('ok'); // unknown contacts: not counted
    rules.replaceLinks(id(61), []);
    expect(rules.reach(spammer, id(61), 0)).toBe('limited');
    expect(rules.reach(spammer, id(51), 0)).toBe('ok'); // has the spammer in contacts
    now += 31 * 24 * 60 * 60 * 1000;
    expect(rules.reach(spammer, id(61), 0)).toBe('ok');
  });
});

const servers: ReturnType<typeof createSignalingServer>[] = [];
const clients: MessengerClient[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) client.disconnect();
  await Promise.all(servers.splice(0).map(server => server.close()));
});
async function start() {
  const server = createSignalingServer({ port: 0, maxConnectionsPerIp: 64 }); servers.push(server);
  return (await server.listen()).url;
}
function client(url: string, identity: DeviceIdentity, username: string) {
  const value = new MessengerClient({ serverUrl: url, identity, username, displayName: username.toUpperCase(), mailbox: true, reconcileDeliveryOnConnect: true }); clients.push(value);
  return value;
}
async function until(check: () => boolean, ms = 8000, label = '') {
  const deadline = Date.now() + ms;
  while (!check()) { if (Date.now() > deadline) throw new Error('Timed out ' + label); await new Promise(resolve => setTimeout(resolve, 25)); }
}

describe('blocks and spam reports on the server, end to end', () => {
  it('a blocked sender\'s messages never arrive and the blocker shows as last seen long ago', async () => {
    const url = await start();
    const aliceId = createDeviceIdentity(), bobId = createDeviceIdentity();
    let bob = client(url, bobId, 'bob'); await bob.connect(); await bob.getServices();
    const alice = client(url, aliceId, 'alice'); await alice.connect(); await alice.getServices();
    const conversation = await alice.addContact((await alice.search('bob'))[0]!);
    await alice.sendText(conversation, 'привет');
    await until(() => !!bob.getSnapshot().messageRequests?.length, 8000, 'request');
    await bob.acceptRequest(aliceId.userId);
    await until(() => bob.getSnapshot().conversations.find(c => c.id === conversation)?.messages.length === 1, 8000, 'first message');
    await bob.blockContact(aliceId.userId);
    await until(() => alice.getSnapshot().contacts.find(c => c.userId === bobId.userId)?.lastSeen === 0, 8000, 'hidden presence');
    expect(alice.getSnapshot().contacts.find(c => c.userId === bobId.userId)?.online).toBe(false);
    bob.disconnect();
    await alice.sendText(conversation, 'ты меня слышишь?');
    await until(() => alice.getSnapshot().conversations.find(c => c.id === conversation)?.messages[1]?.status === 'sent', 8000, 'sent');
    // The same account on a fresh app (no local history): the server kept nothing from Alice for it.
    bob = client(url, bobId, 'bob'); await bob.connect(); await bob.getServices();
    await new Promise(resolve => setTimeout(resolve, 600));
    // (A fresh app has no blocks of its own, so Alice may knock again; nothing she wrote was kept.)
    expect((bob.getSnapshot().messageRequests ?? []).every(request => request.waiting === 0)).toBe(true);
    expect(bob.getSnapshot().conversations.flatMap(c => c.messages)).toEqual([]);
    expect(alice.getSnapshot().conversations.find(c => c.id === conversation)?.messages[1]?.status).toBe('sent');
  }, 30_000);

  it('after three spam reports the sender cannot start new chats; the stranger sees no request', async () => {
    const url = await start();
    const spamId = createDeviceIdentity();
    const spam = client(url, spamId, 'spammer'); await spam.connect(); await spam.getServices();
    for (const name of ['anna', 'boris', 'vera']) {
      const victimId = createDeviceIdentity();
      const victim = client(url, victimId, name); await victim.connect(); await victim.getServices();
      const c = await spam.addContact((await spam.search(name))[0]!);
      await spam.sendText(c, 'купи');
      await until(() => !!victim.getSnapshot().messageRequests?.length, 8000, 'request ' + name);
      await victim.reportRequest(spamId.userId);
      expect(victim.getSnapshot().blockedContacts).toEqual([spamId.userId]);
    }
    const danId = createDeviceIdentity();
    let dan = client(url, danId, 'dan'); await dan.connect(); await dan.getServices();
    await new Promise(resolve => setTimeout(resolve, 200));
    dan.disconnect();
    const c = await spam.addContact((await spam.search('dan'))[0]!);
    await spam.sendText(c, 'купи');
    await until(() => (spam.getSnapshot().newChatsLimited ?? []).includes(danId.userId), 8000, 'limited');
    dan = client(url, danId, 'dan'); await dan.connect(); await dan.getServices();
    await new Promise(resolve => setTimeout(resolve, 600));
    expect(dan.getSnapshot().messageRequests ?? []).toEqual([]);
  }, 40_000);
});
