// Browser entry point. Reads only: no wallet, no keys, no writes, no tracking.
import {
  DEFAULT_CONTRACT,
  DEFAULT_ENDPOINTS,
  EXPLORER,
  USDC,
  loadBoard,
  resolvePostedAmount,
} from './lib/board.js';
import { RpcPool } from './lib/rpc.js';
import {
  IN_PROGRESS,
  SETTLED,
  STATUS_TONE,
  formatRelative,
  formatUsdc,
  formatUtc,
  reviewProgress,
  shortAddress,
  shortHash,
  workerNet,
} from './lib/abi.js';

const $ = (id) => document.getElementById(id);

const params = new URLSearchParams(location.search);
const contract = (params.get('contract') || DEFAULT_CONTRACT).toLowerCase();
const customRpc = params.get('rpc');

const store = {
  get(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw === null ? fallback : JSON.parse(raw);
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      /* private mode or file:// — keep running without persistence */
    }
  },
};

// Original awards are immutable, so they are cached per task forever.
const postedCache = {
  memory: new Map(),
  get(key) {
    if (this.memory.has(key)) return this.memory.get(key);
    const value = store.get(key, null);
    if (value) this.memory.set(key, value);
    return value;
  },
  set(key, value) {
    this.memory.set(key, value);
    store.set(key, value);
  },
};

const state = {
  board: null,
  pool: null,
  loading: false,
  error: null,
  errorDetail: null,
  posted: new Map(),
  resolving: new Set(),
  queued: new Set(),
  failures: new Map(),
  expanded: new Set(),
  filter: params.get('status') || store.get('sic:filter', 'all'),
  query: params.get('q') || '',
  sort: params.get('sort') || store.get('sic:sort', 'newest'),
  auto: store.get('sic:auto', false),
  lastGoodAt: null,
};

/* ---------- tiny DOM helpers ---------- */

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'html') node.innerHTML = value; // only used for static, trusted icon markup
    else if (key.startsWith('on')) node.addEventListener(key.slice(2).toLowerCase(), value);
    else node.setAttribute(key, value === true ? '' : String(value));
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

const ICON_COPY = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="9" y="9" width="12" height="12" rx="2"></rect><path d="M5 15V5a2 2 0 0 1 2-2h10"></path></svg>';
const ICON_LINK = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path><path d="M15 3h6v6"></path><path d="M10 14 21 3"></path></svg>';

function identicon(address) {
  const hue = parseInt(address.slice(2, 8), 16) % 360;
  return el('span', {
    class: 'identicon',
    style: `background: radial-gradient(circle at 30% 30%, hsl(${hue} 70% 62%), hsl(${(hue + 60) % 360} 60% 38%))`,
    'aria-hidden': 'true',
  });
}

function addressNode(address) {
  if (!address || /^0x0{40}$/i.test(address)) return el('span', { class: 'sub' }, '—');
  return el(
    'a',
    { href: `${EXPLORER}/address/${address}`, target: '_blank', rel: 'noopener noreferrer', class: 'mono', title: address },
    shortAddress(address),
  );
}

async function copy(text, button) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const area = el('textarea', { style: 'position:fixed;top:-1000px' });
    area.value = text;
    document.body.append(area);
    area.select();
    try {
      document.execCommand('copy');
    } finally {
      area.remove();
    }
  }
  if (button) {
    const original = button.textContent;
    button.classList.add('copied');
    button.textContent = 'copied';
    setTimeout(() => {
      button.classList.remove('copied');
      button.textContent = original;
    }, 1200);
  }
}

function copyButton(text, label = 'copy') {
  const button = el('button', { class: 'iconbtn', type: 'button', title: 'Copy' }, label);
  button.addEventListener('click', (event) => {
    event.stopPropagation();
    copy(text, button);
  });
  return button;
}

/* ---------- formatting ---------- */

const nowSeconds = () => Math.floor(Date.now() / 1000);
const usd = (value) => `${formatUsdc(value)} USDC`;
const feePercent = (bps) => `${(bps / 100).toFixed(2)}%`;

function awardOf(task) {
  const posted = state.posted.get(task.id);
  if (posted) return posted.amount;
  return task.amount;
}

function effectiveAmount(task) {
  const award = awardOf(task);
  return award;
}

function shortHost(url) {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/* ---------- filter / search / sort ---------- */

const FILTERS = [
  { id: 'all', label: 'All', test: () => true },
  { id: 'open', label: 'Open', test: (t) => t.status === 'Open' },
  { id: 'active', label: 'Active', test: (t) => IN_PROGRESS.has(t.status) },
  { id: 'settled', label: 'Settled', test: (t) => SETTLED.has(t.status) },
];

function visibleTasks() {
  const board = state.board;
  if (!board) return [];
  const filter = FILTERS.find((f) => f.id === state.filter) || FILTERS[0];
  const query = state.query.trim().toLowerCase();
  let tasks = board.tasks.filter((task) => {
    if (!filter.test(task)) return false;
    if (!query) return true;
    return (
      String(task.id) === query ||
      task.poster.toLowerCase().includes(query) ||
      task.worker.toLowerCase().includes(query) ||
      task.specHash.toLowerCase().includes(query) ||
      task.resultHash.toLowerCase().includes(query)
    );
  });

  const byId = (a, b) => a.id - b.id;
  switch (state.sort) {
    case 'oldest':
      tasks.sort(byId);
      break;
    case 'amount':
      tasks.sort((a, b) => {
        const diff = effectiveAmount(b) - effectiveAmount(a);
        return diff === 0n ? b.id - a.id : diff > 0n ? 1 : -1;
      });
      break;
    case 'deadline':
      tasks.sort((a, b) => a.deadline - b.deadline || byId(a, b));
      break;
    default:
      tasks.sort((a, b) => b.id - a.id);
  }
  return tasks;
}

/* ---------- rendering ---------- */

function renderHeader() {
  const board = state.board;
  const version = $('version-text');
  const badgeBlock = $('badge-block');
  const paused = $('badge-paused');
  if (!board) {
    version.textContent = 'reading…';
    badgeBlock.textContent = 'block —';
    paused.hidden = true;
    return;
  }
  version.textContent = board.meta.version || 'SICEscrow';
  badgeBlock.textContent = `block ${board.blockNumber.toLocaleString('en-US')}`;
  badgeBlock.href = `${EXPLORER}/block/${board.blockNumber}`;
  badgeBlock.title = `Snapshot pinned at ${formatUtc(board.blockTimestamp)}`;
  paused.hidden = !board.meta.paused;
}

function renderStats() {
  const board = state.board;
  if (!board) return;
  const { meta, tasks } = board;
  const open = tasks.filter((task) => task.status === 'Open').length;
  const active = tasks.filter((task) => IN_PROGRESS.has(task.status)).length;
  const settled = tasks.filter((task) => SETTLED.has(task.status)).length;

  $('stat-tasks').textContent = Math.max(0, meta.nextTaskId - 1).toLocaleString('en-US');
  $('stat-tasks-hint').textContent = `nextTaskId ${meta.nextTaskId} · ${open} open / ${active} active / ${settled} settled`;
  $('stat-open').textContent = open.toLocaleString('en-US');
  $('stat-open-hint').textContent = open ? 'claimable by any worker' : 'nothing to claim right now';
  $('stat-locked').textContent = usd(meta.totalEscrowed);
  $('stat-fee').textContent = feePercent(meta.feeBps);
  $('stat-fee-hint').textContent = `snapshot per task · cap ${feePercent(99)}`;
}

function renderFilters() {
  const host = $('filters');
  host.replaceChildren();
  const tasks = state.board?.tasks || [];
  for (const filter of FILTERS) {
    const count = tasks.filter(filter.test).length;
    const button = el('button', {
      type: 'button',
      'aria-pressed': state.filter === filter.id ? 'true' : 'false',
    }, filter.label, el('span', { class: 'count' }, String(count)));
    button.addEventListener('click', () => {
      state.filter = filter.id;
      store.set('sic:filter', filter.id);
      syncUrl();
      renderFilters();
      renderTable();
    });
    host.append(button);
  }
}

function statusPill(task) {
  const tone = STATUS_TONE[task.status] || 'neutral';
  return el('span', { class: `status ${tone}` }, el('span', { class: 'dot', 'aria-hidden': 'true' }), task.status);
}

function amountCell(task) {
  const board = state.board;
  const feeBps = task.feeBpsSnapshot ?? board.meta.feeBps;
  const posted = state.posted.get(task.id);
  const cell = el('td', { class: 'c-amount', 'data-label': 'Amount' });

  if (SETTLED.has(task.status)) {
    if (posted) {
      cell.append(
        el('div', { class: 'amount' }, formatUsdc(posted.amount), el('span', { class: 'unit' }, 'USDC')),
        el('div', { class: 'sub' }, 'awarded · released from escrow'),
      );
    } else if (state.resolving.has(task.id)) {
      cell.append(
        el('div', { class: 'amount sub' }, 'resolving…'),
        el('div', { class: 'sub' }, 'reading the funding event'),
      );
    } else if (state.queued.has(task.id)) {
      cell.append(
        el('div', { class: 'amount' }, formatUsdc(task.amount), el('span', { class: 'unit' }, 'USDC')),
        el('div', { class: 'sub' }, 'left in escrow · award queued'),
      );
    } else {
      cell.append(
        el('div', { class: 'amount' }, formatUsdc(task.amount), el('span', { class: 'unit' }, 'USDC')),
        el('div', { class: 'sub' }, 'left in escrow · original unavailable'),
      );
    }
    return cell;
  }

  cell.append(
    el('div', { class: 'amount' }, formatUsdc(task.amount), el('span', { class: 'unit' }, 'USDC')),
  );
  if (task.amount > 0n) {
    cell.append(el('div', { class: 'sub' }, `net ${formatUsdc(workerNet(task.amount, feeBps))} to worker`));
  } else {
    cell.append(el('div', { class: 'sub' }, 'no funds locked'));
  }
  return cell;
}

function deadlineCell(task) {
  const cell = el('td', { class: 'c-deadline', 'data-label': 'Deadline' });
  const now = nowSeconds();
  const relative = formatRelative(task.deadline, now);
  cell.append(
    el('div', { class: 'mono' }, formatUtc(task.deadline)),
    el('div', { class: `sub ${task.deadline < now && !SETTLED.has(task.status) ? 'warn' : ''}` }, relative),
  );
  return cell;
}

function detail(label, value, extraClass = '') {
  return el('div', { class: 'detail' },
    el('div', { class: 'k' }, label),
    el('div', { class: `v ${extraClass}`.trim() }, value));
}

function detailsRow(task, columns) {
  const board = state.board;
  const posted = state.posted.get(task.id);
  const feeBps = task.feeBpsSnapshot ?? board.meta.feeBps;
  const review = reviewProgress(task, board.meta.reviewWindow);
  const grid = el('div', { class: 'details-grid' },
    detail('Task', `#${task.id}`),
    detail('Status', `${task.status} (${task.statusIndex})`),
    detail('Spec hash', task.specHash, 'mono'),
    detail('Posted at', task.postedAt ? `${formatUtc(task.postedAt)} · ${formatRelative(task.postedAt)}` : '—'),
    detail('Deadline', `${formatUtc(task.deadline)} · ${formatRelative(task.deadline)}`),
    detail('Submitted at', task.submittedAt ? `${formatUtc(task.submittedAt)} · ${formatRelative(task.submittedAt)}` : '—'),
    detail('Amount in escrow', usd(task.amount)),
    detail(
      'Original award',
      posted
        ? `${usd(posted.amount)} · funding tx ${posted.txHash.slice(0, 12)}…`
        : SETTLED.has(task.status)
          ? 'not resolved yet (TaskPosted log)'
          : 'equals escrow while funds are locked',
    ),
    detail('Fee snapshot', `${feePercent(feeBps)} (${feeBps} bps)`),
    detail('Worker net', formatUsdc(workerNet(posted ? posted.amount : task.amount, feeBps)) + ' USDC'),
    detail('Review window', review ? `${Math.round(review.remaining / 60)} min left` : SETTLED.has(task.status) ? `— (${task.status.toLowerCase()})` : `${Math.round(board.meta.reviewWindow / 3600)} h after submission`),
    detail('Result hash', task.resultHash && !/^0x0{64}$/.test(task.resultHash) ? task.resultHash : '—', 'mono'),
    detail('Dispute reason', task.disputeReasonHash && !/^0x0{64}$/.test(task.disputeReasonHash) ? task.disputeReasonHash : '—', 'mono'),
  );

  const actions = el('div', { class: 'details-actions' },
    el('a', { class: 'btn', href: `${EXPLORER}/address/${task.poster}`, target: '_blank', rel: 'noopener noreferrer' }, 'Poster on BaseScan'),
    el('a', { class: 'btn', href: `${EXPLORER}/address/${task.worker}`, target: '_blank', rel: 'noopener noreferrer' }, 'Worker on BaseScan'),
    posted ? el('a', { class: 'btn', href: `${EXPLORER}/tx/${posted.txHash}`, target: '_blank', rel: 'noopener noreferrer' }, 'Funding transaction') : null,
    el('a', { class: 'btn', href: `${EXPLORER}/address/${contract}#readContract`, target: '_blank', rel: 'noopener noreferrer' }, 'getTask on BaseScan'),
  );

  return el('tr', { class: 'details' }, el('td', { colspan: String(columns) }, grid, actions));
}

function taskRow(task) {
  const expanded = state.expanded.has(task.id);
  const row = el('tr', {
    class: `row ${task.status === 'Open' ? 'open' : ''} ${expanded ? 'expanded' : ''}`.trim(),
    tabindex: '0',
    'aria-expanded': expanded ? 'true' : 'false',
    'data-task': String(task.id),
    id: `task-${task.id}`,
  });

  row.append(
    el('td', { class: 'c-id num', 'data-label': 'Task' }, `#${task.id}`),
    el('td', { class: 'c-status', 'data-label': 'Status' }, statusPill(task)),
    amountCell(task),
    deadlineCell(task),
    el('td', { class: 'c-poster', 'data-label': 'Poster' }, el('span', { class: 'avatar' }, identicon(task.poster), addressNode(task.poster))),
    el('td', { class: 'c-worker', 'data-label': 'Worker' }, el('span', { class: 'avatar' }, identicon(task.worker), addressNode(task.worker))),
    el('td', { class: 'c-hash mono', 'data-label': 'Spec hash' }, el('span', { title: task.specHash }, shortHash(task.specHash)), ' ', copyButton(task.specHash)),
    el('td', { class: 'c-links', 'data-label': 'Links' }, el('span', { class: 'rowlinks' },
      el('a', {
        href: `${EXPLORER}/address/${contract}#readContract`,
        target: '_blank',
        rel: 'noopener noreferrer',
        title: `Read getTask(${task.id}) on BaseScan`,
        html: ICON_LINK,
        'aria-label': `Open contract on BaseScan for task ${task.id}`,
      }),
    )),
  );

  const toggle = () => {
    if (state.expanded.has(task.id)) state.expanded.delete(task.id);
    else state.expanded.add(task.id);
    renderTable();
    if (state.expanded.has(task.id)) history.replaceState(null, '', `#task-${task.id}`);
  };
  row.addEventListener('click', (event) => {
    if (event.target.closest('a, button')) return;
    toggle();
  });
  row.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      toggle();
    }
  });
  return row;
}

function renderTable() {
  const body = $('rows');
  const table = $('table');
  const empty = $('empty');
  body.replaceChildren();

  if (!state.board) return;

  const tasks = visibleTasks();
  const columns = 8;

  if (!tasks.length) {
    table.hidden = true;
    empty.hidden = false;
    $('empty-hint').textContent = state.board.tasks.length
      ? 'Nothing matches this filter or search.'
      : 'The contract has no tasks yet.';
    return;
  }

  table.hidden = false;
  empty.hidden = true;
  const fragment = document.createDocumentFragment();
  for (const task of tasks) {
    fragment.append(taskRow(task));
    if (state.expanded.has(task.id)) fragment.append(detailsRow(task, columns));
  }
  body.append(fragment);
}

function renderFooter() {
  const board = state.board;
  $('contract-link').textContent = board ? `${contract.slice(0, 10)}…${contract.slice(-6)}` : '—';
  $('contract-link').href = `${EXPLORER}/address/${contract}`;
  $('contract-link').title = contract;
  $('read-contract').href = `${EXPLORER}/address/${contract}#readContract`;
  $('source-link').href = 'https://github.com/siccfo/sic-escrow';

  if (board) {
    const time = new Date(board.loadedAt).toISOString().slice(11, 19);
    $('refresh-stamp').textContent = `updated ${time} UTC · via ${shortHost(board.activeEndpoint)}`;
    const notes = [...board.notes];
    notes.unshift('Amount is the USDC still locked in escrow; settled rows resolve their original award from the TaskPosted event.');
    if (board.meta.paused) notes.unshift('New tasks are paused by the owner; existing escrows are unaffected.');
    notes.push(`USDC ${USDC.slice(0, 6)}…${USDC.slice(-4)} · reads pinned to block ${board.blockNumber.toLocaleString('en-US')} (${formatUtc(board.blockTimestamp)})`);
    $('notes').textContent = notes.join(' · ');
  } else {
    $('refresh-stamp').textContent = 'not loaded yet';
    $('notes').textContent = '';
  }
}

function renderBanner() {
  const banner = $('banner');
  banner.className = 'banner';
  banner.replaceChildren();

  if (state.error) {
    const stale = Boolean(state.board);
    banner.classList.add('show', 'error');
    banner.append(
      el('div', { class: 'banner-body' },
        el('strong', {}, stale ? 'Refresh failed. ' : 'Could not read the contract. '),
        `${state.error}${stale && state.board ? ` Showing the last good snapshot from block ${state.board.blockNumber.toLocaleString('en-US')}.` : ''}`),
      retryButton(),
    );
    return;
  }

  if (state.board?.meta.paused) {
    banner.classList.add('show');
    banner.append(el('div', { class: 'banner-body' }, el('strong', {}, 'New tasks are paused. '), 'Existing escrows and payouts are unaffected.'));
    return;
  }

  if (!state.board) {
    banner.classList.add('show', 'info');
    banner.append(el('div', { class: 'banner-body' }, 'Reading SICEscrow at a single pinned block…'));
  }
}

function retryButton() {
  const button = el('button', { class: 'btn', type: 'button' }, 'Retry');
  button.addEventListener('click', () => refresh());
  return button;
}

function renderAll() {
  renderHeader();
  renderStats();
  renderFilters();
  renderTable();
  renderFooter();
  renderBanner();
}

function renderSkeleton() {
  const body = $('rows');
  body.replaceChildren();
  for (let i = 0; i < 4; i++) {
    const row = el('tr', { class: 'row' });
    for (let c = 0; c < 8; c++) {
      row.append(el('td', {}, el('div', { class: 'skeleton', style: `width:${[40, 70, 80, 90, 70, 70, 50, 20][c]}%` })));
    }
    body.append(row);
  }
}

/* ---------- data flow ---------- */

function applyUrlState() {
  if (params.get('q')) $('q').value = params.get('q');
  else if (state.query) $('q').value = state.query;
  $('sort').value = state.sort;
  $('auto').checked = Boolean(state.auto);
  const hash = location.hash.match(/^#task-(\d+)$/);
  if (hash) state.expanded.add(Number(hash[1]));
}

function syncUrl() {
  const url = new URL(location.href);
  if (state.filter !== 'all') url.searchParams.set('status', state.filter);
  else url.searchParams.delete('status');
  if (state.query) url.searchParams.set('q', state.query);
  else url.searchParams.delete('q');
  if (state.sort !== 'newest') url.searchParams.set('sort', state.sort);
  else url.searchParams.delete('sort');
  history.replaceState(null, '', url);
}

function setBusy(busy) {
  const button = $('refresh');
  button.disabled = busy;
  $('refresh-label').textContent = busy ? 'Reading…' : 'Refresh';
  const icon = button.querySelector('svg');
  if (icon) icon.style.visibility = busy ? 'hidden' : 'visible';
  if (busy) {
    const spinner = el('span', { class: 'spin', 'aria-hidden': 'true' });
    button.prepend(spinner);
  } else {
    button.querySelector('.spin')?.remove();
  }
}

let refreshSeq = 0;

async function refresh() {
  if (state.loading) return;
  const seq = ++refreshSeq;
  state.loading = true;
  state.error = null;
  state.errorDetail = null;
  setBusy(true);
  if (!state.board) renderSkeleton();
  renderBanner();

  try {
    const pool = new RpcPool({
      endpoints: endpointOptions(),
      chainId: 8453,
    });
    const board = await loadBoard(pool, { contract });
    if (seq !== refreshSeq) return;
    state.board = board;
    state.pool = pool;
    state.lastGoodAt = Date.now();
    state.posted = new Map();
    // Restore cached awards for the settled tasks in this snapshot. The cache key
    // includes postedAt, so an award can never attach to a different task.
    for (const task of board.tasks) {
      if (!SETTLED.has(task.status)) continue;
      const hit = postedCache.get(`sic:posted:${contract}:${task.id}:${task.postedAt}`);
      if (!hit) continue;
      try {
        state.posted.set(task.id, { ...hit, amount: BigInt(hit.amount) });
      } catch {
        /* ignore a corrupt cache entry */
      }
    }
    renderAll();
    enrichSettled(seq);
  } catch (err) {
    if (seq !== refreshSeq) return;
    state.error = err?.message || String(err);
    state.errorDetail = err?.code ? `JSON-RPC code ${err.code}` : null;
    if (state.board) {
      renderFooter();
      renderBanner();
    } else {
      $('rows').replaceChildren();
      $('table').hidden = true;
      $('empty').hidden = false;
      $('empty-hint').textContent = 'The board could not be loaded. Retry, or pick another RPC endpoint.';
      renderBanner();
    }
  } finally {
    if (seq === refreshSeq) {
      state.loading = false;
      setBusy(false);
    }
  }
}

/**
 * Settled tasks have amount = 0 by design. The original award only exists in the
 * TaskPosted log, so it is resolved lazily (and cached) instead of blocking the
 * first paint: a handful of calls per settled task, one task at a time, with the
 * block search narrowed by the previous task because ids follow posting order.
 */
async function enrichSettled(seq) {
  const board = state.board;
  if (!board) return;
  const head = board.blockNumber;
  const timestamps = new Map([[head, board.blockTimestamp]]);
  const pending = board.tasks
    .filter((task) => SETTLED.has(task.status) && !state.posted.has(task.id) && (state.failures.get(task.id) || 0) < 2)
    .sort((a, b) => a.postedAt - b.postedAt || a.id - b.id)
    .slice(0, 12);

  let floor = 0;
  document.body.dataset.enrich = 'running';
  state.queued = new Set(pending.map((task) => task.id));
  if (params.get('debug')) console.info(`[enrich] pending ${pending.map((task) => task.id).join(',') || 'none'}`);
  renderTable();
  for (const task of pending) {
    if (seq !== refreshSeq) return;
    const startedAt = Date.now();
    state.queued.delete(task.id);
    state.resolving.add(task.id);
    renderTable();
    try {
      const posted = await resolvePostedAmount(state.pool, {
        contract,
        task,
        head,
        timestamps,
        cache: postedCache,
        range: { lo: floor, hi: head },
      });
      if (posted) {
        state.posted.set(task.id, posted);
        if (Number.isSafeInteger(posted.block)) floor = posted.block;
        state.failures.delete(task.id);
        if (params.get('debug')) console.info(`[enrich] task ${task.id} resolved in ${Date.now() - startedAt} ms, block ${posted.block}`);
      } else {
        state.failures.set(task.id, (state.failures.get(task.id) || 0) + 1);
        if (params.get('debug')) console.warn(`[enrich] task ${task.id}: no TaskPosted log found`);
      }
    } catch (err) {
      // The original award is optional: a failure must never break the board.
      state.failures.set(task.id, (state.failures.get(task.id) || 0) + 1);
      if (params.get('debug')) console.warn(`[enrich] task ${task.id}:`, err);
    } finally {
      state.resolving.delete(task.id);
      renderTable();
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  state.queued.clear();
  document.body.dataset.enrich = 'done';
}

/* ---------- endpoints ---------- */

function endpointOptions() {
  const saved = store.get('sic:rpc', null);
  const list = [];
  if (customRpc) list.push(customRpc);
  if (saved && !list.includes(saved)) list.push(saved);
  for (const url of DEFAULT_ENDPOINTS) if (!list.includes(url)) list.push(url);
  return list;
}

function renderRpcSelect() {
  const select = $('rpc');
  select.replaceChildren();
  for (const url of endpointOptions()) {
    select.append(el('option', { value: url }, shortHost(url)));
  }
  select.value = endpointOptions()[0];
}

/* ---------- events ---------- */

function debounce(fn, ms) {
  let timer;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
}

const onSearch = debounce((value) => {
  state.query = value;
  syncUrl();
  renderTable();
}, 120);

function bind() {
  $('q').addEventListener('input', (event) => onSearch(event.target.value));
  $('sort').addEventListener('change', (event) => {
    state.sort = event.target.value;
    store.set('sic:sort', state.sort);
    syncUrl();
    renderTable();
  });
  $('rpc').addEventListener('change', (event) => {
    store.set('sic:rpc', event.target.value);
    state.board = null;
    state.posted.clear();
    state.failures.clear();
    refresh();
  });
  $('refresh').addEventListener('click', () => refresh());
  $('auto').addEventListener('change', (event) => {
    state.auto = event.target.checked;
    store.set('sic:auto', state.auto);
    scheduleAuto();
  });
  $('copy-contract').addEventListener('click', (event) => copy(contract, event.currentTarget));

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || !state.auto) return;
    if (Date.now() - (state.lastGoodAt || 0) > 60_000) refresh();
  });

  setInterval(() => {
    if (state.board) renderTable();
  }, 30_000);

  window.addEventListener('hashchange', () => {
    const hash = location.hash.match(/^#task-(\d+)$/);
    if (hash) {
      state.expanded.add(Number(hash[1]));
      renderTable();
      document.getElementById(`task-${hash[1]}`)?.scrollIntoView({ block: 'center' });
    }
  });
}

let autoTimer = null;
function scheduleAuto() {
  clearInterval(autoTimer);
  if (!state.auto) return;
  autoTimer = setInterval(() => {
    if (document.visibilityState === 'visible' && !state.loading) refresh();
  }, 60_000);
}

/* ---------- boot ---------- */

applyUrlState();
renderRpcSelect();
bind();
scheduleAuto();
renderSkeleton();
renderBanner();
refresh();
