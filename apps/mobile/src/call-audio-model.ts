import { t } from './i18n';
export type CallAudioKind = 'earpiece' | 'speaker' | 'bluetooth' | 'wired';
export interface CallAudioRoute { id: string; kind: CallAudioKind; selected: boolean }
export interface CallAudioSnapshot { callId: string; active: boolean; routes: CallAudioRoute[] }
export interface CallAudioState extends CallAudioSnapshot { pendingId?: string; error?: string }
export const audioRouteLabel: Record<CallAudioKind, string> = { earpiece: t('Earpiece'), speaker: t('Speaker'), bluetooth: 'Bluetooth', wired: t('Wired headset') };
export interface CallAudioPort {
  get(id: string): Promise<unknown>;
  select(id: string, routeId: string): Promise<unknown>;
}
export function parseCallAudio(value: unknown): CallAudioSnapshot | undefined {
  if (!value || typeof value !== 'object') return;
  const input = value as Partial<CallAudioSnapshot>;
  if (typeof input.callId !== 'string' || !/^[a-f0-9]{32}$/.test(input.callId) || typeof input.active !== 'boolean' || !Array.isArray(input.routes)) return;
  const ids = new Set<string>();
  const routes: CallAudioRoute[] = [];
  for (const route of input.routes) {
    if (!route || typeof route.id !== 'string' || !/^\d+$/.test(route.id) || !Object.hasOwn(audioRouteLabel, route.kind) || typeof route.selected !== 'boolean' || ids.has(route.id)) continue;
    ids.add(route.id); routes.push({ id: route.id, kind: route.kind, selected: route.selected });
  }
  return { callId: input.callId, active: input.active, routes: input.active ? routes : [] };
}

// Android may put the call back on the earpiece while it connects, so the speaker is asked for again, but not forever.
const AUTO_SPEAKER_TRIES = 5;

/** Call-scoped requests; acknowledgements never imply that Android actually switched the route. */
export class CallAudioController {
  state: CallAudioState = { callId: '', active: false, routes: [] };
  private generation = 0;
  private observation = 0;
  private query = 0;
  private deadline = 0;
  private selection = 0;
  private requestedId?: string;
  private routeError?: string;
  private wantSpeaker = false;
  private chosen = false;
  private automatic = false;
  private autoTries = 0;
  constructor(private port: CallAudioPort, private publish: (state: CallAudioState) => void, private now = Date.now) {}
  setCall(callId = '') {
    this.generation++; this.observation++; this.query++; this.selection++;
    this.requestedId = undefined; this.routeError = undefined;
    this.wantSpeaker = this.chosen = this.automatic = false; this.autoTries = 0;
    this.update({ callId, active: false, routes: [] });
  }
  private update(state: CallAudioState) { this.state = state; this.publish(state); }
  /** A video call is held in front of the face, not at the ear. A headset or the user's own choice always wins. */
  preferSpeaker(on: boolean) { this.wantSpeaker = on; this.applySpeaker(); }
  private applySpeaker() {
    if (!this.wantSpeaker || this.chosen || this.autoTries >= AUTO_SPEAKER_TRIES || !this.state.active || this.state.pendingId) return;
    const { routes } = this.state;
    const speaker = routes.find(route => route.kind === 'speaker');
    if (!speaker || speaker.selected || routes.some(route => route.kind === 'bluetooth' || route.kind === 'wired')) return;
    this.autoTries++;
    void this.request(speaker.id, true);
  }
  observe(value: unknown) {
    const incoming = parseCallAudio(value);
    if (!incoming || incoming.callId !== this.state.callId) return;
    this.observation++;
    let pendingId = this.state.pendingId;
    // A read failure is transient. A route failure persists until that requested
    // output really becomes selected (including success arriving after timeout).
    if (!incoming.active) { pendingId = undefined; this.requestedId = undefined; this.routeError = undefined; }
    if (this.requestedId && incoming.routes.some(route => route.id === this.requestedId && route.selected)) {
      pendingId = undefined; this.requestedId = undefined; this.routeError = undefined;
    }
    if (pendingId) {
      const pending = incoming.routes.find(route => route.id === pendingId);
      if (!pending || this.now() >= this.deadline) { pendingId = undefined; this.routeError = this.automatic ? undefined : pending ? t('Could not switch audio. Try again.') : t('Audio device disconnected.'); }
    }
    this.update({ ...incoming, pendingId, error: this.routeError });
    this.applySpeaker();
  }
  async refresh() {
    const { callId } = this.state;
    if (!callId) return;
    const generation = this.generation, observation = this.observation, selection = this.selection, query = ++this.query;
    try {
      const value = await this.port.get(callId);
      if (generation === this.generation && observation === this.observation && selection === this.selection && query === this.query) this.observe(value);
    } catch {
      if (generation === this.generation && observation === this.observation && selection === this.selection && query === this.query) {
        const timedOut = !!this.state.pendingId && this.now() >= this.deadline;
        if (timedOut && !this.automatic) this.routeError = t('Could not switch audio. Try again.');
        this.update({ ...this.state, pendingId: timedOut ? undefined : this.state.pendingId, error: this.routeError ?? t('Could not load audio devices.') });
      }
    }
  }
  async select(routeId: string) {
    if (this.state.active && this.state.routes.some(item => item.id === routeId)) this.chosen = true;
    await this.request(routeId, false);
  }
  private async request(routeId: string, automatic: boolean) {
    const route = this.state.routes.find(item => item.id === routeId);
    if (!this.state.active || !route || route.selected || this.state.pendingId) return;
    const { callId } = this.state;
    const generation = this.generation, observation = this.observation;
    const selection = ++this.selection;
    this.requestedId = routeId; this.routeError = undefined; this.automatic = automatic;
    this.deadline = this.now() + 8000;
    this.update({ ...this.state, pendingId: routeId, error: undefined });
    try {
      const value = await this.port.select(callId, routeId);
      if (generation === this.generation && selection === this.selection && observation === this.observation) this.observe(value);
    } catch {
      if (generation === this.generation && selection === this.selection && this.requestedId === routeId) {
        this.routeError = automatic ? undefined : t('Could not switch audio. Try again.');
        this.update({ ...this.state, pendingId: undefined, error: this.routeError });
      }
    }
  }
}
