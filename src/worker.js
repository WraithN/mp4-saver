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
  '/pt/baixar-foto-tiktok': 'pt/baixar-foto-tiktok.html',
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
  // Assets 走干净链接，显式带上 .html 会 404，这里补 301 保住老外链
  '/pt/salvar-video-tiktok.html': '/pt/salvar-video-tiktok',
  '/pt/download-tiktok-mp3.html': '/pt/download-tiktok-mp3',
  '/salvar-video-tiktok.html': '/pt/salvar-video-tiktok',
  '/download-tiktok-mp3.html': '/pt/download-tiktok-mp3',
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

      /**
       * 固定窗口配额。返回剩余量与重置时间，便于给 Retry-After。
       * 用 {c, r} 存计数，比时间戳数组省存储，且窗口结束后自动重置。
       */
      case 'quota': {
        const key = 'q:' + payload.key;
        const now = Date.now();
        const cur = await store.get(key);
        const limit = Number(payload.limit) || 0;
        const windowMs = Number(payload.windowMs) || 60000;

        if (!cur || cur.r <= now) {
          const next = { c: 1, r: now + windowMs };
          await store.put(key, next);
          return doJson({ limited: false, used: 1, limit, resetAt: next.r });
        }
        if (cur.c >= limit) {
          return doJson({ limited: true, used: cur.c, limit, resetAt: cur.r });
        }
        cur.c += 1;
        await store.put(key, cur);
        return doJson({ limited: false, used: cur.c, limit, resetAt: cur.r });
      }

      case 'stats': {
        const entries = await store.list();
        let media = 0;
        let cache = 0;
        // list() 返回 Map，直接 for...of 拿到的是 [key, value] 二元组
        for (const entry of entries) {
          const name = Array.isArray(entry) ? entry[0] : entry.name;
          if (!name) continue;
          if (name.startsWith('media:')) media++;
          else if (name.startsWith('cache:')) cache++;
        }
        return doJson({ media, cache });
      }

      case 'getCookie': {
        const rec = await store.get('auth:cookie');
        return doJson(rec || null);
      }

      case 'setCookie': {
        await store.put('auth:cookie', payload.value);
        return doJson({ ok: true });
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
/* Rate limiting                                                       */
/* ------------------------------------------------------------------ */

/**
 * 只认 Cloudflare 注入的 cf-connecting-ip。
 * 不用 X-Forwarded-For：那是请求方可以随便写的，用它做配额等于没有。
 */
function clientIp(request) {
  return request.headers.get('cf-connecting-ip') || 'unknown';
}

function num(env, name, fallback) {
  const v = Number(env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

async function checkQuota(env, key, limit, windowMs) {
  try {
    return await stateCall(env, { action: 'quota', key, limit, windowMs });
  } catch (e) {
    // 状态服务异常时不阻断业务，只记日志
    console.error('[quota] state error', String(e && e.message ? e.message : e));
    return { limited: false };
  }
}

/**
 * 来源校验（可选）。开启后只接受白名单内站点发起的浏览器请求，
 * 挡住别的站直接嵌你的接口。挡不住脚本，脚本本来就不用带来源。
 */
function originAllowed(request, env) {
  if (String(env.ENFORCE_ORIGIN || 'false') !== 'true') return true;
  const src = request.headers.get('Origin') || request.headers.get('Referer') || '';
  if (!src) return true;
  try {
    const host = new URL(src).host;
    const allow = String(env.ALLOWED_ORIGINS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    return allow.includes(host);
  } catch {
    return false;
  }
}

function tooMany(result, message) {  const retry = result && result.resetAt ? Math.max(1, Math.ceil((result.resetAt - Date.now()) / 1000)) : 60;
  return new Response(
    JSON.stringify({ ok: false, error: 'rate_limited', message, retryAfter: retry }),
    {
      status: 429,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Retry-After': String(retry),
        ...CORS,
      },
    }
  );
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

const COOKIE_TTL = 7 * 24 * 60 * 60 * 1000;

function pickSetCookie(res) {
  try {
    if (!res || !res.headers) return [];
    const multi = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    if (multi && multi.length) return multi;
    const single = res.headers.get('set-cookie');
    return single ? [single] : [];
  } catch {
    return [];
  }
}

function mergeCookieString(prev, list) {
  const jar = {};
  for (const c of list) {
    const kv = String(c).split(';')[0];
    const i = kv.indexOf('=');
    if (i > 0) jar[kv.slice(0, i).trim()] = kv.slice(i + 1).trim();
  }
  if (prev) {
    for (const p of prev.split('; ')) {
      const i = p.indexOf('=');
      if (i > 0) {
        const k = p.slice(0, i);
        if (!jar[k]) jar[k] = p.slice(i + 1);
      }
    }
  }
  return Object.entries(jar)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

/**
 * 会话 cookie。
 * 媒体文件由源站 CDN 校验，必须与解析页面属于同一会话，
 * 否则一律 403（只带 UA/Referer 不够）。
 */
async function ensureCookies(env, force = false) {
  if (!force) {
    const rec = await stateCall(env, { action: 'getCookie' }).catch(() => null);
    if (rec && rec.str && Date.now() - rec.at < COOKIE_TTL) return rec.str;
  }

  const home = await fetchWithTimeout('https://www.tiktok.com/', {
    headers: { 'User-Agent': env.UA, 'Accept-Language': 'en-US,en;q=0.9' },
    redirect: 'follow',
  }, 20000);

  const list = pickSetCookie(home);
  if (!list.length) return null;

  const prev = await stateCall(env, { action: 'getCookie' }).catch(() => null);
  const str = mergeCookieString(prev && prev.str, list);
  if (!str) return null;

  await stateCall(env, { action: 'setCookie', value: { str, at: Date.now() } }).catch(() => {});
  return str;
}

async function refreshCookies(env, res) {
  try {
    const list = pickSetCookie(res);
    if (!list.length) return;
    const prev = await stateCall(env, { action: 'getCookie' }).catch(() => null);
    const str = mergeCookieString(prev && prev.str, list);
    if (str) await stateCall(env, { action: 'setCookie', value: { str, at: Date.now() } }).catch(() => {});
  } catch {
    /* ignore */
  }
}

function parseUniversal(html) {
  const m = html.match(/<script[^>]+id="__UNIVERSAL_DATA_FOR_REHYDRATION__"[^>]*>([\s\S]*?)<\/script>/);
  if (!m) return null;
  try {
    return JSON.parse(m[1]);
  } catch {
    return null;
  }
}

function resolutionOf(gear) {
  const m = String(gear || '').match(/(\d{3,4})/);
  return m ? Number(m[1]) : 0;
}

/**
 * 直连解析：读页面内嵌数据，不依赖任何第三方额度与签名。
 * 返回值刻意对齐上游字段名，这样 buildInfo() 一行都不用改。
 */
async function parseByPage(env, tiktokUrl) {
  const cookies = await ensureCookies(env);

  const headers = {
    'User-Agent': env.UA,
    'Accept-Language': 'en-US,en;q=0.9',
    'Cache-Control': 'no-cache',
  };
  if (cookies) headers.Cookie = cookies;

  // 图片帖的 /photo/ 页面不给 SSR 详情，直接用 /video/ 路径取
  const candidates = tiktokUrl.includes('/photo/')
    ? [tiktokUrl.replace('/photo/', '/video/'), tiktokUrl]
    : [tiktokUrl];

  const diag = [];
  let item = null;

  for (const candidate of candidates) {
    // 加随机参数，避免命中边缘缓存（缓存页不带 set-cookie，会造成会话错配）
    const sep = candidate.includes('?') ? '&' : '?';
    const res = await fetchWithTimeout(
      candidate + sep + '_r=' + Date.now().toString(36),
      { headers },
      25000
    );

    const html = await res.text();
    await refreshCookies(env, res);

    console.log('[resolve] self', new URL(candidate).pathname.slice(0, 40), 'status=' + res.status, 'cookie=' + !!cookies, 'len=' + html.length);

    if (html.includes('id="cs"') || html.includes('Just a moment')) {
      throw new Error('waf_challenge');
    }

    const data = parseUniversal(html);
    const scope = (data && data.__DEFAULT_SCOPE__) || {};
    const vd = scope['webapp.video-detail'] || scope['webapp.reflow.video.detail'];

    diag.push(
      new URL(candidate).pathname.slice(-12) + '=' + Object.keys(scope).join('|') + '/st' + res.status
    );

    if (vd && (!vd.statusCode || vd.statusCode === 0) && vd.itemInfo && vd.itemInfo.itemStruct) {
      item = vd.itemInfo.itemStruct;
      break;
    }
  }

  if (!item) throw new Error('detail_missing');

  console.log('[resolve] picked', diag.join(' ;; '));

  const v = item.video || {};
  const author = item.author || {};
  const music = item.music || {};

  const imagePost = item.imagePost || {};
  const images = ((item.imagePost && item.imagePost.images) || [])
    .map((x) => {
      const u = x.imageURL || {};
      const list = Array.isArray(u.urlList) ? u.urlList : [];
      return (
        list[0] ||
        u.url ||
        (x.displayImage && x.displayImage.url) ||
        (x.ownerWatermarkImage && x.ownerWatermarkImage.url) ||
        ''
      );
    })
    .filter(Boolean);

  const variants = ((v.bitrateInfo || []) || [])
    .map((x) => ({
      gear: x.GearName,
      res: resolutionOf(x.GearName) || (x.PlayAddr && x.PlayAddr.Height) || 0,
      url: (x.PlayAddr && x.PlayAddr.UrlList && x.PlayAddr.UrlList[0]) || '',
    }))
    .filter((x) => x.url)
    .sort((a, b) => b.res - a.res);

  const hd = variants.length ? variants[0].url : v.playAddr || '';
  const sd = variants.length ? variants[variants.length - 1].url : v.playAddr || '';

  if (!hd && !images.length) {
    throw new Error('no_media_found');
  }

  return {
    id: item.id || '',
    title: item.desc || '',
    cover: v.cover || v.originCover || imagePost.cover || images[0] || '',
    duration: Number(v.duration) || 0,
    create_time: Number(item.createTime) || 0,
    author: {
      unique_id: author.uniqueId || '',
      nickname: author.nickname || '',
      avatar: author.avatarThumb || author.avatarMedium || '',
    },
    music_info: {
      title: music.title || '',
      play: music.playUrl || '',
    },
    play: sd,
    hdplay: hd,
    size: 0,
    hd_size: 0,
    images,
  };
}

async function resolveMedia(env, tiktokUrl) {
  let lastErr = '';
  try {
    const self = await parseByPage(env, tiktokUrl);
    if (self) return self;
  } catch (e) {
    lastErr = String(e && e.message ? e.message : e);
    console.error('[parse] self failed', lastErr);
  }

  if (String(env.ENABLE_UPSTREAM_FALLBACK || 'false') === 'true') {
    return await callUpstream(env, tiktokUrl);
  }
  // 细节只进日志，不回给客户端
  throw new Error('resolve_failed');
}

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
  const ip = clientIp(request);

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

  // 缓存命中不消耗配额：成本几乎为零，没必要为难正常用户
  const cached = await stateCall(env, { action: 'getCache', key: url }).catch(() => null);
  if (cached) return json({ ok: true, cached: true, result: cached });

  // 单 IP 分钟级
  const perMin = await checkQuota(env, `info:m:${ip}`, num(env, 'INFO_PER_MIN', 12), 60 * 1000);
  if (perMin.limited) {
    return tooMany(perMin, 'Muitas solicitações em pouco tempo. Aguarde um instante.');
  }

  // 单 IP 日额度
  const perDay = await checkQuota(env, `info:d:${ip}:${new Date().toISOString().slice(0, 10)}`, num(env, 'INFO_PER_DAY', 60), 24 * 60 * 60 * 1000);
  if (perDay.limited) {
    return tooMany(perDay, 'Você atingiu o limite diário. Volte amanhã.');
  }

  // 全站日预算：拦住换 IP 的分布式刷量
  const globalDay = await checkQuota(env, `info:g:${new Date().toISOString().slice(0, 10)}`, num(env, 'GLOBAL_PER_DAY', 5000), 24 * 60 * 60 * 1000);
  if (globalDay.limited) {
    console.error('[quota] global daily budget exhausted');
    return tooMany(globalDay, 'Serviço temporariamente indisponível. Tente novamente mais tarde.');
  }

  try {
    const raw = await resolveMedia(env, url);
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
  const ip = clientIp(request);
  const today = new Date().toISOString().slice(0, 10);

  // 票据本身就是随机串，猜不到；这里挡的是拿着有效票据成批拉取
  const perMin = await checkQuota(env, `dl:m:${ip}`, num(env, 'DL_PER_MIN', 60), 60 * 1000);
  if (perMin.limited) {
    return tooMany(perMin, 'Muitos downloads em pouco tempo. Aguarde um instante.');
  }
  const perDay = await checkQuota(env, `dl:d:${ip}:${today}`, num(env, 'DL_PER_DAY', 400), 24 * 60 * 60 * 1000);
  if (perDay.limited) {
    return tooMany(perDay, 'Você atingiu o limite diário de downloads.');
  }

  const media = await stateCall(env, { action: 'getMedia', id });
  if (!media) {
    return json({ ok: false, error: 'expired', message: 'Link expirado. Processe novamente.' }, 404);
  }

  let upstream;
  try {
    const reqHeaders = {
      'User-Agent': env.UA,
      Referer: 'https://www.tiktok.com/',
      Accept: '*/*',
    };
    // 源站 CDN 会校验会话，缺 cookie 直接 403
    const cookies = await ensureCookies(env);
    if (cookies) reqHeaders.Cookie = cookies;
    const range = request.headers.get('Range');
    if (range) reqHeaders.Range = range;

    upstream = await fetchWithTimeout(media.url, { headers: reqHeaders }, 180000);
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
  const contentRange = upstream.headers.get('content-range');
  if (contentRange) headers['Content-Range'] = contentRange;
  if (upstream.status === 206) headers['Accept-Ranges'] = 'bytes';

  return new Response(upstream.body, { status: upstream.status === 206 ? 206 : 200, headers });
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

  // 版本化静态资源（?v=N 变动即新 URL）可长期强缓存；HTML 保持每次回源校验。
  if (res.ok && /^\/(assets|fonts)\//.test(pathname)) {
    const out = new Response(res.body, res);
    out.headers.set('Cache-Control', 'public, max-age=31536000, immutable');
    return out;
  }
  return res;
}

/* ------------------------------------------------------------------ */
/* Worker entry                                                        */
/* ------------------------------------------------------------------ */

export default {
  async fetch(request, env) {
    let url;
    let pathname;
    try {
      url = new URL(request.url);
      pathname = url.pathname;
    } catch {
      return new Response('Bad request', { status: 400 });
    }

    // 统一到 HTTPS（本地开发放行）
    if (url.protocol === 'http:' && !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(url.host)) {
      url.protocol = 'https:';
      return Response.redirect(url.toString(), 301);
    }

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS });
    }

    if (pathname.startsWith('/api/') && !originAllowed(request, env)) {
      return json({ ok: false, error: 'origin_not_allowed' }, 403);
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
