// 验证配额：短时间连续解析应触发 429
const BASE = 'https://mp4-saver-staging.nathon-wang713.workers.dev';
const log = (ok, l, d) => console.log(`${ok ? 'PASS' : 'FAIL'} | ${l} | ${d}`);

const base = 'https://www.tiktok.com/@tiktok/video/7714103616696667423';
const post = (u) =>
  fetch(`${BASE}/api/info`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: u }),
  });

console.log('--- 连续 5 次，每次带不同参数绕过缓存 ---');
let hit429 = null;
for (let i = 1; i <= 5; i++) {
  const r = await post(`${base}?n=${Date.now()}${i}`);
  const j = await r.json();
  console.log(`  #${i} status=${r.status} ok=${j.ok} error=${j.error || '-'} retryAfter=${r.headers.get('retry-after') || '-'}`);
  if (r.status === 429 && !hit429) hit429 = { retry: r.headers.get('retry-after'), body: j };
}
log(!!hit429, '触发 429', hit429 ? `Retry-After=${hit429.retry}` : '未触发，阈值可能没生效');

if (hit429) {
  log(!!hit429.body.message, '友好提示', hit429.body.message);
}

console.log('\n--- 缓存命中不应消耗配额 ---');
const r = await post(base);
const j = await r.json();
log(j.cached === true && r.status === 200, '缓存直接放行', `status=${r.status} cached=${j.cached}`);

console.log('\n--- 下载配额 ---');
const info = await post(`${base}?d=${Date.now()}`);
const ij = await info.json();
if (ij.ok && ij.result?.video?.hd) {
  const id = ij.result.video.hd.id;
  for (let i = 1; i <= 8; i++) {
    const d = await fetch(`${BASE}/api/dl/${id}`, { headers: { Range: 'bytes=0-2047' } });
    const t = d.status === 429 ? (await d.json()).error : 'ok';
    console.log(`  dl#${i} status=${d.status} ${t} retryAfter=${d.headers.get('retry-after') || '-'}`);
    if (d.status === 429) break;
  }
}
