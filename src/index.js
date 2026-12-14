// Threads MCP Server for Cloudflare Workers
// Streamable HTTP (stateless JSON-RPC) — works with SullyOS·糯米机 / 糯叽机 style clients:
//   POST https://<your-worker>.workers.dev/mcp
//   Header: Authorization: Bearer <MCP_API_KEY>   (or x-api-key: <MCP_API_KEY>)
//   Clients that cannot send headers may use POST /mcp/<MCP_API_KEY> (less safe, key in URL).
//
// Data sources, in order:
//   1. Official Meta Threads API (graph.threads.com) when tokens are configured.
//      - keyword/topic search needs THREADS_ACCESS_TOKEN (user OAuth token).
//        Without Meta App Review approval for `threads_keyword_search`,
//        Meta only returns the token owner's own posts.
//      - no home/following feed and no trending in this version (official
//        trending is US/Japan only, no China/Taiwan/Korea board).
//   2. Optional public-web fallback (THREADS_PUBLIC_FALLBACK=1, default on):
//      reads public threads.com search/tag pages and tries the public home/
//      explore pages for threads_home_feed, no login, no account, no cookies.
//      Home feed is therefore NOT the user's personalised/following feed:
//      it is whatever public/generic posts the page exposes, and may hit a
//      login wall or rate limit.
//      Unofficial and best-effort: Meta may rate-limit or change the page at any time.
//      Results are labelled as public-web so the character does not mistake them for official data.
//
// Secrets (Cloudflare Worker Settings -> Variables and Secrets, type Secret):
//   MCP_API_KEY             required in production; protects this MCP endpoint
//   THREADS_ACCESS_TOKEN    optional, long-lived user token (60 days)
//   THREADS_APP_ID          optional, only for the OAuth helper
//   THREADS_APP_SECRET      optional, only for the OAuth helper
// Vars:
//   THREADS_PUBLIC_FALLBACK "1" (default) / "0"

const GRAPH = "https://graph.threads.com/v1.0";
const POST_FIELDS =
  "id,text,media_type,media_url,permalink,timestamp,username,topic_tag,has_replies,is_quote_post,is_reply";
const SUPPORTED_PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const cache = new Map(); // key -> {at, value}; per-isolate, best effort

const TOOLS = [
  {
    name: "threads_status",
    description:
      "检查这个 Threads MCP 当前能用什么：官方搜索是否已配置、公开网页兜底（含首页流）是否开启。角色第一次用脆之前先调这个，不要猜。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "threads_search_posts",
    description:
      "在 Threads（脆）上按关键词搜索公开帖子。sort=TOP 看热门，sort=RECENT 看最新。返回作者、正文、时间、链接。想知道某个话题/明星/事件在脆上大家在说什么时用这个。",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "搜索关键词，例如 TWS、韩志薰、首尔天气" },
        sort: { type: "string", enum: ["TOP", "RECENT"], description: "TOP=热门（默认），RECENT=最新" },
        limit: { type: "integer", minimum: 1, maximum: 25, description: "返回条数，默认 10" },
        author_username: { type: "string", description: "只看某个作者（官方 API 模式才有效）" },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "threads_search_topic",
    description:
      "按 Threads 话题标签（topic tag，帖子顶部那个话题）搜索帖子，例如某个应援话题、节目话题。相当于在脆上点进一个话题页看。",
    inputSchema: {
      type: "object",
      properties: {
        topic: { type: "string", description: "话题名，不要带 #，例如 TWS" },
        sort: { type: "string", enum: ["TOP", "RECENT"], description: "TOP=热门（默认），RECENT=最新" },
        limit: { type: "integer", minimum: 1, maximum: 25, description: "返回条数，默认 10" },
      },
      required: ["topic"],
      additionalProperties: false,
    },
  },
  {
    name: "threads_home_feed",
    description:
      "刷 Threads 首页流（公开网页兜底版）：抓 threads.com 公开首页/探索页上露出的帖子。注意这不是用户本人账号的关注流/个性化推荐——没登录、没 cookie，官方 API 也不开放首页流；可能只拿到通用公开帖，也可能被登录墙/限流挡住。想随便看看脆上现在有什么时用这个，并如实说明来源。",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 25, description: "返回条数，默认 10" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "threads_profile",
    description:
      "按用户名查一个 Threads 公开账号的资料和最近帖子（官方 API 模式，需要 threads_profile_discovery 审核；未审核时基本只能查 Meta 官方号，粉丝<100 的号查不到）。",
    inputSchema: {
      type: "object",
      properties: {
        username: { type: "string", description: "用户名，不要带 @，必须完全一致" },
        limit: { type: "integer", minimum: 1, maximum: 25, description: "最近帖子条数，默认 5" },
      },
      required: ["username"],
      additionalProperties: false,
    },
  },
];

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "*",
    "Access-Control-Expose-Headers": "Mcp-Session-Id, MCP-Protocol-Version",
    "Access-Control-Max-Age": "86400",
  };
}

function json(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...corsHeaders(), ...extra },
  });
}

function textResult(text, isError = false) {
  return { content: [{ type: "text", text }], isError };
}

function clampLimit(v, dflt = 10) {
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(25, Math.max(1, n));
}

function publicFallbackOn(env) {
  return String(env.THREADS_PUBLIC_FALLBACK ?? "1") !== "0";
}

async function cached(key, ttlMs, fn) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.value;
  const value = await fn();
  cache.set(key, { at: Date.now(), value });
  if (cache.size > 200) cache.delete(cache.keys().next().value);
  return value;
}

async function graphGet(path, params, token) {
  const url = new URL(GRAPH + path);
  for (const [k, v] of Object.entries(params || {})) {
    if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
  }
  url.searchParams.set("access_token", token);
  const res = await fetch(url, { headers: { Accept: "application/json" } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) {
    const e = data.error || {};
    const msg = e.message || `HTTP ${res.status}`;
    const code = e.code ? ` (code ${e.code})` : "";
    throw new Error(`Threads 官方 API 报错：${msg}${code}`);
  }
  return data;
}

function formatPosts(posts, header) {
  if (!posts.length) return `${header}\n（没有找到帖子）`;
  const lines = posts.map((p, i) => {
    const who = p.username ? `@${p.username}` : "未知作者";
    const when = p.timestamp ? ` · ${p.timestamp}` : "";
    const topic = p.topic_tag ? ` · 话题:${p.topic_tag}` : "";
    const body = (p.text || "(无文字/纯媒体)").replace(/\s+/g, " ").trim().slice(0, 500);
    const link = p.permalink ? `\n   ${p.permalink}` : "";
    return `${i + 1}. ${who}${when}${topic}\n   ${body}${link}`;
  });
  return `${header}\n${lines.join("\n")}`;
}

// ---------- official API ----------
async function officialSearch(env, { query, sort, limit, mode, author }) {
  const data = await graphGet(
    "/keyword_search",
    {
      q: query,
      search_type: sort || "TOP",
      search_mode: mode || "KEYWORD",
      fields: POST_FIELDS,
      limit,
      author_username: author || undefined,
    },
    env.THREADS_ACCESS_TOKEN
  );
  return data.data || [];
}

// ---------- public web fallback (unofficial, best effort) ----------
function unescapeJsonString(s) {
  try {
    return JSON.parse(`"${s.replace(/"/g, '\\"')}"`);
  } catch {
    return s
      .replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
      .replace(/\\n/g, "\n")
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, "\\");
  }
}

function parsePublicPage(html, limit) {
  // Threads public pages embed Relay JSON in <script> tags. There is no stable schema,
  // so extract post-like text/username/code triples defensively and dedupe.
  const posts = [];
  const seen = new Set();
  const textRe = /"text"\s*:\s*"((?:\\.|[^"\\]){2,1000})"/g;
  let m;
  while ((m = textRe.exec(html)) && posts.length < limit * 3) {
    const windowStart = Math.max(0, m.index - 4000);
    const around = html.slice(windowStart, m.index + 4000);
    // Skip UI strings / bios: require a nearby post code or username
    const code = /"code"\s*:\s*"([A-Za-z0-9_-]{6,})"/.exec(around)?.[1];
    const username = /"username"\s*:\s*"([A-Za-z0-9._]{1,30})"/.exec(around)?.[1];
    if (!code && !username) continue;
    const text = unescapeJsonString(m[1]).trim();
    if (text.length < 2 || seen.has(text)) continue;
    // Filter obvious non-post strings
    if (/^(Log in|Sign up|Threads|Home|Search|Profile|Notifications)$/i.test(text)) continue;
    seen.add(text);
    posts.push({
      username: username || "",
      text,
      permalink: code && username ? `https://www.threads.com/@${username}/post/${code}` : "",
      timestamp: "",
    });
    if (posts.length >= limit) break;
  }
  return posts;
}

async function publicFetchPosts(url, limit) {
  return cached(`pub:${url}:${limit}`, 5 * 60 * 1000, async () => {
    const res = await fetch(url, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (compatible; threads-mcp personal use; +https://www.threads.com)",
        Accept: "text/html",
        "Accept-Language": "zh-TW,zh;q=0.9,en;q=0.8",
      },
      redirect: "follow",
    });
    if (!res.ok) throw new Error(`公开网页返回 HTTP ${res.status}（可能被 Meta 限流）`);
    const html = await res.text();
    if (/login|Log in to Threads/i.test(html.slice(0, 20000)) && !html.includes('"text"')) {
      throw new Error("公开网页要求登录，兜底暂时用不了");
    }
    return parsePublicPage(html, limit);
  });
}

async function publicSearch(query, sort, limit, mode) {
  const url =
    mode === "TAG"
      ? `https://www.threads.com/tag/${encodeURIComponent(query.replace(/^#/, ""))}`
      : `https://www.threads.com/search?q=${encodeURIComponent(query)}&serp_type=${
          sort === "RECENT" ? "recent" : "default"
        }`;
  return publicFetchPosts(url, limit);
}

async function publicHomeFeed(limit) {
  // Official API has no home/following feed. Best effort only: try the
  // public home page, then the public explore page. No login, no cookies,
  // so this can never be the user's personalised feed.
  const urls = ["https://www.threads.com/", "https://www.threads.com/explore"];
  let lastError = null;
  for (const url of urls) {
    try {
      const posts = await publicFetchPosts(url, limit);
      if (posts.length) return posts;
    } catch (e) {
      lastError = e;
    }
  }
  if (lastError) throw lastError;
  return [];
}

// ---------- tools ----------
async function callTool(env, name, args = {}) {
  try {
    switch (name) {
      case "threads_status": {
        const lines = [
          `官方关键词/话题搜索：${env.THREADS_ACCESS_TOKEN ? "已配置 token（未过 Meta 审核时只搜得到自己帖子）" : "未配置 token"}`,
          `公开网页兜底搜索：${publicFallbackOn(env) ? "开（非官方，可能被限流）" : "关"}`,
          `首页流：${publicFallbackOn(env) ? "公开网页兜底（非本人账号关注流/个性化推荐，可能被登录墙挡住）" : "关（官方 API 不开放首页流）"}`,
          "没有的能力：本人关注流/个性化推荐、热点榜（官方只有美/日，本版不要）、点赞/关注、私信、点赞数排行。",
        ];
        return textResult(lines.join("\n"));
      }
      case "threads_search_posts":
      case "threads_search_topic": {
        const isTopic = name === "threads_search_topic";
        const query = String(isTopic ? args.topic || "" : args.query || "").trim();
        if (!query) return textResult("缺少搜索词", true);
        const sort = args.sort === "RECENT" ? "RECENT" : "TOP";
        const limit = clampLimit(args.limit);
        const mode = isTopic ? "TAG" : "KEYWORD";
        const label = isTopic ? `话题「${query}」` : `关键词「${query}」`;
        if (env.THREADS_ACCESS_TOKEN) {
          try {
            const posts = await officialSearch(env, {
              query,
              sort,
              limit,
              mode,
              author: args.author_username,
            });
            if (posts.length) {
              return textResult(formatPosts(posts, `Threads 官方搜索 ${label}（${sort}）：`));
            }
            if (!publicFallbackOn(env)) {
              return textResult(
                `Threads 官方搜索 ${label}：0 条。注意：App 未通过 threads_keyword_search 审核时，官方只搜 token 本人帖子，搜不到公开帖是正常的。`
              );
            }
            // fall through to public fallback, labelled
          } catch (e) {
            if (!publicFallbackOn(env)) return textResult(String(e.message || e), true);
          }
        }
        if (!publicFallbackOn(env)) {
          return textResult("未配置 THREADS_ACCESS_TOKEN，且公开网页兜底已关闭，搜索用不了。", true);
        }
        const posts = await publicSearch(query, sort, limit, mode);
        return textResult(
          formatPosts(
            posts,
            `Threads 公开网页搜索 ${label}（${sort}，非官方兜底，结果可能不全）：`
          )
        );
      }
      case "threads_home_feed": {
        if (!publicFallbackOn(env)) {
          return textResult(
            "首页流只有公开网页兜底版，当前已关闭（THREADS_PUBLIC_FALLBACK=0）；官方 API 不开放首页/关注流。",
            true
          );
        }
        const limit = clampLimit(args.limit);
        const posts = await publicHomeFeed(limit);
        return textResult(
          formatPosts(
            posts,
            "Threads 首页流（公开网页兜底，非本人账号关注流/个性化推荐，结果可能不全）："
          )
        );
      }
      case "threads_profile": {
        if (!env.THREADS_ACCESS_TOKEN)
          return textResult("未配置 THREADS_ACCESS_TOKEN，查账号用不了。", true);
        const username = String(args.username || "").replace(/^@/, "").trim();
        if (!username) return textResult("缺少 username", true);
        const profile = await graphGet(
          "/profile_lookup",
          { username, fields: "id,username,name,threads_biography,is_verified" },
          env.THREADS_ACCESS_TOKEN
        );
        const postsData = await graphGet(
          "/profile_posts",
          { username, fields: POST_FIELDS, limit: clampLimit(args.limit, 5) },
          env.THREADS_ACCESS_TOKEN
        ).catch(() => ({ data: [] }));
        const head = `@${profile.username || username}${profile.name ? `（${profile.name}）` : ""}${
          profile.is_verified ? " ✓" : ""
        }${profile.threads_biography ? `\n${profile.threads_biography}` : ""}`;
        return textResult(formatPosts(postsData.data || [], `${head}\n最近帖子：`));
      }
      default:
        return textResult(`未知工具：${name}`, true);
    }
  } catch (e) {
    return textResult(String(e?.message || e), true);
  }
}

// ---------- auth ----------
function authorized(req, env, url) {
  if (!env.MCP_API_KEY) return true; // first-run test mode; README says set it
  const auth = req.headers.get("authorization") || "";
  const bearer = auth.replace(/^Bearer\s+/i, "");
  const headerKey = req.headers.get("x-api-key") || "";
  const pathKey = decodeURIComponent(url.pathname.replace(/^\/mcp\/?/, ""));
  return bearer === env.MCP_API_KEY || headerKey === env.MCP_API_KEY || pathKey === env.MCP_API_KEY;
}

// ---------- OAuth helper (get a long-lived user token once) ----------
async function hmacHex(key, msg) {
  const enc = new TextEncoder();
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    enc.encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", cryptoKey, enc.encode(msg));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function handleAuthStart(req, env, url) {
  if (!env.THREADS_APP_ID) return new Response("先在 Worker 里配置 THREADS_APP_ID", { status: 400 });
  if (env.MCP_API_KEY && url.searchParams.get("key") !== env.MCP_API_KEY)
    return new Response("key 不对", { status: 401 });
  const ts = String(Date.now());
  const state = `${ts}.${await hmacHex(env.MCP_API_KEY || "threads-mcp", ts)}`;
  const redirectUri = `${url.origin}/auth/callback`;
  const authUrl = new URL("https://threads.com/oauth/authorize");
  authUrl.searchParams.set("client_id", env.THREADS_APP_ID);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set(
    "scope",
    "threads_basic,threads_keyword_search,threads_profile_discovery"
  );
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("state", state);
  return Response.redirect(authUrl.toString(), 302);
}

async function handleAuthCallback(req, env, url) {
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state") || "";
  const [ts, sig] = state.split(".");
  const expect = ts ? await hmacHex(env.MCP_API_KEY || "threads-mcp", ts) : "";
  if (!code || !ts || sig !== expect || Date.now() - Number(ts) > 10 * 60 * 1000) {
    return new Response("授权链接已过期或无效，重新从 /auth/start 开始", { status: 400 });
  }
  if (!env.THREADS_APP_ID || !env.THREADS_APP_SECRET)
    return new Response("未配置 THREADS_APP_ID / THREADS_APP_SECRET", { status: 400 });
  const redirectUri = `${url.origin}/auth/callback`;
  const form = new FormData();
  form.set("client_id", env.THREADS_APP_ID);
  form.set("client_secret", env.THREADS_APP_SECRET);
  form.set("grant_type", "authorization_code");
  form.set("redirect_uri", redirectUri);
  form.set("code", code);
  const shortRes = await fetch("https://graph.threads.com/oauth/access_token", {
    method: "POST",
    body: form,
  });
  const short = await shortRes.json().catch(() => ({}));
  if (!short.access_token) {
    return new Response(`换 token 失败：${JSON.stringify(short).slice(0, 500)}`, { status: 502 });
  }
  // Exchange short-lived (1h) for long-lived (60 days)
  const longUrl = new URL("https://graph.threads.com/access_token");
  longUrl.searchParams.set("grant_type", "th_exchange_token");
  longUrl.searchParams.set("client_secret", env.THREADS_APP_SECRET);
  longUrl.searchParams.set("access_token", short.access_token);
  const longRes = await fetch(longUrl);
  const long = await longRes.json().catch(() => ({}));
  const token = long.access_token || short.access_token;
  const days = long.expires_in ? Math.round(long.expires_in / 86400) : 0;
  const html = `<!doctype html><meta charset="utf-8"><title>Threads token</title>
<body style="font-family:sans-serif;max-width:640px;margin:40px auto;padding:0 16px">
<h2>拿到 Threads token 了${days ? `（约 ${days} 天有效）` : "（短期 token）"}</h2>
<p>复制下面整段，去 Cloudflare Worker 设置里新增 Secret，名字填 THREADS_ACCESS_TOKEN，值粘贴它。不要发给任何人，不要截图外传。关掉这个页面后就看不到了。</p>
<textarea rows="6" style="width:100%" readonly onclick="this.select()">${token}</textarea>
<p>到期前（60 天内）需要重新走一次授权，或用 refresh 接口续期。</p></body>`;
  return new Response(html, {
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
  });
}

// ---------- MCP JSON-RPC ----------
async function handleMcp(req, env, url) {
  if (!authorized(req, env, url)) {
    return json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "Unauthorized: MCP_API_KEY 不对或没带" } }, 401);
  }
  let body;
  try {
    body = await req.json();
  } catch {
    return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
  }
  const messages = Array.isArray(body) ? body : [body];
  const replies = [];
  for (const msg of messages) {
    const { id, method, params } = msg || {};
    const isNotification = id === undefined || id === null;
    try {
      let result;
      switch (method) {
        case "initialize": {
          const wanted = params?.protocolVersion;
          result = {
            protocolVersion: SUPPORTED_PROTOCOLS.includes(wanted) ? wanted : "2025-03-26",
            capabilities: { tools: {} },
            serverInfo: { name: "threads-mcp", version: "1.1.0" },
            instructions:
              "Threads（脆）只读工具：搜索帖子、话题、查账号、公开网页首页流（非本人关注流）。先调 threads_status 确认能力；结果里注明来源（官方/公开网页）。不要编造帖子内容，工具没返回就说没查到。",
          };
          break;
        }
        case "notifications/initialized":
        case "notifications/cancelled":
          continue;
        case "ping":
          result = {};
          break;
        case "tools/list":
          result = { tools: TOOLS };
          break;
        case "tools/call":
          result = await callTool(env, params?.name, params?.arguments || {});
          break;
        default:
          if (!isNotification)
            replies.push({
              jsonrpc: "2.0",
              id,
              error: { code: -32601, message: `Method not found: ${method}` },
            });
          continue;
      }
      if (!isNotification) replies.push({ jsonrpc: "2.0", id, result });
    } catch (e) {
      if (!isNotification)
        replies.push({
          jsonrpc: "2.0",
          id,
          error: { code: -32603, message: String(e?.message || e) },
        });
    }
  }
  if (!replies.length) return new Response(null, { status: 202, headers: corsHeaders() });
  const sessionId = req.headers.get("mcp-session-id") || crypto.randomUUID();
  return json(Array.isArray(body) ? replies : replies[0], 200, {
    "Mcp-Session-Id": sessionId,
  });
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders() });
    if (url.pathname === "/" || url.pathname === "/health") {
      return json({
        ok: true,
        name: "threads-mcp",
        mcp: `${url.origin}/mcp`,
        tools: TOOLS.map((t) => t.name),
        official_search_configured: Boolean(env.THREADS_ACCESS_TOKEN),
        home_feed: publicFallbackOn(env) ? "public-web-fallback" : "off",
        public_fallback: publicFallbackOn(env),
        mcp_key_set: Boolean(env.MCP_API_KEY),
      });
    }
    if (url.pathname === "/auth/start") return handleAuthStart(req, env, url);
    if (url.pathname === "/auth/callback") return handleAuthCallback(req, env, url);
    if (url.pathname === "/mcp" || url.pathname.startsWith("/mcp/")) {
      if (req.method === "GET") {
        // Some clients probe GET for SSE; this server is stateless JSON only.
        return json(
          { jsonrpc: "2.0", id: null, error: { code: -32000, message: "Use POST for MCP (Streamable HTTP, stateless JSON)" } },
          405
        );
      }
      if (req.method !== "POST") return new Response("Method Not Allowed", { status: 405, headers: corsHeaders() });
      return handleMcp(req, env, url);
    }
    return new Response("Not Found", { status: 404, headers: corsHeaders() });
  },
};
