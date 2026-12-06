'use strict';

/**
 * BaixaTik — TikTok downloader (no watermark) + MP3 extractor
 * ------------------------------------------------------------------
 * Zero-dependency Node.js server.
 *
 *   node server.js            -> http://localhost:3000
 *   PORT=8080 node server.js  -> custom port
 *
 * Design notes
 * ------------
 * - Upstream parser is isolated in callUpstream() so it can be swapped
 *   for a self-hosted resolver without touching the rest of the app.
 * - Media is NEVER handed to the browser as a raw TikTok CDN URL.
 *   Every downloadable asset is registered server-side and exposed as an
 *   opaque id (/api/dl/:id), then streamed through this server. This keeps
 *   signed CDN links (which expire + are referer-locked) working, and stops
 *   the endpoint from becoming an open proxy.
 * - No database. In-memory cache only; safe to run behind pm2 / docker.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { URL } = require('url');
const { pipeline } = require('stream/promises');
const { Readable } = require('stream');

const PORT = Number(process.env.PORT || 3210);
const HOST = process.env.HOST || '127.0.0.1';
const PUBLIC_DIR = path.join(__dirname, 'public');

const UPSTREAM = process.env.UPSTREAM_API || 'https://www.tikwm.com/api/';
const PROXY_URL = process.env.PROXY_URL || '';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

/* ------------------------------------------------------------------ */
/* Optional outbound proxy                                             */
/* ------------------------------------------------------------------ */
/**
 * The upstream parser sits behind Cloudflare, which fingerprints the TLS
 * handshake. On networks where direct egress is blocked or flagged
 * (e.g. mainland China, or when Cloudflare challenges the datacenter IP),
 * route every outbound request through an HTTP proxy.
 *
 *   PROXY_URL=http://127.0.0.1:7890 node server.js
 *
 * On a normal overseas VPS you can leave it unset.
 *
 * IMPORTANT: Node's built-in global fetch and the npm `undici` package keep
 * SEPARATE connection dispatchers. Setting the dispatcher on one does not
 * affect the other — so we always route through undici's own fetch and pass
 * the agent explicitly. Otherwise half the requests silently bypass the proxy.
 */
let fetchImpl = globalThis.fetch;
let proxyDispatcher = null;

try {
  const undici = require('undici');
  fetchImpl = undici.fetch;
  if (PROXY_URL) {
    proxyDispatcher = new undici.ProxyAgent(PROXY_URL);
    console.log(`[proxy] outbound via ${PROXY_URL}`);
  }
} catch (e) {
  if (PROXY_URL) {
    console.warn('[proxy] undici unavailable, running WITHOUT proxy:', e.message);
  }
}

/** fetch with the shared dispatcher + sane defaults */
function netFetch(url, opts = {}) {
  const finalOpts = { ...opts };
  if (proxyDispatcher) finalOpts.dispatcher = proxyDispatcher;
  return fetchImpl(url, finalOpts);
}

const INFO_TTL = 10 * 60 * 1000; // cached parse result
const MEDIA_TTL = 30 * 60 * 1000; // download ticket lifetime

/* ------------------------------------------------------------------ */
/* Caches                                                              */
/* ------------------------------------------------------------------ */

const infoCache = new Map(); // key: tiktok url -> { data, exp }
const mediaStore = new Map(); // id -> { url, filename, mime, bytes, exp }

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of infoCache) if (v.exp < now) infoCache.delete(k);
  for (const [k, v] of mediaStore) if (v.exp < now) mediaStore.delete(k);
}, 60 * 1000).unref();

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

const TIKTOK_HOST = /(^|\.)tiktok\.com$/i;

function extractTikTokUrl(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text) return null;
  const m = text.match(/https?:\/\/[^\s"'<>]+/i);
  if (!m) return null;
  try {
    const u = new URL(m[0]);
    if (!TIKTOK_HOST.test(u.hostname)) return null;
    return u.toString();
  } catch {
    return null;
  }
}

function absUrl(u) {
  if (!u) return null;
  if (u.startsWith('http')) return u;
  return 'https://www.tikwm.com' + (u.startsWith('/') ? '' : '/') + u;
}

function safeName(input) {
  return String(input || 'tiktok')
    .replace(/[\\/:*?"<>|\r\n\t]+/g, '_')
    .slice(0, 60)
    .trim() || 'tiktok';
}

function registerMedia(url, filename, mime, bytes, opts) {
  const id = crypto.randomBytes(9).toString('base64url');
  const o = opts || {};
  mediaStore.set(id, {
    url,
    filename,
    mime,
    bytes: Number(bytes) || 0,
    kind: o.kind || 'file', // file | image
    disposition: o.disposition || 'attachment', // attachment | inline
    exp: Date.now() + MEDIA_TTL,
  });
  return { id, filename, mime, bytes: Number(bytes) || 0 };
}

function contentDisposition(name) {
  const ascii = name.replace(/[^\x20-\x7E]/g, '_').replace(/"/g, '');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

function json(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readJsonBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('payload_too_large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('invalid_json'));
      }
    });
    req.on('error', reject);
  });
}

/* ------------------------------------------------------------------ */
/* Rate limit (per IP, sliding window)                                 */
/* ------------------------------------------------------------------ */

const hits = new Map();

function rateLimited(ip, limit, windowMs) {
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter((t) => now - t < windowMs);
  arr.push(now);
  hits.set(ip, arr);
  return arr.length > limit;
}

/* ------------------------------------------------------------------ */
/* Upstream parser                                                     */
/* ------------------------------------------------------------------ */

async function callUpstream(tiktokUrl) {
  const target = UPSTREAM + '?url=' + encodeURIComponent(tiktokUrl) + '&hd=1';
  const res = await netFetch(target, {
    headers: {
      'User-Agent': UA,
      Referer: 'https://www.tikwm.com/',
      Accept: 'application/json, text/plain, */*',
    },
    signal: AbortSignal.timeout(25000),
  });
  if (!res.ok) throw new Error('upstream_http_' + res.status);

  const bodyText = await res.text();
  let parsed;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    throw new Error('upstream_bad_json');
  }
  if (parsed.code !== 0 || !parsed.data) {
    throw new Error(parsed.msg || 'parse_failed');
  }
  return parsed.data;
}

function buildInfo(d) {
  const author = d.author || {};
  const music = d.music_info || {};
  const videoId = safeName(d.id || 'tiktok');

  const sdUrl = absUrl(d.play);
  const hdUrl = absUrl(d.hdplay);
  const audioUrl = absUrl(d.music) || absUrl(music.play);
  const images = Array.isArray(d.images) && d.images.length ? d.images.map(absUrl).filter(Boolean) : null;

  const video = {};
  if (sdUrl) {
    video.sd = registerMedia(sdUrl, `${videoId}_SD.mp4`, 'video/mp4', d.size);
  }
  if (hdUrl && hdUrl !== sdUrl) {
    video.hd = registerMedia(hdUrl, `${videoId}_HD.mp4`, 'video/mp4', d.hd_size);
  }
  if (!video.hd && !video.sd && !images) {
    throw new Error('no_media_found');
  }

  let audio = null;
  if (audioUrl) {
    const musicName = safeName(music.title ? music.title.split(' - ')[0] : 'audio');
    audio = registerMedia(audioUrl, `${videoId}_${musicName}.mp3`, 'audio/mpeg', 0);
  }

  /* Cover + avatar are proxied too: TikTok image CDN is referer-locked and
     the signed URLs expire, so a bare <img src="cdn..."> breaks silently. */
  let cover = null;
  if (d.cover) {
    cover = registerMedia(absUrl(d.cover), `${videoId}_cover.jpg`, 'image/jpeg', 0, {
      kind: 'image',
      disposition: 'inline',
    });
  }

  let avatar = null;
  if (author.avatar) {
    avatar = registerMedia(absUrl(author.avatar), 'avatar.jpg', 'image/jpeg', 0, {
      kind: 'image',
      disposition: 'inline',
    });
  }

  return {
    id: d.id || null,
    title: d.title || music.title || '',
    cover: cover ? '/api/dl/' + cover.id : null,
    duration: Number(d.duration) || 0,
    created: Number(d.create_time) || 0,
    author: {
      nickname: author.nickname || '',
      username: author.unique_id || '',
      avatar: avatar ? '/api/dl/' + avatar.id : null,
    },
    musicTitle: music.title || '',
    video,
    audio,
    images,
  };
}

/* ------------------------------------------------------------------ */
/* Routes                                                              */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/* Page routing                                                        */
/* ------------------------------------------------------------------ */
/* Explicit route table — no catch-all SPA fallback, so every URL maps
   to exactly one page (critical for SEO: a missing page must 404, not
   silently render the homepage). */
const PAGE_ROUTES = {
  '/': 'index.html',
  '/pt/salvar-video-tiktok': 'pt/salvar-video-tiktok.html',
  '/pt/download-tiktok-mp3': 'pt/download-tiktok-mp3.html',
};

/* Legacy / alternate paths -> 301 to the canonical one */
const LEGACY_REDIRECTS = {
  '/pt': '/',
  '/pt/': '/',
  '/salvar-video-tiktok': '/pt/salvar-video-tiktok',
  '/salvar-video-tiktok/': '/pt/salvar-video-tiktok',
  '/download-tiktok-mp3': '/pt/download-tiktok-mp3',
  '/download-tiktok-mp3/': '/pt/download-tiktok-mp3',
  '/pt/salvar-video-tiktok/': '/pt/salvar-video-tiktok',
  '/pt/download-tiktok-mp3/': '/pt/download-tiktok-mp3',
  '/index.html': '/',
};

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
};

function notFound(res) {
  const body =
    '<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta name="robots" content="noindex"><title>Página não encontrada — tik2mp4</title>' +
    '<style>body{background:#08080b;color:#f4f4f7;font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;' +
    'display:grid;place-items:center;min-height:100vh;margin:0;text-align:center;padding:24px}' +
    'h1{font-size:64px;margin:0 0 8px;letter-spacing:-.04em;color:#ff3b5c}' +
    'p{color:#8b8b99;margin:0 0 24px}a{display:inline-block;padding:12px 24px;border-radius:12px;' +
    'background:#ff3b5c;color:#fff;text-decoration:none;font-weight:600}</style></head>' +
    '<body><div><h1>404</h1><p>Essa página não existe.</p><a href="/">Voltar ao início</a></div></body></html>';
  res.writeHead(404, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function serveStatic(req, res, pathname) {
  // canonical page routes
  if (Object.prototype.hasOwnProperty.call(LEGACY_REDIRECTS, pathname)) {
    res.writeHead(301, { Location: LEGACY_REDIRECTS[pathname], 'Cache-Control': 'public, max-age=86400' });
    return res.end();
  }

  if (Object.prototype.hasOwnProperty.call(PAGE_ROUTES, pathname)) {
    const target = path.join(PUBLIC_DIR, PAGE_ROUTES[pathname]);
    return fs.stat(target, (err, st) => {
      if (err || !st.isFile()) return notFound(res);
      res.writeHead(200, {
        'Content-Type': MIME['.html'],
        'Content-Length': st.size,
        'Cache-Control': 'no-cache',
      });
      fs.createReadStream(target).pipe(res);
    });
  }

  // static assets
  let rel;
  try {
    rel = decodeURIComponent(pathname);
  } catch {
    return notFound(res);
  }

  const target = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!target.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }

  fs.stat(target, (err, st) => {
    if (err || !st.isFile()) return notFound(res);
    const ext = path.extname(target).toLowerCase();
    const isAsset = /\.(css|js|png|jpe?g|svg|webp|ico|woff2)$/i.test(ext);
    if (!isAsset && ext !== '.txt' && ext !== '.xml') return notFound(res);
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': st.size,
      'Cache-Control': isAsset ? 'public, max-age=604800' : 'public, max-age=3600',
    });
    fs.createReadStream(target).pipe(res);
  });
}

async function handleInfo(req, res, ip) {
  if (rateLimited(ip, 20, 60 * 1000)) {
    return json(res, 429, { ok: false, error: 'rate_limited', message: 'Muitas solicitações. Aguarde um minuto.' });
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch (e) {
    return json(res, 400, { ok: false, error: e.message });
  }

  const url = extractTikTokUrl(body.url || '');
  if (!url) {
    return json(res, 400, { ok: false, error: 'invalid_url', message: 'Cole um link válido do TikTok.' });
  }

  const cached = infoCache.get(url);
  if (cached && cached.exp > Date.now()) {
    return json(res, 200, { ok: true, cached: true, result: cached.data });
  }

  try {
    const raw = await callUpstream(url);
    const data = buildInfo(raw);
    infoCache.set(url, { data, exp: Date.now() + INFO_TTL });
    return json(res, 200, { ok: true, cached: false, result: data });
  } catch (e) {
    const msg = String(e && e.message ? e.message : e);
    const friendly =
      msg === 'no_media_found'
        ? 'Não conseguimos encontrar mídia neste link. Verifique se o vídeo é público.'
        : 'Não foi possível processar o link. Tente novamente em alguns segundos.';
    console.error('[info] fail', url, msg);
    return json(res, 502, { ok: false, error: msg, message: friendly });
  }
}

async function handleDownload(req, res, id) {
  const media = mediaStore.get(id);
  if (!media || media.exp < Date.now()) {
    return json(res, 404, { ok: false, error: 'expired', message: 'Link expirado. Processe novamente.' });
  }

  let upstream;
  try {
    upstream = await netFetch(media.url, {
      headers: { 'User-Agent': UA, Referer: 'https://www.tiktok.com/' },
      signal: AbortSignal.timeout(180000),
    });
  } catch (e) {
    console.error('[dl] fetch failed', media.url.slice(0, 80), e.message);
    return json(res, 502, { ok: false, error: 'fetch_failed' });
  }

  if (!upstream.ok || !upstream.body) {
    return json(res, 502, { ok: false, error: 'media_http_' + upstream.status });
  }

  /* Guard: some egress paths / CDN edges answer with a tiny placeholder
     body (a few bytes, wrong content type) instead of the real media.
     Never hand that to the user as if it were the video. */
  const upType = (upstream.headers.get('content-type') || '').toLowerCase();
  const upLen = Number(upstream.headers.get('content-length') || 0);
  const wantsVideo = (media.mime || '').startsWith('video/');
  const isImage = media.kind === 'image';

  if (!isImage && upLen > 0 && upLen < 2048) {
    console.error('[dl] suspicious tiny body', upLen, upType, 'for', media.filename);
    try { await upstream.body.cancel(); } catch {}
    return json(res, 502, {
      ok: false,
      error: 'bad_upstream_body',
      message: 'O servidor de origem devolveu um arquivo inválido. Tente novamente.',
    });
  }
  if (wantsVideo && upType && !upType.startsWith('video/') && !upType.includes('octet-stream')) {
    console.error('[dl] unexpected content-type', upType, 'for', media.filename);
    try { await upstream.body.cancel(); } catch {}
    return json(res, 502, { ok: false, error: 'bad_content_type' });
  }

  const len = upstream.headers.get('content-length');
  const contentType = isImage && upType
    ? upType
    : (media.mime || upType || 'application/octet-stream');

  const headers = {
    'Content-Type': contentType,
    'Cache-Control': media.disposition === 'inline' ? 'public, max-age=3600' : 'no-store',
    'X-Content-Type-Options': 'nosniff',
  };
  if (media.disposition === 'inline') {
    headers['Content-Disposition'] = 'inline';
  } else {
    headers['Content-Disposition'] = contentDisposition(media.filename);
  }
  if (len) headers['Content-Length'] = len;

  res.writeHead(200, headers);
  try {
    await pipeline(Readable.fromWeb(upstream.body), res);
  } catch (e) {
    // client aborted or upstream broke mid-stream
    res.destroy();
  }
}

/* ------------------------------------------------------------------ */
/* Server                                                              */
/* ------------------------------------------------------------------ */

const server = http.createServer(async (req, res) => {
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').toString().split(',')[0].trim();
  let pathname = '/';
  try {
    const u = new URL(req.url, 'http://localhost');
    pathname = u.pathname;
  } catch {
    res.writeHead(400);
    return res.end('Bad request');
  }

  // CORS (useful if the frontend is hosted separately)
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }

  if (pathname === '/api/info' && req.method === 'POST') {
    return handleInfo(req, res, ip);
  }

  const dlMatch = pathname.match(/^\/api\/dl\/([A-Za-z0-9_-]{6,32})$/);
  if (dlMatch && req.method === 'GET') {
    return handleDownload(req, res, dlMatch[1]);
  }

  if (pathname === '/api/health') {
    return json(res, 200, { ok: true, uptime: process.uptime(), media: mediaStore.size, cache: infoCache.size });
  }

  if (pathname.startsWith('/api/')) {
    return json(res, 404, { ok: false, error: 'not_found' });
  }

  return serveStatic(req, res, pathname);
});

server.listen(PORT, HOST, () => {
  console.log(`BaixaTik running on http://localhost:${PORT}`);
  console.log(`Upstream: ${UPSTREAM}`);
});

process.on('SIGINT', () => {
  server.close(() => process.exit(0));
});
