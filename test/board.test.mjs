import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { SELECTORS, decodeTask } from '../lib/abi.js';
import { loadBoard, resolvePostedAmount } from '../lib/board.js';

const fixtures = JSON.parse(readFileSync(new URL('./fixtures.json', import.meta.url), 'utf8'));

const META = {
  [SELECTORS.VERSION]: fixtures.meta.VERSION,
  [SELECTORS.nextTaskId]: fixtures.meta.nextTaskId,
  [SELECTORS.feeBps]: fixtures.meta.feeBps,
  [SELECTORS.reviewWindow]: fixtures.meta.reviewWindow,
  [SELECTORS.totalEscrowed]: fixtures.meta.totalEscrowed,
  [SELECTORS.maxTaskAmount]: fixtures.meta.maxTaskAmount,
  [SELECTORS.newTasksPaused]: fixtures.meta.newTasksPaused,
};

/** Minimal stand-in for RpcPool built from the captured fixture. */
function fixtureRpc() {
  const batchCalls = [];
  const rpc = {
    endpoints: ['https://fixture.example'],
    endpoint: 'https://fixture.example',
    notes: ['fixture'],
    requests: [],
    async request(method, params) {
      rpc.requests.push({ method, params });
      if (method === 'eth_blockNumber') return '0x' + fixtures.blockTag.toString(16);
      if (method === 'eth_getBlockByNumber') {
        return { hash: fixtures.blockHash, timestamp: '0x' + fixtures.blockTimestamp.toString(16), number: '0x1' };
      }
      throw new Error('unexpected request ' + method);
    },
    async batch(calls) {
      batchCalls.push(calls);
      return calls.map((call) => {
        const data = call.params[0].data;
        if (META[data]) return META[data];
        if (data.startsWith(SELECTORS.getTask)) {
          const id = Number(BigInt('0x' + data.slice(10)));
          return fixtures.tasks[id].raw;
        }
        throw new Error('unexpected call ' + data);
      });
    },
  };
  rpc.batchCalls = batchCalls;
  return rpc;
}

test('loadBoard reads metadata and every task at one pinned block', async () => {
  const rpc = fixtureRpc();
  const board = await loadBoard(rpc, { contract: '0x6a156bb17046cb941b79ac7691b242163f98a472' });

  assert.equal(board.blockNumber, fixtures.blockTag);
  assert.equal(board.blockHash, fixtures.blockHash);
  assert.equal(board.meta.version, 'SICEscrow-0.3.0');
  assert.equal(board.meta.nextTaskId, 5);
  assert.equal(board.meta.feeBps, 50);
  assert.equal(board.meta.totalEscrowed, 0n);
  assert.equal(board.meta.paused, false);
  assert.equal(board.tasks.length, 4);
  assert.deepEqual(board.tasks.map((task) => task.id), [1, 2, 3, 4]);
  assert.ok(board.tasks.every((task) => task.status === 'Accepted'));

  // two HTTP round trips for the whole board: metadata, then all tasks
  assert.equal(rpc.batchCalls.length, 2);
  assert.equal(rpc.batchCalls[1].length, 4);

  // every read is pinned to the same block tag
  const blockTag = '0x' + fixtures.blockTag.toString(16);
  for (const call of rpc.batchCalls.flat()) {
    assert.equal(call.params[1], blockTag);
  }
  for (const request of rpc.requests) {
    if (request.method === 'eth_getBlockByNumber') assert.equal(request.params[0], blockTag);
  }
});

test('loadBoard reports a contract with no tasks', async () => {
  const rpc = fixtureRpc();
  const emptyMeta = {
    ...META,
    [SELECTORS.nextTaskId]: '0x' + (1n).toString(16).padStart(64, '0'),
  };
  rpc.batch = async (calls) =>
    calls.map((call) => {
      const data = call.params[0].data;
      if (emptyMeta[data]) return emptyMeta[data];
      throw new Error('no tasks expected');
    });
  const board = await loadBoard(rpc);
  assert.equal(board.tasks.length, 0);
});

test('loadBoard refuses an implausible nextTaskId instead of looping', async () => {
  const rpc = fixtureRpc();
  rpc.batch = async (calls) =>
    calls.map((call) => {
      const data = call.params[0].data;
      if (data === SELECTORS.nextTaskId) return '0x' + (0n).toString(16).padStart(64, '0');
      return META[data];
    });
  await assert.rejects(() => loadBoard(rpc), /unexpected nextTaskId 0/);
});

/** Fake RPC where block n has timestamp n*2, plus one TaskPosted log at block 500. */
function logRpc({ throwOnLogs = false } = {}) {
  const task = { id: 2, postedAt: 1000, specHash: '0x' + '11'.repeat(32) };
  const log = {
    topics: [
      '0x07de8ee6900cae3cc430b65d983b76e725019e9352ace666ad09cfbafe5c0c96',
      '0x' + BigInt(task.id).toString(16).padStart(64, '0'),
      '0x' + '22'.repeat(32),
    ],
    data:
      '0x' +
      BigInt(5_000_000).toString(16).padStart(64, '0') +
      BigInt(1797694408).toString(16).padStart(64, '0') +
      task.specHash.slice(2) +
      BigInt(50).toString(16).padStart(64, '0'),
    transactionHash: '0x' + 'ab'.repeat(32),
    blockNumber: '0x1f4',
  };
  const rpc = {
    endpoints: ['https://fixture.example'],
    endpoint: 'https://fixture.example',
    notes: [],
    blockReads: 0,
    logQueries: 0,
    async request(method, params) {
      if (method === 'eth_getBlockByNumber') {
        rpc.blockReads++;
        const n = Number(BigInt(params[0]));
        return { number: params[0], timestamp: '0x' + (n * 2).toString(16) };
      }
      if (method === 'eth_getLogs') {
        rpc.logQueries++;
        if (throwOnLogs) throw new Error('eth_getLogs is limited to 50 blocks');
        const from = Number(BigInt(params[0].fromBlock));
        const to = Number(BigInt(params[0].toBlock));
        return from <= 500 && to >= 500 ? [log] : [];
      }
      throw new Error('unexpected request ' + method);
    },
  };
  return { rpc, task, log };
}

test('resolvePostedAmount finds the funding event and caches it', async () => {
  const { rpc, task } = logRpc();
  const cache = {
    map: new Map(),
    get(key) { return this.map.get(key) || null; },
    set(key, value) { this.map.set(key, value); },
  };

  const first = await resolvePostedAmount(rpc, { contract: '0xabc', task, head: 1000, cache });
  assert.ok(first);
  assert.equal(first.amount, 5_000_000n);
  assert.equal(first.blockNumber, 500);
  assert.equal(first.feeBpsSnapshot, 50);
  assert.match(first.txHash, /^0xab/);

  // binary search stays logarithmic: at most ~12 reads for a 0..1000 range
  assert.ok(rpc.blockReads <= 14, `too many block reads: ${rpc.blockReads}`);

  const readsBefore = rpc.blockReads;
  const second = await resolvePostedAmount(rpc, { contract: '0xabc', task, head: 1000, cache });
  assert.equal(second.amount, 5_000_000n);
  assert.equal(rpc.blockReads, readsBefore, 'cached award must not trigger another search');
});

test('resolvePostedAmount returns null when logs are unavailable', async () => {
  const { rpc, task } = logRpc({ throwOnLogs: true });
  assert.equal(await resolvePostedAmount(rpc, { contract: '0xabc', task, head: 1000 }), null);
});

test('resolvePostedAmount returns null for a missing funding event', async () => {
  const { rpc } = logRpc();
  const other = { id: 9, postedAt: 1000, specHash: '0x' + '33'.repeat(32) };
  rpc.request = async (method, params) => {
    if (method === 'eth_getBlockByNumber') return { timestamp: '0x' + (Number(BigInt(params[0])) * 2).toString(16) };
    if (method === 'eth_getLogs') return [];
    throw new Error(method);
  };
  assert.equal(await resolvePostedAmount(rpc, { contract: '0xabc', task: other, head: 5000 }), null);
});

test('fixture award amounts match what the logs proved on mainnet', () => {
  const expected = { 1: 1_000_000n, 2: 5_000_000n, 3: 5_000_000n, 4: 5_000_000n };
  for (const [id, amount] of Object.entries(fixtures.posted)) {
    assert.equal(BigInt(amount.amount), expected[id], `task ${id} award`);
  }
  for (const entry of Object.values(fixtures.tasks)) {
    assert.equal(decodeTask(entry.raw).amount, 0n);
  }
});
