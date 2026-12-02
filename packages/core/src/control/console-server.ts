// Hardened loopback HTTP server for the local interactive control console (`valise ui`).
// Strictly bound to 127.0.0.1 with per-launch token auth, Host/Origin/Sec-Fetch-Site checks,
// strict CSP, body size limits, and single-use confirmation tokens for permanent deletes.

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import { IllegalTransition, LockedItem, VersionConflict } from '../store/items.ts';
import {
  ConsoleConflictError,
  ConsoleNotFoundError,
  ConsoleUnavailableError,
  ConsoleValidationError,
  DeleteTokenStore,
  addScheduleEntry,
  approveMemoryItem,
  bindHermesEntries,
  confirmPermanentDelete,
  deleteScheduleEntry,
  editMemoryItem,
  forgetMemoryToNotebook,
  getConsoleState,
  initHermesProfileAction,
  inspectHermesProfile,
  listConsoleItems,
  previewPermanentDelete,
  restoreNotebookItem,
  runConsoleDoctor,
  setCompileModelLocation,
  updateConsoleConfig,
  updateHermesProfileConfig,
  updateScheduleEntry,
  type ConfigUpdatePatch,
  type DeleteTargetSpec,
  type HermesConfigPatch,
  type MemoryEditPatch,
  type ScheduleAddInput,
  type ScheduleDeleteInput,
  type ScheduleUpdateInput,
} from './console-api.ts';
import { renderConsoleHtml } from './console-ui.ts';

export interface ConsoleServerOptions {
  port?: number;
  token?: string;
  includePrivate?: boolean;
  profileDir?: string;
  env?: Record<string, string | undefined>;
  skipDaemon?: boolean;
  initHermesProfile?: (profileDir: string) => Promise<string> | string;
}

export interface ConsoleServer {
  url: string;
  port: number;
  token: string;
  close(): Promise<void>;
}

const VALID_LOOPBACK_HOST = /^(?:127\.0\.0\.1|localhost)(?::\d+)?$/i;
const MAX_BODY_BYTES = 131_072; // 128 KB
const ALLOWED_METHODS = new Set(['GET', 'POST', 'PATCH', 'DELETE']);

function tokensEqual(expected: string, supplied: string | undefined): boolean {
  if (!supplied) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(supplied, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function setCommonHeaders(res: ServerResponse): void {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  setCommonHeaders(res);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function sendText(res: ServerResponse, status: number, body: string): void {
  setCommonHeaders(res);
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(body);
}

class PayloadError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const ctype = req.headers['content-type'];
  if (!ctype || !ctype.toLowerCase().startsWith('application/json')) {
    throw new PayloadError(415, 'Content-Type must be application/json');
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new PayloadError(413, 'Request body exceeds 128 KB limit');
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new PayloadError(400, 'Malformed JSON request body');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new PayloadError(400, 'JSON body must be an object');
  }
  return parsed as Record<string, unknown>;
}

function handleError(res: ServerResponse, err: unknown): void {
  if (err instanceof PayloadError) {
    sendJson(res, err.status, { error: err.message });
    return;
  }
  if (err instanceof ConsoleValidationError) {
    sendJson(res, 400, { error: err.message, field: err.field, ...(err.hint && { hint: err.hint }) });
    return;
  }
  if (err instanceof ConsoleNotFoundError) {
    sendJson(res, 404, { error: err.message });
    return;
  }
  if (err instanceof ConsoleConflictError || err instanceof VersionConflict) {
    sendJson(res, 409, { error: err instanceof Error ? err.message : String(err) });
    return;
  }
  if (err instanceof ConsoleUnavailableError) {
    sendJson(res, 501, { error: err.message });
    return;
  }
  if (err instanceof LockedItem || err instanceof IllegalTransition) {
    sendJson(res, 400, { error: err.message });
    return;
  }
  sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
}

function decodeSegment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new ConsoleValidationError('id', 'Invalid URL path segment');
  }
}

export async function startConsoleServer(storePath: string, opts: ConsoleServerOptions = {}): Promise<ConsoleServer> {
  const port = opts.port ?? 0;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`invalid console port: ${port}`);
  }
  const absStore = resolve(storePath);
  const token = opts.token ?? randomBytes(24).toString('base64url');
  const deleteTokens = new DeleteTokenStore();
  let actualPort = port;

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    setCommonHeaders(res);
    const method = req.method ?? 'GET';
    if (!ALLOWED_METHODS.has(method)) {
      sendText(res, 405, 'Method Not Allowed\n');
      return;
    }
    const hostHeader = req.headers.host;
    if (hostHeader && !VALID_LOOPBACK_HOST.test(hostHeader)) {
      sendText(res, 403, 'Forbidden host\n');
      return;
    }

    const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const path = parsedUrl.pathname;
    const headerTok = typeof req.headers['x-valise-token'] === 'string' ? req.headers['x-valise-token'] : undefined;
    const queryTok = parsedUrl.searchParams.get('token') ?? undefined;

    if (path === '/' && method === 'GET') {
      const supplied = headerTok ?? queryTok;
      if (supplied !== undefined && !tokensEqual(token, supplied)) {
        sendText(res, 403, 'Forbidden: invalid console token\n');
        return;
      }
      try {
        const authenticated = supplied !== undefined && tokensEqual(token, supplied);
        const includePrivate = parsedUrl.searchParams.get('include_private') === '1' || !!opts.includePrivate;
        const state = authenticated
          ? await getConsoleState(absStore, {
              includePrivate,
              profileDir: opts.profileDir,
              env: opts.env,
              skipDaemon: opts.skipDaemon ?? true,
              initHermesProfile: opts.initHermesProfile,
            })
          : null;
        const html = renderConsoleHtml(state, { token: authenticated ? token : null });
        res.setHeader(
          'Content-Security-Policy',
          "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        );
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html);
      } catch (err) {
        sendText(res, 500, `Internal error: ${err instanceof Error ? err.message : String(err)}\n`);
      }
      return;
    }

    if (!path.startsWith('/api/')) {
      sendText(res, 404, 'Not Found\n');
      return;
    }

    // All /api/* endpoints require X-Valise-Token header (query-string token is never accepted on API routes).
    if (!tokensEqual(token, headerTok)) {
      sendJson(res, 403, { error: 'Forbidden: missing or invalid X-Valise-Token header' });
      return;
    }

    // Enforce origin & fetch-site guards on every state-changing method.
    if (method !== 'GET') {
      const origin = req.headers.origin;
      if (origin !== undefined) {
        const allowedOrigins = new Set([`http://127.0.0.1:${actualPort}`, `http://localhost:${actualPort}`]);
        if (!allowedOrigins.has(origin)) {
          sendJson(res, 403, { error: 'Forbidden origin' });
          return;
        }
      }
      const fetchSite = req.headers['sec-fetch-site'];
      if (typeof fetchSite === 'string' && fetchSite !== 'same-origin' && fetchSite !== 'none') {
        sendJson(res, 403, { error: 'Forbidden cross-site request' });
        return;
      }
    }

    try {
      if (method === 'GET' && path === '/api/state') {
        const qp = parsedUrl.searchParams.get('include_private');
        const includePrivate = qp === null ? !!opts.includePrivate : qp === '1';
        const state = await getConsoleState(absStore, {
          includePrivate,
          profileDir: opts.profileDir,
          env: opts.env,
          skipDaemon: opts.skipDaemon ?? true,
          initHermesProfile: opts.initHermesProfile,
        });
        sendJson(res, 200, state);
        return;
      }

      if (method === 'GET' && path === '/api/memories') {
        const tier = parsedUrl.searchParams.get('tier') === 'agenda' ? 'agenda' : 'memory';
        const q = parsedUrl.searchParams.get('q') ?? '';
        const statusParam = parsedUrl.searchParams.get('status');
        const status = statusParam === 'candidate' || statusParam === 'all' ? statusParam : 'active';
        const visParam = parsedUrl.searchParams.get('visibility');
        const visibility = visParam === 'open' || visParam === 'private' || visParam === 'sealed' ? visParam : 'all';
        const qp = parsedUrl.searchParams.get('include_private');
        const includePrivate = qp === null ? !!opts.includePrivate : qp === '1';
        const limitRaw = parsedUrl.searchParams.get('limit');
        const offsetRaw = parsedUrl.searchParams.get('offset');
        const page = listConsoleItems(absStore, {
          tier,
          q,
          status,
          visibility,
          includePrivate,
          limit: limitRaw ? Number(limitRaw) : 100,
          offset: offsetRaw ? Number(offsetRaw) : 0,
        });
        sendJson(res, 200, page);
        return;
      }

      if (method === 'POST' && path === '/api/doctor') {
        const body = await readJsonBody(req);
        const profileDir = typeof body.profile_dir === 'string' && body.profile_dir.trim() ? body.profile_dir.trim() : opts.profileDir;
        const result = await runConsoleDoctor(absStore, {
          profileDir,
          env: opts.env,
          skipDaemon: opts.skipDaemon ?? false,
        });
        sendJson(res, 200, result);
        return;
      }

      if (method === 'PATCH' && path === '/api/config') {
        const body = await readJsonBody(req);
        const result = await updateConsoleConfig(absStore, body as unknown as ConfigUpdatePatch, { env: opts.env });
        sendJson(res, 200, result);
        return;
      }

      if (method === 'POST' && path === '/api/config/model-location') {
        const body = await readJsonBody(req);
        const result = await setCompileModelLocation(
          absStore,
          body.location as 'local' | 'cloud',
          body.confirmed === true,
          opts.env,
        );
        sendJson(res, 200, result);
        return;
      }

      const memMatch = /^\/api\/memories\/([^/]+)(?:\/(approve|forget|delete-preview|delete-confirm))?$/u.exec(path);
      if (memMatch) {
        const itemId = decodeSegment(memMatch[1]!);
        const action = memMatch[2];
        if (!action && method === 'PATCH') {
          const body = await readJsonBody(req);
          const item = editMemoryItem(absStore, itemId, body as unknown as MemoryEditPatch);
          sendJson(res, 200, { ok: true, item });
          return;
        }
        if (action === 'approve' && method === 'POST') {
          const body = await readJsonBody(req);
          const vis = typeof body.visibility === 'string' ? body.visibility : undefined;
          const item = approveMemoryItem(absStore, itemId, vis as 'open' | 'private' | 'sealed' | undefined);
          sendJson(res, 200, { ok: true, item });
          return;
        }
        if (action === 'forget' && method === 'POST') {
          await readJsonBody(req);
          const result = forgetMemoryToNotebook(absStore, itemId);
          sendJson(res, 200, { ok: true, ...result });
          return;
        }
        if (action === 'delete-preview' && method === 'POST') {
          await readJsonBody(req);
          const spec: DeleteTargetSpec = { kind: 'item', item_id: itemId };
          const result = previewPermanentDelete(absStore, spec, deleteTokens);
          sendJson(res, 200, result);
          return;
        }
        if (action === 'delete-confirm' && method === 'POST') {
          const body = await readJsonBody(req);
          const spec: DeleteTargetSpec = { kind: 'item', item_id: itemId };
          const result = confirmPermanentDelete(absStore, String(body.confirm_token ?? ''), spec, deleteTokens);
          sendJson(res, 200, { ok: true, result });
          return;
        }
      }

      const nbRestore = /^\/api\/notebook\/([^/]+)\/restore$/u.exec(path);
      if (nbRestore && method === 'POST') {
        await readJsonBody(req);
        const itemId = decodeSegment(nbRestore[1]!);
        const result = restoreNotebookItem(absStore, itemId);
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (path === '/api/notebook/delete-preview' && method === 'POST') {
        const body = await readJsonBody(req);
        const itemId = typeof body.item_id === 'string' && body.item_id.trim() ? body.item_id.trim() : undefined;
        const spec: DeleteTargetSpec = itemId ? { kind: 'notebook_item', item_id: itemId } : { kind: 'notebook_all' };
        const result = previewPermanentDelete(absStore, spec, deleteTokens);
        sendJson(res, 200, result);
        return;
      }

      if (path === '/api/notebook/delete-confirm' && method === 'POST') {
        const body = await readJsonBody(req);
        const itemId = typeof body.item_id === 'string' && body.item_id.trim() ? body.item_id.trim() : undefined;
        const spec: DeleteTargetSpec = itemId ? { kind: 'notebook_item', item_id: itemId } : { kind: 'notebook_all' };
        const result = confirmPermanentDelete(absStore, String(body.confirm_token ?? ''), spec, deleteTokens);
        sendJson(res, 200, { ok: true, result });
        return;
      }

      if (path === '/api/schedule' && method === 'POST') {
        const body = await readJsonBody(req);
        const result = addScheduleEntry(absStore, body as unknown as ScheduleAddInput);
        sendJson(res, 200, result);
        return;
      }

      if (path === '/api/schedule' && method === 'PATCH') {
        const body = await readJsonBody(req);
        const result = updateScheduleEntry(absStore, body as unknown as ScheduleUpdateInput);
        sendJson(res, 200, result);
        return;
      }

      if (path === '/api/schedule' && method === 'DELETE') {
        const body = await readJsonBody(req);
        const result = deleteScheduleEntry(absStore, body as unknown as ScheduleDeleteInput);
        sendJson(res, 200, result);
        return;
      }

      if (path === '/api/hosts/hermes/inspect' && method === 'POST') {
        const body = await readJsonBody(req);
        const result = await inspectHermesProfile(String(body.profile_dir ?? ''), {
          env: opts.env,
          skipDaemon: opts.skipDaemon ?? true,
        });
        sendJson(res, 200, result);
        return;
      }

      if (path === '/api/hosts/hermes/init' && method === 'POST') {
        const body = await readJsonBody(req);
        const result = await initHermesProfileAction(String(body.profile_dir ?? ''), {
          initHermesProfile: opts.initHermesProfile,
        });
        sendJson(res, 200, result);
        return;
      }

      if (path === '/api/hosts/hermes/update' && method === 'POST') {
        const body = await readJsonBody(req);
        const result = updateHermesProfileConfig(body as unknown as HermesConfigPatch);
        sendJson(res, 200, result);
        return;
      }

      if (path === '/api/hosts/hermes/bind' && method === 'POST') {
        const body = await readJsonBody(req);
        const entries = Array.isArray(body.entries) ? body.entries.map(String) : [];
        const bound = bindHermesEntries(absStore, entries);
        sendJson(res, 200, { ok: true, entries: bound });
        return;
      }

      sendJson(res, 404, { error: 'Not Found' });
    } catch (err) {
      handleError(res, err);
    }
  });

  await new Promise<void>((resolveReady, rejectReady) => {
    server.once('error', rejectReady);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', rejectReady);
      resolveReady();
    });
  });

  const addr = server.address();
  actualPort = typeof addr === 'object' && addr ? addr.port : port;
  return {
    url: `http://127.0.0.1:${actualPort}/?token=${token}`,
    port: actualPort,
    token,
    close: () =>
      new Promise<void>((resolveClose, rejectClose) => {
        server.close((err) => (err ? rejectClose(err) : resolveClose()));
      }),
  };
}
