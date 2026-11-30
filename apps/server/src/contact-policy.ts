import type { DatabaseSync } from 'node:sqlite';

/**
 * Who may reach whom, as in Telegram:
 * - A block is kept on the server too: the blocked person's messages are accepted and dropped (they
 *   see "sent", never "delivered"), their connection requests go nowhere, and they see the blocker
 *   only as "last seen a long time ago".
 * - Writing to someone who does not have you in their contacts is a new chat. Each account may
 *   start a limited number of new chats a day (fewer in its first day), and none while three or
 *   more different people reported it for spam or harassment in the last 30 days. Chats already
 *   started, and anyone who has you in their contacts, are never limited.
 * The server learns contact lists from the `watch` subscription the apps already send.
 */
export const NEW_CHATS_PER_DAY = 50;
export const NEW_CHATS_FIRST_DAY = 10;
export const SPAM_REPORTERS = 3;
const DAY = 24 * 60 * 60 * 1000;
const REPORT_WINDOW = 30 * DAY;
/** A started chat stays open this long without counting again. */
const COLD_KEEP = 30 * DAY;
export const MAX_BLOCKS = 1000;

export class ContactPolicy {
  constructor(private db: DatabaseSync, private now: () => number) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS contact_links (owner_id TEXT NOT NULL, peer_id TEXT NOT NULL, PRIMARY KEY (owner_id, peer_id)) STRICT;
      CREATE TABLE IF NOT EXISTS contact_links_known (owner_id TEXT PRIMARY KEY) STRICT;
      CREATE TABLE IF NOT EXISTS user_blocks (owner_id TEXT NOT NULL, blocked_id TEXT NOT NULL, PRIMARY KEY (owner_id, blocked_id)) STRICT;
      CREATE TABLE IF NOT EXISTS cold_contacts (sender_id TEXT NOT NULL, recipient_id TEXT NOT NULL, first_at INTEGER NOT NULL, PRIMARY KEY (sender_id, recipient_id)) STRICT;
      CREATE INDEX IF NOT EXISTS cold_contacts_sender ON cold_contacts(sender_id, first_at);
    `);
  }
  /** The owner's contacts, from their watch list. */
  replaceLinks(owner: string, ids: readonly string[]) {
    this.db.prepare('DELETE FROM contact_links WHERE owner_id = ?').run(owner);
    const insert = this.db.prepare('INSERT OR IGNORE INTO contact_links(owner_id, peer_id) VALUES (?, ?)');
    for (const id of new Set(ids)) if (id !== owner) insert.run(owner, id);
    this.db.prepare('INSERT OR IGNORE INTO contact_links_known(owner_id) VALUES (?)').run(owner);
  }
  replaceBlocks(owner: string, ids: readonly string[]) {
    this.db.prepare('DELETE FROM user_blocks WHERE owner_id = ?').run(owner);
    const insert = this.db.prepare('INSERT OR IGNORE INTO user_blocks(owner_id, blocked_id) VALUES (?, ?)');
    for (const id of new Set(ids)) if (id !== owner) insert.run(owner, id);
  }
  /** `owner` blocked `other`. */
  blocks(owner: string, other: string) {
    return Boolean(this.db.prepare('SELECT 1 FROM user_blocks WHERE owner_id = ? AND blocked_id = ?').get(owner, other));
  }
  spamLimited(userId: string) {
    const row = this.db.prepare(`SELECT COUNT(DISTINCT reporter_id) AS n FROM moderation_reports WHERE target_id = ? AND target_kind = 'user'
      AND reason IN ('spam','harassment') AND reporter_id <> 'deleted' AND created_at > ?`).get(userId, this.now() - REPORT_WINDOW) as { n: number };
    return row.n >= SPAM_REPORTERS;
  }
  /**
   * May `sender` write to `recipient`? A new chat is recorded when allowed. Recipients whose
   * contact list the server has not seen yet (no app connected since this rule) count as known.
   */
  reach(sender: string, recipient: string, senderCreatedAt: number): 'ok' | 'limited' {
    if (this.db.prepare('SELECT 1 FROM contact_links WHERE owner_id = ? AND peer_id = ?').get(recipient, sender)) return 'ok';
    if (!this.db.prepare('SELECT 1 FROM contact_links_known WHERE owner_id = ?').get(recipient)) return 'ok';
    const now = this.now();
    const started = this.db.prepare('SELECT first_at FROM cold_contacts WHERE sender_id = ? AND recipient_id = ?').get(sender, recipient) as { first_at: number } | undefined;
    if (started && now - started.first_at < COLD_KEEP) return 'ok';
    if (this.spamLimited(sender)) return 'limited';
    const limit = senderCreatedAt && now - senderCreatedAt < DAY ? NEW_CHATS_FIRST_DAY : NEW_CHATS_PER_DAY;
    const today = this.db.prepare('SELECT COUNT(*) AS n FROM cold_contacts WHERE sender_id = ? AND first_at > ?').get(sender, now - DAY) as { n: number };
    if (today.n >= limit) return 'limited';
    this.db.prepare('INSERT INTO cold_contacts(sender_id, recipient_id, first_at) VALUES (?, ?, ?) ON CONFLICT(sender_id, recipient_id) DO UPDATE SET first_at = excluded.first_at').run(sender, recipient, now);
    return 'ok';
  }
  expire() { this.db.prepare('DELETE FROM cold_contacts WHERE first_at < ?').run(this.now() - COLD_KEEP); }
  /** Caller provides the transaction. */
  deleteAccountInside(userId: string) {
    this.db.prepare('DELETE FROM contact_links WHERE owner_id = ? OR peer_id = ?').run(userId, userId);
    this.db.prepare('DELETE FROM contact_links_known WHERE owner_id = ?').run(userId);
    this.db.prepare('DELETE FROM user_blocks WHERE owner_id = ? OR blocked_id = ?').run(userId, userId);
    this.db.prepare('DELETE FROM cold_contacts WHERE sender_id = ? OR recipient_id = ?').run(userId, userId);
  }
}
