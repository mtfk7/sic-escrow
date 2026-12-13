import test from 'node:test';
import assert from 'node:assert/strict';

import { RpcError, RpcPool } from '../lib/rpc.js';

const CHAIN = '0x2105'; // 8453

/** Build a fake fetch that answers JSON-RPC by method, and records calls. */
function fakeFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const payload = JSON.parse(init.body);
    calls.push({ url, payload });
    const body = await handler(payload, url);
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify(body);
      },
    };
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

const answer = (payload, result) => (Array.isArray(payload)
  ? payload.map((entry) => ({ jsonrpc: '2.0', id: entry.id, result }))
  : { jsonrpc: '2.0', id: payload.id, result });

test('verifies chain id once per endpoint before reading', async () => {
  const fetchImpl = fakeFetch((payload) => answer(payload, payload.method === 'eth_chainId' ? CHAIN : '0x1'));
  const pool = new RpcPool({ endpoints: ['https://a.example'], fetchImpl });
  assert.equal(await pool.call('0xabc', '0x1234', 'latest'), '0x1');
  assert.equal(await pool.call('0xabc', '0x1234', 'latest'), '0x1');
  const chainCalls = fetchImpl.calls.filter((call) => call.payload.method === 'eth_chainId');
  assert.equal(chainCalls.length, 1, 'chain id must be cached per endpoint');
});

test('skips an endpoint on the wrong chain', async () => {
  const fetchImpl = fakeFetch((payload, url) => {
    const chain = url.includes('other') ? '0x1' : CHAIN;
    return answer(payload, payload.method === 'eth_chainId' ? chain : '0xbeef');
  });
  const pool = new RpcPool({ endpoints: ['https://other.example', 'https://good.example'], fetchImpl });
  assert.equal(await pool.call('0xabc', '0x1234', 'latest'), '0xbeef');
  assert.equal(pool.endpoint, 'https://good.example');
  assert.match(pool.notes.join(' '), /wrong chain 1/);
});

test('retries a rate limited endpoint through the fallback', async () => {
  let first = true;
  const fetchImpl = fakeFetch((payload, url) => {
    if (payload.method === 'eth_chainId') return answer(payload, CHAIN);
    if (url.includes('slow') && first) {
      first = false;
      return { jsonrpc: '2.0', id: payload.id, error: { code: -32005, message: 'rate limited' } };
    }
    return answer(payload, '0x99');
  });
  const pool = new RpcPool({ endpoints: ['https://slow.example', 'https://fast.example'], fetchImpl });
  assert.equal(await pool.call('0xabc', '0x1234', 'latest'), '0x99');
  assert.equal(pool.endpoint, 'https://fast.example');
});

test('a permanent JSON-RPC error is not retried on another endpoint', async () => {
  const fetchImpl = fakeFetch((payload) => {
    if (payload.method === 'eth_chainId') return answer(payload, CHAIN);
    return { jsonrpc: '2.0', id: payload.id, error: { code: -32601, message: 'method not found' } };
  });
  const pool = new RpcPool({ endpoints: ['https://a.example', 'https://b.example'], fetchImpl });
  await assert.rejects(() => pool.request('eth_bogus', []), (err) => {
    assert.ok(err instanceof RpcError);
    assert.equal(err.code, -32601);
    assert.equal(err.retryable, false);
    return true;
  });
  assert.equal(pool.endpoint, 'https://a.example');
});

test('batch results are matched by id, not by array position', async () => {
  const fetchImpl = fakeFetch((payload) => {
    if (!Array.isArray(payload)) return answer(payload, CHAIN);
    // answer in reverse order on purpose
    return payload
      .map((entry) => ({ jsonrpc: '2.0', id: entry.id, result: `result-${entry.params[1]}` }))
      .reverse();
  });
  const pool = new RpcPool({ endpoints: ['https://a.example'], fetchImpl });
  const results = await pool.batch([
    { method: 'eth_call', params: [{}, 'first'] },
    { method: 'eth_call', params: [{}, 'second'] },
    { method: 'eth_call', params: [{}, 'third'] },
  ]);
  assert.deepEqual(results, ['result-first', 'result-second', 'result-third']);
});

test('a batch with one missing reply is rejected, not rendered blank', async () => {
  let batchCount = 0;
  const fetchImpl = fakeFetch((payload) => {
    if (!Array.isArray(payload)) {
      return answer(payload, payload.method === 'eth_chainId' ? CHAIN : 'single');
    }
    batchCount++;
    if (batchCount === 1) return [{ jsonrpc: '2.0', id: payload[0].id, result: 'only-first' }];
    return payload.map((entry) => ({ jsonrpc: '2.0', id: entry.id, result: 'single' }));
  });
  const pool = new RpcPool({ endpoints: ['https://a.example'], fetchImpl });
  const results = await pool.batch([
    { method: 'eth_call', params: [{}, 'a'] },
    { method: 'eth_call', params: [{}, 'b'] },
  ]);
  assert.deepEqual(results, ['single', 'single']);
  assert.match(pool.notes.join(' '), /falling back to single calls/);
});

test('an endpoint that answers with HTML falls back to single calls', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const payload = JSON.parse(init.body);
    calls.push(payload);
    const body = Array.isArray(payload)
      ? '<html>not json</html>'
      : JSON.stringify({ jsonrpc: '2.0', id: payload.id, result: payload.method === 'eth_chainId' ? CHAIN : '0x7' });
    return { ok: true, status: 200, async text() { return body; } };
  };
  const pool = new RpcPool({ endpoints: ['https://flaky.example'], fetchImpl });
  const results = await pool.batch([
    { method: 'eth_call', params: [{}, 'a'] },
    { method: 'eth_call', params: [{}, 'b'] },
  ]);
  assert.deepEqual(results, ['0x7', '0x7']);
});

test('HTTP 429 is retryable and rotates the endpoint', async () => {
  let hits = 0;
  const fetchImpl = async (url, init) => {
    const payload = JSON.parse(init.body);
    hits++;
    if (url.includes('one') && hits < 3) {
      return { ok: false, status: 429, async text() { return 'slow down'; } };
    }
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({ jsonrpc: '2.0', id: payload.id, result: payload.method === 'eth_chainId' ? CHAIN : '0x5' });
      },
    };
  };
  const pool = new RpcPool({ endpoints: ['https://one.example', 'https://two.example'], fetchImpl });
  assert.equal(await pool.call('0xabc', '0x1', 'latest'), '0x5');
  assert.equal(pool.endpoint, 'https://two.example');
});

test('HTTP 403 counts as a quota problem and rotates', async () => {
  const fetchImpl = async (url, init) => {
    const payload = JSON.parse(init.body);
    if (url.includes('blocked')) return { ok: false, status: 403, async text() { return 'forbidden'; } };
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({ jsonrpc: '2.0', id: payload.id, result: payload.method === 'eth_chainId' ? CHAIN : '0x3' });
      },
    };
  };
  const pool = new RpcPool({ endpoints: ['https://blocked.example', 'https://open.example'], fetchImpl });
  assert.equal(await pool.call('0xabc', '0x1', 'latest'), '0x3');
  assert.equal(pool.endpoint, 'https://open.example');
});

test('HTTP 400 is treated as a request error, not retried elsewhere', async () => {
  let hits = 0;
  const fetchImpl = async () => {
    hits++;
    return { ok: false, status: 400, async text() { return 'bad request'; } };
  };
  const pool = new RpcPool({ endpoints: ['https://a.example', 'https://b.example'], fetchImpl });
  await assert.rejects(() => pool.call('0xabc', '0x1', 'latest'), /HTTP 400/);
  assert.equal(hits, 1);
});

test('rejects when every endpoint is exhausted', async () => {
  const fetchImpl = async () => ({ ok: false, status: 503, async text() { return 'down'; } });
  const pool = new RpcPool({ endpoints: ['https://a.example', 'https://b.example'], fetchImpl });
  await assert.rejects(() => pool.call('0xabc', '0x1', 'latest'), /HTTP 503/);
});
