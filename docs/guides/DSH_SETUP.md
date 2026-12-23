# DSH 端安裝說明（本機或另一臺設備）

`qq-bridge` 倉庫本身包含橋接、控制臺和插件，但 **DSH 端的兩個聊天模式（`qq-chat` / `qq-chat-v2`）以及 MCP 掛載** 不在倉庫根目錄，需要通過本說明安裝到目標設備的 DSH 環境中。

> **上游行為標註**：本文中的 `[Hook]`、進程枚舉、PID/pipe 等均為 SnowLuma 接入日誌字段；qq-bridge 不注入、不掛鉤、不修改 SnowLuma 本體。

## 兼容範圍

桌面版端口自動發現默認開啟。多實例或固定端點部署可將 `config.json` 的
`dsh.autoDiscoverPort` 設為 `false`，此時橋接只使用配置的地址，不掃描或重綁其他實例。

協議代際與預設 schema 必須分別匹配，不能只憑斜槓 RPC 判斷可用性（[#9](https://github.com/Derpyu520/qq-bridge/issues/9)）。

| DSH 版本 | 處理方式 |
| --- | --- |
| 0.1.1-rc.2 及更早 | 歷史標籤 `v0.1.0`；當前分支不支持舊點號協議 |
| 0.1.2-alpha.1 | 歷史標籤 `v0.1.2-alpha.1` 使用 `persona.text`；當前分支不兼容該 schema |
| 0.1.2 的其他版本～0.1.4 | 當前預設不支持；沒有逐版本驗證的標籤映射，建議升級到已驗證版本 |
| 0.1.5-rc.1 / 0.1.7-rc.2 | 分別使用歷史標籤 `v0.1.5` / `v0.1.7` |
| 0.2.0-rc.2 / 0.2.1-rc.2 | 上一版適配目標；0.2.1 線使用 `v0.2.1-r1` / `v0.2.1-r2` |
| 0.2.2-rc.1 | 當前版本已有適配與驗證記錄（`v0.2.2-rc1`，需 Node.js ≥24.9） |

DSH 0.2.2 起上游要求 Node.js **≥24.9**；橋接程序本身仍兼容 `>=22.13`，
與 DSH 同機部署時請以 DSH 的要求為準。歷史標籤不包含後續安全修復；
0.2.1-rc.3 / rc.4 的變化已併入 0.2.2 的適配與驗證記錄（見
[DSH 0.2.2 適配記錄](DSH_022_ADAPTATION.md)），但仍不能把某個環境成功或失敗的結果
推廣到全部安裝。

## 安裝步驟

在目標設備上：

1. **克隆/獲取倉庫**：

   ```bash
   git clone https://github.com/Derpyu520/qq-bridge.git
   cd qq-bridge
   ```

   > 默認分支 `main` 是正式發佈線，具體版本以 [Releases](https://github.com/Derpyu520/qq-bridge/releases) 為準，clone 下來無需切換分支。
   > `dev` 是開發與測試線，不保證穩定；只在想參與開發或測試未發佈改動時才切過去。

2. **安裝依賴**：

   ```bash
   npm install
   ```

   > `postinstall` 會自動修補 `@snowluma/sdk` 的 ESM 打包 bug。

3. **創建配置文件**：

   ```bash
   cp config.example.json config.json
   ```

   > Windows CMD 用戶請用：`copy config.example.json config.json`

   然後編輯 `config.json`，填寫：

   - `snowluma.wsUrl` / `httpUrl`（例如 `ws://127.0.0.1:3001` / `http://127.0.0.1:3000`，分別對應 OneBot WebSocket 與 HTTP API 端口）
   - `snowluma.accessToken`
   - `dsh.authToken`（通常留空：橋接優先使用本機 DSH 持久化簽名密鑰生成會話 Cookie，不依賴 guard 日誌；舊啟動日誌僅作為兼容兜底）
   - `ownerQQ`
   - `allow.private` / `allow.groups`

4. **運行 DSH 端安裝腳本**：

   ```bash
   node scripts/setup-dsh.mjs
   ```

   默認安裝到 `web` profile；如果 DSH 使用其他 profile，可以傳參：

   ```bash
   node scripts/setup-dsh.mjs <profile名>
   ```

   腳本會完成：

   - 安裝 agent preset：通過 `plugins/qq-agent-presets` 這個 DSH bundle 把 `qq-chat` / `qq-chat-v2` 兩條 `@deepseek-ai/dsh-agent-preset` 行插入 profile（DSH 0.1.7 起 preset **不再是** `~/.dsh/.agent-presets/<名>/` 目錄，該目錄完全不被讀取）。patch 由 `scripts/build-agent-preset-patches.mjs` 從 `dsh/agent-presets/` 的權威源生成
   - 在 `~/.dsh/profiles/web/cordis.patch.yml` 掛載：
     - `mcp-snowluma`（`src/mcp-snowluma-safe.js`，帶 `toolCallTimeoutMs: 725000`）
     - `mcp-snowluma-host`（`src/mcp-host-server.js`）
     - `mcp-web-search-safe`（`src/mcp-web-search-safe.js`）
   - 在 `~/.dsh/profiles/web/package.json` 註冊 `qq-mode-console` 與 `qq-agent-presets`（`dsh.profile.bundles` + `link:` 依賴），並維護 `node_modules` 下的 junction
   - 把 `qq-mode` 的默認模式設為 `reserved2`（二代仿真）
   - 創建本地 `state/mode.json`（`mode: reserved2`）作為 DSH settings 不可用時的兜底
   - 嘗試自動執行 `dsh plugin --profile web install`（當 `dsh` CLI 在 PATH 中可用時），註冊兩個插件的 bundle 依賴；若 `dsh` 不在 PATH，缺失依賴時 DSH 會提示補跑

   > 腳本可重複運行（冪等）：它會重建 `qq-agent-presets` 的 preset patch、更新 MCP 路徑並重建失效的插件鏈接。
   > MCP 條目通過 YAML 解析後**按頂層 `insert` 內的條目 id 增刪**（不依賴標記註釋），支持帶引號的 id、共享 `insert` 與行內 YAML，並保留其他插件配置和嵌套數據。
   > 腳本在寫入前驗證 YAML；無法解析時停止，不覆蓋配置或 preset。只修復歷史版本在文件開頭遺留的多餘 `[]`，不會刪除正文中的空數組或文本。
   > YAML 格式與註釋會在序列化時規範化；每次**實際改動內容**前，完整原文會保存在同目錄的 `cordis.patch.yml.bak-<ISO 時間戳>`（例如 `cordis.patch.yml.bak-2026-10-31T13-10-31-123Z`），只保留最近 5 份；內容無需改動時不會新增備份。
   > 可用 `node scripts/test-audit-setup.mjs` 驗證冪等性、配置保留、路徑邊界和 Windows CLI 調用；測試只使用獨立的臨時倉庫和 DSH_HOME，不啟動真實 DSH。
   > 已存在的 `qq-bridge/state/mode.json` 會被保留（不覆蓋用戶設置）；全新安裝才會寫入 `mode: reserved2`。
   > 如果之後把 `qq-bridge` 目錄移動/重新 clone 到別的路徑，請重新運行一次本腳本，否則 DSH 裡的 MCP/插件絕對路徑會指向舊位置。
   > 也可用環境變量指定 DSH 根目錄：`DSH_HOME=/path/to/.dsh node scripts/setup-dsh.mjs <profile>`。
   > `<profile>` 必須是單個目錄名，不能包含路徑分隔符或 `..` 路徑跳轉。離線準備配置時，可設置 `QQ_BRIDGE_SKIP_DSH_INSTALL=1` 跳過自動安裝 bundle，隨後手動運行 `dsh plugin --profile <profile> install`。
   > Windows 下腳本通過隱藏的 `cmd.exe` 調用 npm 的 `dsh.cmd` 啟動器；`DSH_HOME` 和 profile 參數會傳給該進程。

5. **重啟 DSH**：

   必須重啟 DSH（或讓 DSH 重新加載 profile），新 preset 和 MCP 工具才會生效。

   > 默認模式為 **`reserved2`（二代仿真）**，即“文本不自動轉發、AI 通過工具自主收發”。如果你想改用 `chat` / `closed-agent` / `reserved`，在**橋接控制臺**（默認 `http://127.0.0.1:3100`）頂部按鈕切換即可 —— 橋接會同時寫入 DSH 設置與本地 `state/mode.json`，**無需重啟**（每 5 秒輪詢即時生效）。本地文件保存模式兜底與 `closedAgentPreset`；正常情況下模式以 DSH 設置為準，請通過控制臺切換。

## 驗證是否裝好

離線安全迴歸：`node scripts/test-audit-setup.mjs` 與 `node scripts/test-audit-setup-guards.mjs`。後者直接執行兩套 preset 的限制插件，驗證本地工具、未聲明工具與裸 `web_fetch` / `web_search` 被拒絕，而帶 SSRF 防護的 `mcp__web-search-safe__*` 仍然可用。更新 preset 後需重新運行安裝腳本並重啟 DSH，現有 DSH 安裝中的舊副本才會更新。

1. **一鍵自檢**：`npm run verify:adaptation` —— 覆蓋 preset persona schema、bundle patch 與工具守衛、版本身份一致性、preset fail-closed 護欄，以及運行中 DSH 的協議與活體回合（`qq-mode`、`session/projections`、`session/control`、`stopSessionWork`、`$events`、`session/modelCatalog` 等）。具體斷言數量以腳本輸出為準。
   > 若你的環境禁止起子進程（例如在 DSH 的沙箱會話裡跑），腳本內那批 `node --check` 語法檢查會被**顯式記為跳過**（`⏭`）而不是報假失敗 —— 請在普通終端重跑以覆蓋它們。
2. **切換橋接模式**：打開橋接控制臺（默認 `http://127.0.0.1:3100`），頂部的「聊天模式 / 封閉 Agent / 一代仿真模式 / 二代仿真模式」按鈕即為當前生效的切換入口。控制臺會同時寫入 DSH 設置與本地 `state/mode.json`。
   > ℹ️ DSH 設置頁 `Plugins → Plugin configuration` 裡**不會**出現 `qq-mode` 卡片：該槽位要求插件自帶瀏覽器半（`package.json` 的 `dsh.client` + `lib/client.js`），而 `plugins/qq-mode-console` 只實現了 host 半。`qq-mode` 命名空間本身**可用**（`settings/describe` 能列出、`settings/update` 能寫成功），缺的只是那張 GUI 表單 —— 所以模式改走控制臺。參見下方「常見問題」。
   > DSH 0.2.0 起命名空間**不再需要任何註冊調用**：它由 profile 裡 `id: qq-mode` 那條 loader entry + 插件導出的 `Config`（帶 `volatile` 字段）推導出來。0.1.x 的 `ctx.settings.register()` 已被 DSH 刪除。
3. **新建會話時**：agent preset 列表中應能看到：
   - `QQ 聊天角色`（`qq-chat`）
   - `QQ 聊天角色（二代仿真）`（`qq-chat-v2`）
4. **工具列表**：QQ 會話中應能看到 `mcp__snowluma__*`、`mcp__snowluma-host__*`、`mcp__web-search-safe__*` 等工具；不應看到 `dev_*` 等開發工具。

## 常見問題

- **啟動時先出現「連接斷開（1006）」隨後恢復**：部分 SnowLuma 部署會為 HTTP 與 WS 使用不同令牌，而 `config.json` 的 `snowluma.accessToken` 只顯式保存一個值。首次 WS 連接可能因此失敗，再由橋接從 `snowluma.homeDir` 的 `config/onebot_<QQ號>.json` 發現對應令牌並重連。僅在這條自愈鏈路成功時，短暫 1006 屬於預期現象；如果持續失敗或收不到消息，則需檢查令牌和 `homeDir`，不能一概視為正常。
- **QQ 上毫無反應，但橋接日誌說「SnowLuma 已連接」**：已連接只表示 WebSocket 建立，不能證明 QQ 數據鏈路正常，可能是上游接入層（SnowLuma 的 `[Hook]`）未收到數據，也可能是橋接配置或會話路由問題，應按以下順序排查。
  1. 打開控制臺「運行總覽」，看 **`SnowLuma 上游`** 卡片：`已連接 · 未接收` 表示連接存在但未收到上游數據；「訪問與安全」頁會有對應告警條與處置建議。`GET /api/status` 的 `snowluma` 字段（`degraded` / `good` / `hint`）給的是同一份判斷。
  2. 去看 **SnowLuma 自己的接入日誌** `logs/snowluma-*.log`，搜 `[Hook]`（以下均為 SnowLuma 日誌字段）：
     - `receive path stale: … reporting good=false` —— 日誌：收不到數據（會自愈，也可能不自愈）
     - `process enumeration timed out after 4000ms` —— 日誌：連 QQ 進程都枚舉不到
     - 正常應有 `login detected: PID=…` + `pipe connected: PID=…` —— 日誌字段
  3. 再核對白名單、DSH 會話與橋接日誌，排除本項目的配置問題。是否升級 SnowLuma 應根據其發佈說明判斷；本項目只讀取本機接入配置與上游健康狀態，不部署、不修改上游本體。歷史核驗僅證明 **1.14.9 與 1.14.20** 的原生組件相同，因此那次版本升級不能修復原生 hook 掛載問題，不能推廣為所有版本的結論（見 [DSH 0.2.0 適配記錄](DSH_020_ADAPTATION.md)）。
  4. 順帶確認 QQ 客戶端本身是登錄狀態、沒有被頂號；SnowLuma **1.14.20** 已驗證會通過 `bot_status` 事件報告賬號上下線，橋接日誌會記錄「QQ 賬號會話已離線」。
  > 橋接自身不包含原生注入組件，也不啟動或控制 SnowLuma / QQ；遇到上游接入失敗應先檢查 SnowLuma 日誌，而不是直接歸因於橋接。
- **看不到 `qq-mode` 設置卡片**：這是**已知限制**，不是配置錯誤。DSH 的 `settings.plugin.item` 槽位只渲染「host 已註冊的命名空間 ∩ 聲明瞭該 key 的卡片」，而卡片必須由插件的**瀏覽器半**（`package.json` 的 `dsh.client` + `lib/client.js`）註冊；`plugins/qq-mode-console` 目前只有 host 半。反覆重跑 `setup-dsh.mjs` 或重啟 DSH 都不會讓卡片出現。要真正修好需補一個 `lib/client.js`。
- **改了模式卻不生效 / 5 秒後被改回去**：**此問題已在 `src/bridge.js` 修復**（橋接需重啟後生效）。歷史成因：`refreshMode()` 每 5 秒被 `checkDsh` 調用一次，先讀 DSH 的 `qq-mode` 命名空間，只要有合法值就**直接 return，完全忽略本地 `state/mode.json`**；而命名空間的默認值始終存在，所以 DSH 側永遠有值 —— 於是控制臺寫本地文件會在下一次輪詢被覆蓋回滾。現在 `POST /api/mode` 會**寫穿到 DSH 設置**（`api.settings.update({ ns: 'qq-mode', patch: { mode } })`），響應裡新增 `dshSynced` 字段；若寫穿失敗（DSH 未運行等）會記日誌並保留本地值。注意 `settings/update` 在 0.2.0 是**多參數** RPC：args 是 `{ ns, patch, expectedRevision }` 平鋪，**不是** `{ request: {...} }`（傳 request 會被網關拒為 `gateway/arguments-invalid`）。同源問題：`closedAgentPreset` 在 DSH schema 裡不存在，原先也因這個提前 return 而失效，現已改為始終以本地 `state/mode.json` 為準。若仍看到回滾，檢查橋接日誌裡是否有「寫穿 DSH 設置失敗」。
- **MCP 工具沒有出現**：確認 `cordis.patch.yml` 中三個 MCP 條目的路徑指向當前倉庫，並重啟 DSH。
- **preset 沒有出現**：DSH 0.1.7 起 preset **不再**是 `~/.dsh/.agent-presets/<名>/` 目錄（該目錄完全不被讀取）。preset 現在是 profile 裡的一條 `@deepseek-ai/dsh-agent-preset` 行，由 `plugins/qq-agent-presets` 這個 bundle 提供。檢查 profile 的 `package.json` 的 `dsh.profile.bundles` 是否含 `qq-agent-presets`、`dependencies` 是否有對應的 `link:`，以及 `~/.dsh/profiles/web/node_modules/qq-agent-presets` 鏈接是否存在；缺了就重跑 `node scripts/setup-dsh.mjs` 再重啟 DSH。橋接裡可用 `npm run probe:protocol` / `npm run verify:adaptation` 確認 `agentPresets/list` 裡能看到 `qq-chat`、`qq-chat-v2`。
- **安裝完成但 RPC 看不到預設或設置**：先對照安裝腳本與運行中的 DSH/橋接是否使用相同用戶、`DSH_HOME` 和 profile。終端裡的 `--dump-config` 只證明該終端所用配置已合成，不證明後臺進程使用同一份配置。[#77 的最終討論](https://github.com/Derpyu520/qq-bridge/issues/77)已將該次故障定位為運行用戶不一致。若同一進程的插件註冊表能看到預設，而 RPC 仍看不到，需保留安裝形態和最小診斷繼續定位 DSH 作用域問題（[#97](https://github.com/Derpyu520/qq-bridge/issues/97)）；不能回退到完整工具預設繞過檢查。
- **`Cannot find package 'js-yaml'` 等依賴缺失**：Release 源碼包不包含 `node_modules`。在解壓後的倉庫根目錄運行 `npm install`，確認成功後再啟動；不要跳過 `postinstall`。`package.json` 和鎖文件已聲明 `js-yaml`（[#91](https://github.com/Derpyu520/qq-bridge/issues/91)）。
- **網頁、搜索或圖片因 fake-ip 被攔截**：Clash/mihomo 的 fake-ip 可能把域名映射到 `198.18.0.0/15`，該段仍屬於禁止訪問的保留地址。可按 [mihomo DNS 官方文檔](https://wiki.metacubex.one/config/dns/)切換 `enhanced-mode: redir-host`，或在 `fake-ip-filter-mode: blacklist` 時讓受影響的公網域名命中 `fake-ip-filter`，使其返回真實地址；修改後清理代理及系統 DNS 緩存再試。橋接仍會校驗真實解析結果，不提供跳過私有地址檢查的開關（[#40](https://github.com/Derpyu520/qq-bridge/issues/40)、[#111](https://github.com/Derpyu520/qq-bridge/issues/111)）。
- **啟動 DSH 報 `failed to parse overlay cordis.patch.yml: YAMLException`**：多為歷史版腳本殘留的空數組 `[]` 引發。重新運行最新版腳本（會自動剝離）即可，或手動刪除該文件裡獨立成行的 `[]` 後重啟 DSH。
- **啟動 DSH 報 `cannot resolve profile bundle "qq-mode-console"`**：profile 的 bundle 依賴尚未安裝。運行 `dsh plugin --profile web install`（`web` 換成你的實際 profile 名）後重啟 DSH；新版腳本會嘗試自動執行這一步。
- **啟動 DSH 報 `failed to apply loader entry persona (@deepseek-ai/dsh-persona): invalid config: $.prefix missing required value`**：preset 的 persona 段缺少 `prefix`。DSH 0.1.5 起 `dsh-persona` 只接受 `prefix` / `suffix` / `complete` / `includeRuntimeContext`，而舊寫法用的是 `text` —— schemastery 的 `z.object` 非 strict，未知鍵會被**靜默忽略**，於是真正報出來的是「缺 `prefix`」（**不是**「`text` 這個鍵被拒絕」）。重新運行 `node scripts/setup-dsh.mjs`（本倉庫 preset 已改為 `prefix`），或手動把 preset 裡的 `text:` 改成 `prefix:`。可用 `node scripts/verify-persona-config.mjs` 提前自檢。
- **profile 的 bundle 條目被重置**：升級 DSH 可能重置 `~/.dsh/profiles/web/package.json`，把 `qq-mode-console` 的依賴與 bundle 條目刪掉（症狀是啟動報 `cannot resolve profile bundle`，或橋接讀不到 `qq-mode` 設置值）。重新運行 `node scripts/setup-dsh.mjs`，再跑 `dsh plugin --profile web install` 並重啟 DSH。
- **QQ preset 掛載失敗，群裡 AI 完全沒反應**：`chat` / `reserved` / `reserved2`（會話可能屬於 QQ 群）**必須**掛上 `qq-chat` / `qq-chat-v2`，否則橋接**直接拒絕建會話**並打日誌 `⛔ 群聊/仿真會話缺少 preset …`——QQ 上表現為「發了消息沒人回」，而橋接日誌裡能查到原因。這是有意的 fail-closed 設計：**「無 preset 會話」= DSH 默認 preset（通常 `standard`，含 bash/文件讀寫）**，降級過去等於把本地工具暴露給群裡的任何人。`closed-agent` 模式（僅 owner 私聊）是唯一例外，那裡本就使用完整工具面，允許回落。修復：確認 `plugins/qq-agent-presets` bundle 已註冊進 profile（`bundles` + `link:` 依賴 + `node_modules` junction 三者齊備，跑 `node scripts/setup-dsh.mjs` 可自動補齊）並重啟 DSH；若手改過 `config.json` 的 `agentPreset`，確認該名字確實在 DSH 的 preset 清單裡。
- **發送消息報 `unauthorized` / HTTP 401**：先分別核對 SnowLuma HTTP 與 WebSocket 的令牌、地址和實際使用賬號。HTTP 與 WS 可以使用不同令牌，不要求強制設為相同；確保 `snowluma.accessToken` 與 HTTP API 匹配，並確認 `snowluma.homeDir` 能讓橋接發現 WS 所需的對應令牌，然後重啟橋接。
- **DSH 側 401/鑑權失敗**：DSH 0.1.7 起進程啟動 token 是**每進程現生成、只存在內存**的隨機數（不落盤、不可推導），舊版「從 `~/.dsh/guard/logs/server-*.out.log` 裡讀 token」的辦法已經失效（讀到的是上一個進程的陳舊 token，換 Cookie 只會 401）。橋接現在**默認離線鑄造 Cookie**：讀 `~/.dsh/.credentials.yaml` 裡持久化的 `client-connection/browser-session` 簽名密鑰自籤一個會話 Cookie，不依賴任何進程期狀態。`config.json` 的 `dsh.authToken` 一般應留空；只有顯式填了才會優先走 token 交換。若報鑑權失敗，先確認 `DSH_HOME` 指向真正的 `.dsh` 目錄、且該文件裡有 `client-connection/browser-session` 記錄。`npm run test:dsh-auth`（17 項斷言）與 `npm run self-test` 可快速定位。
- **發送消息報 HTTP 426（Upgrade Required）**：說明 `config.json` 裡的 `snowluma.httpUrl` 指向了 **WebSocket 端口**。`httpUrl` 必須是 OneBot 的 **HTTP API 地址**（例如 `http://127.0.0.1:3000`），而 `wsUrl` 才是 WebSocket 地址（例如 `ws://127.0.0.1:3001`）。請在 SnowLuma WebUI 的 OneBot 配置裡分別確認 HTTP 和 WebSocket 的端口。也可以運行診斷腳本：
   ```bash
   node scripts/check-onebot-status.mjs
   ```
