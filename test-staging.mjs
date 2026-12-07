// 验证 staging：/api/info → /api/dl
const BASE = 'https://mp4-saver-staging.nathon-wang713.workers.dev';
const log = (ok, l, d) => console.log(`${ok ? 'PASS' : 'FAIL'} | ${l} | ${d}`);

const targets = [
  'https://www.tiktok.com/@tiktok/video/7714103616696667423',
  'https://www.tiktok.com/@tiktok/video/7710348513128828191',
];

for (const t of targets) {
  const t0 = Date.now();
  const r = await fetch(`${BASE}/api/info`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: t }),
  });
  const j = await r.json();
  const ms = Date.now() - t0;
  if (!j.ok) {
    log(false, 'info', `${r.status} ${ms}ms ${j.error} ${j.message || ''}`);
    continue;
  }
  const d = j.result;
  log(true, 'info', `${r.status} ${ms}ms cached=${j.cached} id=${d.id} 分辨率=${d.video?.hd ? '有HD' : '无HD'} 音频=${d.audio ? '有' : '无'} 封面=${d.cover ? '有' : '无'}`);
  console.log('     title:', String(d.title).slice(0, 40));

  if (d.video?.hd) {
    const t1 = Date.now();
    const v = await fetch(`${BASE}/api/dl/${d.video.hd.id}`, { headers: { Range: 'bytes=0-4095' } });
    const b = await v.arrayBuffer();
    log(v.ok, 'dl 视频', `${v.status} ${Date.now() - t1}ms bytes=${b.byteLength} ct=${v.headers.get('content-type')} cr=${v.headers.get('content-range') || '-'} cd=${(v.headers.get('content-disposition') || '').slice(0, 40)}`);
  }
  if (d.cover) {
    const c = await fetch(BASE + d.cover);
    const cb = await c.arrayBuffer();
    log(c.ok, 'dl 封面', `${c.status} bytes=${cb.byteLength} ct=${c.headers.get('content-type')}`);
  }
}

// 第二次应命中缓存
const r2 = await fetch(`${BASE}/api/info`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: targets[0] }) });
const j2 = await r2.json();
log(j2.cached === true, '缓存命中', `cached=${j2.cached}`);

// 非法链接
const r3 = await fetch(`${BASE}/api/info`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: 'https://example.com/x' }) });
log(r3.status === 400, '非法链接拦截', `status=${r3.status}`);

// 健康检查
const h = await (await fetch(`${BASE}/api/health`)).json();
console.log('health:', JSON.stringify(h));
