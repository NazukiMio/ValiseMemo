// Default HTTP transport for chat calls. Node's global fetch (undici) closes a request that has no response headers
// for 300 s, whatever the caller's own timeout says; a thinking model on a non-streaming call can need longer.
// This transport has no hidden timeout: the caller's AbortSignal (--timeout-ms) is the only clock, and it covers
// connect, headers and body together. Returns the small fetch-like shape the chain reads.
import http from 'node:http';
import https from 'node:https';

export function httpFetch(url, { method = 'GET', headers = {}, body, signal } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const u = new URL(url);
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(u, { method, headers: { ...headers, ...(body !== undefined && { 'content-length': Buffer.byteLength(body) }) } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('error', reject);
      res.on('end', () => {
        signal?.removeEventListener('abort', onAbort);
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({
          ok: res.statusCode >= 200 && res.statusCode < 300,
          status: res.statusCode,
          headers: { get: (h) => { const v = res.headers[String(h).toLowerCase()]; return Array.isArray(v) ? v[0] : v ?? null; } },
          json: async () => JSON.parse(text),
        });
      });
    });
    const onAbort = () => {
      reject(signal.reason);
      req.destroy();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    req.on('error', (e) => {
      signal?.removeEventListener('abort', onAbort);
      reject(e);
    });
    req.end(body);
  });
}
