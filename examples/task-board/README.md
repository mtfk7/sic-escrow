# SIC task board (read-only)

A static page that lists SIC escrow tasks straight from Base mainnet: what is open,
what is in progress, and what has been paid. No wallet connect, no keys, no backend,
no tracking, no third-party scripts, no API keys.

![SIC task board](screenshot.png)

- Contract: `0x6a156bb17046cb941b79ac7691b242163f98a472` (SICEscrow v0.3.0, chain 8453)
- Settlement token: Circle USDC `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`
- Everything is read with `eth_call` / `eth_getLogs` against public Base RPCs.

## What it shows

Each row is `getTask(id)` for `1 .. nextTaskId() - 1`, read at one pinned block:

| Field | Source |
| --- | --- |
| Task id | loop index |
| Status | `Task.status` (`Open`, `Assigned`, `Submitted`, `Disputed`, `Accepted`, `Refunded`, `Resolved`, `Cancelled`) |
| Amount | `Task.amount`, i.e. USDC **still locked in escrow** |
| Original award | `TaskPosted.amount` from the funding log (see below) |
| Deadline | `Task.deadline`, UTC plus a relative hint |
| Poster / worker | `Task.poster`, `Task.worker`, linked to BaseScan |
| Spec hash | `Task.specHash`, copyable |
| Worker net | `amount - floor(amount * feeBpsSnapshot / 10_000)`, the same floor the contract uses |

`getTask().amount` drops to zero when escrow is released, and there is no getter for the
original award. A settled task would otherwise look like a 0 USDC task, which is
misleading, so the board resolves the funding event:

1. `Task.postedAt` gives the posting time.
2. The block for that timestamp is found by bracketing backwards from the pinned head
   with doubling steps, then interpolation search inside the bracket (about 6–10
   `eth_getBlockByNumber` reads, no binary scan of the chain).
3. `eth_getLogs` over ±40 blocks around that height, filtered by `TaskPosted` and the
   task id, returns the award, the funding transaction and the fee snapshot.
4. The result is cached in `localStorage` forever: a task's award is immutable.

If logs are unavailable (some public RPCs cap `eth_getLogs` ranges), the row still
renders with its escrow amount and says `original unavailable`. Nothing else breaks.

## Filters and links

- Status filter with live counts: All / Open / In progress / Settled.
- Search by task id, poster, worker, spec hash or result hash.
- Sort by newest, oldest, largest award or soonest deadline. Filters, search and sort
  are kept in the query string, so a filtered view is a shareable link.
- Click a row for the full record: both hashes, posted/submitted times, review window,
  fee snapshot, worker net, and links to the poster, the worker, the funding
  transaction and `getTask` on BaseScan.
- `#task-3` opens that row directly.

## RPC behaviour

- Metadata and all tasks are read as **JSON-RPC batches** (25 calls per request), pinned
  to a single block, so a board load is 2 round trips, not one per field. The block
  number, hash and time are shown in the header and the footer.
- Endpoints: `mainnet.base.org`, `base-rpc.publicnode.com`,
  `base.gateway.tenderly.co`, in that order. The chain id is checked once per endpoint;
  an endpoint on another chain is skipped.
- `HTTP 429`, 5xx and JSON-RPC rate-limit errors rotate to the next endpoint with a
  short backoff. A permanent error (e.g. bad selector) is not retried.
- A batch reply that is missing an entry is rejected and retried as single calls
  instead of rendering a blank row.
- A failed refresh keeps the last good snapshot on screen, labelled with its block, and
  shows a retry banner.
- Auto-refresh is off by default. When enabled it refreshes every 60 s and skips hidden
  tabs, so the page does not poll in the background.
- No `eth_getLogs` over unbounded ranges is ever issued; the widest is 801 blocks.

## Run locally

ES modules need an HTTP origin, so open it through a server (not `file://`):

```bash
cd examples/task-board
python3 -m http.server 8080      # or: npx serve .
# then open http://localhost:8080
```

## Deploy on GitHub Pages

The folder is a complete site root: no build step, no dependencies, no server-side code.

Option A — branch deploy (what the live preview uses): copy everything in this folder to
the root of a `gh-pages` branch and set **Settings → Pages → Deploy from a branch →
`gh-pages` / `/`**. URL: `https://<user>.github.io/<repo>/`.

Option B — GitHub Actions: publish this folder with `actions/upload-pages-artifact`
(path: `examples/task-board`) and `actions/deploy-pages`, with Pages source set to
**GitHub Actions**. Add the workflow in your fork, not upstream, so the main repository's
Pages site is not taken over by an example.

Option C — quick preview without touching Pages settings:
`https://raw.githack.com/<user>/<repo>/<branch>/examples/task-board/index.html`.

URL overrides: `?rpc=https://…` picks another RPC, `?contract=0x…` points the board at
another SICEscrow deployment (the UI is not hard-wired to one address).

## Verify against the live contract

```bash
node verify.mjs            # metadata, block, task table, value sanity checks
node verify.mjs --awards   # also resolve each original award from TaskPosted
```

Sample output (Base mainnet, 2026-12-13):

```text
  ✓ chain 8453 via mainnet.base.org
  ✓ VERSION() = SICEscrow-0.3.0
  ✓ block 69,871,843 (2026-12-13 12:25 UTC) 0x…
  ✓ nextTaskId = 5, 4 task(s)
  ✓ totalEscrowed = 0.00 USDC, fee 0.50%, review 72 h

id  status    escrow  deadline (UTC)        poster       worker
--  --------  ------  --------------------  -----------  -----------
1   Accepted  0.00    2026-12-04 08:48 UTC  0xbfca…faaa  0xbea0…4615
2   Accepted  0.00    2026-12-19 15:33 UTC  0xbfca…faaa  0x93be…e867
3   Accepted  0.00    2026-12-19 15:33 UTC  0xbfca…faaa  0x1088…e8f1
4   Accepted  0.00    2026-12-19 15:33 UTC  0xbfca…faaa  0x1088…e8f1
  ✓ all 4 task record(s) decode to plausible values

Resolving original awards from TaskPosted logs:
  task 1: 1.00 USDC posted in 0xa240af38… (block 65900690)
  task 2: 5.00 USDC posted in 0x8ea6660e… (block 66472371)
  task 3: 5.00 USDC posted in 0xf2904ece… (block 66472377)
  task 4: 5.00 USDC posted in 0x661c1515… (block 66472498)
```

The four funding transactions agree with the `TaskPosted` receipts on BaseScan, and
`getTask` returns the same poster, worker, deadline and spec hash as those events.

## Tests

```bash
node --test        # 30 tests, no network, no dependencies
```

- `test/decode.test.mjs` — decodes four real `getTask` payloads captured at one Base
  block and pins every field, rejects a struct that changed shape, checks exact USDC
  formatting, fee rounding, relative times and hash shortening.
- `test/rpc.test.mjs` — chain id verification, wrong-chain skip, 429 rotation, permanent
  errors, batch replies matched by id, a missing batch entry, HTML instead of JSON, and
  exhaustion of every endpoint.
- `test/board.test.mjs` — full board assembly from a fake RPC (2 batch calls, one pinned
  block tag), implausible `nextTaskId`, and the `TaskPosted` block search with a cache.

Fixtures are real mainnet reads: `test/fixtures.json` stores the raw return values and
the block hash they belong to.

## Files

```text
index.html                 markup only
styles.css                 layout, light/dark, responsive table -> cards
app.js                     state, rendering, URL state, lazy award resolution
lib/abi.js                 selectors, ABI decoders, USDC/fee/time formatting
lib/rpc.js                 JSON-RPC batching, chain check, failover, retries
lib/board.js               one-block board read, TaskPosted search, cache
verify.mjs                 live read-only check
test/                      node --test suites and captured fixtures
```

## Notes and limits

- Read-only by construction: there is no `eth_sendRawTransaction`, no wallet library and
  no key handling anywhere in the code.
- The board trusts the RPC for chain data. A reviewer can confirm the snapshot by loading
  the same page against a second endpoint (`?rpc=…`) and comparing the block hash and the
  task bytes; the page displays which endpoint answered and at which block.
- `eth_getLogs` support differs between public RPCs. If the funding event cannot be
  fetched, the award is labelled unavailable rather than guessed.
- MIT licensed, same as the repository. No analytics, no cookies, no external fonts.
