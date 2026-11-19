const endpoint = process.env[process.argv[2]];
let sources = {};
if (endpoint) {
  const url = new URL(endpoint);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port || url.username || url.password) {
    throw new Error("Backend metrics must use an explicit 127.0.0.1 HTTP URL");
  }
  const response = await fetch(url, { signal: AbortSignal.timeout(5_000) });
  if (!response.ok) throw new Error(`Backend metrics returned HTTP ${response.status}`);
  ({ sources } = await response.json());
}
console.log(JSON.stringify({ sources }));
