// Pure ABI helpers for the read-only SIC board.
// No dependencies, no DOM, no network: everything here is testable in Node.

export const STATUS_NAMES = [
  'None',
  'Open',
  'Assigned',
  'Submitted',
  'Disputed',
  'Accepted',
  'Refunded',
  'Resolved',
  'Cancelled',
];

// Status -> presentation bucket. "settled" means the escrow has been released,
// so getTask().amount is 0 by design even though the task was funded.
export const STATUS_TONE = {
  None: 'neutral',
  Open: 'open',
  Assigned: 'active',
  Submitted: 'active',
  Disputed: 'danger',
  Accepted: 'settled',
  Refunded: 'settled',
  Resolved: 'settled',
  Cancelled: 'settled',
};

export const SETTLED = new Set(['Accepted', 'Refunded', 'Resolved', 'Cancelled']);
export const IN_PROGRESS = new Set(['Assigned', 'Submitted', 'Disputed']);

export const SELECTORS = {
  VERSION: '0xffa1ad74',
  nextTaskId: '0xfdc3d8d7',
  getTask: '0x1d65e77e',
  totalEscrowed: '0xf9168231',
  feeBps: '0x24a9d853',
  reviewWindow: '0x9ca4218f',
  maxTaskAmount: '0xb77a9548',
  newTasksPaused: '0xb9ab1187',
};

// keccak256("TaskPosted(uint256,address,uint256,uint64,bytes32,uint16)")
export const TASK_POSTED_TOPIC =
  '0x07de8ee6900cae3cc430b65d983b76e725019e9352ace666ad09cfbafe5c0c96';

const WORD = 64;

/** Split an ABI-encoded payload into 32-byte words (no 0x). */
export function words(hex) {
  if (typeof hex !== 'string' || !hex.startsWith('0x')) throw new TypeError('not hex');
  const body = hex.slice(2);
  if (body.length % WORD !== 0) throw new Error(`payload is not word aligned (${body.length} hex chars)`);
  const out = [];
  for (let i = 0; i < body.length; i += WORD) out.push(body.slice(i, i + WORD));
  return out;
}

const big = (word) => BigInt('0x' + word);

/** uint256/uint64/uint16/uint8 -> BigInt. */
export function decodeUint(hex) {
  const w = words(hex);
  if (w.length !== 1) throw new Error(`expected 1 word, got ${w.length}`);
  return big(w[0]);
}

export function decodeAddress(hex) {
  const w = words(hex);
  if (w.length !== 1) throw new Error(`expected 1 word, got ${w.length}`);
  return '0x' + w[0].slice(24);
}

export function decodeBytes32(hex) {
  const w = words(hex);
  if (w.length !== 1) throw new Error(`expected 1 word, got ${w.length}`);
  return '0x' + w[0];
}

/** Decode a dynamically sized `string` return value. */
export function decodeString(hex) {
  const w = words(hex);
  if (!w.length) return '';
  const offset = Number(big(w[0]));
  if (!Number.isSafeInteger(offset) || offset % 32 !== 0) throw new Error('bad string offset');
  const index = offset / 32;
  if (index >= w.length) throw new Error('string offset out of range');
  const length = Number(big(w[index]));
  const data = w.slice(index + 1).join('').slice(0, length * 2);
  if (data.length !== length * 2) throw new Error('truncated string payload');
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i++) bytes[i] = parseInt(data.slice(i * 2, i * 2 + 2), 16);
  return new TextDecoder().decode(bytes);
}

/**
 * Decode the `getTask` return value: SICEscrow.Task, eleven static words.
 * Throws instead of guessing when the payload does not match the expected shape,
 * so a struct change is loud rather than silently mislabelled.
 */
export function decodeTask(hex) {
  const w = words(hex);
  if (w.length !== 11) throw new Error(`getTask returned ${w.length} words, expected 11`);
  const statusIndex = Number(big(w[7]));
  if (!Number.isInteger(statusIndex) || statusIndex < 0 || statusIndex >= STATUS_NAMES.length) {
    throw new Error(`unknown task status ${statusIndex}`);
  }
  const deadline = Number(big(w[3]));
  const postedAt = Number(big(w[4]));
  const submittedAt = Number(big(w[5]));
  for (const [name, value] of Object.entries({ deadline, postedAt, submittedAt })) {
    if (!Number.isSafeInteger(value)) throw new Error(`${name} does not fit a JS number`);
  }
  return {
    poster: '0x' + w[0].slice(24),
    worker: '0x' + w[1].slice(24),
    amount: big(w[2]),
    deadline,
    postedAt,
    submittedAt,
    feeBpsSnapshot: Number(big(w[6])),
    statusIndex,
    status: STATUS_NAMES[statusIndex],
    specHash: '0x' + w[8],
    resultHash: '0x' + w[9],
    disputeReasonHash: '0x' + w[10],
  };
}

/** Decode a TaskPosted log into the original award of a task. */
export function decodeTaskPosted(log) {
  const topic = (log.topics?.[0] || '').toLowerCase();
  if (topic !== TASK_POSTED_TOPIC) throw new Error('not a TaskPosted log');
  const taskId = Number(big(log.topics[1].slice(2)));
  const d = words(log.data);
  if (d.length !== 4) throw new Error(`TaskPosted has ${d.length} data words, expected 4`);
  return {
    taskId,
    poster: '0x' + log.topics[2].slice(26),
    amount: big(d[0]),
    deadline: Number(big(d[1])),
    specHash: '0x' + d[2],
    feeBpsSnapshot: Number(big(d[3])),
    txHash: log.transactionHash,
    blockNumber: Number(BigInt(log.blockNumber)),
  };
}

/** Exact USDC formatting for a 6-decimal BigInt: grouping, no float rounding, 2 to 6 decimals. */
export function formatUsdc(amount) {
  if (typeof amount !== 'bigint') throw new TypeError('amount must be a BigInt');
  const negative = amount < 0n;
  const abs = negative ? -amount : amount;
  const whole = (abs / 1_000_000n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const trimmed = (abs % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  const fraction = trimmed.padEnd(2, '0');
  return `${negative ? '-' : ''}${whole}.${fraction}`;
}

/** Protocol fee, rounded down, exactly as the contract computes it. */
export function feeOf(amount, feeBps) {
  if (typeof amount !== 'bigint') throw new TypeError('amount must be a BigInt');
  return (amount * BigInt(feeBps)) / 10_000n;
}

export function workerNet(amount, feeBps) {
  return amount - feeOf(amount, feeBps);
}

export function shortAddress(address) {
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}

export function shortHash(hash) {
  return `${hash.slice(0, 10)}…${hash.slice(-6)}`;
}

const pad = (n) => String(n).padStart(2, '0');

/** "2026-12-19 15:33 UTC" */
export function formatUtc(unixSeconds) {
  const d = new Date(unixSeconds * 1000);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
}

/** Human relative time. Truncates rather than rounds, so "in 1 minute" never means "in 4 seconds". */
export function formatRelative(unixSeconds, nowSeconds = Math.floor(Date.now() / 1000)) {
  const delta = unixSeconds - nowSeconds;
  const future = delta >= 0;
  let s = Math.abs(delta);
  const units = [
    ['year', 31_536_000],
    ['month', 2_592_000],
    ['day', 86_400],
    ['hour', 3_600],
    ['minute', 60],
  ];
  if (s < 60) return future ? 'in a few seconds' : 'a few seconds ago';
  for (const [name, size] of units) {
    if (s >= size) {
      const value = Math.floor(s / size);
      const label = `${value} ${name}${value === 1 ? '' : 's'}`;
      return future ? `in ${label}` : `${label} ago`;
    }
  }
  return future ? 'in a minute' : 'a minute ago';
}

/** Minutes left for the review window, or null when it has not started. */
export function reviewProgress(task, reviewWindow, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (task.status !== 'Submitted' || !task.submittedAt) return null;
  const end = task.submittedAt + reviewWindow;
  return { end, remaining: Math.max(0, end - nowSeconds), elapsed: nowSeconds >= task.submittedAt };
}
