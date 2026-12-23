import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { accessNotice, missingMedia, nothingMissing } from '../src/call-access-model';
import { avatarColor } from '../src/avatar-color';

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const call = { callState: 'active', callVideo: true, microphone: false, camera: false };

test('only an answered call asks, for the microphone and, when the call has video, the camera', () => {
  assert.deepEqual(missingMedia(call), { audio: true, video: true });
  assert.deepEqual(missingMedia({ ...call, callVideo: false }), { audio: true, video: false });
  assert.deepEqual(missingMedia({ ...call, microphone: true, camera: true }), { audio: false, video: false });
  for (const callState of ['incoming', 'outgoing', 'idle', undefined]) assert.ok(nothingMissing(missingMedia({ ...call, callState })));
  // The camera switched off by hand (callVideo turns false) is not asked for again.
  assert.ok(nothingMissing(missingMedia({ callState: 'active', callVideo: false, microphone: true, camera: false })));
});

test('the notice names the microphone first and the camera only once it was refused', () => {
  const none = { audio: false, video: false };
  assert.equal(accessNotice({ audio: true, video: true }, none), 'microphone');
  assert.equal(accessNotice({ audio: false, video: true }, none), undefined);
  assert.equal(accessNotice({ audio: false, video: true }, { audio: false, video: true }), 'camera');
  assert.equal(accessNotice(none, { audio: true, video: true }), undefined);
});

test('native code starts the call service without the microphone instead of refusing the call', () => {
  const module = read('plugins/calls/LastCallAudioModule.java');
  assert.doesNotMatch(module, /CALL_MIC_DENIED|CALL_CAMERA_DENIED/);
  const service = read('plugins/calls/LastCallAudioService.java');
  assert.match(service, /allowed\(context, "android\.permission\.RECORD_AUDIO"\) \? ServiceInfo\.FOREGROUND_SERVICE_TYPE_MICROPHONE : 0/);
  assert.match(service, /video && allowed\(context, "android\.permission\.CAMERA"\) \? ServiceInfo\.FOREGROUND_SERVICE_TYPE_CAMERA : 0/);
});

test('the incoming call screen shows the caller like the app does and ships its icons', () => {
  assert.equal(avatarColor('ab'.repeat(32)), avatarColor('ab'.repeat(32))); assert.match(avatarColor('x'), /^#[0-9A-F]{6}$/);
  const activity = read('plugins/calls/LastCallCallActivity.java'), plugin = read('plugins/withLastCallCalls.cjs');
  assert.doesNotMatch(activity, /new Button\(/);
  for (const icon of ['lastcall_ic_call', 'lastcall_ic_call_end', 'lastcall_ic_videocam']) { assert.ok(activity.includes(`R.drawable.${icon}`)); assert.ok(plugin.includes(`'${icon}.xml'`)); assert.match(read(`plugins/calls/drawable/${icon}.xml`), /<vector/); }
});

test('picture-in-picture is armed by any camera of the call and lives outside a Modal', () => {
  const overlay = read('src/components/CallOverlay.tsx');
  assert.match(overlay, /enabled: callState === 'active' && \(remoteVideo \|\| localVideo\)/);
  assert.match(overlay, /Platform\.OS === 'android' && hosted/);
  // The window keeps drawing changes although Android paused the activity.
  assert.match(read('plugins/pip/LastCallPip.java'), /if \(active\) \{ hadPip = true; LastCallPipModule\.draw\(true\); \}/);
});
