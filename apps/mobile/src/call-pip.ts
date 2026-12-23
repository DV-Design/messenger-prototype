import { t } from './i18n';
import { useEffect, useRef, useState } from 'react';
import { NativeEventEmitter, NativeModules, Platform } from 'react-native';
import { CallPipObserver, emptyCallPip, type CallPipSnapshot } from './call-pip-model';

export const CALL_PIP_CHANGED = 'LastCallPipChanged';

interface LastCallPipNative {
  configure(callId: string, enabled: boolean, width: number, height: number): Promise<unknown>;
  clear(callId: string): void;
  getState(): Promise<unknown>;
}

/** Android-only by design: the iOS target has no PiP bridge and must not pretend it does. */
export function nativeCallPip(): LastCallPipNative | undefined {
  if (Platform.OS !== 'android') return undefined;
  return (NativeModules as Record<string, unknown>).LastCallPip as LastCallPipNative | undefined;
}

export interface CallPipHook {
  snapshot: CallPipSnapshot;
  error: string;
  clear(): void;
}

/**
 * Keeps one native PiP owner for the current call. Event subscription is installed
 * before configure so an auto-enter/close transition can never be missed.
 */
export function useCallPip(options: {
  callId?: string;
  enabled: boolean;
  width: number;
  height: number;
  onClose: () => void;
}): CallPipHook {
  const { callId, enabled, width, height, onClose } = options;
  const [snapshot, setSnapshot] = useState<CallPipSnapshot>(emptyCallPip);
  // A failure stays visible until the next native snapshot: once PiP state
  // moves on, the problem is stale and must not resurface when PiP is closed.
  const [failure, setFailure] = useState<{ text: string; seen: CallPipSnapshot }>();
  const error = failure && failure.seen === snapshot ? failure.text : '';
  const observer = useRef<CallPipObserver | undefined>(undefined);
  const close = useRef(onClose);
  useEffect(() => { close.current = onClose; }, [onClose]);

  useEffect(() => {
    if (!callId) return;
    const native = nativeCallPip();
    const current = new CallPipObserver(
      setSnapshot,
      () => { close.current(); },
    );
    observer.current = current;
    const subscription = native
      ? new NativeEventEmitter(native as never).addListener(CALL_PIP_CHANGED, (value: unknown) => current.observe(value))
      : undefined;
    current.setCall(callId);
    if (native) {
      void current.request(() => native.getState()).catch(() => {
        setFailure({ text: t('Picture-in-picture state is unavailable'), seen: current.state });
      });
    }
    return () => {
      subscription?.remove();
      if (observer.current === current) observer.current = undefined;
      // Native ignores a mismatched owner, so this can never clear a newer call.
      native?.clear(callId);
    };
  }, [callId]);

  const open = snapshot.active || snapshot.transitioning;
  useEffect(() => {
    const native = nativeCallPip();
    const current = observer.current;
    if (!native || !callId || !current) return;
    if (!enabled) {
      // Clearing the owner closes an open window with the app in it; the call would lose its only view. The
      // window stays (with the caller's circle) and is released once the app is full screen again.
      if (!open) native.clear(callId);
      return;
    }
    void current.request(() => native.configure(callId, true, width, height)).catch(() => {
      setFailure({ text: t('Picture-in-picture is unavailable: check permission in settings'), seen: current.state });
    });
  }, [callId, enabled, open, width, height]);

  function clear() {
    nativeCallPip()?.clear(callId ?? '');
  }

  return { snapshot: callId ? snapshot : emptyCallPip, error, clear };
}
