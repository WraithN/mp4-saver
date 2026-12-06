/**
 * tik2mp4 — Cloudflare Worker
 * ------------------------------------------------------------------
 * Port of the original Node.js server to Workers:
 *   - static pages are served from Workers Assets (public/)
 *   - /api/info + /api/dl/:id are handled here
 *   - download tickets / parse cache / rate limits live in a Durable
 *     Object so they survive isolate recycling and work across colos.
 */

const INFO_TTL = 10 * 60 * 1000;
const MEDIA_TTL = 30 * 60 * 1000;
const TIKTOK_HOST = /(^|\.)tiktok\.com$/i;

const PAGE_ROUTES = {
  '/': 'index.html',
  '/pt/salvar-video-tiktok': 'pt/salvar-video-tiktok.html',
  '/pt/download-tiktok-mp3': 'pt/download-tiktok-mp3.html',
};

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

const NOT_FOUND_HTML = `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>Página não encontrada — tik2mp4</title>
<style>body{background:#08080b;color:#f4f4f7;font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;text-align:center;padding:24px}h1{font-size:64px;margin:0 0 8px;letter-spacing:-.04em;color:#ff3b5c}p{color:#8b8b99;margin:0 0 24px}a{display:inline-block;padding:12px 24px;border-radius:12px;background:#ff3b5c;color:#fff;text-decoration:none;font-weight:600}</style></head>
<body><div><h1>404</h1><p>Essa página não existe.</p><a href="/">Voltar ao início</a></div></body></html>`;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

/* ------------------------------------------------------------------ */
/* Durable Object: shared state                                        */
/* ------------------------------------------------------------------ */

export class Tik2mp4State {
  constructor(state) {
    this.state = state;
  }

  async fetch(request) {
    let payload;
    try {
      payload = await request.json();
    } catch {
      return doJson({ ok: false, error: 'bad_json' }, 400);
    }

    const { action } = payload;
    const store = this.state.storage;

    switch (action) {
      case 'registerMedia': {
        const entries = {};
        for (const item of payload.items || []) {
          entries['media:' + item.id] = item;
        }
        if (Object.keys(entries).length) await store.put(entries);
        return doJson({ ok: true });
      }

      case 'getMedia': {
        const media = await store.get('media:' + payload.id);
        if (!media || media.exp < Date.now()) {
          if (media) await store.delete('media:' + payload.id);
          return doJson(null);
        }
        return doJson(media);
      }

      case 'getCache': {
        const cached = await store.get('cache:' + payload.key);
        if (!cached || cached.exp < Date.now()) {
          if (cached) await store.delete('cache:' + payload.key);
          return doJson(null);
        }
        return doJson(cached.data);
      }

      case 'setCache': {
        await store.put('cache:' + payload.key, { data: payload.data, exp: payload.exp });
        return doJson({ ok: true });
      }

      case 'rateLimit': {
        const key = 'rate:' + payload.ip;
        const now = Date.now();
        const hits = ((await store.get(key)) || []).filter((t) => now - t < payload.windowMs);
        hits.push(now);
        await store.put(key, hits);
        return doJson({ limited: hits.length > payload.limit });
      }

      case 'stats': {
        const { keys } = await store.list();
        let media = 0;
        let cache = 0;
        for (const k of keys) {
          if (k.name.startsWith('media:')) media++;
          else if (k.name.startsWith('cache:')) cache++;
        }
        return doJson({ media, cache });
      }

      default:
        return doJson({ ok: false, error: 'unknown_action' }, 400);
    }
  }
}

function doJson(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

function stateStub(env) {
  return env.STATE.get(env.STATE.idFromName('global'));
}

async function stateCall(env, payload) {
  const res = await stateStub(env).fetch('https://state/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return res.json();
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function json(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...CORS,
    },
  });
}

function notFound() {
  return new Response(NOT_FOUND_HTML, {
    status: 404,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

function redirect(location) {
  return new Response(null, {
    status: 301,
    headers: { Location: location, 'Cache-Control': 'public, max-age=86400' },
  });
}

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

function newId() {
  return crypto.randomUUID().replace(/-/g, '').slice(0, 12);
}

function contentDisposition(name) {
  const ascii = name.replace(/[^\x20-\x7E]/g, '_').replace(/"/g, '');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

async function fetchWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/* ------------------------------------------------------------------ */
/* Upstream + result builder                                           */
/* ------------------------------------------------------------------ */

async function callUpstream(env, tiktokUrl) {
  const target = env.UPSTREAM_API + '?url=' + encodeURIComponent(tiktokUrl) + '&hd=1';
  const res = await fetchWithTimeout(target, {
    headers: {
      'User-Agent': env.UA,
      Referer: 'https://www.tikwm.com/',
      Accept: 'application/json, text/plain, */*',
    },
  }, 25000);

  if (!res.ok) throw new Error('upstream_http_' + res.status);

  let parsed;
  try {
    parsed = await res.json();
  } catch {
    throw new Error('upstream_bad_json');
  }
  if (parsed.code !== 0 || !parsed.data) {
    throw new Error(parsed.msg || 'parse_failed');
  }
  return parsed.data;
}

async function buildInfo(env, d) {
  const author = d.author || {};
  const music = d.music_info || {};
  const videoId = safeName(d.id || 'tiktok');
  const items = [];

  function register(url, filename, mime, bytes, opts = {}) {
    const id = newId();
    const item = {
      id,
      url,
      filename,
      mime,
      bytes: Number(bytes) || 0,
      kind: opts.kind || 'file',
      disposition: opts.disposition || 'attachment',
      exp: Date.now() + MEDIA_TTL,
    };
    items.push(item);
    return { id, filename, mime, bytes: item.bytes };
  }

  const sdUrl = absUrl(d.play);
  const hdUrl = absUrl(d.hdplay);
  const audioUrl = absUrl(d.music) || absUrl(music.play);
  const images = Array.isArray(d.images) && d.images.length ? d.images.map(absUrl).filter(Boolean) : null;

  const video = {};
  if (sdUrl) video.sd = register(sdUrl, `${videoId}_SD.mp4`, 'video/mp4', d.size);
  if (hdUrl && hdUrl !== sdUrl) video.hd = register(hdUrl, `${videoId}_HD.mp4`, 'video/mp4', d.hd_size);
  if (!video.hd && !video.sd && !images) throw new Error('no_media_found');

  let audio = null;
  if (audioUrl) {
    const musicName = safeName(music.title ? music.title.split(' - ')[0] : 'audio');
    audio = register(audioUrl, `${videoId}_${musicName}.mp3`, 'audio/mpeg', 0);
  }

  let cover = null;
  if (d.cover) {
    cover = register(absUrl(d.cover), `${videoId}_cover.jpg`, 'image/jpeg', 0, {
      kind: 'image',
      disposition: 'inline',
    });
  }

  let avatar = null;
  if (author.avatar) {
    avatar = register(absUrl(author.avatar), 'avatar.jpg', 'image/jpeg', 0, {
      kind: 'image',
      disposition: 'inline',
    });
  }

  await stateCall(env, { action: 'registerMedia', items });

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
/* Route handlers                                                      */
/* ------------------------------------------------------------------ */

async function handleInfo(request, env) {
  const ip =
    request.headers.get('cf-connecting-ip') ||
    (request.headers.get('x-forwarded-for') || '').split(',')[0].trim() ||
    'unknown';

  const { limited } = await stateCall(env, {
    action: 'rateLimit',
    ip,
    limit: 20,
    windowMs: 60 * 1000,
  });
  if (limited) {
    return json({ ok: false, error: 'rate_limited', message: 'Muitas solicitações. Aguarde um minuto.' }, 429);
  }

  let body;
  try {
    const text = await request.text();
    if (text.length > 64 * 1024) throw new Error('payload_too_large');
    body = text ? JSON.parse(text) : {};
  } catch (e) {
    return json({ ok: false, error: e.message || 'invalid_json' }, 400);
  }

  const url = extractTikTokUrl(body.url || '');
  if (!url) {
    return json({ ok: false, error: 'invalid_url', message: 'Cole um link válido do TikTok.' }, 400);
  }

  const cached = await stateCall(env, { action: 'getCache', key: url });
  if (cached) return json({ ok: true, cached: true, result: cached });

  try {
    const raw = await callUpstream(env, url);
    const data = await buildInfo(env, raw);
    await stateCall(env, {
      action: 'setCache',
      key: url,
      data,
      exp: Date.now() + INFO_TTL,
    });
    return json({ ok: true, cached: false, result: data });
  } catch (e) {
    const msg = String(e && e.message ? e.message : e);
    const friendly =
      msg === 'no_media_found'
        ? 'Não conseguimos encontrar mídia neste link. Verifique se o vídeo é público.'
        : 'Não foi possível processar o link. Tente novamente em alguns segundos.';
    console.error('[info] fail', url, msg);
    return json({ ok: false, error: msg, message: friendly }, 502);
  }
}

async function handleDownload(request, env, id) {
  const media = await stateCall(env, { action: 'getMedia', id });
  if (!media) {
    return json({ ok: false, error: 'expired', message: 'Link expirado. Processe novamente.' }, 404);
  }

  let upstream;
  try {
    upstream = await fetchWithTimeout(media.url, {
      headers: { 'User-Agent': env.UA, Referer: 'https://www.tiktok.com/' },
    }, 180000);
  } catch (e) {
    console.error('[dl] fetch failed', media.url.slice(0, 80), e.message);
    return json({ ok: false, error: 'fetch_failed' }, 502);
  }

  if (!upstream.ok || !upstream.body) {
    return json({ ok: false, error: 'media_http_' + upstream.status }, 502);
  }

  const upType = (upstream.headers.get('content-type') || '').toLowerCase();
  const upLen = Number(upstream.headers.get('content-length') || 0);
  const wantsVideo = (media.mime || '').startsWith('video/');
  const isImage = media.kind === 'image';

  if (!isImage && upLen > 0 && upLen < 2048) {
    return json({
      ok: false,
      error: 'bad_upstream_body',
      message: 'O servidor de origem devolveu um arquivo inválido. Tente novamente.',
    }, 502);
  }
  if (wantsVideo && upType && !upType.startsWith('video/') && !upType.includes('octet-stream')) {
    return json({ ok: false, error: 'bad_content_type' }, 502);
  }

  const contentType = isImage && upType ? upType : (media.mime || upType || 'application/octet-stream');
  const headers = {
    'Content-Type': contentType,
    'Cache-Control': media.disposition === 'inline' ? 'public, max-age=3600' : 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Disposition': media.disposition === 'inline' ? 'inline' : contentDisposition(media.filename),
    ...CORS,
  };
  const len = upstream.headers.get('content-length');
  if (len) headers['Content-Length'] = len;

  return new Response(upstream.body, { status: 200, headers });
}

async function serveAsset(request, env, pathname) {
  if (Object.prototype.hasOwnProperty.call(LEGACY_REDIRECTS, pathname)) {
    return redirect(LEGACY_REDIRECTS[pathname]);
  }

  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return notFound();
  }

  const isPage = Object.prototype.hasOwnProperty.call(PAGE_ROUTES, pathname);
  const ext = (decoded.match(/\.[a-z0-9]+$/i) || [''])[0].toLowerCase();
  const isAsset = /\.(css|js|png|jpe?g|svg|webp|ico|woff2|txt|xml)$/i.test(ext);
  if (!isPage && !isAsset) return notFound();

  // Workers Assets serves clean URLs directly (e.g. /pt/foo -> foo.html).
  // Asking for the .html file explicitly would trigger a 307 back to the
  // clean URL, so always forward the original request path.
  const res = await env.ASSETS.fetch(request);
  if (res.status === 404) return notFound();
  return res;
}

/* ------------------------------------------------------------------ */
/* Worker entry                                                        */
/* ------------------------------------------------------------------ */

export default {
  async fetch(request, env) {
    let pathname;
    try {
      pathname = new URL(request.url).pathname;
    } catch {
      return new Response('Bad request', { status: 400 });
    }

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS });
    }

    if (pathname === '/api/info' && request.method === 'POST') {
      return handleInfo(request, env);
    }

    const dlMatch = pathname.match(/^\/api\/dl\/([A-Za-z0-9_-]{6,32})$/);
    if (dlMatch && request.method === 'GET') {
      return handleDownload(request, env, dlMatch[1]);
    }

    if (pathname === '/api/health') {
      let stats = { media: 0, cache: 0 };
      try {
        stats = await stateCall(env, { action: 'stats' });
      } catch {}
      return json({ ok: true, now: Date.now(), ...stats });
    }

    if (pathname.startsWith('/api/')) {
      return json({ ok: false, error: 'not_found' }, 404);
    }

    return serveAsset(request, env, pathname);
  },
};
