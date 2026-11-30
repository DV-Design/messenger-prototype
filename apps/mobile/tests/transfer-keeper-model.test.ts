import { test } from 'node:test';
import assert from 'node:assert/strict';
import { keepRunning, STALL_MS, type LargeTransfer, type TransferMemory } from '../src/transfer-keeper-model';

const file = (bytes: number, extra: Partial<LargeTransfer> = {}): LargeTransfer => ({ key: 'a', name: 'video.mp4', size: 1000, bytes, incoming: false, active: true, ...extra });

test('keeps the app running only while bytes move', () => {
  const memory = new Map<string, TransferMemory>();
  // A file seen for the first time with no movement yet (waiting for the other phone) holds nothing.
  assert.equal(keepRunning([file(0)], memory, 1000), undefined);
  assert.deepEqual(keepRunning([file(250)], memory, 2000), { count: 1, first: file(250), percent: 25 });
  assert.equal(keepRunning([file(250)], memory, 2000 + STALL_MS)?.percent, undefined);
  assert.equal(keepRunning([file(500)], memory, 3000 + STALL_MS)?.percent, 50);
  // Done, or no longer sending/receiving: released.
  assert.equal(keepRunning([file(1000)], memory, 4000 + STALL_MS), undefined);
  assert.equal(keepRunning([file(600, { active: false })], memory, 5000 + STALL_MS), undefined);
});

test('sums several moving files and forgets the ones that are gone', () => {
  const memory = new Map<string, TransferMemory>();
  keepRunning([file(0), file(0, { key: 'b', size: 3000 })], memory, 0);
  const state = keepRunning([file(500), file(1500, { key: 'b', size: 3000 })], memory, 1000);
  assert.equal(state?.count, 2); assert.equal(state?.percent, 50);
  keepRunning([file(600)], memory, 2000);
  assert.deepEqual([...memory.keys()], ['a']);
});
