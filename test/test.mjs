// Local tests with mocked upstream fetch. Run: node test/test.mjs
import worker from "../src/index.js";

let failures = 0;
function check(name, cond, extra = "") {
  console.log(`${cond ? "PASS" : "FAIL"} ${name}${extra ? " — " + extra : ""}`);
  if (!cond) failures++;
}

const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = String(input?.url || input);
  if (url.includes("graph.threads.com/v1.0/keyword_search")) {
    return Response.json({
      data: [
        {
          id: "1",
          username: "someone",
          text: "官方搜索测试帖",
          timestamp: "2026-12-15T00:00:00+0000",
          permalink: "https://www.threads.com/@someone/post/abc",
        },
      ],
    });
  }
  if (url === "https://www.threads.com/" || url.includes("threads.com/explore")) {
    const html = `<html><script>{"code":"HOME123","username":"homefan","text":"首页流公开测试帖"}</script></html>`;
    return new Response(html, { headers: { "Content-Type": "text/html" } });
  }
  if (url.includes("threads.com/search") || url.includes("threads.com/tag/")) {
    const html = `<html><script>{"code":"XYZ123","username":"fan42","text":"公开网页测试帖 TWS"}</script></html>`;
    return new Response(html, { headers: { "Content-Type": "text/html" } });
  }
  throw new Error("unexpected fetch " + url);
};

async function mcp(env, body, headers = {}) {
  const res = await worker.fetch(
    new Request("https://threads-mcp.example.workers.dev/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    }),
    env
  );
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : null };
}

const env = { MCP_API_KEY: "test-key", THREADS_PUBLIC_FALLBACK: "1" };
const auth = { Authorization: "Bearer test-key" };

// health + CORS
{
  const res = await worker.fetch(new Request("https://x.workers.dev/health"), env);
  const j = await res.json();
  check("health", res.status === 200 && j.ok && j.tools.length === 5 && !j.tools.some((t) => t.includes('trending')) && j.home_feed === 'public-web-fallback');
  const opt = await worker.fetch(
    new Request("https://x.workers.dev/mcp", { method: "OPTIONS" }),
    env
  );
  check(
    "CORS preflight",
    opt.status === 204 &&
      opt.headers.get("access-control-allow-origin") === "*" &&
      (opt.headers.get("access-control-expose-headers") || "").includes("Mcp-Session-Id")
  );
}
// unauthorized
{
  const r = await mcp(env, { jsonrpc: "2.0", id: 1, method: "tools/list" });
  check("unauthorized rejected", r.status === 401);
}
// initialize + tools/list
{
  const r = await mcp(
    env,
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } },
    },
    auth
  );
  check("initialize", r.body.result.protocolVersion === "2025-06-18" && r.headers.get("mcp-session-id"));
  const n = await mcp(env, { jsonrpc: "2.0", method: "notifications/initialized" }, auth);
  check("notification 202", n.status === 202);
  const l = await mcp(env, { jsonrpc: "2.0", id: 2, method: "tools/list" }, auth);
  const names = l.body.result.tools.map((t) => t.name);
  check("tools/list", names.length === 5 && names.includes("threads_search_posts") && names.includes("threads_search_topic") && names.includes("threads_home_feed") && names.includes("threads_profile") && !names.some((n) => n.includes("trending")), names.join(","));
}
// status + public fallback search (no official token)
{
  const s = await mcp(
    env,
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "threads_status", arguments: {} } },
    auth
  );
  check("status", s.body.result.content[0].text.includes("公开网页兜底搜索：开"));
  const r = await mcp(
    env,
    {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "threads_search_posts", arguments: { query: "TWS", sort: "TOP", limit: 5 } },
    },
    auth
  );
  const t = r.body.result.content[0].text;
  check("public fallback search", t.includes("公开网页") && t.includes("fan42"), t.split("\n")[1] || "");
}
// official search preferred when token set
{
  const env2 = { ...env, THREADS_ACCESS_TOKEN: "fake-token" };
  const r = await mcp(
    env2,
    {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "threads_search_posts", arguments: { query: "TWS" } },
    },
    auth
  );
  check("official search", r.body.result.content[0].text.includes("官方搜索测试帖"));
}
// home feed via public web fallback
{
  const r = await mcp(
    env,
    { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "threads_home_feed", arguments: { limit: 5 } } },
    auth
  );
  const t = r.body.result.content[0].text;
  check("home feed public fallback", t.includes("首页流") && t.includes("非本人账号") && t.includes("homefan"), t.split("\n")[1] || "");
  const off = await mcp(
    { ...env, THREADS_PUBLIC_FALLBACK: "0" },
    { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "threads_home_feed", arguments: {} } },
    auth
  );
  check("home feed fallback-off error", off.body.result.isError === true);
}
// trending tools removed
{
  const r = await mcp(
    env,
    { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "threads_trending_topics", arguments: {} } },
    auth
  );
  check("trending removed", r.body.result.isError === true);
}
// x-api-key header style (糯米机 Exa-style)
{
  const r = await mcp(env, { jsonrpc: "2.0", id: 8, method: "ping" }, { "x-api-key": "test-key" });
  check("x-api-key auth", r.status === 200);
}

globalThis.fetch = realFetch;
console.log(failures ? `\n${failures} FAILURES` : "\nALL PASS");
process.exit(failures ? 1 : 0);
