import { useCallback, useEffect, useMemo, useRef } from 'react';
import { NativeModules, Platform } from 'react-native';
import { keepRunning, type LargeTransfer, type TransferMemory } from '../transfer-keeper-model';
import { useMessenger } from '../runtime';
import { t } from '../i18n';

interface TransferNative { start(title: string, text: string, channel: string): Promise<boolean>; update(text: string): void; stop(): void }
const native = () => Platform.OS === 'android' ? (NativeModules as Record<string, unknown>).LastCallTransfer as TransferNative | undefined : undefined;

/**
 * Keeps a large file moving when the app leaves the screen (msg-2we): while its bytes move, Android
 * keeps the process running and shows the progress; when they stop, the phone may sleep again and
 * the transfer resumes from its saved place later.
 */
export function TransferKeeperBridge() {
  const { snapshot, identity } = useMessenger();
  const memory = useRef(new Map<string, TransferMemory>());
  const kept = useRef(false);
  const lastText = useRef('');
  const latest = useRef<LargeTransfer[]>([]);
  const own = identity?.userId;
  const transfers = useMemo(() => snapshot.conversations.flatMap(c => c.files.filter(f => f.large).map(f => ({
    key: `${c.id}:${f.senderId}:${f.id}`, name: f.name, size: f.size, bytes: f.receivedBytes, incoming: f.senderId !== own,
    active: f.status === 'sending' || f.status === 'receiving',
  }))), [snapshot.conversations, own]);
  const apply = useCallback(() => {
    const module = native(); if (!module) return;
    const state = keepRunning(latest.current, memory.current, Date.now());
    if (!state) { if (kept.current) { kept.current = false; lastText.current = ''; module.stop(); } return; }
    const text = state.count > 1 ? t('{count} files: {percent}%', { count: state.count, percent: state.percent })
      : t(state.first.incoming ? 'Receiving {name}: {percent}%' : 'Sending {name}: {percent}%', { name: state.first.name, percent: state.percent });
    if (!kept.current) {
      kept.current = true; lastText.current = text;
      void module.start('LastCall', text, t('Files')).then(ok => { if (!ok) kept.current = false; }).catch(() => { kept.current = false; });
    } else if (text !== lastText.current) { lastText.current = text; module.update(text); }
  }, []);
  useEffect(() => { latest.current = transfers; apply(); }, [transfers, apply]);
  useEffect(() => {
    // Notices a stall even when nothing changes in the snapshot.
    const timer = setInterval(apply, 3000);
    return () => { clearInterval(timer); if (kept.current) native()?.stop(); };
  }, [apply]);
  return null;
}
