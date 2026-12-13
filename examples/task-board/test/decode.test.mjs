import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  STATUS_NAMES,
  decodeBytes32,
  decodeString,
  decodeTask,
  decodeTaskPosted,
  decodeUint,
  feeOf,
  formatRelative,
  formatUsdc,
  formatUtc,
  reviewProgress,
  shortAddress,
  shortHash,
  workerNet,
} from '../lib/abi.js';

// Captured from Base mainnet through two providers at the block in the fixture.
const fixtures = JSON.parse(readFileSync(new URL('./fixtures.json', import.meta.url), 'utf8'));

test('fixtures are pinned to one Base block with a known hash', () => {
  assert.equal(fixtures.blockTag > 0, true);
  assert.match(fixtures.blockHash, /^0x[0-9a-f]{64}$/);
  assert.equal(fixtures.tasks['1'].raw.slice(0, 2), '0x');
});

test('metadata decodes from raw eth_call results', () => {
  assert.equal(decodeString(fixtures.meta.VERSION), 'SICEscrow-0.3.0');
  assert.equal(decodeUint(fixtures.meta.nextTaskId), 5n);
  assert.equal(decodeUint(fixtures.meta.feeBps), 50n);
  assert.equal(decodeUint(fixtures.meta.reviewWindow), 259200n);
  assert.equal(decodeUint(fixtures.meta.totalEscrowed), 0n);
  assert.equal(decodeUint(fixtures.meta.newTasksPaused), 0n);
});

test('every captured task decodes field by field', () => {
  const expected = {
    1: { status: 'Accepted', amount: 0n, feeBpsSnapshot: 50, deadline: 1796374112 },
    2: { status: 'Accepted', amount: 0n, feeBpsSnapshot: 50, deadline: 1797694408 },
    3: { status: 'Accepted', amount: 0n, feeBpsSnapshot: 50, deadline: 1797694408 },
    4: { status: 'Accepted', amount: 0n, feeBpsSnapshot: 50, deadline: 1797694408 },
  };
  for (const [id, want] of Object.entries(expected)) {
    const task = decodeTask(fixtures.tasks[id].raw);
    assert.equal(task.statusIndex, STATUS_NAMES.indexOf('Accepted'), `task ${id} status index`);
    assert.equal(task.status, want.status);
    assert.equal(task.amount, want.amount);
    assert.equal(task.feeBpsSnapshot, want.feeBpsSnapshot);
    assert.equal(task.deadline, want.deadline);
    assert.match(task.poster, /^0x[0-9a-f]{40}$/);
    assert.match(task.specHash, /^0x[0-9a-f]{64}$/);
    // no two captured tasks share a spec hash
    assert.equal(task.specHash.length, 66);
  }
  const hashes = new Set(Object.values(fixtures.tasks).map((entry) => decodeTask(entry.raw).specHash));
  assert.equal(hashes.size, Object.keys(fixtures.tasks).length);
});

test('getTask decoding rejects a struct that changed shape', () => {
  const tenWords = fixtures.tasks['1'].raw.slice(0, -64);
  assert.throws(() => decodeTask(tenWords), /expected 11/);
  assert.throws(() => decodeTask('0x'), /expected 11/);
});

test('unknown status index is loud, not silently labelled', () => {
  const raw = fixtures.tasks['1'].raw;
  const words = raw.slice(2).match(/.{64}/g);
  words[7] = (99).toString(16).padStart(64, '0');
  assert.throws(() => decodeTask('0x' + words.join('')), /unknown task status 99/);
});

test('TaskPosted log decodes to the original award', () => {
  const decoder = (task) => {
    const data =
      '0x' +
      BigInt(task.amount).toString(16).padStart(64, '0') +
      BigInt(task.deadline).toString(16).padStart(64, '0') +
      task.specHash.slice(2) +
      BigInt(task.feeBpsSnapshot).toString(16).padStart(64, '0');
    return {
      topics: [
        '0x07de8ee6900cae3cc430b65d983b76e725019e9352ace666ad09cfbafe5c0c96',
        '0x' + BigInt(task.id).toString(16).padStart(64, '0'),
        '0x' + task.poster.slice(2).padStart(64, '0'),
      ],
      data,
      transactionHash: '0x' + 'ab'.repeat(32),
      blockNumber: '0x10',
    };
  };
  const task = { id: 2, amount: 5_000_000n, deadline: 1797694408, feeBpsSnapshot: 50, specHash: '0x' + '11'.repeat(32), poster: '0x' + '22'.repeat(20) };
  const decoded = decodeTaskPosted(decoder(task));
  assert.equal(decoded.taskId, 2);
  assert.equal(decoded.amount, 5_000_000n);
  assert.equal(decoded.feeBpsSnapshot, 50);
  assert.equal(decoded.poster, task.poster);
  assert.equal(decoded.blockNumber, 16);
});

test('USDC formatting is exact, grouped and never float-rounded', () => {
  assert.equal(formatUsdc(0n), '0.00');
  assert.equal(formatUsdc(1n), '0.000001');
  assert.equal(formatUsdc(10_000n), '0.01');
  assert.equal(formatUsdc(1_000_000n), '1.00');
  assert.equal(formatUsdc(14_925_000n), '14.925');
  assert.equal(formatUsdc(100_000_000n), '100.00');
  assert.equal(formatUsdc(1_234_567_890_123n), '1,234,567.890123');
  assert.equal(formatUsdc(999_999_999_999n), '999,999.999999');
});

test('fee math matches the contract: floor, worker keeps the remainder', () => {
  assert.equal(feeOf(15_000_000n, 50), 75_000n);
  assert.equal(workerNet(15_000_000n, 50), 14_925_000n);
  assert.equal(feeOf(1n, 50), 0n, 'sub-unit amounts pay no fee');
  assert.equal(workerNet(1n, 50), 1n);
  assert.equal(feeOf(100_000_000n, 99), 990_000n);
});

test('UTC and relative times handle both directions', () => {
  assert.equal(formatUtc(1_797_694_408), '2026-12-19 15:33 UTC');
  const now = 1_797_000_000;
  assert.equal(formatRelative(now, now), 'in a few seconds');
  assert.equal(formatRelative(now - 1, now), 'a few seconds ago');
  assert.equal(formatRelative(now + 90, now), 'in 1 minute');
  assert.equal(formatRelative(now + 7_200, now), 'in 2 hours');
  assert.equal(formatRelative(now - 172_800, now), '2 days ago');
  assert.equal(formatRelative(now + 31_536_000 * 2, now), 'in 2 years');
});

test('review window only applies to submitted tasks', () => {
  const submitted = { status: 'Submitted', submittedAt: 1_000 };
  const open = { status: 'Open', submittedAt: 0 };
  assert.equal(reviewProgress(open, 100), null);
  assert.deepEqual(reviewProgress(submitted, 100, 1_050), { end: 1_100, remaining: 50, elapsed: true });
  assert.equal(reviewProgress(submitted, 100, 900).remaining, 200);
});

test('address and hash shortening keep both ends', () => {
  assert.equal(shortAddress('0x6a156bb17046cb941b79ac7691b242163f98a472'), '0x6a15…a472');
  assert.equal(shortHash('0x' + 'ab'.repeat(32)), '0xabababab…ababab');
});

test('bytes32 and uint helpers reject malformed payloads', () => {
  assert.throws(() => decodeUint('0x' + '00'.repeat(96)), /expected 1 word/);
  assert.throws(() => decodeBytes32('0x00'), /word aligned/);
  assert.throws(() => decodeString('0x' + (32).toString(16).padStart(64, '0')), /out of range/);
});
