// Minimal JSON-RPC client with endpoint failover and polite retries.
// No dependencies. Works in the browser and in Node 20+ (global fetch).

export class RpcError extends Error {
  constructor(message, { code = null, status = null, endpoint = null, retryable = false, cause = null } = {}) {
    super(message);
    this.name = 'RpcError';
    this.code = code;
    this.status = status;
    this.endpoint = endpoint;
    this.retryable = retryable;
    this.cause = cause;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const RATE_LIMIT_CODES = new Set([-32005, -32011, -32029, -32090, 429]);
const TRANSIENT_CODES = new Set([-32603, -32000, -32001, -32701, -32602]);

function classify(err) {
  if (err instanceof RpcError) return err;
  const message = String(err?.message || err);
  return new RpcError(message, { retryable: true, cause: err });
}

export class RpcPool {
  /**
   * @param {object} options
   * @param {string[]} options.endpoints ordered public RPC endpoints
   * @param {number} [options.chainId] expected chain id; mismatched endpoints are skipped
   * @param {number} [options.timeoutMs]
   * @param {typeof fetch} [options.fetchImpl]
   */
  constructor({ endpoints, chainId = 8453, timeoutMs = 12_000, fetchImpl = (...args) => globalThis.fetch(...args) }) {
    if (!endpoints?.length) throw new Error('at least one RPC endpoint is required');
    if (typeof fetchImpl !== 'function') throw new Error('fetch is not available');
    this.endpoints = [...endpoints];
    this.chainId = chainId;
    this.timeoutMs = timeoutMs;
    this.fetchImpl = fetchImpl;
    this.active = 0;
    this.verified = new Set();
    this.requestId = 1;
    this.notes = [];
  }

  get endpoint() {
    return this.endpoints[this.active];
  }

  note(message) {
    this.notes.push(message);
    if (this.notes.length > 20) this.notes.shift();
  }

  rotate(reason) {
    if (this.endpoints.length < 2) return;
    this.active = (this.active + 1) % this.endpoints.length;
    this.note(`RPC switched to ${this.endpoint} (${reason})`);
  }

  async #post(url, payload) {
    const response = await this.fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!response.ok) {
      throw new RpcError(`HTTP ${response.status} from ${url}`, {
        status: response.status,
        endpoint: url,
        // 401/403/408/429 and 5xx are endpoint or quota problems, not request errors.
        retryable: [401, 403, 408, 425, 429].includes(response.status) || response.status >= 500,
      });
    }
    const text = await response.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      throw new RpcError(`${url} answered with non-JSON content`, { endpoint: url, retryable: true });
    }
    return json;
  }

  async #attempt(url, method, params) {
    const json = await this.#post(url, { jsonrpc: '2.0', id: this.requestId++, method, params });
    if (json?.error) {
      const code = Number(json.error.code);
      throw new RpcError(json.error.message || 'JSON-RPC error', {
        code,
        endpoint: url,
        retryable: RATE_LIMIT_CODES.has(code) || TRANSIENT_CODES.has(code),
      });
    }
    if (!('result' in (json || {}))) throw new RpcError(`${url} returned no result`, { endpoint: url, retryable: true });
    return json.result;
  }

  /** Verify the active endpoint is on the expected chain (once per endpoint). */
  async ensureChain() {
    if (this.verified.has(this.endpoint)) return;
    let chainHex;
    try {
      chainHex = await this.#attempt(this.endpoint, 'eth_chainId', []);
    } catch (err) {
      const error = classify(err);
      if (error.retryable) this.rotate(`chain check failed: ${error.message.slice(0, 40)}`);
      throw error;
    }
    const actual = Number(BigInt(chainHex));
    if (actual !== this.chainId) {
      this.rotate(`wrong chain ${actual}`);
      throw new RpcError(`endpoint is on chain ${actual}, expected ${this.chainId}`, { retryable: true });
    }
    this.verified.add(this.endpoint);
  }

  /** Single call with retry, endpoint rotation and chain id verification. */
  async request(method, params = [], { retries = 2 } = {}) {
    let lastError = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        await this.ensureChain();
      } catch (err) {
        lastError = classify(err);
        if (!lastError.retryable) throw lastError;
        await sleep(350 * (attempt + 1));
        continue;
      }
      try {
        return await this.#attempt(this.endpoint, method, params);
      } catch (err) {
        lastError = classify(err);
        if (!lastError.retryable) throw lastError;
        this.rotate(lastError.message.slice(0, 60));
        await sleep(350 * (attempt + 1));
      }
    }
    throw lastError || new RpcError('RPC request failed');
  }

  /**
   * JSON-RPC batch. Falls back to sequential requests when an endpoint rejects
   * batching or answers with a different shape. Results keep the input order.
   */
  async batch(calls) {
    if (!calls.length) return [];
    if (calls.length === 1) return [await this.request(calls[0].method, calls[0].params)];

    await this.ensureChain();
    const url = this.endpoint;
    const ids = calls.map(() => this.requestId++);
    const payload = calls.map((call, i) => ({ jsonrpc: '2.0', id: ids[i], method: call.method, params: call.params }));
    try {
      const json = await this.#post(url, payload);
      if (!Array.isArray(json)) throw new RpcError('endpoint does not support batching', { endpoint: url });
      const byId = new Map(json.map((entry) => [entry.id, entry]));
      const results = calls.map((_, i) => {
        const entry = byId.get(ids[i]);
        if (!entry) throw new RpcError('batch reply is missing an entry', { endpoint: url, retryable: true });
        if (entry.error) {
          const code = Number(entry.error.code);
          throw new RpcError(entry.error.message || 'JSON-RPC error', {
            code,
            endpoint: url,
            retryable: RATE_LIMIT_CODES.has(code),
          });
        }
        return entry.result;
      });
      return results;
    } catch (err) {
      const error = classify(err);
      if (!error.retryable) throw error;
      this.note(`Batch failed on ${url}, falling back to single calls`);
      const out = [];
      for (const call of calls) out.push(await this.request(call.method, call.params));
      return out;
    }
  }

  /** eth_call against a pinned block tag. */
  call(to, data, blockTag) {
    return this.request('eth_call', [{ to, data }, blockTag]);
  }
}
