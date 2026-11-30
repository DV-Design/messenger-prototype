import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { normalizePhone, phoneLookupHash,pushPreviewSchema,pushPreviewEnvelopeSchema,callPushSchema,callPushEnvelopeSchema,type CallState, type DirectoryUser, type PhoneChallenge, type PhoneMatch, type ServiceCapabilities, type WakeIntent } from '@messenger/core';
import {CallRegistry,CallControlError,type CallTiming,type CallAction} from './call-registry.js';
import { ContactPolicy } from './contact-policy.js';
import { DELIVERY_PUSH_TTL_MS, InvalidPushToken, type DeliveryRole, type EmailSender, type PushProvider, type SMSProvider } from './providers.js';

export class ServiceError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}
const DELIVERY_RECIPIENT_COOLDOWN_MS = 600_000;
const DELIVERY_EVENT_COOLDOWN_MS = 60_000;
const DELIVERY_FIRST_PAUSE_MS = 1_800_000;
const DELIVERY_MAX_PAUSE_MS = 86_400_000;
const DELIVERY_MAX_ATTEMPTS = 12;
interface DeliveryRow { sender_id: string; recipient_id: string; expires_at: number; recipient_pushed_at: number; recipient_attempts: number; sender_pushed_at: number }
export interface ServiceOptions {
  /** Server addresses for signed-in clients that ask (primary first); never shown to anyone else. */
  clientEndpoints?: string[];
  /** Private legacy regression injection only. No environment switch enables phone features. */
  enableLegacyPhoneServices?: boolean;
  smsProvider?: SMSProvider;
  pushProvider?: PushProvider;
  emailSender?: EmailSender;
  emailHashSecret?: string;
  emailRequired?: boolean;
  emailGlobalPerHour?: number;
  phoneVerificationSecret?: string;
  smsMaxPerHour?: number;
  smsIdentityMaxPerHour?: number;
  smsPhoneMaxPerHour?: number;
  // Private dependency injection for isolated tests; no public mock/OTP endpoint or env switch.
  serviceNow?: () => number;
  otpTtlMs?: number;
  otpResendMs?: number;
  providerTimeoutMs?: number;
}
interface Challenge { userId: string; phoneHash: string; digest: Buffer; expiresAt: number; attempts: number; accepted: boolean }
interface Quota { scope: string; key: string; limit: number; amount?: number }
const unavailable = () => new ServiceError('service-unavailable', 'This service is not configured');
const rateLimited = () => new ServiceError('service-rate-limit', 'Service request limit exceeded; retry later');

/** OTPs stay in bounded memory. SQLite holds only hashes, tokens, consent and anti-abuse metadata. */
export class DirectoryServices {
  private challenges = new Map<string, Challenge>();
  private starting = new Set<string>();
  private activeSms = 0;
  private activePush = 0;
  private operations = new Set<Promise<unknown>>();
  private wakeIntents = new Map<string, number>();
  private closed = false;
  private secret?: Buffer;
  private now: () => number;
  private calls:CallRegistry;
  /** Blocks, contact links and new-chat limits (contact-policy.ts). */
  readonly policy: ContactPolicy;
  constructor(private db: DatabaseSync, private options: ServiceOptions, private lookup: (id: string) => DirectoryUser | undefined, private ice: () => RTCIceServer[],private onCallState?:(state:CallState)=>void,private onCallInvitation?:(recipient:string,invite:string)=>void) {
    this.now = options.serviceNow ?? Date.now;
    this.calls=new CallRegistry(this.now);
    if (options.enableLegacyPhoneServices && options.phoneVerificationSecret && Buffer.byteLength(options.phoneVerificationSecret) >= 32) this.secret = Buffer.from(options.phoneVerificationSecret);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS verified_phones (user_id TEXT PRIMARY KEY REFERENCES directory_users(user_id), phone_hash TEXT NOT NULL UNIQUE, verified_at INTEGER NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS push_tokens (user_id TEXT PRIMARY KEY REFERENCES directory_users(user_id), token TEXT NOT NULL UNIQUE, updated_at INTEGER NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS push_consent (recipient_id TEXT NOT NULL REFERENCES directory_users(user_id), sender_id TEXT NOT NULL, PRIMARY KEY (recipient_id, sender_id)) STRICT;
      CREATE TABLE IF NOT EXISTS service_quotas (scope TEXT NOT NULL, quota_key TEXT NOT NULL, period INTEGER NOT NULL, count INTEGER NOT NULL, PRIMARY KEY (scope, quota_key, period)) STRICT;
      CREATE TABLE IF NOT EXISTS sms_last_attempt (scope TEXT NOT NULL, quota_key TEXT NOT NULL, attempted_at INTEGER NOT NULL, PRIMARY KEY(scope, quota_key)) STRICT;
      CREATE TABLE IF NOT EXISTS wake_last_attempt (recipient_id TEXT PRIMARY KEY, attempted_at INTEGER NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS wake_call_last_attempt (recipient_id TEXT PRIMARY KEY, attempted_at INTEGER NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS delivery_requests (sender_id TEXT NOT NULL, recipient_id TEXT NOT NULL, expires_at INTEGER NOT NULL, recipient_pushed_at INTEGER NOT NULL DEFAULT 0, recipient_attempts INTEGER NOT NULL DEFAULT 0, sender_pushed_at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (sender_id, recipient_id)) STRICT;
      CREATE INDEX IF NOT EXISTS delivery_requests_recipient ON delivery_requests(recipient_id);
      CREATE TABLE IF NOT EXISTS moderation_reports (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at INTEGER NOT NULL,
        reporter_id TEXT NOT NULL,
        target_id TEXT NOT NULL,
        target_kind TEXT NOT NULL CHECK(target_kind IN ('user','group')),
        conversation_id TEXT,
        reason TEXT NOT NULL CHECK(reason IN ('spam','harassment','illegal','other')),
        details TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'new' CHECK(status IN ('new','reviewed','actioned','dismissed'))
      ) STRICT;
      CREATE INDEX IF NOT EXISTS moderation_reports_status ON moderation_reports(status, created_at);
    `);
    // Existing 0.3-0.5 token rows default to the original visible notification path.
    const columns=this.db.prepare('PRAGMA table_info(push_tokens)').all() as Array<{name:string}>;
    if(!columns.some(column=>column.name==='background_sync'))this.db.exec('ALTER TABLE push_tokens ADD COLUMN background_sync INTEGER NOT NULL DEFAULT 0 CHECK(background_sync IN (0,1))');
    if(!columns.some(column=>column.name==='call_invite_v1'))this.db.exec('ALTER TABLE push_tokens ADD COLUMN call_invite_v1 INTEGER NOT NULL DEFAULT 0 CHECK(call_invite_v1 IN (0,1))');
    if(!columns.some(column=>column.name==='message_preview'))this.db.exec('ALTER TABLE push_tokens ADD COLUMN message_preview INTEGER NOT NULL DEFAULT 0 CHECK(message_preview IN (0,1))');
    if(!columns.some(column=>column.name==='delivery_v1'))this.db.exec('ALTER TABLE push_tokens ADD COLUMN delivery_v1 INTEGER NOT NULL DEFAULT 0 CHECK(delivery_v1 IN (0,1))');
    this.policy = new ContactPolicy(this.db, this.now);
  }
  /** Removes every server-side identity-linked service record; content is never stored. */
  deleteAccount(userId: string) {
    this.checkOpen();
    this.transaction(() => this.deleteAccountInside(userId));
  }
  /** Caller provides the transaction; for moving an account as a single atomic step. */
  deleteAccountInside(userId: string) {
    this.policy.deleteAccountInside(userId);
    this.db.prepare('DELETE FROM push_consent WHERE recipient_id = ? OR sender_id = ?').run(userId, userId);
    this.db.prepare('DELETE FROM push_tokens WHERE user_id = ?').run(userId);
    this.db.prepare('DELETE FROM verified_phones WHERE user_id = ?').run(userId);
    this.db.prepare('DELETE FROM wake_last_attempt WHERE recipient_id = ?').run(userId);
    this.db.prepare('DELETE FROM wake_call_last_attempt WHERE recipient_id = ?').run(userId);
    this.db.prepare('DELETE FROM delivery_requests WHERE sender_id = ? OR recipient_id = ?').run(userId, userId);
    this.db.prepare('DELETE FROM service_quotas WHERE quota_key = ?').run(userId);
    this.db.prepare('DELETE FROM sms_last_attempt WHERE quota_key = ?').run(userId);
    // Reports are moderation records; remove the reporter identity but keep the complaint.
    this.db.prepare("UPDATE moderation_reports SET reporter_id = 'deleted' WHERE reporter_id = ?").run(userId);
  }
  /** Stores report metadata only; message content never reaches this table. */
  fileReport(reporterId: string, targetId: string, targetKind: 'user' | 'group', conversationId: string | undefined, reason: 'spam' | 'harassment' | 'illegal' | 'other', details: string | undefined) {
    this.checkOpen();
    if (targetId === reporterId) throw new ServiceError('invalid-target', 'Cannot report yourself');
    if (targetKind === 'user' && !this.lookup(targetId)) throw new ServiceError('invalid-target', 'Reported user was not found');
    this.reserve([{ scope: 'moderation-report', key: reporterId, limit: 20 }]);
    this.db.prepare('INSERT INTO moderation_reports (created_at, reporter_id, target_id, target_kind, conversation_id, reason, details) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(this.now(), reporterId, targetId, targetKind, conversationId ?? null, reason, details ?? '');
  }
  capabilities(userId: string,callInviteV1=false,deliveryV1=false,mailboxV1=false,endpointsV1=false,blocksV1=false): ServiceCapabilities {
    // Released clients parse this strictly, so the field exists only for those that asked.
    return { ...(blocksV1?{blocksV1:true}:{}),...(endpointsV1&&this.options.clientEndpoints?.length?{endpoints:[...this.options.clientEndpoints]}:{}),...(mailboxV1?{mailboxV1:true}:{}),...(deliveryV1&&this.options.pushProvider?.sendDelivery?{deliveryV1:true}:{}),...(callInviteV1?{callInviteV1:true,serverEpoch:this.calls.epoch}:{}),phoneVerification: Boolean(this.options.smsProvider && this.secret), push: Boolean(this.options.pushProvider), relay: this.ice().some(server => (Array.isArray(server.urls) ? server.urls : [server.urls]).some(url => /^turns?:/.test(url))), phoneVerified: Boolean(this.options.enableLegacyPhoneServices && this.verified(userId)) };
  }
  private verified(userId: string) { return Boolean(this.db.prepare('SELECT 1 FROM verified_phones WHERE user_id = ?').get(userId)); }
  private checkOpen() { if (this.closed) throw unavailable(); }
  private transaction<T>(operation: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const value = operation(); this.db.exec('COMMIT'); return value; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  private reserveInside(quotas: Quota[]) {
    const period = Math.floor(this.now() / 3_600_000);
    for (const quota of quotas) {
      const row = this.db.prepare('SELECT count FROM service_quotas WHERE scope = ? AND quota_key = ? AND period = ?').get(quota.scope, quota.key, period) as { count: number } | undefined;
      if ((row?.count ?? 0) + (quota.amount ?? 1) > quota.limit) throw rateLimited();
    }
    for (const quota of quotas) this.db.prepare('INSERT INTO service_quotas(scope, quota_key, period, count) VALUES (?, ?, ?, ?) ON CONFLICT(scope, quota_key, period) DO UPDATE SET count = count + excluded.count').run(quota.scope, quota.key, period, quota.amount ?? 1);
  }
  private reserve(quotas: Quota[]) { this.transaction(() => this.reserveInside(quotas)); }
  reserveQuotas(quotas: Quota[]) { this.checkOpen(); this.reserve(quotas); }
  /** One BEGIN IMMEDIATE for steps that span the directory and service tables. */
  atomically<T>(operation: () => T): T { this.checkOpen(); return this.transaction(operation); }
  expire() {
    const now = this.now();this.calls.expire();this.policy.expire();
    for (const [id, value] of this.challenges) if (now >= value.expiresAt) { value.digest.fill(0); this.challenges.delete(id); }
    for (const [id, expiresAt] of this.wakeIntents) if (now >= expiresAt) this.wakeIntents.delete(id);
    this.db.prepare('DELETE FROM service_quotas WHERE period < ?').run(Math.floor(now / 3_600_000) - 1);
    this.db.prepare('DELETE FROM sms_last_attempt WHERE attempted_at < ?').run(now - 3_600_000);
    this.db.prepare('DELETE FROM wake_last_attempt WHERE attempted_at < ?').run(now - 3_600_000);
    this.db.prepare('DELETE FROM wake_call_last_attempt WHERE attempted_at < ?').run(now - 3_600_000);
    this.db.prepare('DELETE FROM delivery_requests WHERE expires_at <= ?').run(now);
  }
  private digest(userId: string, challengeId: string, phoneHash: string, code: string) {
    return createHmac('sha256', this.secret!).update(JSON.stringify(['lastcall/otp/v1', userId, challengeId, phoneHash, code])).digest();
  }
  private removeChallenge(id: string) { this.challenges.get(id)?.digest.fill(0); this.challenges.delete(id); }
  private async provider<T>(kind: 'sms' | 'push', operation: () => Promise<T>): Promise<T> {
    this.checkOpen();
    if ((kind === 'sms' ? this.activeSms : this.activePush) >= (kind === 'sms' ? 4 : 8)) throw new ServiceError('service-busy', 'Service is busy; retry later');
    if (kind === 'sms') this.activeSms++; else this.activePush++;
    const task = Promise.resolve().then(operation);
    // A timed-out SDK request retains its slot until it actually settles, bounding abandoned work.
    const release = () => { if (kind === 'sms') this.activeSms--; else this.activePush--; };
    void task.then(release, release);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new ServiceError('provider-failed', 'Provider did not accept the request')), this.options.providerTimeoutMs ?? 10_000); });
    const raced = Promise.race([task, timeout]); this.operations.add(raced);
    const finish = () => { clearTimeout(timer); this.operations.delete(raced); };
    void raced.then(finish, finish);
    return raced;
  }
  async startPhone(userId: string, input: string): Promise<PhoneChallenge> {
    this.checkOpen(); if (!this.options.smsProvider || !this.secret) throw unavailable();
    if (this.starting.has(userId) || this.activeSms >= 4) throw new ServiceError('service-busy', 'Verification is already being processed');
    let phone: string;
    try { phone = normalizePhone(input); } catch { throw new ServiceError('phone-invalid', 'Invalid phone number'); }
    const hash = phoneLookupHash(phone); this.expire();
    if (this.challenges.size >= 1024) throw new ServiceError('service-busy', 'Verification capacity reached');
    const now = this.now(), retryAt = now + (this.options.otpResendMs ?? 60_000);
    this.transaction(() => {
      for (const [scope, key] of [['identity', userId], ['phone', hash]]) {
        const row = this.db.prepare('SELECT attempted_at FROM sms_last_attempt WHERE scope = ? AND quota_key = ?').get(scope!, key!) as { attempted_at: number } | undefined;
        if (row && now < row.attempted_at + (this.options.otpResendMs ?? 60_000)) throw rateLimited();
      }
      this.reserveInside([
        { scope: 'sms-global', key: 'all', limit: this.options.smsMaxPerHour ?? 60 },
        { scope: 'sms-identity', key: userId, limit: this.options.smsIdentityMaxPerHour ?? 5 },
        { scope: 'sms-phone', key: hash, limit: this.options.smsPhoneMaxPerHour ?? 3 },
      ]);
      for (const [scope, key] of [['identity', userId], ['phone', hash]]) this.db.prepare('INSERT INTO sms_last_attempt(scope,quota_key,attempted_at) VALUES (?,?,?) ON CONFLICT(scope,quota_key) DO UPDATE SET attempted_at=excluded.attempted_at').run(scope!, key!, now);
    });
    const challengeId = randomBytes(16).toString('hex'), code = randomInt(0, 1_000_000).toString().padStart(6, '0');
    const challenge: Challenge = { userId, phoneHash: hash, digest: this.digest(userId, challengeId, hash, code), expiresAt: now + (this.options.otpTtlMs ?? 300_000), attempts: 0, accepted: false };
    this.challenges.set(challengeId, challenge); this.starting.add(userId);
    try {
      await this.provider('sms', () => this.options.smsProvider!.sendCode(phone, code)); this.checkOpen();
      if (this.now() >= challenge.expiresAt || this.challenges.get(challengeId) !== challenge) throw new ServiceError('phone-challenge-expired', 'Verification challenge expired');
      for (const [id, old] of this.challenges) if (id !== challengeId && old.userId === userId) this.removeChallenge(id);
      challenge.accepted = true;
      return { challengeId, expiresAt: challenge.expiresAt, retryAt };
    } catch (error) {
      this.removeChallenge(challengeId);
      if (error instanceof ServiceError) throw error;
      throw new ServiceError('provider-failed', 'SMS provider did not accept verification');
    } finally { this.starting.delete(userId); }
  }
  verifyPhone(userId: string, challengeId: string, code: string) {
    this.checkOpen(); if (!this.options.smsProvider || !this.secret) throw unavailable();
    const challenge = this.challenges.get(challengeId);
    if (!challenge || challenge.userId !== userId || !challenge.accepted) throw new ServiceError('phone-code-invalid', 'Invalid verification challenge or code');
    if (this.now() >= challenge.expiresAt) { this.removeChallenge(challengeId); throw new ServiceError('phone-challenge-expired', 'Verification challenge expired'); }
    challenge.attempts++;
    const actual = this.digest(userId, challengeId, challenge.phoneHash, code);
    const matches = timingSafeEqual(actual, challenge.digest); actual.fill(0);
    if (!matches) {
      if (challenge.attempts >= 5) this.removeChallenge(challengeId);
      throw new ServiceError('phone-code-invalid', 'Invalid verification challenge or code');
    }
    const owner = this.db.prepare('SELECT user_id FROM verified_phones WHERE phone_hash = ?').get(challenge.phoneHash) as { user_id: string } | undefined;
    this.removeChallenge(challengeId); // Success or a binding conflict cannot replay this OTP.
    if (owner && owner.user_id !== userId) throw new ServiceError('phone-already-bound', 'This phone is already bound to another identity');
    this.db.prepare('INSERT INTO verified_phones(user_id,phone_hash,verified_at) VALUES (?,?,?) ON CONFLICT(user_id) DO UPDATE SET phone_hash=excluded.phone_hash,verified_at=excluded.verified_at').run(userId, challenge.phoneHash, this.now());
  }
  discover(userId: string, hashes: string[]): PhoneMatch[] {
    if (!this.options.enableLegacyPhoneServices) throw unavailable();
    this.checkOpen(); if (!this.verified(userId)) throw new ServiceError('phone-verification-required', 'Verify your own phone before discovery');
    if (!hashes.length) return [];
    this.expire(); this.reserve([{ scope: 'discovery-requests', key: userId, limit: 120 }, { scope: 'discovery-hashes', key: userId, limit: 10_000, amount: hashes.length }]);
    const matches: PhoneMatch[] = [];
    for (const hash of new Set(hashes)) {
      const row = this.db.prepare('SELECT user_id FROM verified_phones WHERE phone_hash = ?').get(hash) as { user_id: string } | undefined;
      const user = row && this.lookup(row.user_id); if (user) matches.push({ hash, user });
    }
    return matches;
  }
  registerPush(userId: string, token: string, backgroundSync = false,messagePreview=false,callInviteV1=false,deliveryV1=false) {
    if(typeof backgroundSync!=='boolean'||typeof messagePreview!=='boolean'||typeof callInviteV1!=='boolean'||typeof deliveryV1!=='boolean')throw new ServiceError('invalid-frame', 'Invalid push capability mode');
    this.checkOpen(); if (!this.options.pushProvider) throw unavailable();
    const owner = this.db.prepare('SELECT user_id FROM push_tokens WHERE token = ?').get(token) as { user_id: string } | undefined;
    if (owner && owner.user_id !== userId) throw new ServiceError('push-token-in-use', 'This token belongs to another identity');
    this.reserve([{ scope: 'push-register', key: userId, limit: 30 }]);
    this.db.prepare('INSERT INTO push_tokens(user_id,token,updated_at,background_sync,message_preview,call_invite_v1,delivery_v1) VALUES (?,?,?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET token=excluded.token,updated_at=excluded.updated_at,background_sync=excluded.background_sync,message_preview=excluded.message_preview,call_invite_v1=excluded.call_invite_v1,delivery_v1=excluded.delivery_v1').run(userId, token, this.now(), backgroundSync?1:0,backgroundSync&&messagePreview?1:0,backgroundSync&&callInviteV1?1:0,backgroundSync&&deliveryV1?1:0);
  }
  replaceWatchConsent(recipient: string, ids: string[]) {
    this.transaction(() => {
      this.db.prepare('DELETE FROM push_consent WHERE recipient_id = ?').run(recipient);
      for (const sender of new Set(ids)) if (sender !== recipient) this.db.prepare('INSERT INTO push_consent(recipient_id,sender_id) VALUES (?,?)').run(recipient, sender);
    });
  }
  /** Makes the stored list exactly what the sender's queue holds, then nudges anyone newly waited for. */
  async syncDelivery(sender: string, peers: Array<{ to: string; expiresAt: number }>, online: (id: string) => boolean) {
    this.checkOpen();
    const now = this.now();
    this.reserve([{ scope: 'delivery-sync', key: sender, limit: 600 }]);
    const wanted = new Map(peers.filter(peer => peer.to !== sender && peer.expiresAt > now).map(peer => [peer.to, Math.min(peer.expiresAt, now + DELIVERY_PUSH_TTL_MS)]));
    this.transaction(() => {
      const rows = this.db.prepare('SELECT recipient_id FROM delivery_requests WHERE sender_id = ?').all(sender) as Array<{ recipient_id: string }>;
      for (const row of rows) if (!wanted.has(row.recipient_id)) this.db.prepare('DELETE FROM delivery_requests WHERE sender_id = ? AND recipient_id = ?').run(sender, row.recipient_id);
      // The same consent that gates a wake: no request can be stored against someone who did not allow it.
      for (const [recipient, expiresAt] of wanted) if (this.db.prepare('SELECT 1 FROM push_consent WHERE recipient_id = ? AND sender_id = ?').get(recipient, sender))
        this.db.prepare('INSERT INTO delivery_requests(sender_id,recipient_id,expires_at) VALUES (?,?,?) ON CONFLICT(sender_id,recipient_id) DO UPDATE SET expires_at=excluded.expires_at').run(sender, recipient, expiresAt);
    });
    const due = this.deliveryRows('d.sender_id = ?', sender).filter(row => !online(row.recipient_id) && now >= row.recipient_pushed_at + DELIVERY_RECIPIENT_COOLDOWN_MS);
    await this.pushRecipients(due);
  }
  /** One party appeared: wake the other, so both are up at the same moment and can connect directly. */
  async deliveryOnline(userId: string, online: (id: string) => boolean) {
    this.checkOpen();
    const now = this.now();
    const senders = this.deliveryRows('d.recipient_id = ?', userId).filter(row => !online(row.sender_id) && now >= row.sender_pushed_at + DELIVERY_EVENT_COOLDOWN_MS);
    for (const row of senders) {
      this.db.prepare('UPDATE delivery_requests SET sender_pushed_at = ? WHERE sender_id = ? AND recipient_id = ?').run(now, row.sender_id, row.recipient_id);
      await this.pushDelivery(row.sender_id, 'sender', row.expires_at);
    }
    await this.pushRecipients(this.deliveryRows('d.sender_id = ?', userId).filter(row => !online(row.recipient_id) && now >= row.recipient_pushed_at + DELIVERY_EVENT_COOLDOWN_MS));
  }
  /** Retries with growing pauses for a recipient who consumed earlier pushes without the two phones meeting. */
  async deliveryTick(online: (id: string) => boolean) {
    this.checkOpen();
    const now = this.now();
    const rows = this.deliveryRows('d.recipient_attempts < ?', DELIVERY_MAX_ATTEMPTS);
    await this.pushRecipients(rows.filter(row => !online(row.recipient_id) && now >= row.recipient_pushed_at + Math.min(DELIVERY_MAX_PAUSE_MS, DELIVERY_FIRST_PAUSE_MS * 2 ** row.recipient_attempts)).slice(0, 200));
  }
  private deliveryRows(where: string, value: string | number) {
    return this.db.prepare(`SELECT d.sender_id,d.recipient_id,d.expires_at,d.recipient_pushed_at,d.recipient_attempts,d.sender_pushed_at FROM delivery_requests d JOIN push_consent c ON c.recipient_id=d.recipient_id AND c.sender_id=d.sender_id WHERE d.expires_at > ? AND ${where}`).all(this.now(), value) as unknown as DeliveryRow[];
  }
  /** A single push per recipient however many senders wait: its arrival brings all of them. */
  private async pushRecipients(rows: DeliveryRow[]) {
    const now = this.now();
    for (const recipient of new Set(rows.map(row => row.recipient_id))) {
      this.db.prepare('UPDATE delivery_requests SET recipient_pushed_at = ?, recipient_attempts = recipient_attempts + 1 WHERE recipient_id = ?').run(now, recipient);
      await this.pushDelivery(recipient, 'recipient', Math.max(...rows.filter(row => row.recipient_id === recipient).map(row => row.expires_at)));
    }
  }
  /** "Your mailbox has something": the same content-free long-lived push as a waiting delivery. */
  pushMailbox(userId: string, expiresAt: number) { this.checkOpen(); return this.pushDelivery(userId, 'recipient', expiresAt); }
  /** Best effort by design: the queue stays on the sender's phone, so a lost nudge loses nothing. */
  private async pushDelivery(userId: string, role: DeliveryRole, expiresAt: number) {
    const send = this.options.pushProvider?.sendDelivery?.bind(this.options.pushProvider);
    const row = this.db.prepare('SELECT token FROM push_tokens WHERE user_id = ? AND background_sync = 1 AND delivery_v1 = 1').get(userId) as { token: string } | undefined;
    if (!send || !row) return;
    try {
      this.reserve([{ scope: 'wake-global', key: 'all', limit: 1000 }, { scope: 'delivery-push', key: userId, limit: 30 }]);
      await this.provider('push', () => send(row.token, role, randomBytes(16).toString('hex'), expiresAt));
    } catch (error) {
      if (error instanceof InvalidPushToken && !this.closed) this.db.prepare('DELETE FROM push_tokens WHERE user_id = ? AND token = ?').run(userId, row.token);
    }
  }
  async wake(sender: string, recipient: string, intent?: WakeIntent,preview?:string,valid:()=>boolean=()=>true) {
    this.checkOpen(); if (!this.options.pushProvider) throw unavailable();if(!valid())return;
    const now = this.now();
    if (intent && intent.expiresAt <= now) throw new ServiceError('wake-expired', 'Notification intent expired');
    if(preview!==undefined){
      preview=pushPreviewSchema.parse(preview);const header=pushPreviewEnvelopeSchema.parse(JSON.parse(preview));
      if(!intent||(intent.kind!=='message'&&intent.kind!=='file')||header.kind!==intent.kind||header.senderId!==sender||header.recipientId!==recipient||header.intentId!==intent.intentId||header.expiresAt!==intent.expiresAt||intent.expiresAt>now+65000)throw new ServiceError('invalid-preview','Encrypted preview intent mismatch');
    }
    this.expire();
    if (!this.db.prepare('SELECT 1 FROM push_consent WHERE recipient_id = ? AND sender_id = ?').get(recipient, sender)) throw new ServiceError('wake-not-allowed', 'Recipient has not authorized wake notifications from this contact');
    const row = this.db.prepare('SELECT token,background_sync,message_preview FROM push_tokens WHERE user_id = ?').get(recipient) as { token: string; background_sync:number;message_preview:number } | undefined;
    if (!row) return; // No false push-success or delivery receipt frame is returned.
    // Since 1.0.40 no message text rides in a push, not even encrypted: older senders still attach
    // previews, and they are dropped here. The phone says only who wrote, after fetching its mailbox.
    const encrypted:string|undefined=undefined;void row.message_preview;
    // Ciphertext authenticates the original deadline; provider transport TTL is capped separately.
    const bounded = intent ? { ...intent, expiresAt: encrypted?intent.expiresAt:Math.min(intent.expiresAt, now + (intent.kind === 'call' ? 30_000 : 60_000)) } : undefined;
    const key = bounded ? `${sender}:${recipient}:${bounded.intentId}` : undefined;
    if (key && this.wakeIntents.has(key)) return;
    // Static identifiers chosen by the validated enum, never caller-supplied SQL.
    const table = bounded?.kind === 'call' ? 'wake_call_last_attempt' : 'wake_last_attempt';
    const last = this.db.prepare(`SELECT attempted_at FROM ${table} WHERE recipient_id = ?`).get(recipient) as { attempted_at: number } | undefined;
    const independent=encrypted!==undefined||bounded?.kind==='call';
    if (!independent&&last && now < last.attempted_at + 30_000) return; // Legacy generic notifications retain their cooldown.
    if (key && this.wakeIntents.size >= 4096) throw new ServiceError('service-busy', 'Notification service is busy');
    if (this.activePush >= 8) throw new ServiceError('service-busy', 'Notification service is busy');
    this.reserve([{ scope: 'wake-global', key: 'all', limit: 1000 }, { scope: 'wake-sender', key: sender, limit: 120 },...(encrypted?[{scope:'wake-preview-recipient',key:recipient,limit:240}]:[]),...(bounded?.kind==='call'?[{scope:'wake-call-recipient',key:recipient,limit:120}]:[])]);
    if(!independent)this.db.prepare(`INSERT INTO ${table}(recipient_id,attempted_at) VALUES (?,?) ON CONFLICT(recipient_id) DO UPDATE SET attempted_at=excluded.attempted_at`).run(recipient, now);
    if (key) this.wakeIntents.set(key, bounded!.expiresAt); // Consume before async work, including failure.
    try { await this.provider('push', () => {
      this.checkOpen();
      if(!valid())return Promise.resolve();
      if (bounded && bounded.expiresAt <= this.now()) throw new ServiceError('wake-expired', 'Notification intent expired');
      return this.options.pushProvider!.sendWake(row.token, bounded, row.background_sync===1,encrypted);
    }); }
    catch (error) {
      if (error instanceof InvalidPushToken && !this.closed) this.db.prepare('DELETE FROM push_tokens WHERE user_id = ? AND token = ?').run(recipient, row.token);
      throw error instanceof ServiceError ? error : new ServiceError('provider-failed', 'Push provider did not accept notification');
    }
  }
  private callControl<T>(work:()=>T):T {this.checkOpen();try{return work();}catch(error){if(error instanceof CallControlError)throw new ServiceError(error.code,error.message);throw error;}}
  private callConsent(caller:string,callee:string){
    if(caller===callee||!this.lookup(caller)||!this.lookup(callee))throw new ServiceError('call-target','Unknown call participant');
    if(!this.db.prepare('SELECT 1 FROM push_consent WHERE recipient_id = ? AND sender_id = ?').get(callee,caller))throw new ServiceError('wake-not-allowed','Recipient has not authorized calls from this contact');
  }
  callState(actor:string,other:string,callId:string,epoch:string):CallState{return this.callControl(()=>this.calls.state(actor,other,callId,epoch));}
  callReceived(callee:string,caller:string,callId:string,epoch:string):CallState {
    return this.callControl(()=>{const current=this.calls.state(callee,caller,callId,epoch);if(current.state==='unknown')return current;if(current.calleeId!==callee||current.callerId!==caller)throw new ServiceError('call-role','Only the callee may acknowledge ringing');this.callConsent(caller,callee);const result=this.calls.received(callee,caller,callId,epoch);if(result.changed)this.onCallState?.(result.value);return result.value;});
  }
  async callOffer(caller:string,callee:string,timing:CallTiming,invite:string):Promise<CallState>{
    const result=this.callControl(()=>{
      const sealed=callPushSchema.parse(invite),header=callPushEnvelopeSchema.parse(JSON.parse(sealed));
      if(header.senderId!==caller||header.recipientId!==callee||header.callId!==timing.callId||header.serverEpoch!==timing.serverEpoch||header.issuedAt!==timing.issuedAt||header.expiresAt!==timing.expiresAt)throw new ServiceError('call-mismatch','Encrypted invitation does not match call participants or deadline');
      this.callConsent(caller,callee);return this.calls.offer(caller,callee,timing);
    });
    if(!result.changed)return result.value;
    this.onCallState?.(result.value);
    // Forward once to a negotiated connected client; never retain the envelope.
    this.onCallInvitation?.(callee,invite);
    const current=()=>this.calls.state(caller,callee,timing.callId,timing.serverEpoch);
    const row=this.db.prepare('SELECT token,background_sync,call_invite_v1 FROM push_tokens WHERE user_id = ?').get(callee) as {token:string;background_sync:number;call_invite_v1:number}|undefined;
    if(!row||!this.options.pushProvider)return current();
    const intent:WakeIntent={kind:'call',intentId:timing.callId,expiresAt:timing.expiresAt};
    if(row.background_sync!==1||row.call_invite_v1!==1){
      // Explicit token opt-in gates the new payload; legacy clients keep their old wake.
      if(current().state==='pending')await this.wake(caller,callee,intent,undefined,()=>current().state==='pending');return current();
    }
    if(this.activePush>=8)throw new ServiceError('service-busy','Notification service is busy');
    this.reserve([{scope:'wake-global',key:'all',limit:1000},{scope:'wake-sender',key:caller,limit:120},{scope:'wake-call-recipient',key:callee,limit:120}]);
    try{await this.provider('push',()=>{
      this.checkOpen();this.callConsent(caller,callee);
      if(current().state!=='pending'||this.now()>=timing.expiresAt)return Promise.resolve();
      const token=this.db.prepare('SELECT token,background_sync,call_invite_v1 FROM push_tokens WHERE user_id = ?').get(callee) as typeof row;
      if(!token||token.token!==row.token||token.background_sync!==1||token.call_invite_v1!==1)return Promise.resolve();
      return this.options.pushProvider!.sendWake(row.token,intent,true,undefined,invite);
    });}catch(error){if(error instanceof InvalidPushToken&&!this.closed)this.db.prepare('DELETE FROM push_tokens WHERE user_id = ? AND token = ?').run(callee,row.token);throw error instanceof ServiceError?error:new ServiceError('provider-failed','Push provider did not accept call invitation');}
    return current();
  }
  async callAction(actor:string,other:string,action:CallAction,timing:CallTiming):Promise<CallState>{
    const result=this.callControl(()=>{const current=this.calls.state(actor,other,timing.callId,timing.serverEpoch);if(current.state==='unknown'&&action==='cancel')this.callConsent(actor,other);return this.calls.action(actor,other,action,timing);});
    if(!result.changed)return result.value;
    this.onCallState?.(result.value);
    if(result.value.state==='ended')await this.pushCallTerminal(actor,other,result.value);
    return result.value;
  }
  private async pushCallTerminal(actor:string,recipient:string,state:CallState){
    if(!this.options.pushProvider||this.now()>=state.expiresAt)return;
    const row=this.db.prepare('SELECT token,background_sync,call_invite_v1 FROM push_tokens WHERE user_id = ?').get(recipient) as {token:string;background_sync:number;call_invite_v1:number}|undefined;
    if(!row||row.background_sync!==1||row.call_invite_v1!==1)return;
    // A terminal freshness hint is optional; state already changed atomically.
    try{
      if(!this.db.prepare('SELECT 1 FROM push_consent WHERE recipient_id = ? AND sender_id = ?').get(recipient,actor))return;
      this.reserve([{scope:'wake-global',key:'all',limit:1000},{scope:'wake-sender',key:actor,limit:120},{scope:'wake-call-recipient',key:recipient,limit:120}]);
      await this.provider('push',()=>{
        this.checkOpen();if(this.now()>=state.expiresAt||this.calls.state(actor,recipient,state.callId,state.serverEpoch).state!=='ended')return Promise.resolve();
        const token=this.db.prepare('SELECT token,background_sync,call_invite_v1 FROM push_tokens WHERE user_id = ?').get(recipient) as typeof row;
        if(!token||token.token!==row.token||token.background_sync!==1||token.call_invite_v1!==1||!this.db.prepare('SELECT 1 FROM push_consent WHERE recipient_id = ? AND sender_id = ?').get(recipient,actor))return Promise.resolve();
        return this.options.pushProvider!.sendWake(row.token,{kind:'call',intentId:state.callId,expiresAt:state.expiresAt},true,undefined,undefined,state);
      });
    }catch(error){if(error instanceof InvalidPushToken&&!this.closed)this.db.prepare('DELETE FROM push_tokens WHERE user_id = ? AND token = ?').run(recipient,row.token);}
  }
  iceServers(userId: string) {
    this.checkOpen(); this.expire();
    this.reserve([{ scope: 'ice-user', key: userId, limit: 60 }, { scope: 'ice-global', key: 'all', limit: 1000 }]);
    return this.ice();
  }
  async close() {
    if (this.closed) return; this.closed = true;
    this.wakeIntents.clear();this.calls.clear();
    for (const id of this.challenges.keys()) this.removeChallenge(id);
    this.secret?.fill(0); this.starting.clear();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const disposal = Promise.allSettled([
      Promise.resolve().then(() => this.options.smsProvider?.dispose?.()),
      Promise.resolve().then(() => this.options.pushProvider?.dispose?.()), ...this.operations,
    ]);
    try { await Promise.race([disposal, new Promise<void>(resolve => { timer = setTimeout(resolve, this.options.providerTimeoutMs ?? 10_000); })]); }
    finally { clearTimeout(timer); }
  }
}
