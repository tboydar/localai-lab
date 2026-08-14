import { Hono } from "hono";
import { serveStatic } from "hono/bun";
import { cors } from "hono/cors";

const LOCALAI = process.env.LOCALAI_URL ?? "http://127.0.0.1:8080";
const MODEL = process.env.LOCALAI_MODEL ?? "josiefied-qwen3-8b-abliterated-mlx";
const PORT = Number(process.env.PORT ?? 3000);
const STARTED_AT = new Date();

const app = new Hono();

// ---- 事件日誌（ring buffer，最多 300 筆）----
type LogEntry = {
  t: string; // ISO time
  level: "info" | "warn" | "error";
  event: string;
  detail?: string;
};
const logs: LogEntry[] = [];
const MAX_LOGS = 300;
function log(level: LogEntry["level"], event: string, detail?: string) {
  const entry: LogEntry = { t: new Date().toISOString(), level, event, detail };
  logs.push(entry);
  if (logs.length > MAX_LOGS) logs.shift();
  const line = `[${entry.t}] ${level.toUpperCase()} ${event}${detail ? " — " + detail : ""}`;
  console.log(line);
}

app.use("/api/*", cors());

// 基本資訊：模型名稱、版本
app.get("/api/info", (c) =>
  c.json({
    model: MODEL,
    localai: LOCALAI,
    builtWith: "glm-5.3",
    startedAt: STARTED_AT.toISOString(),
  }),
);

// ---- 日誌 API ----
app.get("/api/logs", async (c) => {
  // 附帶健康狀態
  let localai = "ok";
  const t0 = performance.now();
  try {
    const r = await fetch(`${LOCALAI}/readyz`, { signal: AbortSignal.timeout(3000) });
    localai = r.ok ? "ok" : `http ${r.status}`;
  } catch (e) {
    localai = `down (${(e as Error).message})`;
  }
  const lagMs = Math.round(performance.now() - t0);
  // 聚合統計（以 chat/* 事件為主）
  const chatLogs = logs.filter((l) => l.event.startsWith("chat/"));
  const msList = chatLogs
    .map((l) => Number(l.detail?.match(/^(\d+)ms/)?.[1] ?? NaN))
    .filter((n) => Number.isFinite(n));
  const tokTotal = chatLogs.reduce(
    (acc, l) => acc + (Number(l.detail?.match(/↑(\d+)/)?.[1]) || 0),
    0,
  );
  const stats = {
    chatRequests: chatLogs.filter((l) => l.event === "chat/stream-done").length,
    aborted: chatLogs.filter((l) => l.event === "chat/stream-aborted").length,
    cancelled: chatLogs.filter((l) => l.event === "chat/client-cancelled").length,
    avgMs: msList.length ? Math.round(msList.reduce((a, b) => a + b, 0) / msList.length) : 0,
    maxMs: msList.length ? Math.max(...msList) : 0,
    promptTokensTotal: tokTotal,
    errors: logs.filter((l) => l.level === "error").length,
  };
  return c.json({
    now: new Date().toISOString(),
    startedAt: STARTED_AT.toISOString(),
    uptimeSec: Math.round((Date.now() - STARTED_AT.getTime()) / 1000),
    localai,
    localaiLagMs: lagMs,
    model: MODEL,
    stats,
    entries: [...logs].reverse(), // 新的在前
  });
});

// 代理聊天請求（SSE 串流轉發 + 心跳保活）
// Cloudflare 等 CDN 會砍閒置逾時的串流：模型思考中若 15 秒無輸出，
// 連線會被切斷（瀏覽器端就是 "error in input stream"）。
// 解法：每 15 秒送一列 `: ping` SSE 註解 — 對瀏覽器是無效註解、對 CDN 是活著的證明。
app.post("/api/chat", async (c) => {
  const body = await c.req.json();
  const msgPreview = (body.messages?.at(-1)?.content ?? "").slice(0, 40);
  const mode = body.metadata?.mode || "normal";
  const t0 = performance.now();
  let upstream: Response;
  try {
    upstream = await fetch(`${LOCALAI}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // 伺服器端統一補上：串流 + usage 統計（token 記錄不依賴前端）
      body: JSON.stringify({
        ...body,
        model: MODEL,
        stream: true,
        stream_options: { include_usage: true },
      }),
    });
  } catch (e) {
    log("error", "chat/upstream-unreachable", `${(e as Error).message} | msg="${msgPreview}"`);
    return c.json({ error: `LocalAI unreachable: ${(e as Error).message}` }, 502);
  }
  if (!upstream.ok || !upstream.body) {
    const text = await upstream.text().catch(() => "");
    log("error", "chat/upstream-error", `http ${upstream.status} | msg="${msgPreview}" | ${text.slice(0, 200)}`);
    return c.json({ error: `LocalAI error: ${upstream.status} ${text.slice(0, 300)}` }, 502);
  }

  // 包一層 stream：轉發 chunk + 注入心跳 + 記錄結束狀態
  let bytes = 0;
  let tail = ""; // 串流尾端文字，用來在最後一個 chunk 撈 usage（token 統計）
  const reader = upstream.body.getReader();
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  const encoder = new TextEncoder();

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let done = false;
      heartbeat = setInterval(() => {
        if (done) return;
        try {
          controller.enqueue(encoder.encode(": ping\n\n")); // SSE 註解行，瀏覽器會忽略
        } catch {
          /* controller closed */
        }
      }, 15_000);

      const finish = (why: string, level: LogEntry["level"]) => {
        done = true;
        if (heartbeat) clearInterval(heartbeat);
        try {
          controller.close();
        } catch {
          /* already closed */
        }
        const ms = Math.round(performance.now() - t0);
        // 從串流尾端解析 usage（stream_options.include_usage 的最後一個 chunk）
        let tokInfo = "";
        const usageMatch = tail.match(/"usage":\{[^}]*\}/);
        if (usageMatch) {
          try {
            const u = JSON.parse("{" + usageMatch[0] + "}");
            const pt = u.usage?.prompt_tokens, ct = u.usage?.completion_tokens;
            if (pt != null) tokInfo = ` · ↑${pt} ↓${ct ?? "?"} tok`;
          } catch {}
        }
        log(level, `chat/${why}`, `${ms}ms${tokInfo} · ${bytes}B · [${mode}] msg="${msgPreview}"`);
      };

      try {
        while (true) {
          const { done: d, value } = await reader.read();
          if (d) break;
          if (value) {
            bytes += value.byteLength;
            controller.enqueue(value);
            // 只留尾端 2KB，夠撈 usage 又不占記憶體
            tail = (tail + new TextDecoder().decode(value)).slice(-2048);
          }
        }
        finish("stream-done", "info");
      } catch (e) {
        // 上游（LocalAI）中途斷掉
        try {
          reader.releaseLock();
        } catch {}
        finish("stream-aborted", "error");
        log("error", "chat/upstream-stream-error", (e as Error).message);
      }
    },
    cancel() {
      if (heartbeat) clearInterval(heartbeat);
      // 瀏覽器端提前斷線（使用者停止、換頁）
      try {
        reader.cancel();
      } catch {}
      const ms = Math.round(performance.now() - t0);
      log("warn", "chat/client-cancelled", `${ms}ms · ${bytes}B · [${mode}] msg="${msgPreview}"`);
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no", // 告訴中間層不要緩衝
      Connection: "keep-alive",
    },
  });
});

// Token 計算器：用 LocalAI 真實 tokenizer（不是估算）
app.post("/api/tokenize", async (c) => {
  const { text } = await c.req.json().catch(() => ({ text: "" }));
  if (!text?.trim()) return c.json({ tokens: [], count: 0 });
  try {
    const res = await fetch(`${LOCALAI}/v1/tokenize`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: MODEL, content: text }),
    });
    if (!res.ok) throw new Error(`LocalAI ${res.status}`);
    const data = await res.json();
    const tokens = Array.isArray(data.tokens) ? data.tokens : [];
    return c.json({ tokens, count: tokens.length });
  } catch (e) {
    log("error", "tokenize/failed", (e as Error).message);
    return c.json({ error: String(e) }, 502);
  }
});

// prompt cache 實測：同一個長前綴打兩次，比較延遲
app.post("/api/cache-test", async (c) => {
  const { prefix } = await c.req.json().catch(() => ({ prefix: "" }));
  const sharedPrefix =
    prefix ||
    "請用心記住以下背景知識：AI 推論引擎在處理長提示時，可以把已計算過的 KV cache 保留起來，" +
      "下次遇到相同前綴就不用重算，這就是 prompt caching。請回答問題時先複誦這個概念一次。";
  const question = "剛剛提到的概念叫什麼？";
  const messages = [
    { role: "user", content: sharedPrefix },
    { role: "assistant", content: "好的，我記住了。" },
    { role: "user", content: question },
  ];

  const runOnce = async (tag: string) => {
    const t0 = performance.now();
    const res = await fetch(`${LOCALAI}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: MODEL, messages, max_tokens: 60, stream: false }),
    });
    const data = await res.json();
    const ms = Math.round(performance.now() - t0);
    const usage = data.usage ?? {};
    if (!res.ok) log("error", "cache-test/failed", `http ${res.status}`);
    log("info", `cache-test/${tag}`, `${ms}ms · prompt_tokens=${usage.prompt_tokens ?? "?"}`);
    return { ms, usage };
  };

  const cold = await runOnce("cold");
  const warm = await runOnce("warm");
  const speedup = cold.ms > 0 ? (cold.ms / warm.ms).toFixed(2) : "-";
  log("info", "cache-test/summary", `cold=${cold.ms}ms warm=${warm.ms}ms speedup=${speedup}x`);
  return c.json({ cold, warm, speedup, prefixLength: sharedPrefix.length });
});

// 說明頁：無副檔名路由
app.get("/moa", () => new Response(Bun.file("./public/moa.html")));
app.get("/moe", () => new Response(Bun.file("./public/moe.html")));
app.get("/log", () => new Response(Bun.file("./public/log.html")));
app.get("/benben-save-tokens", () =>
  new Response(Bun.file("./public/benben-save-tokens.html")),
);

app.use("*", serveStatic({ root: "./public" }));

log("info", "server/started", `port=${PORT} model=${MODEL}`);
console.log(`🚀 http://localhost:${PORT} (model: ${MODEL}) · /log for diagnostics`);
export default { port: PORT, fetch: app.fetch };
