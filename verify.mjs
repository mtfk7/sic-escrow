#!/usr/bin/env node
// Read-only live verification against Base mainnet. No wallet, no keys, no writes.
//
//   node verify.mjs                  # check the deployed contract
//   node verify.mjs --contract 0x…   # check another SICEscrow deployment
//   node verify.mjs --awards         # also resolve original awards from TaskPosted logs
//
// Exits non-zero when the contract cannot be read or a task does not decode.
import { DEFAULT_CONTRACT, DEFAULT_ENDPOINTS, USDC, loadBoard, resolvePostedAmount } from './lib/board.js';
import { RpcPool } from './lib/rpc.js';
import { formatUsdc, formatUtc, shortAddress, workerNet } from './lib/abi.js';

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const value = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};

const contract = value('--contract', DEFAULT_CONTRACT).toLowerCase();
const withAwards = flag('--awards');
const endpoints = value('--rpc', null) ? [value('--rpc'), ...DEFAULT_ENDPOINTS] : DEFAULT_ENDPOINTS;

const ok = (message) => console.log(`  \x1b[32m✓\x1b[0m ${message}`);
const bad = (message) => console.log(`  \x1b[31m✗\x1b[0m ${message}`);

async function main() {
  const pool = new RpcPool({ endpoints, chainId: 8453 });
  console.log(`SIC task board — read-only check`);
  console.log(`contract ${contract}`);
  console.log(`endpoint ${pool.endpoint}\n`);

  const started = Date.now();
  const board = await loadBoard(pool, { contract });
  const elapsed = Date.now() - started;

  ok(`chain 8453 via ${new URL(pool.endpoint).host}`);
  ok(`VERSION() = ${board.meta.version || '(empty)'}`);
  ok(`block ${board.blockNumber.toLocaleString('en-US')} (${formatUtc(board.blockTimestamp)}) ${board.blockHash}`);
  ok(`nextTaskId = ${board.meta.nextTaskId}, ${board.tasks.length} task(s), read in ${elapsed} ms`);
  ok(`totalEscrowed = ${formatUsdc(board.meta.totalEscrowed)} USDC, fee ${(board.meta.feeBps / 100).toFixed(2)}%, review ${board.meta.reviewWindow / 3600} h`);
  ok(`settlement token ${USDC}`);
  if (board.meta.paused) console.log('  ! new tasks are paused');

  if (!board.tasks.length) {
    console.log('\nNo tasks posted yet. Nothing else to check.');
    return;
  }

  const header = ['id', 'status', 'escrow', 'deadline (UTC)', 'poster', 'worker'];
  const rows = board.tasks.map((task) => [
    String(task.id),
    task.status,
    formatUsdc(task.amount),
    formatUtc(task.deadline),
    shortAddress(task.poster),
    /^0x0{40}$/i.test(task.worker) ? '—' : shortAddress(task.worker),
  ]);
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((row) => row[i].length)));
  const line = (cells) => cells.map((cell, i) => cell.padEnd(widths[i])).join('  ');
  console.log('\n' + line(header));
  console.log(widths.map((w) => '-'.repeat(w)).join('  '));
  for (const row of rows) console.log(line(row));

  let failures = 0;
  for (const task of board.tasks) {
    if (!/^0x[0-9a-f]{64}$/.test(task.specHash)) {
      bad(`task ${task.id}: specHash is not bytes32`);
      failures++;
    }
    if (!Number.isInteger(task.deadline) || task.deadline <= 0) {
      bad(`task ${task.id}: deadline is not a timestamp`);
      failures++;
    }
    if (task.status === 'None' || task.statusIndex === 0) {
      bad(`task ${task.id}: unexpected status None`);
      failures++;
    }
    if (task.amount > 0n && workerNet(task.amount, task.feeBpsSnapshot) >= task.amount) {
      bad(`task ${task.id}: worker net is not below the escrow amount`);
      failures++;
    }
  }
  if (!failures) ok(`all ${board.tasks.length} task record(s) decode to plausible values`);

  if (withAwards) {
    console.log('\nResolving original awards from TaskPosted logs (one task at a time):');
    const head = board.blockNumber;
    const timestamps = new Map([[head, board.blockTimestamp]]);
    for (const task of board.tasks) {
      const posted = await resolvePostedAmount(pool, { contract, task, head, timestamps });
      if (posted) {
        console.log(
          `  task ${task.id}: ${formatUsdc(posted.amount)} USDC posted in ${posted.txHash} (block ${posted.blockNumber})`,
        );
      } else {
        console.log(`  task ${task.id}: funding event unavailable from this endpoint`);
      }
    }
  }

  console.log(`\nOpen ${new URL(`https://basescan.org/address/${contract}`).href} for the contract itself.`);
  if (board.notes.length) console.log(`RPC notes: ${board.notes.join(' · ')}`);
  process.exitCode = failures ? 1 : 0;
}

main().catch((err) => {
  bad(err?.message || String(err));
  console.error('\nThe board could not be verified. Check network access to the public RPC endpoints.');
  process.exitCode = 1;
});
