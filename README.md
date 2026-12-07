# mp4-saver

一个小型 Web 项目：静态页面 + 一个轻量的解析与资源代理接口，跑在 Cloudflare Workers 上。

## 结构

```
.
├── server.js            # 本地跑法（Node，零框架）
├── src/worker.js        # 线上入口：路由 / 解析 / 代理 / 状态
├── public/              # 静态页面与资源，由 Workers Assets 直接托管
├── wrangler.toml
└── package.json
```

## 本地运行

```bash
npm install
node server.js          # http://127.0.0.1:3210
```

## 部署

```bash
npx wrangler deploy
```

## 接口

| 请求 | 说明 |
|---|---|
| `POST /api/info` | 传入一个链接，返回可下载的资源清单 |
| `GET /api/dl/:id` | 凭票据取资源，统一出口 |
| `GET /api/health` | 运行状态 |

票据 30 分钟有效，按类型区分直出与下载。

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | `3210` | 本地监听端口 |
| `HOST` | `127.0.0.1` | 对外服务改为 `0.0.0.0` |
| `UA` | 常见桌面浏览器 UA | 请求上游时使用 |
| `ENABLE_UPSTREAM_FALLBACK` | `false` | 是否启用第三方源兜底 |
| `UPSTREAM_API` | — | 兜底源地址 |
| `INFO_PER_MIN` | `12` | 单 IP 每分钟解析次数 |
| `INFO_PER_DAY` | `60` | 单 IP 每日解析次数 |
| `DL_PER_MIN` | `60` | 单 IP 每分钟取件次数 |
| `DL_PER_DAY` | `400` | 单 IP 每日取件次数 |
| `GLOBAL_PER_DAY` | `5000` | 全站每日解析总预算 |
| `ENFORCE_ORIGIN` | `false` | 是否只接受白名单站点发起的浏览器请求 |
| `ALLOWED_ORIGINS` | — | 逗号分隔的域名白名单 |

配额按 Cloudflare 注入的连接 IP 统计，缓存命中不计数；超限返回 `429` 并带 `Retry-After`。

## 几个实现要点

1. **资源统一走服务端代理**。外部地址带时效和防盗链，前端直连大概率失效，所以一律由 `/api/dl/:id` 转发。
2. **会话要显式维持**。上游会校验请求上下文，只带 UA 和 Referer 不够，缺少会话标记会被直接拒绝。会话存在 Durable Object 里，过期后自动重建。
3. **页面数据不能命中边缘缓存**。缓存响应不带会话标记，会导致后续请求身份不一致，所以解析请求都带了一个随机参数。
4. **脏数据拦截**。下载前校验 `content-length` 与 `content-type`，不合格直接报错，不让无效文件流到用户手里。
5. **换源成本低**。只改 `resolveMedia()` 的返回结构即可，路由、代理、页面都不动。

## 边界

- 仅处理公开内容，私密、地区限制、已删除的资源无法解析。
- 状态与缓存存在 Durable Object，多实例无需额外配置。
