# Threads MCP（给小手机用，无热点版）

让小手机里的角色能用 MCP 查脆（Threads）：搜帖子、看话题、刷首页流、查账号。**不要热点榜**（官方只有美国/日本，没有中国/台湾/韩国榜）。
Streamable HTTP，部署在 Cloudflare Worker，免费额度够个人用。

## 先说清能什么、不能什么（2026-12-15 核实）

| 想要的 | 能不能 | 说明 |
|---|---|---|
| 按关键词搜公开帖 | ⚠️ 兜底能，官方难 | 官方 `keyword_search` 有这个接口，但没过 Meta 审核（`threads_keyword_search`）时**只搜得到你自己帖子**；审核要求企业验证+商业用途，Meta 明说消费类 App 禁用，个人小手机大概率批不下。所以本 Worker 默认带公开网页兜底搜索（非官方、免登录、可能被限流/改版失效） |
| 话题标签帖子 | ⚠️ 同上 | 官方 `search_mode=TAG`，同审核门槛；兜底走公开话题页 |
| 热点榜 | ❌ 本版不要 | 官方 Trending Topics 只有 US/JP，没有台湾/韩国/中国榜，所以这版直接去掉热点工具 |
| 查某账号资料/帖子 | ⚠️ 官方难 | `threads_profile_discovery` 审核 + 粉丝≥100 + 用户名完全一致；未审核基本只能查 Meta 官方号 |
| 首页流 | ⚠️ 公开网页兜底 | 官方 API 不开放首页/关注流。`threads_home_feed` 抓 threads.com 公开首页/探索页，**不是你本人账号的关注流/个性化推荐**（没登录、没 cookie），可能只拿到通用公开帖，也可能被登录墙/限流挡住 |
| 点赞、关注、私信、发帖 | ❌ 本版不做 | 点赞/关注/私信官方无接口；发帖官方有，但这版只做只读，避免角色乱发 |
| 点赞数排行 | ❌ | 官方帖子对象不给点赞/回复数 |

一句话：**装上就能搜、看话题、刷公开网页首页流（兜底）；想让角色刷你本人账号的关注流，官方不给这个能力，谁做都做不到合规版。**

Muse 这边连着的脆账号（imnot177777）也不能把 token 借给这个 Worker，没有可导出的 token。

## 工具（5 个）

- `threads_status` — 先查当前能用什么
- `threads_search_posts` — 关键词搜索，TOP 热门 / RECENT 最新
- `threads_search_topic` — 话题标签搜索
- `threads_home_feed` — 首页流（公开网页兜底，非本人关注流）
- `threads_profile` — 查账号（需审核）

## 部署（二选一）

### 方法 A：Cloudflare 网页粘贴（不用装东西，和之前 music-api 一样）

1. Cloudflare 后台 → Workers & Pages → Create → Worker，名字填：

```
threads-mcp
```

2. Deploy 后点 Edit code，把编辑器里内容全删，粘贴 `src/index.js` 全部内容，Deploy。
3. 回到该 Worker → Settings → Variables and Secrets → Add，逐个加 Secret（见下）。
4. 打开 `https://threads-mcp.<你的子域>.workers.dev/health`，看到 `"ok":true` 就是活了。

### 方法 B：wrangler 命令行

在电脑上进这个文件夹，依次运行（一条一条复制）：

```
npx wrangler login
```

```
npx wrangler deploy
```

```
npx wrangler secret put MCP_API_KEY
```

## 必配 Secret

自己编一串长随机字符当 MCP 钥匙（小手机里要填同一个）。名字填：

```
MCP_API_KEY
```

值填你编的那串（不要发给别人，不要写进任何文件）。

只配这一个就能用：搜索、话题、首页流都走公开网页兜底。

## 可选：配 Meta App（解锁官方搜索/查账号）

1. 去 Meta for Developers 建一个 App，用途选 Access the Threads API。
2. 在 App 里加 Threads Tester，把你自己的脆账号加进去，并在脆 App 里接受邀请（未审核阶段只有 Tester 能授权）。
3. Redirect URI 填（把域名换成你 Worker 的）：

```
https://threads-mcp.<你的子域>.workers.dev/auth/callback
```

4. 把 App ID、App Secret 加成 Worker Secret，名字分别是：

```
THREADS_APP_ID
```

```
THREADS_APP_SECRET
```

5. 浏览器打开（key 换成你的 MCP_API_KEY）：

```
https://threads-mcp.<你的子域>.workers.dev/auth/start?key=<MCP_API_KEY>
```

6. 用你的脆账号授权，页面会显示一串 token。复制它，新增 Secret，名字填：

```
THREADS_ACCESS_TOKEN
```

token 约 60 天有效，到期重新走第 5 步。页面关掉就看不到了，不要截图外传。

提醒：配完官方搜索，在没过审核前只搜得到你自己帖子，Worker 会自动退回公开网页兜底并在结果里标注来源。首页流没有官方版，永远走公开网页兜底。

## 小手机里配置 MCP

糯米机（SullyOS）/ 糯叽机都是 Streamable HTTP 远程 MCP，按下面填，每空单独复制：

名称：

```
脆 Threads
```

服务 URL：

```
https://threads-mcp.<你的子域>.workers.dev/mcp
```

自定义请求头（二选一，糯米机填法和之前 Exa 的 x-api-key 一样）：

```
Authorization
```

```
Bearer <你的 MCP_API_KEY>
```

或：

```
x-api-key
```

```
<你的 MCP_API_KEY>
```

模式选「工具」，测试连接应能发现 5 个工具，然后启用并保存。
如果某个小手机不能填请求头，URL 可以改成 `https://threads-mcp.<你的子域>.workers.dev/mcp/<MCP_API_KEY>`，但钥匙会出现在 URL 里，能用请求头就别用这个。

## 关掉公开网页兜底（只用官方）

Worker Settings 里加普通变量：

```
THREADS_PUBLIC_FALLBACK
```

```
0
```

## 常见问题

- 搜索 0 条：多半是官方模式未审核只搜自己帖 + 兜底被限流。先调 `threads_status` 看配置，过几分钟再搜，别连刷。
- 首页流 0 条/报错：公开首页被登录墙或限流挡住了，这是兜底版的常态限制，过几分钟再试；它本来就不是你本人账号的关注流。
- 测试连接失败：URL 末尾必须是 `/mcp`；钥匙两边必须一字不差；先浏览器开 `/health` 确认 Worker 活着。
- 角色编帖子：在角色提示词里加一句「聊脆上内容必须先调 threads 工具，没查到就说没查到，不许编」。

## 文件

- `src/index.js` — Worker 全部代码，零依赖，单文件粘贴即可
- `wrangler.toml` / `package.json` — 命令行部署用
- `test/test.mjs` — 本地测试（mock 上游）：`node test/test.mjs`
- `.dev.vars.example` — 本地测试变量模板

## 验证状态（交付时）

- ✅ 本地 mock 测试全过：MCP 握手、tools/list（5 个、无热点）、鉴权、CORS、官方搜索、公开兜底搜索/首页流、热点工具已移除
- ❌ 未实测：真 Meta token 调官方接口（没有你的 App/token）、公开网页在 Cloudflare 出口 IP 上是否被 Meta 限流、糯米机/糯叽机真机连接。这三件要部署后在你手机上验。
