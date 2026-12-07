const BASE = 'https://mp4-saver-staging.nathon-wang713.workers.dev';
const base = 'https://www.tiktok.com/@tiktok/video/7714103616696667423';

const info = await fetch(`${BASE}/api/info`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ url: `${base}?x=${Date.now()}` }),
});
const ij = await info.json();
if (!ij.ok) {
  console.log('info 失败，无法测下载限流：', info.status, ij.error);
  process.exit(1);
}
const id = ij.result.video.hd ? ij.result.video.hd.id : ij.result.video.sd.id;
console.log('ticket:', id);

for (let i = 1; i <= 8; i++) {
  const d = await fetch(`${BASE}/api/dl/${id}`, { headers: { Range: 'bytes=0-2047' } });
  const retry = d.headers.get('retry-after');
  let msg = '';
  if (d.status === 429) msg = (await d.json()).message;
  else await d.arrayBuffer();
  console.log(`  dl#${i} status=${d.status} retryAfter=${retry || '-'} ${msg}`);
  if (d.status === 429) break;
}
