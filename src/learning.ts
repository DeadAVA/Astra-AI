import { randomBytes } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Store } from './db.js';

/**
 * Pantalla "Aprendizaje" dentro del servidor de Astra:
 * - sirve la página de learning/web en /aprendizaje;
 * - inicia sesión con la clave de Astra (astra usuario crear) y una cookie HttpOnly;
 * - reenvía solo las rutas permitidas al servicio Python (127.0.0.1:7861) con el secreto compartido.
 * El navegador nunca ve ASTRA_LEARNING_TOKEN ni habla directo con el servicio Python.
 */

const UPSTREAM = process.env.ASTRA_LEARNING_URL ?? 'http://127.0.0.1:7861';
const COOKIE = 'astra_aprendizaje';
const SESSION_MS = 12 * 60 * 60 * 1000;
const MAX_BODY = 256 * 1024;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX = 10;
const WRITE_WINDOW_MS = 60 * 1000;
const WRITE_MAX = 60;

const WEB_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'learning', 'web');
const STATIC: Record<string, [file: string, type: string]> = {
  '/aprendizaje': ['index.html', 'text/html; charset=utf-8'],
  '/aprendizaje/': ['index.html', 'text/html; charset=utf-8'],
  '/aprendizaje/learning.css': ['learning.css', 'text/css; charset=utf-8'],
  '/aprendizaje/learning.js': ['learning.js', 'text/javascript; charset=utf-8'],
};

const GET_ROUTE = /^(?:\/examples\/[a-f0-9]{16}(?:\/(?:mobile|desktop)\.png)?|\/knowledge)?$/;
// /knowledge/notes no se expone al navegador: ahí Astra marca el origen (por ejemplo, "claude").
const POST_ROUTE =
  /^\/(?:examples(?:\/[a-f0-9]{16}\/review)?|train|rollback|runs\/[a-f0-9]{16}\/promote|knowledge\/(?:sources(?:\/[a-f0-9]{16}\/(?:refresh|delete))?|search))$/;
const PROVIDERS = new Set(['manual', 'ollama', 'claude']);

const SECURITY_HEADERS = {
  'cache-control': 'private, no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'content-security-policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
};

interface LearningSession {
  user: string;
  expires: number;
}

export interface LearningOptions {
  store: Store;
  hashKey: (key: string) => string;
  keyPrefix: string;
  home: string;
  log: (message: string) => void;
}

/** Devuelve un manejador: true si atendió la petición, false si no es de aprendizaje. */
export function learningRoutes(opts: LearningOptions) {
  const sessions = new Map<string, LearningSession>();
  const loginAttempts = new Map<string, number[]>();
  const writes = new Map<string, number[]>();
  const auditFile = process.env.ASTRA_LEARNING_AUDIT ?? join(opts.home, 'aprendizaje-auditoria.log');

  setInterval(() => {
    const now = Date.now();
    for (const [id, s] of sessions) if (s.expires < now) sessions.delete(id);
    for (const map of [loginAttempts, writes]) {
      for (const [k, times] of map) if (times.every((t) => now - t > LOGIN_WINDOW_MS)) map.delete(k);
    }
  }, 10 * 60 * 1000).unref();

  const operators = () =>
    (process.env.ASTRA_LEARNING_USERS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  const token = () => process.env.ASTRA_LEARNING_TOKEN ?? '';

  /** Ventana deslizante: true si todavía se permite otra operación. */
  const allow = (map: Map<string, number[]>, key: string, windowMs: number, max: number) => {
    const now = Date.now();
    const recent = (map.get(key) ?? []).filter((t) => now - t < windowMs);
    if (recent.length >= max) {
      map.set(key, recent);
      return false;
    }
    recent.push(now);
    map.set(key, recent);
    return true;
  };

  const audit = (user: string, action: string, target: string, ok: boolean, ip: string) => {
    // Solo metadatos: nunca el contenido de los encargos ni el HTML.
    const line = JSON.stringify({ time: new Date().toISOString(), user, action, target, ip, result: ok ? 'ok' : 'fail' });
    try {
      appendFileSync(auditFile, line + '\n', { mode: 0o600 });
    } catch {
      opts.log(`No se pudo escribir la auditoría de aprendizaje en ${auditFile}`);
    }
  };

  return async (req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> => {
    const path = url.pathname;

    if (req.method === 'GET' && STATIC[path]) {
      const [file, type] = STATIC[path];
      let body: Buffer;
      try {
        body = readFileSync(join(WEB_DIR, file));
      } catch {
        send(res, 404, { error: 'La pantalla de aprendizaje no está instalada.' });
        return true;
      }
      res.writeHead(200, { ...SECURITY_HEADERS, 'content-type': type, 'content-length': body.length });
      res.end(body);
      return true;
    }

    if (path !== '/api/learning' && !path.startsWith('/api/learning/')) return false;
    const route = path.slice('/api/learning'.length);
    const ip = clientIp(req);

    // Defensa CSRF además de SameSite=Strict: nada de escrituras desde otros sitios.
    if (req.method === 'POST') {
      const site = req.headers['sec-fetch-site'];
      const origin = req.headers.origin;
      const host = req.headers['x-forwarded-host'] ?? req.headers.host;
      if (site === 'cross-site' || (origin && host && originHost(origin) !== host)) {
        send(res, 403, { error: 'Petición no permitida.' });
        return true;
      }
      if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) {
        send(res, 415, { error: 'Se esperaba JSON.' });
        return true;
      }
    }

    if (route === '/login' && req.method === 'POST') {
      if (!allow(loginAttempts, ip, LOGIN_WINDOW_MS, LOGIN_MAX)) {
        send(res, 429, { error: 'Demasiados intentos. Espera 15 minutos.' });
        return true;
      }
      const body = await readBody(req);
      const key = typeof body?.key === 'string' ? body.key.trim() : '';
      const user = key.startsWith(opts.keyPrefix) && key.length < 200 ? opts.store.userByKeyHash(opts.hashKey(key)) : undefined;
      if (!user) {
        audit('-', 'learning_login', '-', false, ip);
        send(res, 401, { error: 'Clave de Astra inválida.' });
        return true;
      }
      if (!operators().includes(user)) {
        audit(user, 'learning_login', '-', false, ip);
        send(res, 403, { error: `${user} no tiene acceso a Aprendizaje. Añádelo a ASTRA_LEARNING_USERS.` });
        return true;
      }
      const id = randomBytes(32).toString('base64url');
      sessions.set(id, { user, expires: Date.now() + SESSION_MS });
      audit(user, 'learning_login', '-', true, ip);
      send(res, 200, { ok: true, user }, { 'set-cookie': cookie(req, id, SESSION_MS / 1000) });
      return true;
    }

    const session = readSession(req, sessions);

    if (route === '/logout' && req.method === 'POST') {
      const id = cookieValue(req);
      if (id) sessions.delete(id);
      send(res, 200, { ok: true }, { 'set-cookie': cookie(req, '', 0) });
      return true;
    }

    if (!session) {
      send(res, 401, { error: 'Inicia sesión con tu clave de Astra.' });
      return true;
    }
    // Si quitaron a la persona de ASTRA_LEARNING_USERS, su sesión deja de valer al momento.
    if (!operators().includes(session.user)) {
      send(res, 403, { error: 'Tu usuario ya no tiene acceso a Aprendizaje.' });
      return true;
    }
    if (token().length < 32) {
      send(res, 503, { error: 'Falta configurar ASTRA_LEARNING_TOKEN en el servidor.' });
      return true;
    }

    const write = req.method === 'POST';
    if (!(req.method === 'GET' && GET_ROUTE.test(route)) && !(write && POST_ROUTE.test(route))) {
      send(res, 404, { error: 'Ruta de aprendizaje no encontrada.' });
      return true;
    }
    if (write && !allow(writes, session.user, WRITE_WINDOW_MS, WRITE_MAX)) {
      send(res, 429, { error: 'Demasiadas operaciones de aprendizaje. Espera un minuto.' });
      return true;
    }

    const body = write ? await readBody(req) : undefined;
    if (write && !body) {
      send(res, 400, { error: 'JSON inválido o mayor a 256 KiB.' });
      return true;
    }

    let status = 503;
    try {
      const upstream = await fetch(UPSTREAM + '/learning' + route, {
        method: req.method,
        headers: { authorization: 'Bearer ' + token(), 'content-type': 'application/json' },
        body: write ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(10_000),
        redirect: 'error',
      });
      if (upstream.status === 401) {
        send(res, 503, { error: 'Comprueba la clave compartida del servicio de aprendizaje.' });
        return true;
      }
      status = upstream.status;
      if (route.endsWith('.png') && upstream.ok && upstream.headers.get('content-type') === 'image/png') {
        const png = Buffer.from(await upstream.arrayBuffer());
        res.writeHead(200, { ...SECURITY_HEADERS, 'content-type': 'image/png', 'content-length': png.length });
        res.end(png);
        return true;
      }
      send(res, upstream.status, await upstream.json());
    } catch {
      status = 503;
      if (!res.headersSent) send(res, 503, { error: 'No se pudo conectar con el servicio de aprendizaje. Revisa astra-learning.' });
    } finally {
      if (write) {
        const provider = route === '/examples' && typeof body?.provider === 'string' && PROVIDERS.has(body.provider) ? body.provider : route;
        audit(session.user, 'learning' + route.replaceAll('/', '_'), provider, status < 400, ip);
      }
    }
    return true;
  };
}

function send(res: ServerResponse, status: number, data: unknown, extra: Record<string, string> = {}): void {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    ...extra,
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown> | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) return undefined;
    chunks.push(chunk as Buffer);
  }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function cookieValue(req: IncomingMessage): string | undefined {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name === COOKIE) return rest.join('=') || undefined;
  }
  return undefined;
}

function readSession(req: IncomingMessage, sessions: Map<string, LearningSession>): LearningSession | undefined {
  const id = cookieValue(req);
  const session = id ? sessions.get(id) : undefined;
  if (!session) return undefined;
  if (session.expires < Date.now()) {
    sessions.delete(id!);
    return undefined;
  }
  return session;
}

/** Detrás de cloudflared llega por HTTPS: entonces la cookie va marcada Secure. */
function cookie(req: IncomingMessage, value: string, maxAge: number): string {
  const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  return `${COOKIE}=${value}; Path=/api/learning; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(maxAge)}${secure}`;
}

function originHost(origin: string): string | undefined {
  try {
    return new URL(origin).host;
  } catch {
    return undefined;
  }
}

/** La IP real solo se toma de cloudflared si la conexión viene de esta misma máquina. */
function clientIp(req: IncomingMessage): string {
  const remote = req.socket.remoteAddress ?? '-';
  const local = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
  const cf = req.headers['cf-connecting-ip'];
  return local && typeof cf === 'string' && cf ? cf : remote;
}
