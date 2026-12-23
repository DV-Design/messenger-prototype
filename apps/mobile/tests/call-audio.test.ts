import assert from 'node:assert/strict';
import test from 'node:test';
import { CallAudioController, parseCallAudio, type CallAudioSnapshot } from '../src/call-audio-model';
const a = 'a'.repeat(32), b = 'b'.repeat(32);
const snapshot = (callId = a, selected = '1'): CallAudioSnapshot => ({ callId, active: true, routes: [
  { id: '1', kind: 'earpiece', selected: selected === '1' },
  { id: '2', kind: 'speaker', selected: selected === '2' },
  { id: '3', kind: 'bluetooth', selected: selected === '3' },
] });
function deferred<T>() { let resolve!: (value: T) => void; let reject!: (error: Error) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }

test('route request acceptance does not claim actual selection; actual Android event completes it', async () => {
  let selections = 0;
  const controller = new CallAudioController({ get: async () => snapshot(), select: async () => { selections++; return snapshot(); } }, () => {});
  controller.setCall(a); await controller.refresh(); await controller.select('3');
  assert.equal(controller.state.pendingId, '3');
  assert.equal(controller.state.routes.find(route => route.selected)?.id, '1');
  await controller.select('2'); assert.equal(selections, 1);
  controller.observe(snapshot(a, '3'));
  assert.equal(controller.state.pendingId, undefined);
  assert.equal(controller.state.routes.find(route => route.selected)?.kind, 'bluetooth');
});

test('old call results and device events cannot change the next call', async () => {
  const request = deferred<unknown>();
  const controller = new CallAudioController({ get: async () => snapshot(), select: () => request.promise }, () => {});
  controller.setCall(a); controller.observe(snapshot());
  const pending = controller.select('2');
  controller.setCall(b); controller.observe(snapshot(b));
  request.resolve(snapshot(a, '2')); await pending;
  controller.observe(snapshot(a, '3'));
  assert.equal(controller.state.callId, b);
  assert.equal(controller.state.routes.find(route => route.selected)?.id, '1');
  controller.setCall(); controller.observe(snapshot(b));
  assert.deepEqual(controller.state, { callId: '', active: false, routes: [] });
});

test('a newer native observation wins over an older query and selection response', async () => {
  const query = deferred<unknown>(), selection = deferred<unknown>();
  const controller = new CallAudioController({ get: () => query.promise, select: () => selection.promise }, () => {});
  controller.setCall(a); controller.observe(snapshot());
  const refreshing = controller.refresh(), selecting = controller.select('3');
  controller.observe(snapshot(a, '3'));
  query.resolve(snapshot()); selection.resolve(snapshot()); await Promise.all([refreshing, selecting]);
  assert.equal(controller.state.routes.find(route => route.selected)?.id, '3');
});

test('unplugged pending headset clears request; speaker/earpiece fallback follows actual state', async () => {
  const controller = new CallAudioController({ get: async () => snapshot(), select: async () => snapshot() }, () => {});
  controller.setCall(a); controller.observe(snapshot()); await controller.select('3');
  const unplugged = snapshot(a, '2'); unplugged.routes.pop(); controller.observe(unplugged);
  assert.equal(controller.state.pendingId, undefined); assert.match(controller.state.error!, /disconnected/i);
  assert.equal(controller.state.routes.find(route => route.selected)?.kind, 'speaker');
  controller.observe({ ...snapshot(), active: false });
  assert.deepEqual(controller.state.routes, []); assert.equal(controller.state.error, undefined);
});

test('rejected or timed-out selection unlocks retry without altering the actual selected output', async () => {
  let now = 0, reject = true;
  const controller = new CallAudioController({ get: async () => snapshot(), select: async () => { if (reject) throw new Error('device unavailable'); return snapshot(); } }, () => {}, () => now);
  controller.setCall(a); await controller.refresh(); await controller.select('2');
  assert.equal(controller.state.pendingId, undefined); assert.ok(controller.state.error);
  reject = false; await controller.select('2'); now = 8001; await controller.refresh();
  assert.equal(controller.state.pendingId, undefined); assert.ok(controller.state.error);
  assert.equal(controller.state.routes.find(route => route.selected)?.id, '1');
});

test('no fake earpiece/Bluetooth devices; malformed or duplicate native inputs are rejected', () => {
  assert.equal(parseCallAudio({ ...snapshot(), callId: 'invalid' }), undefined);
  const value = parseCallAudio({ ...snapshot(), routes: [{ id: '2', kind: 'speaker', selected: true }, { id: '2', kind: 'speaker', selected: true }, { id: '5', kind: 'toString', selected: true }, { id: '-1', kind: 'earpiece', selected: false }] });
  assert.deepEqual(value?.routes, [{ id: '2', kind: 'speaker', selected: true }]);
});

test('observation failures still release a timed-out request; stale rejection cannot affect a new call', async () => {
  let now = 0;
  const selection = deferred<unknown>();
  const controller = new CallAudioController({ get: async () => { throw new Error('native unavailable'); }, select: () => selection.promise }, () => {}, () => now);
  controller.setCall(a); controller.observe(snapshot()); const selecting = controller.select('2');
  now = 8001; await controller.refresh(); assert.equal(controller.state.pendingId, undefined);
  controller.setCall(b); controller.observe(snapshot(b)); selection.reject(new Error('old call ended')); await selecting;
  assert.equal(controller.state.error, undefined); assert.equal(controller.state.callId, b);
});

test('late observed success clears a timeout error, while an unrelated fallback does not', async () => {
  let now = 0;
  const controller = new CallAudioController({ get: async () => snapshot(), select: async () => snapshot() }, () => {}, () => now);
  controller.setCall(a); controller.observe(snapshot()); await controller.select('3');
  now = 8001; controller.observe(snapshot());
  assert.equal(controller.state.pendingId, undefined); assert.ok(controller.state.error);
  controller.observe(snapshot(a, '2')); assert.ok(controller.state.error);
  controller.observe(snapshot(a, '3'));
  assert.equal(controller.state.error, undefined);
  assert.equal(controller.state.routes.find(route => route.selected)?.id, '3');
});

test('a healthy observation clears a transient query error without hiding a failed route request', async () => {
  const controller = new CallAudioController({ get: async () => { throw new Error('busy'); }, select: async () => { throw new Error('declined'); } }, () => {});
  controller.setCall(a); controller.observe(snapshot()); await controller.refresh();
  assert.ok(controller.state.error);
  controller.observe(snapshot()); assert.equal(controller.state.error, undefined);
  await controller.select('2'); assert.ok(controller.state.error);
  await controller.refresh(); controller.observe(snapshot()); assert.ok(controller.state.error);
  controller.observe(snapshot(a, '2')); assert.equal(controller.state.error, undefined);
});

test('a stale same-call rejection cannot fail a retry of the same output', async () => {
  let now = 0, count = 0;
  const old = deferred<unknown>(), retry = deferred<unknown>();
  const controller = new CallAudioController({ get: async () => snapshot(), select: () => ++count === 1 ? old.promise : retry.promise }, () => {}, () => now);
  controller.setCall(a); controller.observe(snapshot()); const first = controller.select('2');
  now = 8001; controller.observe(snapshot());
  const second = controller.select('2');
  old.reject(new Error('old request failed')); await first;
  assert.equal(controller.state.pendingId, '2'); assert.equal(controller.state.error, undefined);
  retry.resolve(snapshot(a, '2')); await second;
  assert.equal(controller.state.pendingId, undefined); assert.equal(controller.state.error, undefined);
});

test('another device of the same kind is not confirmation of a disconnected requested device', async () => {
  const controller = new CallAudioController({ get: async () => snapshot(), select: async () => snapshot() }, () => {});
  controller.setCall(a); controller.observe(snapshot()); await controller.select('3');
  const replacement = snapshot(); replacement.routes[2] = { id: '4', kind: 'bluetooth', selected: true }; replacement.routes[0]!.selected = false;
  controller.observe(replacement);
  assert.equal(controller.state.pendingId, undefined); assert.match(controller.state.error!, /disconnected/i);
  controller.observe(replacement); assert.ok(controller.state.error);
});

test('a query started before a new selection cannot overwrite its error or pending state', async () => {
  const query = deferred<unknown>(), selection = deferred<unknown>();
  const controller = new CallAudioController({ get: () => query.promise, select: () => selection.promise }, () => {});
  controller.setCall(a); controller.observe(snapshot());
  const refreshing = controller.refresh(), selecting = controller.select('2');
  query.reject(new Error('stale read failed')); await refreshing;
  assert.equal(controller.state.error, undefined); assert.equal(controller.state.pendingId, '2');
  selection.resolve(snapshot(a, '2')); await selecting;
  assert.equal(controller.state.error, undefined); assert.equal(controller.state.pendingId, undefined);
});

test('timeout during a read failure remains visible until the requested route is observed', async () => {
  let now = 0;
  const controller = new CallAudioController({ get: async () => { throw new Error('busy'); }, select: async () => snapshot() }, () => {}, () => now);
  controller.setCall(a); controller.observe(snapshot()); await controller.select('3');
  now = 8001; await controller.refresh();
  assert.equal(controller.state.pendingId, undefined); assert.ok(controller.state.error);
  controller.observe(snapshot()); assert.ok(controller.state.error);
  controller.observe(snapshot(a, '3')); assert.equal(controller.state.error, undefined);
});

function speakerCase(routes = snapshot().routes.slice(0, 2)) {
  const asked: string[] = [];
  let now = 0;
  const current = { ...snapshot(), routes };
  const controller = new CallAudioController({ get: async () => current, select: async (_id, routeId) => { asked.push(routeId); return current; } }, () => {}, () => now);
  controller.setCall(a);
  return { asked, controller, current, later: (ms: number) => { now += ms; } };
}

test('a video call goes to the speaker by itself, once the call audio is ready', () => {
  const { asked, controller, current } = speakerCase();
  controller.preferSpeaker(true); assert.deepEqual(asked, []);
  controller.observe(current); assert.deepEqual(asked, ['2']);
  controller.observe({ ...current, routes: snapshot(a, '2').routes.slice(0, 2) });
  assert.equal(controller.state.routes.find(route => route.selected)?.kind, 'speaker');
  // Android moved it back to the earpiece while connecting.
  controller.observe(current); assert.deepEqual(asked, ['2', '2']);
});

test('an audio call stays on the earpiece until a camera is turned on', () => {
  const { asked, controller, current } = speakerCase();
  controller.preferSpeaker(false); controller.observe(current); assert.deepEqual(asked, []);
  controller.preferSpeaker(true); assert.deepEqual(asked, ['2']);
});

test("a headset and the user's own choice win over the automatic speaker", async () => {
  const headset = speakerCase(snapshot().routes);
  headset.controller.preferSpeaker(true); headset.controller.observe(headset.current); assert.deepEqual(headset.asked, []);
  const { asked, controller, current } = speakerCase();
  controller.preferSpeaker(true); controller.observe({ ...current, routes: snapshot(a, '2').routes.slice(0, 2) });
  await controller.select('1'); controller.observe(current); controller.observe(current);
  assert.deepEqual(asked, ['1']); assert.equal(controller.state.routes.find(route => route.selected)?.kind, 'earpiece');
});

test('a phone that refuses the speaker is asked a few times and shows no error', () => {
  const { asked, controller, current, later } = speakerCase();
  controller.preferSpeaker(true);
  for (let i = 0; i < 20; i++) { controller.observe(current); later(9000); }
  assert.equal(asked.length, 5); assert.equal(controller.state.error, undefined);
});
