# LocalAI Lab

以 Bun + Hono 打造的 LocalAI 本機實驗室。專案提供串流聊天、token 計算、prompt cache 實測、服務日誌、文字轉語音與本機生圖等頁面，預設代理到本機 LocalAI 服務。

這個 repo 只包含 Web 控制台與實驗頁面；LocalAI 服務、聊天模型與生圖模型需要另外安裝並啟動。

## 功能亮點

- 串流聊天：代理 LocalAI `/v1/chat/completions`，以 SSE 回傳，並每 15 秒送心跳避免閒置串流被中間層切斷。
- 多種聊天模式：一般、Caveman、Lit、Full、Ultra、文言文、廢話生成器，以及數種寫作／教學／拷問模式。
- Token 計算器：透過 LocalAI `/v1/tokenize` 使用模型實際 tokenizer，而非前端估算。
- Prompt cache 實測：同一個長前綴連續推論兩次，比較 cold/warm 延遲與 prompt tokens。
- 服務日誌：事件寫入本機 SQLite `logs.db`，`/log` 頁面顯示健康狀態、延遲、限流、錯誤與近期事件。
- 文字轉語音：`/voice` 使用 macOS 內建 `say` 指令合成台灣正體中文語音。
- 本機生圖：`/gen-image` 代理 LocalAI `/v1/images/generations`，預設使用 diffusers 圖像模型。
- 說明文件頁：包含 MoA、MoA vs MoE、省 Token 指南、會議紀錄與版本歷史。

## 快速開始

### 前置需求

- Bun（專案使用 Bun runtime、Bun SQLite 與 Bun 檔案 API）
- 已啟動的 LocalAI 服務；預設位址為 `http://127.0.0.1:8080`
- LocalAI 中已載入聊天模型；若要使用 `/gen-image`，還需要可用的 diffusers 圖像模型
- `/voice` 依賴 macOS `say` 指令與系統語音；非 macOS 環境無法使用這項功能

### 安裝與啟動

```bash
git clone https://github.com/tboydar/localai-lab.git
cd localai-lab
bun install
bun run dev
```

開啟 <http://127.0.0.1:3000>。先用 [API 資訊](http://127.0.0.1:3000/api/info) 確認模型名稱與 LocalAI 位址，再從 [日誌頁](http://127.0.0.1:3000/log) 確認模型服務可連線。若模型名稱不同，請修改下方的 `LOCALAI_MODEL` 後重啟。

> **從舊版升級**　Web 控制台改為預設只接受本機連線。若要供另一台裝置使用，請明確設定 `LOCALAI_LAB_HOST` 並限制網路存取。另行託管的前端需再指定 `CORS_ORIGIN`。內建頁面不需額外設定。

`bun run dev` 會以 hot reload 啟動；不需要 hot reload 時可使用：

```bash
bun run start
```

注意：不要直接用 `bun run index.ts` 啟動。根目錄的 `index.ts` 是 `bun init` 留下的佔位檔，實際伺服器入口是 `src/index.ts`。

## 環境設定

預設值已寫在 `src/index.ts`，一般本機開發不一定要建立 `.env`。如需覆寫，可複製範例：

```bash
cp .env.example .env
```

| 變數 | 預設值 | 說明 |
| --- | --- | --- |
| `LOCALAI_LAB_HOST` | `127.0.0.1` | Web 控制台的監聽位址 |
| `PORT` | `3000` | Web 服務監聽埠 |
| `CORS_ORIGIN` | 未設定 | 可選用一個跨來源前端，例如 `http://127.0.0.1:5173` |
| `LOCALAI_URL` | `http://127.0.0.1:8080` | LocalAI 服務位址 |
| `LOCALAI_MODEL` | `josiefied-qwen3-8b-abliterated-mlx` | 聊天與 tokenize 使用的模型名稱 |
| `LOCALAI_IMAGE_MODEL` | `z-image-turbo-diffusers` | 生圖使用的 LocalAI 圖像模型名稱 |

## 如何解讀快取測試的倍數

[`POST /api/cache-test`](src/index.ts)用相同的三則訊息，連續送出兩次非串流請求。每次從發送前開始計時，直到回應 JSON 解析完成，使用 [`performance.now()` 的毫秒差值](https://developer.mozilla.org/en-US/docs/Web/API/Performance/now)。`cold` 和 `warm` 代表呼叫順序，端點沒有在第一輪前清除模型快取。

假設第一輪 1,200 ms、第二輪 800 ms，`speedup` 會顯示 `1.50`，總等待時間縮短約 33%。要判斷自己的環境是否穩定加速，可以固定模型和前綴，記下五組兩輪耗時與回應長度，排除有 `cache-test/failed` 的組別，再比較各組倍數的中位數。模型暖機和輸出長短也會影響耗時。

## 頁面導覽

| 路徑 | 內容 |
| --- | --- |
| `/` | 聊天實驗室、token 計算器、prompt cache 實測 |
| `/log` | 服務健康狀態與事件日誌 |
| `/history` | 專案版本歷史 |
| `/voice` | 文字轉語音 |
| `/gen-image` | 本機文字生圖 |
| `/moa` | Mixture-of-Agents 中文說明 |
| `/moe` | MoA vs MoE 比較 |
| `/benben-save-tokens` | 省 Token 指南 |
| `/meeting-20260814` | 2026-08-14 省 Token 會議紀錄 |

主要 API：

| API | 說明 |
| --- | --- |
| `GET /api/info` | 模型、LocalAI 位址與啟動時間 |
| `POST /api/chat` | 串流聊天代理 |
| `POST /api/tokenize` | 文字 tokenize |
| `POST /api/cache-test` | prompt cache cold/warm 實測 |
| `GET /api/logs` | 健康狀態、統計與近期日誌 |
| `POST /api/tts` | 文字轉語音 |
| `GET /api/tts/voices` | 可用語音清單 |
| `POST /api/image` | 文字生圖 |

聊天、TTS 與生圖 API 共用簡易限流：每個 IP 每分鐘最多 30 次請求。

## 專案結構

```text
.
├── src/
│   └── index.ts                  # Hono 伺服器與 API 代理，實際入口
├── public/
│   ├── index.html                # 聊天實驗室首頁
│   ├── log.html                  # 日誌與健康狀態頁
│   ├── history.html              # 版本歷史頁
│   ├── voice.html                # 文字轉語音頁
│   ├── gen-image.html            # 本機生圖頁
│   ├── moa.html                  # MoA 說明頁
│   ├── moe.html                  # MoA vs MoE 比較頁
│   ├── benben-save-tokens.html   # 省 Token 指南
│   └── meeting-20260814.html     # 會議紀錄
├── scripts/
│   └── clean-logs.ts             # 一次性清理歷史日誌控制字元的腳本
├── index.ts                      # bun init 佔位檔；不是伺服器入口
├── package.json                  # Bun scripts 與套件相依
├── tsconfig.json
└── .env.example                  # 環境變數範例
```

## 資料與隱私

- 聊天室畫面的完整歷史紀錄存放在瀏覽器 `localStorage`；伺服器不保存完整對話。
- 伺服器事件日誌存放在專案目錄下的 `logs.db`（SQLite，WAL 模式），最多保留最近 1000 筆；`logs.db` 已被 `.gitignore` 排除。
- 日誌可能包含經消毒的提示詞或訊息片段，用於除錯與統計；請勿在實驗頁輸入敏感資料。
- 預設 `LOCALAI_URL` 指向本機。若改成遠端服務，提示詞與圖片請求會送到該端點。`/api/info` 會傳回這個位址，請勿在網址內放入憑證。

## 常見問題

### 為什麼 `bun run index.ts` 只印出 `Hello via Bun!`？

根目錄 `index.ts` 是初始化專案時留下的佔位檔。請使用 `bun run dev` 或 `bun run start`，兩者都會執行 `src/index.ts`。

### `/api/chat` 回傳 `LocalAI unreachable` 怎麼辦？

確認 LocalAI 已在 `LOCALAI_URL` 指定的位址運行，且 `/readyz` 可正常回應。若 LocalAI 不在預設位址，請在 `.env` 設定 `LOCALAI_URL`。

### `/voice` 為什麼沒有聲音？

`/voice` 使用 macOS 內建 `say` 指令與系統語音（預設優先使用 Meijia）。請確認系統已安裝對應語音；非 macOS 環境目前不支援此功能。

### `/gen-image` 為什麼要等很久？

首次請求可能需要載入圖像模型，之後每張圖也可能需要數分鐘。後端最長等待 10 分鐘，前端會顯示等待時間與進度提示。

### 日誌重啟後還在嗎？

會。事件日誌存放在 SQLite `logs.db`，不是只存在記憶體；伺服器重啟後仍可看到近期事件。

## 開發驗證

安裝相依後可執行 TypeScript 檢查：

```bash
bunx tsc --noEmit
```

目前 `package.json` 沒有測試或 lint script。

## 相關連結

- [GitHub repository](https://github.com/tboydar/localai-lab)
- [Bun](https://bun.com)
- [Hono](https://hono.dev)
