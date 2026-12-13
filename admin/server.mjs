// Local-only admin server. Holds the Supabase secret key (from admin/.env) and is the
// only thing that can write posts. The editor UI talks to it over /api; the key never reaches
// the browser/webview and nothing here is deployed to Vercel.
//
//   node server.mjs        serve the built UI (dist/) + API
//   node server.mjs --dev  same, with Vite hot reload for working on the UI

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DEV = process.argv.includes('--dev');

loadEnv(path.join(ROOT, '.env'));
const { SUPABASE_URL, SITE_URL = '', REVALIDATE_SECRET = '' } = process.env;
// SUPABASE_SECRET_KEY is the new sb_secret_… key; the legacy service_role JWT
// (SUPABASE_SERVICE_ROLE_KEY) still works until Supabase retires it in early 2027.
const SUPABASE_KEY = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const KEY_PROBLEM = SUPABASE_KEY.startsWith('sb_publishable_')
  ? 'SUPABASE_SECRET_KEY in admin/.env is a publishable key. The admin needs a secret key (sb_secret_…).'
  : '';
const PORT = Number(process.env.ADMIN_PORT) || 4317;
const HOST = '127.0.0.1'; // never listen on the network
const ALLOWED_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
const BUCKET = 'post-images';
const FILES_BUCKET = 'site-files';
const RESUME_OBJECT = 'resume.pdf';
// drafted_at / published_at are deliberately not writable: the database sets and locks them
const POST_FIELDS = ['slug', 'title', 'description', 'content_md', 'status', 'kind', 'project_date', 'project_date_precision'];
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

// --- Supabase (plain REST, no SDK) ---

// new-style secret keys (sb_secret_…) go in `apikey` only; legacy service_role JWTs also as a bearer token
const supabaseHeaders = () => ({
  apikey: SUPABASE_KEY,
  ...(SUPABASE_KEY.startsWith('sb_') ? {} : { Authorization: `Bearer ${SUPABASE_KEY}` })
});

async function supabase(pathname, { method = 'GET', headers = {}, body } = {}) {
  const res = await fetch(`${SUPABASE_URL.replace(/\/$/, '')}${pathname}`, {
    method,
    headers: { ...supabaseHeaders(), ...headers },
    body
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) {
    if (data?.code === '23505') throw httpError(409, 'Another post already uses that slug');
    if (data?.code === 'PGRST205' || data?.code === '42P01') {
      throw httpError(500, 'The posts table is missing in this Supabase project. Run supabase/schema.sql in Dashboard → SQL Editor (and check SUPABASE_URL points at that project), then reload.');
    }
    throw httpError(res.status, data?.message || data?.error || `Supabase error ${res.status}`);
  }
  return data;
}

const COLUMNS = 'id,slug,title,description,content_md,status,kind,project_date,project_date_precision,drafted_at,published_at,updated_at';
const json = { 'Content-Type': 'application/json', Prefer: 'return=representation' };
const pickPostFields = body => Object.fromEntries(POST_FIELDS.filter(k => k in body).map(k => [k, body[k]]));
const isUuid = id => /^[0-9a-f-]{36}$/i.test(id);
const isBlockKey = key => /^[a-z0-9]+([.-][a-z0-9]+)*$/.test(key);
const isSitePath = p => typeof p === 'string' && /^\/((blog\/)?[a-z0-9]+(-[a-z0-9]+)*)?$/.test(p);

const api = {
  'GET /api/health': async () => ({
    configured: Boolean(SUPABASE_URL && SUPABASE_KEY && !KEY_PROBLEM),
    siteUrl: SITE_URL.replace(/\/$/, ''),
    canRevalidate: Boolean(SITE_URL && REVALIDATE_SECRET)
  }),

  'GET /api/posts': () => supabase(`/rest/v1/posts?select=${COLUMNS}&order=updated_at.desc`),

  'POST /api/posts': async ({ body }) =>
    (await supabase(`/rest/v1/posts?select=${COLUMNS}`, { method: 'POST', headers: json, body: JSON.stringify(pickPostFields(body)) }))[0],

  'PATCH /api/posts/:id': async ({ id, body }) => {
    const rows = await supabase(`/rest/v1/posts?id=eq.${id}&select=${COLUMNS}`, { method: 'PATCH', headers: json, body: JSON.stringify(pickPostFields(body)) });
    if (!rows.length) throw httpError(404, 'Post not found');
    return rows[0];
  },

  // drafted / public / private / project date log, newest first (written by a trigger, see supabase/schema.sql)
  'GET /api/posts/:id/history': ({ id }) =>
    supabase(`/rest/v1/post_history?post_id=eq.${id}&select=event,old_value,new_value,changed_at&order=changed_at.desc,id.desc`),

  'DELETE /api/posts/:id': async ({ id }) => {
    await supabase(`/rest/v1/posts?id=eq.${id}`, { method: 'DELETE' });
    return { deleted: id };
  },

  'POST /api/images': async ({ url, req }) => {
    const type = req.headers['content-type'] || '';
    if (!type.startsWith('image/')) throw httpError(400, 'Only images can be uploaded');
    const bytes = await readBody(req, MAX_IMAGE_BYTES);
    const name = (url.searchParams.get('name') || 'image').toLowerCase().replace(/[^a-z0-9.]+/g, '-').slice(-80);
    const objectPath = `${new Date().toISOString().slice(0, 7)}/${Date.now()}-${name}`;
    await supabase(`/storage/v1/object/${BUCKET}/${objectPath}`, { method: 'POST', headers: { 'Content-Type': type }, body: bytes });
    return { url: `${SUPABASE_URL.replace(/\/$/, '')}/storage/v1/object/public/${BUCKET}/${objectPath}` };
  },

  // editable page text (site_blocks), saved by key and stamped with the page it lives on
  'GET /api/blocks': () => supabase('/rest/v1/site_blocks?select=key,content_md,path,updated_at&order=key'),

  'PUT /api/blocks/:id': async ({ id, body }) => {
    if (typeof body.content_md !== 'string') throw httpError(400, 'content_md is required');
    const row = { key: id, content_md: body.content_md, path: isSitePath(body.path) ? body.path : '/' };
    const rows = await supabase('/rest/v1/site_blocks?on_conflict=key&select=key,content_md,path,updated_at', {
      method: 'POST',
      headers: { ...json, Prefer: 'return=representation,resolution=merge-duplicates' },
      body: JSON.stringify(row)
    });
    return rows[0];
  },

  'GET /api/resume': async () => {
    const [file] = await supabase(`/storage/v1/object/list/${FILES_BUCKET}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prefix: '', search: RESUME_OBJECT, limit: 1 })
    });
    return file?.name === RESUME_OBJECT
      ? { uploaded: true, updated_at: file.updated_at, size: file.metadata?.size ?? null }
      : { uploaded: false };
  },

  // replaces site-files/resume.pdf in place, so the site's /resume link never changes
  'POST /api/resume': async ({ req }) => {
    if (req.headers['content-type'] !== 'application/pdf') throw httpError(400, 'Only PDFs can be uploaded');
    const bytes = await readBody(req, MAX_IMAGE_BYTES);
    if (bytes.subarray(0, 5).toString() !== '%PDF-') throw httpError(400, "That file isn't a valid PDF");
    await supabase(`/storage/v1/object/${FILES_BUCKET}/${RESUME_OBJECT}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/pdf', 'x-upsert': 'true', 'cache-control': 'max-age=60' },
      body: bytes
    });
    return { uploaded: true, updated_at: new Date().toISOString(), size: bytes.length };
  },

  // Why is the preview blank? Load the page the preview shows and look for what would stop
  // it appearing in a frame here. Only checks SITE_URL or the local dev server, never any other URL.
  'GET /api/site-check': async ({ url }) => {
    const source = url.searchParams.get('source') === 'live' ? 'live' : 'local';
    const base = source === 'live' && SITE_URL ? SITE_URL.replace(/\/$/, '') : 'http://localhost:3000';
    const pagePath = isSitePath(url.searchParams.get('path')) ? url.searchParams.get('path') : '/';
    const target = base + pagePath;
    const result = { source, url: target, siteUrlSet: Boolean(SITE_URL), reachable: false, status: null, problem: null };
    let res;
    try {
      res = await fetch(target, { redirect: 'manual', signal: AbortSignal.timeout(8000) });
    } catch (err) {
      const cause = err.cause?.code || err.name;
      result.problem = cause === 'ECONNREFUSED'
        ? `Nothing is running at ${base}.` + (base.includes('localhost:3000') ? ' Start the site with `npm run dev` from the repo root.' : '')
        : cause === 'TimeoutError' ? `${base} didn't answer within 8 seconds.`
        : `Couldn't load ${target}: ${cause || err.message}`;
      return result;
    }
    result.reachable = true;
    result.status = res.status;
    const location = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && location) {
      const to = new URL(location, target);
      if (to.origin !== new URL(base).origin) {
        result.problem = `${target} redirects to ${to.origin}${to.hostname.endsWith('vercel.com') ? ' (Vercel Deployment Protection: use your production domain as SITE_URL, or turn protection off for it)' : ''}. The preview can only show ${new URL(base).origin}.`;
        return result;
      }
    }
    if (res.status === 401 || res.status === 403) {
      result.problem = `${target} answered ${res.status}. If it's on Vercel, Deployment Protection may be on for that URL: use your production domain as SITE_URL.`;
      return result;
    }
    if (res.status >= 500) {
      result.problem = `${target} answered ${res.status} (a server error on the site — check its logs / the \`npm run dev\` terminal).`;
      return result;
    }
    const xfo = res.headers.get('x-frame-options');
    if (xfo) {
      result.problem = `${target} sends X-Frame-Options: ${xfo}, which stops it showing inside the admin.`;
      return result;
    }
    const ancestors = (res.headers.get('content-security-policy') || '').split(';').map(d => d.trim())
      .find(d => d.startsWith('frame-ancestors'));
    if (ancestors && !ancestors.includes('*') && !ancestors.includes(`127.0.0.1:${PORT}`)) {
      result.problem = `${target} only allows being framed by: ${ancestors.replace('frame-ancestors', '').trim() || 'nobody'}. It needs http://127.0.0.1:${PORT} (see next.config.js) — redeploy if that change isn't live yet.`;
    }
    return result;
  },

  'POST /api/revalidate': async ({ body }) => {
    if (!SITE_URL || !REVALIDATE_SECRET) return { skipped: true };
    const res = await fetch(`${SITE_URL.replace(/\/$/, '')}/api/revalidate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-revalidate-secret': REVALIDATE_SECRET },
      body: JSON.stringify({ paths: [...new Set(body.paths || [])] })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw httpError(502, data.error || `Site refresh failed (${res.status})`);
    return data;
  }
};

// --- HTTP plumbing ---

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > limit) { reject(httpError(413, 'Too large')); req.destroy(); }
      else chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function send(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

// Other websites open in your browser can't use this server: the Host check stops DNS
// rebinding, and the required custom header can't be sent cross-origin without a CORS
// preflight, which this server never approves.
function isTrustedRequest(req) {
  if (!ALLOWED_HOSTS.has(req.headers.host)) return false;
  const origin = req.headers.origin;
  if (origin && !ALLOWED_HOSTS.has(origin.replace(/^https?:\/\//, ''))) return false;
  return req.headers['x-blog-admin'] === '1';
}

async function handleApi(req, res, url) {
  if (!isTrustedRequest(req)) return send(res, 403, { error: 'Forbidden' });

  const segments = url.pathname.split('/');
  const id = segments[3];
  const routeKey = id && segments.length === 4 ? `${req.method} /api/${segments[2]}/:id`
    : id && segments.length === 5 ? `${req.method} /api/${segments[2]}/:id/${segments[4]}`
    : `${req.method} ${url.pathname}`;
  const route = api[routeKey];
  if (!route) return send(res, 404, { error: 'Not found' });
  if (id && !(segments[2] === 'blocks' ? isBlockKey(id) : isUuid(id))) return send(res, 400, { error: 'Bad id' });

  try {
    if (routeKey !== 'GET /api/health' && !(SUPABASE_URL && SUPABASE_KEY)) {
      throw httpError(500, 'Set SUPABASE_URL and SUPABASE_SECRET_KEY in admin/.env');
    }
    if (routeKey !== 'GET /api/health' && KEY_PROBLEM) throw httpError(500, KEY_PROBLEM);
    const isJson = (req.headers['content-type'] || '').startsWith('application/json');
    const body = isJson ? JSON.parse((await readBody(req, 5 * 1024 * 1024)).toString() || '{}') : {};
    send(res, 200, await route({ req, url, id, body }));
  } catch (err) {
    send(res, err.status || 500, { error: err.message });
  }
}

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2' };

function serveStatic(req, res, url) {
  const dist = path.join(ROOT, 'dist');
  let file = path.normalize(path.join(dist, decodeURIComponent(url.pathname)));
  if (!file.startsWith(dist + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    file = path.join(dist, 'index.html');
  }
  if (!fs.existsSync(file)) {
    res.writeHead(500, { 'Content-Type': 'text/plain' });
    return res.end('UI not built yet — run `npm run build` in admin/ (or use `npm run dev`)');
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
}

const server = http.createServer();
let vite;

server.on('request', (req, res) => {
  if (!ALLOWED_HOSTS.has(req.headers.host)) {
    res.writeHead(403);
    return res.end();
  }
  const url = new URL(req.url, `http://${req.headers.host}`);
  if (url.pathname.startsWith('/api/')) return handleApi(req, res, url);
  if (vite) return vite.middlewares(req, res);
  serveStatic(req, res, url);
});

if (DEV) {
  const { createServer } = await import('vite');
  vite = await createServer({ root: ROOT, server: { middlewareMode: true, hmr: { server } }, appType: 'spa' });
}

server.listen(PORT, HOST, () => {
  console.log(`Blog admin running at http://${HOST}:${PORT}${DEV ? ' (dev)' : ''}`);
});
