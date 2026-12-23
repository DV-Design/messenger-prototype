import { t } from './i18n';
import { useSyncExternalStore } from 'react';
import { AppRegistry, AppState, NativeEventEmitter, NativeModules, PermissionsAndroid, Platform } from 'react-native';
import RNCallKeep, { type InitialEvents } from 'react-native-callkeep';
import type { MessengerClient, MessengerSnapshot } from '@messenger/core';
import { registerMessengerObserver, retainMessenger } from './runtime';
import { WakeTaskRegistry, type WakeNotice } from './wake-model';
import { CallTaskRegistry, SystemCallController, callStatusText, nativeCallMode, wantsRingback, type CallUiStatus } from './system-call-model';
import { callInviteNativeReady } from './call-push-model';
import { avatarColor } from './avatar-color';
const android = Platform.OS === 'android';
const apiLevel = Number(Platform.Version);
const nativeCalls = android && nativeCallMode(apiLevel) === 'self-managed';
// Android 7 has no self-managed Telecom account but can show the same private call UI.
const nativeUi = android && apiLevel >= 24;
const options = {
  ios: { appName: 'LastCall', supportsVideo: false },
  android: { alertTitle: t('LastCall system calls'), alertDescription: t('Allow LastCall calls.'), cancelButton: t('Later'), okButton: t('Configure'), additionalPermissions: [], selfManaged: nativeCalls },
};
let initialized: Promise<boolean> | undefined;
let enabled = false;
let status = android ? t('The system call screen is not enabled yet.') : t('iOS system calls require APNs/CallKit configuration.');
const listeners = new Set<() => void>();
function publish(text: string) { status = text; listeners.forEach(listener => listener()); }
interface LastCallAudio {
  start(id: string, video: boolean): Promise<boolean>;
  stop(id: string): void;
  activateCallAudio(id: string): void;
  holdHost(id: string): void;
  releaseHost(id: string): void;
  holdWakeHost(id: string, durationMs: number): Promise<boolean>;
  releaseWakeHost(id: string): void;
  showCallUi(uuid: string, name: string, video: boolean, color: string, expiresAt: number): Promise<boolean>;
  dismissCallUi(uuid: string): void;
  startCallSetup(id: string, expiresAt: number): void;
  stopCallSetup(id: string): void;
  callUiStatus(): Promise<CallUiStatus>;
  openCallUiSettings(): void;
  openCallChannelSettings(): void;
  openOemCallSettings(): void;
  callTrace(): Promise<string[]>;
  prepareCallAccounts(): Promise<boolean>;
  unlockForApp?(): Promise<boolean>;
  startRingback?(id: string): void;
  stopRingback?(id: string): void;
}
const audio = NativeModules.LastCallAudio as LastCallAudio | undefined;
const callTasks = new CallTaskRegistry();
const wakeTasks = new WakeTaskRegistry();
/** Call wake keeps a mic-free setup FGS; data wake keeps the original 12s native deadline. */
export async function retainWakeRuntime(notice: Extract<WakeNotice, { legacy: false }>, showSetup = true): Promise<() => void> {
  if (!android || !audio?.holdWakeHost) return () => {};
  const call = notice.kind === 'call';
  const release = wakeTasks.acquire(notice.id);
  const budget = Math.min(call ? 28_000 : 12_000, notice.expiresAt - Date.now());
  if (budget <= 0) { release(); return () => {}; }
  try { await audio.holdWakeHost(notice.id, budget); }
  catch { if (release()) audio.releaseWakeHost(notice.id); throw new Error('Background timer ownership unavailable'); }
  if (call && showSetup) { try { audio.startCallSetup(notice.id, notice.expiresAt); } catch { /* The P2P wake still proceeds. */ } }
  return () => { if (release()) { audio.releaseWakeHost(notice.id); if (call) audio.stopCallSetup(notice.id); } };
}
function retainCall(manager: MessengerClient, id: string): () => void {
  callTasks.claim(id); const release = retainMessenger(manager); audio?.holdHost(id);
  return () => { void release().finally(() => { callTasks.release(id); audio?.releaseHost(id); }).catch(() => {}); };
}
function showNativeCallUi(uuid: string, name: string, video: boolean, expiresAt: number, peerId: string): boolean {
  // Android decides heads-up vs locked fullscreen; JS AppState can remain active under keyguard.
  if (!nativeUi || !audio?.showCallUi) return false;
  const now = Date.now(); if (expiresAt <= now) return false;
  void audio.showCallUi(uuid, name, video, avatarColor(peerId), expiresAt).catch(() => {});
  return true;
}
const controller = new SystemCallController({
  present: async (uuid, name, video) => {
    // Android 7 shows the same authenticated call-only surface without Telecom.
    if (!nativeCalls) return true;
    if (!(await initialize())) return true;
    RNCallKeep.displayIncomingCall(uuid, 'LastCall', name, 'generic', video); return true;
  },
  showUi: showNativeCallUi,
  dismiss: uuid => audio?.dismissCallUi(uuid),
  activate: uuid => { audio?.activateCallAudio?.(uuid); if (nativeCalls) RNCallKeep.setCurrentCallActive(uuid); },
  end: uuid => RNCallKeep.endCall(uuid),
  startAudio: async (uuid, video) => {
    // Missing access never drops a call: it is answered, and the call screen then asks (call-access.ts).
    const [microphone, camera] = await Promise.all([PermissionsAndroid.check(PermissionsAndroid.PERMISSIONS.RECORD_AUDIO), video && PermissionsAndroid.check(PermissionsAndroid.PERMISSIONS.CAMERA)]);
    if (!audio) throw new Error('Native call audio service unavailable'); await audio.start(uuid, camera);
    return { audio: microphone, video: camera };
  },
  stopAudio: uuid => audio?.stop(uuid),
  retain: (manager, uuid) => retainCall(manager as MessengerClient, uuid),
});
function initial(events: InitialEvents) {
  for (const event of events) {
    if (event.name === 'RNCallKeepPerformAnswerCallAction') void controller.answer(event.data.callUUID);
    if (event.name === 'RNCallKeepPerformEndCallAction') controller.end(event.data.callUUID);
    if (event.name === 'RNCallKeepDidPerformSetMutedCallAction') controller.mute(event.data.callUUID, event.data.muted);
    if (event.name === 'RNCallKeepShowIncomingCallUi') controller.showUi(event.data.callUUID);
  }
}
async function queryUiStatus(): Promise<CallUiStatus | undefined> {
  try { return await audio?.callUiStatus?.(); } catch { return undefined; }
}
/** Native setup without JS's permission-requesting setup() wrapper; safe in headless. */
function initialize(): Promise<boolean> {
  if (!android) return Promise.resolve(false);
  if (!nativeCalls) return (async () => {
    const ui = await queryUiStatus();
    enabled = !!ui?.supported;
    publish(callStatusText(enabled, ui));
    return false;
  })();
  if (!initialized) initialized = (async () => {
    if (!NativeModules.RNCallKeep) { publish(t('System calls are unavailable in this build.')); return false; }
    try { await audio?.prepareCallAccounts?.(); } catch { /* Account cleanup is best effort. */ }
    NativeModules.RNCallKeep.setup(options.android);
    RNCallKeep.canMakeMultipleCalls(false); RNCallKeep.setAvailable(true); RNCallKeep.setReachable();
    enabled = await RNCallKeep.hasPhoneAccount().catch(() => false);
    publish(callStatusText(enabled, await queryUiStatus()));
    return enabled;
  })().catch(() => { publish(t('Could not configure system calls. Try again from the app screen.')); return false; });
  return initialized;
}
export async function refreshSystemCallStatus(): Promise<void> {
  await initialize(); if (!android) return;
  if (!nativeCalls) { const ui = await queryUiStatus(); enabled = !!ui?.supported; publish(callStatusText(enabled, ui)); return; }
  enabled = await RNCallKeep.hasPhoneAccount().catch(() => false);
  publish(callStatusText(enabled, await queryUiStatus()));
}
/** No permission prompt. Denied fullscreen still supports authenticated CallStyle fallback. */
export async function prepareCallInvitePush(): Promise<boolean> {
  if (!nativeUi || !audio?.showCallUi || !audio?.holdHost || !audio?.start || !audio?.activateCallAudio) return false;
  await initialize();
  const ui = await queryUiStatus();
  return callInviteNativeReady(ui);
}
/** No phone-account/phone-number permission prompt: CallKeep self-registers its own account. */
export async function enableSystemCalls(): Promise<void> {
  if (!android || AppState.currentState !== 'active') return;
  await initialize();
  if (!nativeCalls) { const ui = await queryUiStatus(); enabled = !!ui?.supported; publish(callStatusText(enabled, ui)); try { audio?.openCallUiSettings?.(); } catch {} return; }
  const before = await queryUiStatus();
  try { audio?.openCallUiSettings?.(); } catch { /* Settings may be unavailable on some OEMs. */ }
  publish(callStatusText(enabled, before));
}
export const callUiStatus = queryUiStatus;
export function openCallNotificationSettings(): void { try { audio?.openCallChannelSettings?.(); } catch { /* Settings may be unavailable on some OEMs. */ } }
export function openOemCallSettings(): void { try { audio?.openOemCallSettings?.(); } catch { /* Settings may be unavailable on some OEMs. */ } }
/** Fixed fields and native stage names only; shared by the user through the connection report. */
export async function callDiagnosticLines(): Promise<string[]> {
  if (!android) return [];
  const constants = Platform.constants as { Manufacturer?: string; Model?: string };
  const ui = await queryUiStatus();
  const trace = await audio?.callTrace?.().catch(() => [] as string[]) ?? [];
  return [`Device: ${constants.Manufacturer ?? '?'} ${constants.Model ?? '?'}`,
    `Call UI: notifications=${ui?.notifications} channel=${ui?.channel} importance=${ui?.importance} lockscreen=${ui?.lockscreen} fullScreen=${ui?.fullScreen}`,
    'Call trace:', ...(trace.length ? trace : ['—'])];
}
/** Before showing the app behind a call that was answered on the lock screen. */
export const unlockForApp = (): Promise<boolean> => audio?.unlockForApp ? audio.unlockForApp().catch(() => true) : Promise.resolve(true);
export const answerCurrentSystemCall = () => android ? controller.answer() : Promise.resolve(false);
export function useSystemCallStatus(): string {
  return useSyncExternalStore(listener => { listeners.add(listener); return () => { listeners.delete(listener); }; }, () => status);
}
interface OutgoingAudio { id: string; release: () => void; ringback: 'waiting' | 'playing' | 'done' }
let activeOutgoing: OutgoingAudio | undefined;
let checkingOutgoing: string | undefined;
function beginOutgoing(manager: MessengerClient, id: string, video: boolean) {
  const entry: OutgoingAudio = { id, release: retainCall(manager, id), ringback: 'waiting' };
  activeOutgoing = entry;
  void audio?.start(id, video).then(() => {
    // Ringback only once the call's audio route is set, so it plays where the call will be heard.
    if (activeOutgoing !== entry || entry.ringback !== 'waiting' || !wantsRingback(manager.getSnapshot(), id)) return;
    entry.ringback = 'playing'; audio?.startRingback?.(id);
  }).catch(() => { if (manager.getSnapshot().activeCall?.session.callId === id) manager.endCall(); });
}
async function outgoingAllowed(video: boolean): Promise<boolean> {
  try {
    return await PermissionsAndroid.check(PermissionsAndroid.PERMISSIONS.RECORD_AUDIO) && (!video || await PermissionsAndroid.check(PermissionsAndroid.PERMISSIONS.CAMERA));
  } catch { return false; }
}
function observe(snapshot: MessengerSnapshot, manager: MessengerClient) {
  controller.update(snapshot, manager);
  const call = snapshot.activeCall;
  // Started by the foreground caller. Call audio (and so ringback) begins as soon as the caller dials
  // when the microphone is already allowed, not only once the other phone has woken up; otherwise once
  // the microphone was explicitly opened.
  if (!activeOutgoing && call?.session.callId && call.session.callState === 'outgoing' && AppState.currentState === 'active') {
    const id = call.session.callId, video = !!call.session.callVideo;
    if (call.session.localStream) beginOutgoing(manager, id, video);
    else if (checkingOutgoing !== id) {
      checkingOutgoing = id;
      void outgoingAllowed(video).then(allowed => {
        if (allowed && !activeOutgoing && AppState.currentState === 'active' && wantsRingback(manager.getSnapshot(), id)) beginOutgoing(manager, id, video);
      });
    }
  }
  if (activeOutgoing && activeOutgoing.ringback !== 'done' && !wantsRingback(snapshot, activeOutgoing.id)) {
    if (activeOutgoing.ringback === 'playing') audio?.stopRingback?.(activeOutgoing.id);
    activeOutgoing.ringback = 'done';
  }
  if (activeOutgoing && call?.session.callId !== activeOutgoing.id) { audio?.stop(activeOutgoing.id); activeOutgoing.release(); activeOutgoing = undefined; }
}
if (android && NativeModules.RNCallKeep) {
  AppRegistry.registerHeadlessTask('lastcall-wake-runtime', () => async (data: { intentId?: string }) => { if (typeof data.intentId === 'string') await wakeTasks.run(data.intentId); });
  AppRegistry.registerHeadlessTask('lastcall-call-runtime', () => async (data: { callId?: string }) => { if (typeof data.callId === 'string') await callTasks.run(data.callId); });
  RNCallKeep.addEventListener('checkReachability', () => RNCallKeep.setReachable());
  RNCallKeep.addEventListener('answerCall', event => { void controller.answer(event.callUUID); });
  RNCallKeep.addEventListener('endCall', event => controller.end(event.callUUID));
  RNCallKeep.addEventListener('didPerformSetMutedCallAction', event => controller.mute(event.callUUID, event.muted));
  RNCallKeep.addEventListener('showIncomingCallUi', event => { controller.showUi(event.callUUID); });
  RNCallKeep.addEventListener('createIncomingConnectionFailed', event => controller.failCurrent(event.callUUID));
  RNCallKeep.addEventListener('didLoadWithEvents', initial);
  void RNCallKeep.getInitialEvents().then(events => { initial(events); RNCallKeep.clearInitialEvents(); }).catch(() => {});
  if (NativeModules.LastCallAudio) {
    const events = new NativeEventEmitter(NativeModules.LastCallAudio);
    events.addListener('LastCallCallAction', (event: { callUUID?: string; action?: string }) => {
      if (typeof event?.callUUID !== 'string') return;
      if (event.action === 'answer') void controller.answer(event.callUUID); else controller.end(event.callUUID);
    });
  }
  registerMessengerObserver(observe);
  AppState.addEventListener('change', value => { if (value === 'active') void refreshSystemCallStatus(); else controller.remindUi(); });
  void initialize();
}
