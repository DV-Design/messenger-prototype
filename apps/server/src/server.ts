import { createHmac, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { clientFrameSchema, COUNTRY_HINTS_HEADER, countryHintsSchema } from '@messenger/core';
import { Directory } from './directory.js';
import { createFcmPushProvider, createSmtpEmailSender } from './providers.js';
import { clientIp, rateKey } from './client-ip.js';
import { createRegistrationCountryLookup } from './registration-geoip.js';
import type { ServiceOptions } from './services.js';
import { DEFAULT_RESTRICTED_COUNTRIES, registrationPolicy, type RegistrationOptions } from './registration-invites.js';
import { TelegramBot } from './telegram-bot.js';
import { createRuStoreClient, type RuStore } from './ru-store-client.js';

/** How long a dropped peer may come back to its room as itself. Longer than the 30 s a phone keeps a call alive. */
export const RESUME_TTL_MS = 45_000;
export interface ServerOptions extends ServiceOptions, RegistrationOptions {
  requireIceAuth?: boolean;
  host?: string;
  port?: number;
  allowedOrigins?: string[];
  maxConnections?: number;
  maxConnectionsPerIp?: number;
  maxRooms?: number;
  maxBufferedBytes?: number;
  frameLimit?: number;
  bytesLimit?: number;
  rateWindowMs?: number;
  requestLimit?: number;
  heartbeatMs?: number;
  joinTimeoutMs?: number;
  turnSharedSecret?: string;
  turnUrls?: string[];
  stunUrls?: string[];
  turnTtlSeconds?: number;
  directoryDbPath?: string;
  directoryMaxUsers?: number;
  directoryChallengeTtlMs?: number;
  trustedProxyCidrs?: string[];
  telegramBotToken?: string;
  /** Tests: a ready bot stand-in instead of polling Telegram. */
  telegramBot?: { linkFor(token: string): string | undefined; start?(): Promise<void>; stop?(): Promise<void> };
  /** Tests: receive the handlers the bot calls, to play Telegram's side. */
  telegramHandlersForTests?: (handlers: { onStart(token: string, chatId: number): boolean; onContact(chatId: number, contact: { phone: string; ownerId: number | undefined; fromId: number }): string }) => void;
  phoneHashSecret?: string;
  systemAccountKey?: string;
  ruStore?: RuStore;
  /** Tests: retry held Russian records sooner. */
  ruRetryMs?: number;
}
type Role = 'initiator' | 'responder';
interface Peer {
  ws: WebSocket;
  ip: string;
  alive: boolean;
  openedAt: number;
  windowAt: number;
  frames: number;
  bytes: number;
  roomId?: string;
  peerId?: string;
  role?: Role;
  resumeToken?: string;
  cleaned: boolean;
  kind: 'signal' | 'directory';
}
const MAX_FRAME_BYTES = 96 * 1024;
/** Directory control frames, including encrypted mailbox batches (72 KiB of envelopes plus framing). */
const DIRECTORY_FRAME_BYTES = 80 * 1024;

export function createSignalingServer(options: ServerOptions = {}) {
  const config = {
    host: options.host ?? '127.0.0.1', port: options.port ?? 8787,
    allowedOrigins: options.allowedOrigins ?? ['http://localhost:5173', 'http://127.0.0.1:5173'],
    maxConnections: options.maxConnections ?? 128,
    maxConnectionsPerIp: options.maxConnectionsPerIp ?? 8,
    maxRooms: options.maxRooms ?? 64,
    maxBufferedBytes: options.maxBufferedBytes ?? 256 * 1024,
    frameLimit: options.frameLimit ?? 120, bytesLimit: options.bytesLimit ?? 512 * 1024,
    rateWindowMs: options.rateWindowMs ?? 10_000, requestLimit: options.requestLimit ?? 120,
    heartbeatMs: options.heartbeatMs ?? 30_000, joinTimeoutMs: options.joinTimeoutMs ?? 15_000,
    turnTtlSeconds: options.turnTtlSeconds ?? 600,
    trustedProxyCidrs: options.trustedProxyCidrs ?? [],
  };
  if (config.turnTtlSeconds < 60 || config.turnTtlSeconds > 3600) throw new Error('TURN TTL must be 60–3600 seconds');
  const policyForIp = registrationPolicy(options);
  const peers = new Map<WebSocket, Peer>();
  const rooms = new Map<string, Map<string, Peer>>();
  const resumes = new Map<string,{token:string;role:Role;expiresAt:number}>();
  const resumeKey=(roomId:string,peerId:string)=>roomId+':'+peerId;
  function expireResumes(now=Date.now()){for(const [key,entry] of resumes)if(entry.expiresAt<=now)resumes.delete(key);}
  // Bounded, expiring anti-abuse metadata only; no messages, keys or durable storage.
  const requests = new Map<string, { at: number; count: number }>();
  const allowed = new Set(config.allowedOrigins);
  let closing = false;
  function iceServers(includeTurn = true): RTCIceServer[] {
    const servers: RTCIceServer[] = [];
    if (options.stunUrls?.length) servers.push({ urls: options.stunUrls });
    if (includeTurn && options.turnSharedSecret && options.turnUrls?.length) {
      const username = `${Math.floor(Date.now() / 1000) + config.turnTtlSeconds}:${randomBytes(12).toString('hex')}`;
      servers.push({ urls: options.turnUrls, username, credential: createHmac('sha1', options.turnSharedSecret).update(username).digest('base64') });
    }
    return servers;
  }
  let bot: { linkFor(token: string): string | undefined; start?(): Promise<void>; stop?(): Promise<void>; username?: string } | undefined = options.telegramBot;
  let botReady = Boolean(options.telegramBot);
  const directory = new Directory({
    ...options, iceServers: () => iceServers(),
    telegramLink: token => botReady ? bot?.linkFor(token) : undefined,
    dbPath: options.directoryDbPath ?? ':memory:', maxUsers: options.directoryMaxUsers ?? 10_000,
    challengeTtlMs: options.directoryChallengeTtlMs,
    send: (ws, frame) => { const peer = peers.get(ws); if (peer) send(peer, frame); },
    reject: (ws, code, message, close, requestId) => { const peer = peers.get(ws); if (peer) reject(peer, code, message, close, requestId); },
  });
  options.telegramHandlersForTests?.({ onStart: (token, chatId) => directory.phone.onStart(token, chatId), onContact: (chatId, contact) => directory.phone.onContact(chatId, contact) });
  const originAllowed = (request: IncomingMessage) => request.headers.origin === undefined || allowed.has(request.headers.origin);
  // Headers are trusted only when the direct peer is in an explicitly configured proxy allowlist.
  const clientIpOf = (request: IncomingMessage) => clientIp(request.socket.remoteAddress ?? '', request.headers['x-forwarded-for'], config.trustedProxyCidrs);
  const ipOf = (request: IncomingMessage) => rateKey(clientIpOf(request));
  function acceptRequest(request: IncomingMessage) {
    const now = Date.now();
    const ip = ipOf(request);
    let bucket = requests.get(ip);
    if (bucket && now - bucket.at >= config.rateWindowMs) { requests.delete(ip); bucket = undefined; }
    if (!bucket) {
      if (requests.size >= 1024) {
        for (const [key, value] of requests) if (now - value.at >= config.rateWindowMs) requests.delete(key);
        if (requests.size >= 1024) return false;
      }
      bucket = { at: now, count: 0 }; requests.set(ip, bucket);
    }
    return ++bucket.count <= config.requestLimit;
  }
  const http = createServer({ maxHeaderSize: 8 * 1024 }, (request, response) => {
    const respond = (status: number, body: unknown) => {
      response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      response.end(JSON.stringify(body));
    };
    if (!originAllowed(request)) return respond(403, { error: 'Origin is not allowed' });
    if (!acceptRequest(request)) return respond(429, { error: 'Request rate exceeded' });
    if (request.headers.origin) {
      response.setHeader('Access-Control-Allow-Origin', request.headers.origin);
      response.setHeader('Vary', 'Origin');
    }
    if (request.method !== 'GET') return respond(405, { error: 'GET required' });
    // Route by path: some fetch layers append a cache-busting query (React Native turns
    // `cache: 'no-store'` into `?_=<time>`), which must not turn a known endpoint into a 404.
    const path = (request.url ?? '').split('?')[0];
    if (path === '/health') return respond(200, { status: 'ok' });
    if (path === '/registration-policy') {
      // Countries the phone reports arrive in a header (never the URL), and are not logged or stored.
      const raw = request.headers[COUNTRY_HINTS_HEADER];
      const parsed = typeof raw === 'string' ? countryHintsSchema.safeParse(raw.split(',').map(value => value.trim())) : undefined;
      // Apps before 1.0.49 parse this strictly; the new fields go only to those asking with ?v=2.
      const v2 = /[?&]v=2(?:&|$)/.test(request.url ?? '');
      const features = v2 ? directory.features() : undefined;
      return respond(200, { mode: policyForIp(clientIpOf(request), parsed?.success ? parsed.data : undefined), countryHints: true, ...(features?.telegram ? { telegram: true } : {}), ...(features?.accessRequests ? { accessRequests: true } : {}) });
    }
    if (path === '/ice') {
      return respond(200, { iceServers: iceServers(!options.requireIceAuth) });
    }
    respond(404, { error: 'Not found' });
  });
  http.maxConnections = config.maxConnections * 2;
  http.headersTimeout = 10_000;
  http.requestTimeout = 10_000;
  http.keepAliveTimeout = 5_000;
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES, perMessageDeflate: false });
  function send(peer: Peer, frame: unknown) {
    if (peer.cleaned || peer.ws.readyState !== WebSocket.OPEN) return;
    const data = JSON.stringify(frame);
    if (peer.ws.bufferedAmount + Buffer.byteLength(data) > config.maxBufferedBytes) {
      cleanup(peer); peer.ws.terminate(); return;
    }
    peer.ws.send(data, (error) => { if (error) { cleanup(peer); peer.ws.terminate(); } });
  }
  function leave(peer: Peer, resumable=false) {
    const { roomId, peerId, role, resumeToken } = peer;
    peer.roomId = undefined; peer.peerId = undefined; peer.role = undefined;
    if (!roomId || !peerId) return;
    const room = rooms.get(roomId);
    // Identity check prevents an old close/error callback removing a newly joined occupant.
    if (room?.get(peerId) !== peer) return;
    const key=resumeKey(roomId,peerId);
    if(resumable&&!closing&&resumeToken&&role){expireResumes();if(resumes.size<config.maxConnections||resumes.has(key))resumes.set(key,{token:resumeToken,role,expiresAt:Date.now()+RESUME_TTL_MS});}
    else resumes.delete(key);
    room.delete(peerId);
    if (room.size === 0) rooms.delete(roomId);
    else for (const other of room.values()) send(other, { type: 'peer-left', peerId,...(other.resumeToken?{reason:resumable&&resumeToken?'disconnected':'left'}:{}) });
  }
  function cleanup(peer: Peer) {
    if (peer.cleaned) return;
    peer.cleaned = true;
    leave(peer, true);
    directory.disconnect(peer.ws);
    peers.delete(peer.ws);
  }
  function reject(peer: Peer, code: string, message: string, close = false, requestId?: string) {
    send(peer, { type: 'error', code, message, ...(requestId ? { requestId } : {}) });
    if (close) { cleanup(peer); peer.ws.close(1008, code); }
  }
  http.on('upgrade', (request, socket, head) => {
    socket.on('error', () => undefined);
    const deny = (status: number) => { socket.end(`HTTP/1.1 ${status} Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); };
    if (closing || (request.url !== '/signal' && request.url !== '/directory')) return deny(404);
    if (!originAllowed(request)) return deny(403);
    if (!acceptRequest(request)) return deny(429);
    const ip = ipOf(request);
    let ipCount = 0;
    for (const peer of peers.values()) if (peer.ip === ip) ipCount++;
    if (peers.size >= config.maxConnections || ipCount >= config.maxConnectionsPerIp) return deny(503);
    wss.handleUpgrade(request, socket, head, (ws) => {
      const now = Date.now();
      const peer: Peer = { ws, ip, alive: true, openedAt: now, windowAt: now, frames: 0, bytes: 0, cleaned: false, kind: request.url === '/directory' ? 'directory' : 'signal' };
      peers.set(ws, peer);
      ws.on('error', () => { cleanup(peer); ws.terminate(); });
      ws.on('close', () => cleanup(peer));
      ws.on('pong', () => { peer.alive = true; });
      ws.on('message', (data, binary) => {
        if (peer.cleaned) return;
        const now = Date.now();
        if (now - peer.windowAt >= config.rateWindowMs) { peer.windowAt = now; peer.frames = 0; peer.bytes = 0; }
        const bytes = Array.isArray(data) ? data.reduce((sum, part) => sum + part.length, 0) : data.byteLength;
        if (++peer.frames > config.frameLimit || (peer.bytes += bytes) > config.bytesLimit) return reject(peer, 'rate-limit', 'Signaling rate exceeded', true);
        if (binary || bytes > (peer.kind === 'directory' ? DIRECTORY_FRAME_BYTES : MAX_FRAME_BYTES)) return reject(peer, 'invalid-frame', 'Text JSON frame required', true);
        let json: unknown;
        try { json = JSON.parse(data.toString()); } catch { return reject(peer, 'invalid-frame', 'Invalid JSON', true); }
        if (peer.kind === 'directory') { void directory.handle(ws, json).catch(() => reject(peer, 'directory-error', 'Directory operation failed', true)); return; }
        const result = clientFrameSchema.safeParse(json);
        if (!result.success) return reject(peer, 'invalid-frame', 'Invalid signaling frame', true);
        const frame = result.data;
        if (frame.type === 'leave') { leave(peer); return; }
        if (frame.type === 'join') {
          if (peer.roomId) return reject(peer, 'already-joined', 'Leave the current room first');
          expireResumes();let room = rooms.get(frame.roomId);
          const old=room?.get(frame.peerId);let resumedRole:Role|undefined;
          const retained=resumes.get(resumeKey(frame.roomId,frame.peerId));
          if(old){
            if(!frame.resumeToken||!old.resumeToken||frame.resumeToken!==old.resumeToken)return reject(peer,'duplicate-peer','Peer identifier is already present');
            resumedRole=old.role;
          }else if(retained){
            if(!frame.resumeToken||frame.resumeToken!==retained.token)return reject(peer,'invalid-resume','Signaling resume token is invalid');
            resumedRole=retained.role;
          }
          if (room && room.size >= 2 && !old) return reject(peer, 'room-full', 'Room already has two peers');
          if (!room && rooms.size >= config.maxRooms) return reject(peer, 'server-full', 'Room capacity reached');
          if (!room) { room = new Map(); rooms.set(frame.roomId, room); }
          const other = [...room.values()].find(entry=>entry!==old);
          if(resumedRole&&other?.role===resumedRole)return reject(peer,'resume-role-conflict','Cannot safely resume this peer connection');
          peer.roomId = frame.roomId; peer.peerId = frame.peerId;
          peer.role = resumedRole??(other?.role === 'initiator' ? 'responder' : 'initiator');peer.resumeToken=frame.resumeToken;
          room.set(frame.peerId, peer);resumes.delete(resumeKey(frame.roomId,frame.peerId));
          if(old){cleanup(old);old.ws.close(4000,'Signaling resumed');}
          send(peer, { type: 'joined', roomId: frame.roomId, peerId: frame.peerId, role: peer.role, peerPresent: Boolean(other),...(resumedRole?{resumed:true}:{}) });
          if (other) send(other, { type: 'peer-joined', peerId: frame.peerId });
          return;
        }
        if (!peer.roomId || !peer.peerId) return reject(peer, 'not-joined', 'Join a room first');
        const room = rooms.get(peer.roomId);
        const other = room && [...room.values()].find((entry) => entry !== peer);
        if (!other) return reject(peer, 'peer-unavailable', 'The other peer is not connected');
        send(other, { type: 'signal', from: peer.peerId, payload: frame.payload });
      });
      if (peer.kind === 'directory') { const ip = clientIpOf(request); directory.open(ws, peer.ip, hints => policyForIp(ip, hints)); }
    });
  });
  const heartbeat = setInterval(() => {
    const now = Date.now();
    for (const [ip, bucket] of requests) if (now - bucket.at >= config.rateWindowMs) requests.delete(ip);
    directory.expire(now);expireResumes(now);
    for (const peer of peers.values()) {
      const active = peer.kind === 'directory' ? directory.isAuthenticated(peer.ws) : Boolean(peer.roomId);
      if (!peer.alive || (!active && now - peer.openedAt >= config.joinTimeoutMs)) { cleanup(peer); peer.ws.terminate(); continue; }
      peer.alive = false; peer.ws.ping();
    }
  }, Math.min(config.heartbeatMs, config.joinTimeoutMs));
  heartbeat.unref();
  return {
    http,
    async listen() {
      await new Promise<void>((resolve, reject) => {
        http.once('error', reject);
        http.listen(config.port, config.host, () => { http.off('error', reject); resolve(); });
      });
      const address = http.address();
      if (!address || typeof address === 'string') throw new Error('TCP listener unavailable');
      if (!bot && options.telegramBotToken) {
        const real = new TelegramBot(options.telegramBotToken, { start: (token, chatId) => directory.phone.onStart(token, chatId), contact: (chatId, contact) => directory.phone.onContact(chatId, contact) });
        bot = real;
        // A Telegram outage must not keep the messenger down: sign-in through Telegram just stays off.
        void real.start().then(() => { botReady = true; console.info('Telegram bot ready'); }).catch(() => console.error('Telegram bot could not start; Telegram sign-in is off'));
      }
      return { host: config.host, port: address.port, url: `http://${config.host.includes(':') ? `[${config.host}]` : config.host}:${address.port}` };
    },
    async close() {
      closing = true; clearInterval(heartbeat);
      for (const peer of peers.values()) { cleanup(peer); peer.ws.terminate(); }
      requests.clear();resumes.clear();
      await bot?.stop?.();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      if (http.listening) await new Promise<void>((resolve, reject) => http.close((error) => error ? reject(error) : resolve()));
      await directory.close();
    },
  };
}

function numberEnv(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`Invalid ${name}`);
  return value;
}
export function optionsFromEnv(env: NodeJS.ProcessEnv = process.env): ServerOptions {
  const list = (name: string) => (env[name] ?? '').split(',').map((value) => value.trim()).filter(Boolean);
  const turnUrls = list('TURN_URLS'); const stunUrls = list('STUN_URLS');
  if (turnUrls.some((url) => !/^turns?:[^\s]+$/.test(url)) || stunUrls.some((url) => !/^stuns?:[^\s]+$/.test(url))) throw new Error('Invalid ICE URL configuration');
  if (Boolean(env.TURN_SHARED_SECRET) !== Boolean(turnUrls.length)) throw new Error('TURN_URLS and TURN_SHARED_SECRET must be configured together');
  const emailValues = [env.SMTP_HOST, env.SMTP_USER, env.SMTP_PASS, env.SMTP_FROM, env.EMAIL_HASH_SECRET];
  const emailEnabled = emailValues.every(Boolean);
  if (!emailEnabled && emailValues.some(Boolean)) throw new Error('SMTP_HOST, SMTP_USER, SMTP_PASS, SMTP_FROM and EMAIL_HASH_SECRET must be configured together');
  if (emailEnabled && Buffer.byteLength(env.EMAIL_HASH_SECRET!) < 32) throw new Error('EMAIL_HASH_SECRET must contain at least 32 bytes');
  if (env.EMAIL_REQUIRED === '1' && !emailEnabled) throw new Error('EMAIL_REQUIRED needs SMTP configuration');
  const registrationMode = env.REGISTRATION_MODE || 'open';
  if (registrationMode !== 'open' && registrationMode !== 'invite' && registrationMode !== 'market' && registrationMode !== 'closed') {
    throw new Error('REGISTRATION_MODE must be open, invite, market, or closed');
  }
  return {
    host: env.HOST || '127.0.0.1', port: numberEnv(env, 'PORT', 8787, 0, 65535),
    ...(env.ALLOWED_ORIGINS !== undefined ? { allowedOrigins: list('ALLOWED_ORIGINS') } : {}),
    turnSharedSecret: env.TURN_SHARED_SECRET, turnUrls, stunUrls,
    // Primary first, then the fallback; given to signed-in clients only.
    ...(env.CLIENT_ENDPOINTS ? { clientEndpoints: list('CLIENT_ENDPOINTS').map(url => { if (!/^https:\/\/[a-z0-9.-]+(:\d{1,5})?$/i.test(url)) throw new Error('CLIENT_ENDPOINTS must be https://host[:port] values'); return url; }).slice(0, 4) } : {}),
    requireIceAuth: env.REQUIRE_ICE_AUTH === '1',
    // Phone registration was retired. Legacy SMS environment values are ignored.
    pushProvider: env.GOOGLE_APPLICATION_CREDENTIALS ? createFcmPushProvider(env.GOOGLE_APPLICATION_CREDENTIALS) : undefined,
    ...(emailEnabled ? {
      emailSender: createSmtpEmailSender({ host: env.SMTP_HOST!, port: numberEnv(env, 'SMTP_PORT', 465, 1, 65535), user: env.SMTP_USER!, pass: env.SMTP_PASS!, from: env.SMTP_FROM! }),
      emailHashSecret: env.EMAIL_HASH_SECRET,
    } : {}),
    emailRequired: env.EMAIL_REQUIRED === '1',
    registrationMode,
    registrationRestrictedCountries: env.REGISTRATION_RESTRICTED_COUNTRIES === undefined ? [...DEFAULT_RESTRICTED_COUNTRIES] : list('REGISTRATION_RESTRICTED_COUNTRIES'),
    registrationAdminUserIds: list('REGISTRATION_ADMIN_USER_IDS'),
    // REGISTRATION_COUNTRY_SOURCE=play: only the Google Play country the phone reports decides;
    // the connection's address is not looked up at all.
    ...(registrationMode === 'market' && env.REGISTRATION_COUNTRY_SOURCE !== 'play' ? {
      registrationCountryForIp: createRegistrationCountryLookup(env.REGISTRATION_GEOIP_DB || '/app/dbip-country.mmdb'),
    } : {}),
    emailGlobalPerHour: numberEnv(env, 'EMAIL_GLOBAL_PER_HOUR', 200, 1, 100_000),
    turnTtlSeconds: numberEnv(env, 'TURN_TTL_SECONDS', 600, 60, 3600),
    directoryDbPath: env.DIRECTORY_DB_PATH || ':memory:',
    directoryMaxUsers: numberEnv(env, 'DIRECTORY_MAX_USERS', 10_000, 1, 1_000_000),
    maxConnections: numberEnv(env, 'MAX_CONNECTIONS', 128, 1, 100_000),
    maxConnectionsPerIp: numberEnv(env, 'MAX_CONNECTIONS_PER_IP', 8, 1, 100_000),
    maxRooms: numberEnv(env, 'MAX_ROOMS', 64, 1, 100_000),
    requestLimit: numberEnv(env, 'REQUEST_LIMIT', 120, 1, 100_000),
    rateWindowMs: numberEnv(env, 'RATE_WINDOW_MS', 10_000, 100, 60_000),
    trustedProxyCidrs: list('TRUSTED_PROXY_CIDRS'),
    ...(env.TELEGRAM_BOT_TOKEN ? { telegramBotToken: env.TELEGRAM_BOT_TOKEN } : {}),
    ...(env.PHONE_HASH_SECRET ? { phoneHashSecret: env.PHONE_HASH_SECRET } : {}),
    ...(env.SYSTEM_ACCOUNT_KEY ? { systemAccountKey: env.SYSTEM_ACCOUNT_KEY } : {}),
    ...(env.RU_STORE_URL || env.RU_STORE_TOKEN ? { ruStore: createRuStoreClient(env.RU_STORE_URL ?? '', env.RU_STORE_TOKEN ?? '') } : {}),
  };
}
