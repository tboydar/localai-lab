import { unlinkSync } from "node:fs";
import { Hono } from "hono";
import { serveStatic } from "hono/bun";
import { cors } from "hono/cors";
import { Database } from "bun:sqlite";

const LOCALAI = process.env.LOCALAI_URL ?? "http://127.0.0.1:8080";
const MODEL = process.env.LOCALAI_MODEL ?? "josiefied-qwen3-8b-abliterated-mlx";
const PORT = Number(process.env.PORT ?? 3000);
const HOST = process.env.LOCALAI_LAB_HOST || "127.0.0.1";
const STARTED_AT = new Date();

// 日誌安全：訊息預覽需消毒，防止 log forging（把換行/控制字元拿掉，
// 攻擊者就無法用訊息內容偽造出「新的日誌行」）
function sanitizePreview(s: unknown, max = 40): string {
  return String(s ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ") // 換行、tab、控制字元（防 log forging）
    .replace(/[<>]/g, "") // < > 拿掉，降低 HTML 注入面
    .slice(0, max);
}

const app = new Hono();

// ---- 簡易 rate limit：每 IP 每分鐘最多 30 次 chat 請求（保護本機模型）----
const RATE_LIMIT = 30;
const RATE_WINDOW_MS = 60_000;
const hits = new Map<string, number[]>();
function rateLimited(ip: string): boolean {
  const now = Date.now();
  if (hits.size > 1000) {
    // 順手清掉過期 IP，避免 Map 無限成長
    for (const [k, v] of hits) {
      if (v.every((t) => now - t >= RATE_WINDOW_MS)) hits.delete(k);
    }
  }
  const arr = (hits.get(ip) ?? []).filter((t) => now - t < RATE_WINDOW_MS);
  if (arr.length >= RATE_LIMIT) {
    hits.set(ip, arr);
    return true;
  }
  arr.push(now);
  hits.set(ip, arr);
  return false;
}
function clientIp(c: { req: { header(n: string): string | undefined } }): string {
  // cloudflare tunnel → CF-Connecting-IP；一般代理 → X-Forwarded-For
  return (
    c.req.header("cf-connecting-ip") ||
    c.req.header("x-forwarded-for")?.split(",")[0].trim() ||
    "local"
  );
}

// ---- 事件日誌：bun:sqlite 持久化（重啟不消失），僅保留最近 1000 筆 ----
type LogEntry = {
  t: string; // ISO time
  level: "info" | "warn" | "error";
  event: string;
  detail?: string;
};
const db = new Database("logs.db", { create: true });
db.exec("PRAGMA journal_mode = WAL;");
db.exec(`CREATE TABLE IF NOT EXISTS logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  t TEXT NOT NULL,
  level TEXT NOT NULL,
  event TEXT NOT NULL,
  detail TEXT
);`);
db.exec("CREATE INDEX IF NOT EXISTS idx_logs_t ON logs(t);");
const insertLog = db.prepare(
  "INSERT INTO logs (t, level, event, detail) VALUES (?, ?, ?, ?)",
);
const trimLogs = db.prepare(
  "DELETE FROM logs WHERE id <= (SELECT COALESCE(MAX(id),0)-1000 FROM logs)",
);
function log(level: LogEntry["level"], event: string, detail?: string) {
  const t = new Date().toISOString();
  insertLog.run(t, level, event, detail ?? null);
  trimLogs.run();
  console.log(`[${t}] ${level.toUpperCase()} ${event}${detail ? " — " + detail : ""}`);
}
function recentLogs(): LogEntry[] {
  return db
    .query("SELECT t, level, event, detail FROM logs ORDER BY id DESC LIMIT 300")
    .all() as LogEntry[];
}

// The bundled pages fetch from this server. External UIs require explicit opt-in.
const corsOrigin = process.env.CORS_ORIGIN;
if (corsOrigin) app.use("/api/*", cors({ origin: [corsOrigin] }));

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
  // 聚合統計（以 chat/* 事件為主，取最近 300 筆）
  const entries = recentLogs();
  const chatLogs = entries.filter((l) => l.event.startsWith("chat/"));
  const msList = chatLogs
    .map((l) => Number(l.detail?.match(/^(\d+)ms/)?.[1] ?? NaN))
    .filter((n) => Number.isFinite(n));
  const tokTotal = chatLogs.reduce(
    (acc, l) => acc + (Number(l.detail?.match(/↑(\d+)/)?.[1]) || 0),
    0,
  );
  const sorted = [...msList].sort((a, b) => a - b);
  const median = sorted.length
    ? sorted[Math.floor(sorted.length / 2)]
    : 0;
  const stats = {
    chatRequests: chatLogs.filter((l) => l.event === "chat/stream-done").length,
    aborted: chatLogs.filter((l) => l.event === "chat/stream-aborted").length,
    cancelled: chatLogs.filter((l) => l.event === "chat/client-cancelled").length,
    avgMs: msList.length ? Math.round(msList.reduce((a, b) => a + b, 0) / msList.length) : 0,
    medianMs: median,
    maxMs: msList.length ? Math.max(...msList) : 0,
    rateLimited: entries.filter((l) => l.event === "chat/rate-limited").length,
    promptTokensTotal: tokTotal,
    errors: chatLogs.length
      ? db
          .query("SELECT COUNT(*) AS n FROM logs WHERE level='error'")
          .get().n
      : 0,
  };
  return c.json({
    now: new Date().toISOString(),
    startedAt: STARTED_AT.toISOString(),
    uptimeSec: Math.round((Date.now() - STARTED_AT.getTime()) / 1000),
    localai,
    localaiLagMs: lagMs,
    model: MODEL,
    stats,
    entries: recentLogs(), // 新的在前
  });
});

// 代理聊天請求（SSE 串流轉發 + 心跳保活）
// Cloudflare 等 CDN 會砍閒置逾時的串流：模型思考中若 15 秒無輸出，
// 連線會被切斷（瀏覽器端就是 "error in input stream"）。
// 解法：每 15 秒送一列 `: ping` SSE 註解 — 對瀏覽器是無效註解、對 CDN 是活著的證明。
app.post("/api/chat", async (c) => {
  const ip = clientIp(c);
  if (rateLimited(ip)) {
    log("warn", `chat/rate-limited`, `ip=${ip}`);
    return c.json({ error: "太多請求，請一分鐘後再試 😅" }, 429);
  }
  const body = await c.req.json();
  const msgPreview = sanitizePreview(body.messages?.at(-1)?.content ?? "");
  const mode = body.metadata?.mode || "normal";
  const t0 = performance.now();
  const payload = JSON.stringify({
    ...body,
    model: MODEL,
    stream: true,
    stream_options: { include_usage: true },
  });
  const callUpstream = () =>
    fetch(`${LOCALAI}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: payload,
    });
  let upstream: Response;
  try {
    try {
      upstream = await callUpstream();
    } catch (firstErr) {
      // MLX 後端偶爾卡死，LocalAI 會砍掉重建（約需數秒~數十秒）。
      // 等 5 秒重試一次，通常第二發就成功。
      log("warn", "chat/upstream-retrying", `${(firstErr as Error).message} | msg="${msgPreview}"`);
      await new Promise((r) => setTimeout(r, 5000));
      upstream = await callUpstream();
      log("info", "chat/upstream-retry-ok", `msg="${msgPreview}"`);
    }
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

// ---- 語音合成（TTS）：用 macOS 內建 say 指令，台灣正體中文女聲（Meijia 美佳）----
const TTS_VOICES = [
  "Meijia (Premium)", // 最高品質台灣女聲
  "Meijia (Enhanced)",
  "Meijia",
  "Shelley (Chinese (Taiwan))",
  "Flo (Chinese (Taiwan))",
  "Sandy (Chinese (Taiwan))",
];
app.post("/api/tts", async (c) => {
  const ip = clientIp(c);
  if (rateLimited(ip)) {
    log("warn", "tts/rate-limited", `ip=${ip}`);
    return c.json({ error: "太多請求，請一分鐘後再試 😅" }, 429);
  }
  const { text, voice, rate } = await c.req.json().catch(() => ({}));
  const clean = sanitizePreview(text ?? "", 300);
  if (!clean.trim()) return c.json({ error: "沒有文字" }, 400);
  const v = TTS_VOICES.includes(voice) ? voice : TTS_VOICES[0];
  const r = Math.min(300, Math.max(80, Number(rate) || 180)); // 語速 80–300 字/分

  const outFile = `/tmp/localai-tts-${Date.now()}.wav`;
  const proc = Bun.spawnSync([
    "say", "-v", v, "-r", String(r),
    "-o", outFile, "--data-format=LEI16@22050",
    clean,
  ]);
  if (proc.exitCode !== 0) {
    log("error", "tts/failed", `exit ${proc.exitCode} ${proc.stderr?.toString().slice(0, 100)}`);
    return c.json({ error: "合成失敗" }, 500);
  }
  const wav = Bun.file(outFile);
  const buf = await wav.arrayBuffer();
  try { unlinkSync(outFile); } catch {}
  log("info", "tts/done", `${v} · ${clean.length}字 · ${r}wpm · ${buf.byteLength}B`);
  return new Response(buf, {
    headers: { "Content-Type": "audio/wav", "Cache-Control": "no-store" },
  });
});
app.get("/api/tts/voices", (c) => c.json({ voices: TTS_VOICES }));

// ---- 本機生圖：代理 LocalAI diffusers 模型（/v1/images/generations）----
const IMAGE_MODEL =
  process.env.LOCALAI_IMAGE_MODEL ?? "z-image-turbo-diffusers";
app.post("/api/image", async (c) => {
  const ip = clientIp(c);
  if (rateLimited(ip)) {
    log("warn", "image/rate-limited", `ip=${ip}`);
    return c.json({ error: "太多請求，請一分鐘後再試 😅" }, 429);
  }
  const { prompt, size } = await c.req.json().catch(() => ({}));
  const clean = sanitizePreview(prompt ?? "", 500);
  if (!clean.trim()) return c.json({ error: "沒有提示詞" }, 400);
  const t0 = performance.now();
  const generate = () =>
    fetch(`${LOCALAI}/v1/images/generations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: IMAGE_MODEL,
        prompt: clean,
        size: size || "1024x1024",
        n: 1,
        // @ts-expect-error LocalAI 擴充參數
        steps: 8, // turbo 模型 8 步即成
        cfg_scale: 1.5,
        response_format: "b64_json",
      }),
      signal: AbortSignal.timeout(600_000), // 首次載入模型需數分鐘，最多等 10 分鐘
    });
  try {
    let res: Response;
    try {
      res = await generate();
    } catch (firstErr) {
      // MPS 上 diffusers 偶爾在連續生成後失敗：等 8 秒重試一次通常就成功
      log("warn", "image/retrying", `${(firstErr as Error).message} | ${clean}`);
      await new Promise((r) => setTimeout(r, 8000));
      res = await generate();
    }
    const data = await res.json();
    if (!res.ok) throw new Error(`LocalAI ${res.status}: ${JSON.stringify(data).slice(0, 150)}`);
    let b64 = data.data?.[0]?.b64_json;
    if (!b64 && data.data?.[0]?.url) {
      // LocalAI 可能回 URL 而非 b64：伺服器端抓回來轉 base64
      const img = await fetch(data.data[0].url, { signal: AbortSignal.timeout(30_000) });
      const buf = await img.arrayBuffer();
      b64 = Buffer.from(buf).toString("base64");
    }
    if (!b64) throw new Error("回應中沒有圖片");
    const ms = Math.round(performance.now() - t0);
    log("info", "image/done", `${ms}ms · ${clean}`);
    return c.json({ b64: b64, ms, size: size || "1024x1024" });
  } catch (e) {
    log("error", "image/failed", `${(e as Error).message} | ${clean}`);
    return c.json({ error: (e as Error).message }, 502);
  }
});

// 說明頁：無副檔名路由
app.get("/moa", () => new Response(Bun.file("./public/moa.html")));
app.get("/moe", () => new Response(Bun.file("./public/moe.html")));
app.get("/log", () => new Response(Bun.file("./public/log.html")));
app.get("/benben-save-tokens", () =>
  new Response(Bun.file("./public/benben-save-tokens.html")),
);
app.get("/meeting-20260814", () =>
  new Response(Bun.file("./public/meeting-20260814.html")),
);
app.get("/history", () => new Response(Bun.file("./public/history.html")));
app.get("/voice", () => new Response(Bun.file("./public/voice.html")));
app.get("/gen-image", () => new Response(Bun.file("./public/gen-image.html")));

app.use("*", serveStatic({ root: "./public" }));

log("info", "server/started", `port=${PORT} model=${MODEL}`);
console.log(`🚀 http://${HOST}:${PORT} (model: ${MODEL}) · /log for diagnostics`);
export default { hostname: HOST, port: PORT, fetch: app.fetch };
