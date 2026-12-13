// Board assembly: one pinned block, batched reads, optional log enrichment.
import {
  SELECTORS,
  TASK_POSTED_TOPIC,
  decodeString,
  decodeTask,
  decodeTaskPosted,
  decodeUint,
} from './abi.js';

export const DEFAULT_CONTRACT = '0x6a156bb17046cb941b79ac7691b242163f98a472';
export const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
export const DEFAULT_ENDPOINTS = [
  'https://mainnet.base.org',
  'https://base-rpc.publicnode.com',
  'https://base.gateway.tenderly.co',
];

export const EXPLORER = 'https://basescan.org';

const hex = (n) => '0x' + n.toString(16);
const uintWord = (n) => BigInt(n).toString(16).padStart(64, '0');

function chunks(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/**
 * Read the whole board at a single pinned block.
 * Metadata and tasks are read as JSON-RPC batches so a page load costs a handful
 * of HTTP requests instead of one per field.
 */
export async function loadBoard(rpc, { contract = DEFAULT_CONTRACT, onProgress = () => {} } = {}) {
  const headHex = await rpc.request('eth_blockNumber', []);
  const blockNumber = Number(BigInt(headHex));
  const blockTag = hex(blockNumber);
  const block = await rpc.request('eth_getBlockByNumber', [blockTag, false]);
  const blockTimestamp = Number(BigInt(block.timestamp));

  const metaNames = ['VERSION', 'nextTaskId', 'feeBps', 'reviewWindow', 'totalEscrowed', 'maxTaskAmount', 'newTasksPaused'];
  const metaResults = await rpc.batch(
    metaNames.map((name) => ({ method: 'eth_call', params: [{ to: contract, data: SELECTORS[name] }, blockTag] })),
  );
  const raw = Object.fromEntries(metaNames.map((name, i) => [name, metaResults[i]]));

  const meta = {
    version: decodeString(raw.VERSION),
    nextTaskId: Number(decodeUint(raw.nextTaskId)),
    feeBps: Number(decodeUint(raw.feeBps)),
    reviewWindow: Number(decodeUint(raw.reviewWindow)),
    totalEscrowed: decodeUint(raw.totalEscrowed),
    maxTaskAmount: decodeUint(raw.maxTaskAmount),
    paused: decodeUint(raw.newTasksPaused) === 1n,
  };
  if (!Number.isSafeInteger(meta.nextTaskId) || meta.nextTaskId < 1) {
    throw new Error(`unexpected nextTaskId ${meta.nextTaskId}`);
  }

  const ids = [];
  for (let id = 1; id < meta.nextTaskId; id++) ids.push(id);
  onProgress(`Reading ${ids.length} task${ids.length === 1 ? '' : 's'} at block ${blockNumber.toLocaleString('en-US')}`);

  const tasks = [];
  for (const group of chunks(ids, 25)) {
    const results = await rpc.batch(
      group.map((id) => ({
        method: 'eth_call',
        params: [{ to: contract, data: SELECTORS.getTask + uintWord(id) }, blockTag],
      })),
    );
    results.forEach((result, i) => {
      const task = decodeTask(result);
      tasks.push({ id: group[i], ...task });
    });
  }

  return {
    contract,
    blockNumber,
    blockHash: block.hash,
    blockTimestamp,
    meta,
    tasks,
    endpoints: rpc.endpoints.slice(),
    activeEndpoint: rpc.endpoint,
    notes: [...rpc.notes],
    loadedAt: Date.now(),
  };
}

/**
 * Find the last block whose timestamp is <= targetSeconds. Base produces several
 * blocks per second, so TaskPosted is a few blocks away from the returned height.
 *
 * Strategy: bracket the target by probing backwards from the head with doubling
 * steps (a few reads for a task posted days ago, ~eight for a very old one), then
 * interpolation-search inside the bracket. Interpolation re-anchors on every
 * probe, so a changed block rate costs a read or two instead of a full bisection.
 */
async function blockAtTimestamp(rpc, targetSeconds, head, timestamps, range = null) {
  const ts = async (n) => {
    if (timestamps.has(n)) return timestamps.get(n);
    const block = await rpc.request('eth_getBlockByNumber', [hex(n), false]);
    const value = Number(BigInt(block.timestamp));
    timestamps.set(n, value);
    return value;
  };

  let lo = Math.max(0, Math.min(range?.lo ?? 0, head));
  let hi = Math.min(head, range?.hi ?? head);
  let tsHi = await ts(hi);
  if (tsHi < targetSeconds) throw new Error('timestamp is newer than the pinned block');
  let tsLo = await ts(lo);
  if (tsLo > targetSeconds) {
    lo = 0;
    tsLo = await ts(0);
  }

  // Tighten the right edge with doubling steps, stopping at the caller's floor.
  let step = 250_000;
  while (hi > lo) {
    const probe = Math.max(lo, hi - step);
    if (probe <= lo) break;
    const probeTs = await ts(probe);
    if (probeTs <= targetSeconds) {
      lo = probe;
      tsLo = probeTs;
      break;
    }
    hi = probe;
    tsHi = probeTs;
    step *= 2;
  }

  while (lo < hi) {
    const span = hi - lo;
    const ratio = tsHi - tsLo > 0 ? (targetSeconds - tsLo) / (tsHi - tsLo) : 0.5;
    let mid = lo + Math.round(span * ratio);
    // Always make progress, and never let a flat region of timestamps stall the search.
    mid = Math.min(hi, Math.max(lo + 1, mid));
    if (mid === hi) mid = Math.min(hi, lo + Math.ceil(span / 2));
    const midTs = await ts(mid);
    if (midTs <= targetSeconds) {
      lo = mid;
      tsLo = midTs;
    } else {
      hi = mid - 1;
      tsHi = midTs;
    }
  }
  return lo;
}

/**
 * Resolve the original award of a settled task from its TaskPosted log.
 *
 * getTask().amount is zero once escrow is released, and no getter keeps the
 * original amount, so the only source is the funding event. This is extra
 * information: every failure is non-fatal and surfaces as `null`.
 *
 * `range` narrows the block search when the caller already knows a lower bound
 * (tasks are posted in id order), which keeps the number of RPC reads small.
 *
 * @returns {Promise<{amount: bigint, txHash: string, blockNumber: number, block: number, feeBpsSnapshot: number}|null>}
 */
export async function resolvePostedAmount(rpc, { contract, task, head, timestamps = new Map(), cache = null, range = null }) {
  if (!task.postedAt) return null;
  const key = `sic:posted:${contract.toLowerCase()}:${task.id}:${task.postedAt}`;
  if (cache) {
    const hit = cache.get(key);
    if (hit) {
      try {
        return { ...hit, amount: BigInt(hit.amount) };
      } catch {
        /* ignore a corrupt cache entry */
      }
    }
  }

  const found = await blockAtTimestamp(rpc, task.postedAt, head, timestamps, range);
  const topicId = '0x' + uintWord(task.id);
  let logs = [];
  // Base mints several blocks per second, so the funding block can be a few
  // blocks before or after the first block that reached postedAt. Search both
  // directions, then widen once for endpoints with a loose clock.
  for (const span of [40, 400]) {
    const from = Math.max(0, found - span);
    const to = Math.min(head, found + span);
    try {
      logs = await rpc.request('eth_getLogs', [
        { address: contract, fromBlock: hex(from), toBlock: hex(to), topics: [TASK_POSTED_TOPIC, topicId] },
      ]);
    } catch {
      logs = [];
    }
    if (logs.length) break;
  }
  if (!logs.length) return null;

  const decoded = logs.map(decodeTaskPosted).filter((entry) => entry.taskId === task.id);
  if (!decoded.length) return null;
  const match =
    decoded.find((entry) => entry.specHash.toLowerCase() === task.specHash.toLowerCase()) || decoded[0];
  const value = {
    amount: match.amount,
    txHash: match.txHash,
    blockNumber: match.blockNumber,
    block: found,
    feeBpsSnapshot: match.feeBpsSnapshot,
  };
  if (cache) cache.set(key, { ...value, amount: value.amount.toString() });
  return value;
}
