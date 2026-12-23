import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, Linking, NativeModules, PermissionsAndroid, Platform } from 'react-native';
import { accessNotice, missingMedia, nothingMissing, type CallMedia } from './call-access-model';
import { client } from './runtime';
import { unlockForApp } from './system-calls';

const MIC = PermissionsAndroid.PERMISSIONS.RECORD_AUDIO, CAMERA = PermissionsAndroid.PERMISSIONS.CAMERA;
const android = Platform.OS === 'android';
const none: CallMedia = { audio: false, video: false };
const native = () => NativeModules.LastCallAudio as { updateCallMedia?(id: string, video: boolean): void } | undefined;

/** Tells Android's call service what the call uses now, so it keeps working behind other apps. */
export function useCallServiceMedia(callId: string | undefined, active: boolean, microphone: boolean, camera: boolean) {
  useEffect(() => { if (android && callId && active) native()?.updateCallMedia?.(callId, camera); }, [callId, active, microphone, camera]);
}

/**
 * The call was answered without the microphone or the camera because the phone has not allowed them yet: asks
 * once by itself, then leaves a button. The call goes on meanwhile and whatever the answer is.
 */
export function useCallAccess(options: { callId?: string; callState?: string; callVideo?: boolean; microphone: boolean; camera: boolean; onError: (error: unknown) => void }) {
  const { callId, callState, callVideo, microphone, camera } = options;
  const { audio } = missingMedia({ callState, callVideo, microphone, camera });
  const { video } = missingMedia({ callState, callVideo, microphone, camera });
  const [asking, setAsking] = useState(false);
  const [refused, setRefused] = useState<CallMedia>(none);
  /** Android no longer shows its question; only the phone settings help. */
  const [blocked, setBlocked] = useState(false);
  const busy = useRef(false);
  const asked = useRef(false);
  const fail = useRef(options.onError);
  useEffect(() => { fail.current = options.onError; }, [options.onError]);

  const open = useCallback(async (allowed: CallMedia) => {
    if (allowed.audio) { if (callId) native()?.updateCallMedia?.(callId, allowed.video); await client().openCallMedia(allowed.video); }
    else if (allowed.video) await client().setCallVideo(true);
  }, [callId]);

  const request = useCallback(async () => {
    if (busy.current) return;
    busy.current = true; setAsking(true);
    try {
      if (!android) { await open({ audio, video }); return; }
      // Android puts its question behind the lock screen.
      if (!(await unlockForApp())) return;
      const wanted = [...(audio ? [MIC] : []), ...(video ? [CAMERA] : [])];
      const result = await PermissionsAndroid.requestMultiple(wanted) as Record<string, string>;
      const granted = (name: string) => result[name] === PermissionsAndroid.RESULTS.GRANTED;
      setRefused({ audio: audio && !granted(MIC), video: video && !granted(CAMERA) });
      setBlocked(wanted.some(name => result[name] === PermissionsAndroid.RESULTS.NEVER_ASK_AGAIN));
      await open({ audio: audio && granted(MIC), video: video && granted(CAMERA) });
    } catch (error) { fail.current(error); }
    finally { busy.current = false; setAsking(false); }
  }, [audio, video, open]);

  // Once, when the answered call is on the screen.
  useEffect(() => {
    if (nothingMissing({ audio, video }) || asked.current) return;
    const start = () => { if (!asked.current && AppState.currentState === 'active') { asked.current = true; void request(); } };
    // The app may still be coming to the front from the phone's call screen.
    const timer = setTimeout(start, 400);
    const subscription = AppState.addEventListener('change', start);
    return () => { clearTimeout(timer); subscription.remove(); };
  }, [audio, video, request]);

  // Allowed meanwhile in the phone settings: open it without another tap.
  useEffect(() => {
    if (!android || nothingMissing({ audio, video })) return;
    const subscription = AppState.addEventListener('change', state => {
      if (state !== 'active' || busy.current || !asked.current) return;
      busy.current = true;
      void Promise.all([audio ? PermissionsAndroid.check(MIC) : false, video ? PermissionsAndroid.check(CAMERA) : false])
        .then(([mic, cam]) => open({ audio: mic, video: cam })).catch(error => fail.current(error)).finally(() => { busy.current = false; });
    });
    return () => subscription.remove();
  }, [audio, video, open]);

  return { asking, blocked, notice: asking ? undefined : accessNotice({ audio, video }, refused), allow: () => { if (blocked) void Linking.openSettings(); else void request(); } };
}
