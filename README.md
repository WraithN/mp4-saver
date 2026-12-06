# tik2mp4 — TikTok 去水印下载 + MP3 提取站（巴西市场）

域名：**tik2mp4.com**　语言：pt-BR　后端：Node（零框架，仅 `undici` 一个依赖）

---

## 页面架构与关键词分工

三页职责明确，互不抢词，靠内链传递权重。

| 路径 | 落地页 | 主关键词 | 优先级 | 说明 |
|---|---|---|---|---|
| `/pt/salvar-video-tiktok` | ✅ | `salvar video tiktok` | **1.0** | 主力页。辅以 `salvar tiktok`、`baixar video tiktok sem marca d'água`。门槛低（10–25 引用域可进），靠页面体验即可竞争 |
| `/` | 首页 | `baixar video tiktok` | 0.9 | 难度 42.3，第 4 名只有 DR 2，但 8 个位置里 6 个是专页，属红海。**不指望首发就排**，先收录，由 salvar 页带权重进来 |
| `/pt/download-tiktok-mp3` | ✅ | `tiktok mp3` | 0.8 | 难度 39.3，体量最小（4 万且下行），仍值得做但排在最后 |

**明确不做**：不打 `baixar tiktok` 主词；不做「下载用户转模板付费」的产品转型。

### 内容差异化（避免重复内容）

三页不是同一模板换词，各有独立正文和 FAQ：

- **salvar** — 讲「链接会失效、要存文件」，场景是归档/收藏/家庭记忆/学习素材。青色主题
- **首页** — 通用下载，讲无水印 + HD + 全设备。珊瑚红主题
- **mp3** — 只讲音频：铃声、BGM、播客素材、不重编码。紫罗兰主题

每页都有独立的 `<title>`、`<h1>`、`canonical`、`hreflang`、`BreadcrumbList` + `FAQPage` 结构化数据。

---

## 快速开始

```bash
npm install            # 只装 undici
node server.js         # http://127.0.0.1:3210
```

### 中国大陆网络环境（必须设代理）

上游 `tikwm.com` 挂在 Cloudflare 后，按 TLS 指纹拦截直连。实测 Node 原生 fetch 与 curl 均返回 403。

```powershell
# Windows PowerShell
$env:PROXY_URL = "http://127.0.0.1:10009"
node server.js
```

```bash
# macOS / Linux
PROXY_URL=http://127.0.0.1:7890 node server.js
```

海外 VPS 部署不需要设置。

---

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | `3210` | 监听端口 |
| `HOST` | `127.0.0.1` | 对公网服务改 `0.0.0.0` |
| `PROXY_URL` | 空 | 出口 HTTP 代理 |
| `UPSTREAM_API` | `https://www.tikwm.com/api/` | 解析源，可换自建 |

---

## 目录结构

```
.
├── server.js                        # 路由 + 解析 + 媒体代理
├── public/
│   ├── index.html                   # 首页（baixar video tiktok）
│   ├── pt/
│   │   ├── salvar-video-tiktok.html # 主力页
│   │   └── download-tiktok-mp3.html # MP3 页
│   ├── assets/
│   │   ├── styles.css               # 三页共用
│   │   └── app.js                   # 三页共用，按 data-page 切换行为
│   ├── robots.txt
│   └── sitemap.xml
├── package.json
└── README.md
```

---

## 路由规则

| 请求 | 行为 |
|---|---|
| `/` | 首页 200 |
| `/pt/salvar-video-tiktok` | 主力页 200 |
| `/pt/download-tiktok-mp3` | MP3 页 200 |
| `/pt`、`/pt/` | 301 → `/`（避免与首页重复） |
| `/salvar-video-tiktok`、`/download-tiktok-mp3` | 301 → `/pt/...` |
| `/pt/salvar-video-tiktok/`（带尾斜杠） | 301 → 无尾斜杠 |
| 其他任意路径 | **真 404**（不回落首页，避免软 404 拖累收录） |

---

## 接口

### `POST /api/info`

```json
{ "url": "https://www.tiktok.com/@user/video/123" }
```

返回 `cover` 和 `author.avatar` 时给的是 `/api/dl/:id` 代理地址（不是 TikTok CDN 原始链接）。

### `GET /api/dl/:id`

统一出口，30 分钟有效票据。按 `disposition` 区分：

- 视频 / 音频 → `attachment`，触发下载
- 封面 / 头像 → `inline`，直接渲染

### `GET /api/health`

---

## 关键技术点

1. **媒体与图片全部代理**
   TikTok 的 CDN 链接带签名、会过期，且图片有防盗链。前端拿原始 URL 大概率裂图或下载失败。现在所有资源都经 `/api/dl/:id` 转发，前端不接触 CDN。

2. **代理必须显式绑定**
   Node 内置 `fetch` 与 npm `undici` 的 dispatcher 是两套，只设一个会导致一半请求绕过代理。代码统一走 `netFetch()`，绑定同一个 `ProxyAgent`。

3. **脏数据防护**
   上游偶发返回几字节占位内容或错误 content-type。下载前校验 `content-length` 与 `content-type`，不合格直接 502，不让垃圾文件落到用户手里。

4. **换源成本低**
   只改 `callUpstream()` 的返回结构即可，路由、代理、页面都不动。

---

## 部署到生产

海外 VPS（新加坡 / 美西 / 法兰克福）。

```bash
npm i -g pm2
HOST=0.0.0.0 PORT=3210 pm2 start server.js --name tik2mp4
```

nginx：

```nginx
server {
    listen 443 ssl http2;
    server_name tik2mp4.com www.tik2mp4.com;

    location / {
        proxy_pass http://127.0.0.1:3210;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_buffering off;        # 大文件流式下载必须关，否则会卡住
        proxy_read_timeout 300s;
        client_max_body_size 10m;
    }
}
```

上线后：

1. 在 Google Search Console 提交 `https://tik2mp4.com/sitemap.xml`
2. 优先请求收录 `/pt/salvar-video-tiktok`
3. 外链按 10–25 个引用域起步，先做相关性高的巴西本地站

---

## 已知边界

- 仅支持**公开内容**。私密账号、地区锁、已删除视频无法解析。
- 上游是第三方公共服务，有速率限制（响应头 `X-Limit-Request-Remaining` 可见）。流量上来必须换自建源或购买额度。
- 图集（slideshow）目前返回 TikTok 原始图片链接，未走代理（图片是公开 CDN，不防盗链）。要彻底隐藏来源可扩成代理。
- 内存存储，重启即失效；多实例需换 Redis。
- `/api/info` 仅做 IP 限流（20 次/分钟），生产建议再加 Cloudflare Turnstile。

---

## 合规提醒

- Google AdSense 对「协助下载受版权保护内容」审核严格，被拒或封号常见
- TikTok ToS 禁止未经授权抓取与再分发
- 巴西 LGPD：本项目不落盘、不存个人信息，相对安全

若要长期运营，建议把它当作**流量入口或卖家侧工具**，而不是纯广告变现主站。
