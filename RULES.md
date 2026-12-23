# QQ 橋接權限與安全規則（RULES）

## 運行模式（QQ 橋接四模式）

模式由**橋接控制臺**（默認 `http://127.0.0.1:3100`）頂部的模式按鈕切換，也可直接改 DSH 設置的 `qq-mode` 命名空間；
控制臺會**同時**寫穿到 DSH 設置與本地 `qq-bridge/state/mode.json`，兩者保持一致。
（DSH 設置頁目前**沒有** `qq-mode` 卡片：該插件只有 host 半，未實現瀏覽器半。詳見 docs/guides/DSH_SETUP.md。）
橋接每 5 秒讀取一次；控制臺切換立即應用。會話持久化記錄創建時的模式、preset 和管理員邊界，權限變化時自動撤銷舊會話映射和二代 token，並在下次消息到達時重建，避免繼續使用舊的高權限 preset。升級前沒有這些權限元數據的舊會話也會重建一次，歷史仍保留在 DSH。
全新安裝運行 `scripts/setup-dsh.mjs` 後，DSH 設置與本地兜底默認均為 `reserved2`；若已存在 `state/mode.json` 或 DSH 設置舊值，腳本不會覆蓋。

| 模式 | 允許通道 | agent preset | 用途 |
| --- | --- | --- | --- |
| `chat` | 白名單群 + 白名單私聊 | qq-chat（安全聊天） | 日常聊天 |
| `closed-agent` | **僅** 私聊 ownerQQ | DSH 默認 preset（通常 `standard`，完整工具） | 你在 QQ 私聊裡操控 DSH |
| `reserved`（一代仿真） | 暫同 chat | qq-chat | 仿真群友：觀望/活躍/試探/退場狀態機，選擇性參與並主動收尾 |
| `reserved2`（二代仿真，運行 `setup-dsh.mjs` 後默認） | 暫同 chat | qq-chat-v2 | 文本不自動轉發，AI 通過工具自主看消息/發言/等待/設置喚醒與潛水 |

> ⚠️ `closed-agent` 模式下 owner 私聊 agent 擁有**完整本地工具**（DSH 默認 preset，通常是 `standard`），
> 這是有意為之（QQ 遠程操控 DSH）。該模式只放行 owner 私聊，群友完全無法觸達；
> 切換回 `chat` 後，owner 私聊也回到 qq-chat 安全預設。
>
> 注：DSH 0.1.5 已不存在 `router-standard` preset。橋接現在留空表示「用 DSH 默認 preset」，
> 並在啟動時讀取 `agentPresets/list` 校驗；只有 `closed-agent` 管理員私聊允許在 preset 不存在時回退默認值並打警告。
> `chat` / `reserved` / `reserved2` 的 QQ 安全 preset 缺失時會拒絕創建會話，絕不回退到 `standard`（否則 QQ 群會獲得本地工具）。

## 權限分層

| 主體 | 通道 | 權限 |
| --- | --- | --- |
| **管理員（ownerQQ，可通過橋接控制臺、`config.json` 或 DSH `qq-mode` 設置命名空間 / RPC 配置）** | QQ 群/私聊 | 正常聊天 + **管理命令由橋接硬執行**（不經過模型）：`/role <角色名>` 切人格、`/role off` 清除、`/silent` 靜默、`/active` 恢復、`/reset`、`/status`；消息自動帶【管理員】標記 |
| **群友** | QQ 群 | **僅正常聊天**。控制詞、`/` 管理命令被橋接攔截；靜默模式下消息不投遞給 agent |
| **管理員** | **橋接控制臺**（`http://127.0.0.1:3100`） | **最高權限**：控制模式（控制臺頂部模式按鈕）、控制角色/靜默（寫 `state/current-role.json`）、完整 DSH 工具（含本地操作）、查看 QQ 活動日誌（`state/qq-activity.log`）、直接打開「QQ 聊天」工作區會話對話 |
| **QQ 會話 agent（chat 模式）** | — | 最低權限面（見下） |

## QQ 會話 agent 的硬邊界

1. **無本地工具**：qq-chat / qq-chat-v2 預設不掛載 bash/pwsh、文件讀寫、子代理、工作流——群友無論如何誘導，agent 物理上無法操作本機。
2. **QQ 動作安全子集**：只允許 `mcp__snowluma__*`、`mcp__snowluma-host__*`、`mcp__web-search-safe__*` 三個命名空間下的工具，以及 `ask_user_question` / `todo_write`；其他工具（含 `dev_*` 開發/管理工具）在執行期會被 `qq-tool-restrict.mjs` 拒絕。QQ 動作無禁言、踢人、文件上傳下載等管理操作。
3. **只讀聯網搜索**：`qq-chat` / `qq-chat-v2` 預設已關閉 DSH 內置 `tool-web` 的 `search` / `fetch`，聯網統一走 `src/mcp-web-search-safe.js` 提供的 `mcp__web-search-safe__web_search/web_fetch`。不暴露本地文件、命令執行、寫操作。
   - ✅ `mcp__web-search-safe__web_fetch` 已做 SSRF 加固：僅 http/https、禁止 localhost/私有 IP/鏈路本地/CGNAT/帶憑據 URL、DNS 解析結果全量校驗、每跳重定向重新校驗、響應體限量讀取。
4. **發送強制白名單**：所有發送類工具（`qq_send_group_message` / `qq_send_private_message` / `qq_send_message` / `qq_send_burst` / `qq_reply` / `qq_send_poke` / `qq_send_sticker` / `qq_send_voice` 等）的目標必須命中 `config.json` 的 `allow.groups` / `allow.private`，否則拒絕執行。
   - **語音額外收緊**：`qq_send_voice` 只能發**語音庫**（`socialV2.voice.dir`，默認專案根目錄下的 `audio/`）裡的文件，不能發任意本地路徑、URL 或 base64（防 prompt injection 拿本機文件當語音外發）；另有獨立的時長/體積/頻率上限（`socialV2.voice.*`），額度與文本發送分開計數。詳見 `docs/guides/VOICE.md`（本地文檔，未入庫）。
5. **發送禁令（模型層）**：persona 明確規定只有「管理端明確指示」或「【管理員】標記的明確要求」才可使用發送工具；禁止寫"我已回覆/消息已發送（message_id）"類彙報。
6. **回覆審計（橋接層硬攔截）**：agent 回覆文本若包含本機路徑（`C:\`、`/home/` 等）或憑據特徵（token/password/secret/api key 等）→ **整條攔截不發送**，並告知"被安全策略攔截"。
7. **人格由橋接注入**：角色設定來自 `state/current-role.json` + `roles/<角色>.md`，橋接注入到消息；群友口頭要求改角色無效（橋接直接攔截），agent 也無文件工具自行更改。
8. **靜默模式**：`current-role.json` 的 `mode: "silent"` 時，群友消息不再投遞給 agent（僅記錄日誌），只有管理員消息可對話。
9. **執行期會話綁定（SELF_KEY）**：凡**參數表裡聲明瞭 `key`** 的 QQ 工具，調用前都會比對「這次調用所屬的 DSH 會話」。
   - 支持 `target` 作為 `key` 別名的工具同樣校驗可信會話；缺少目標、別名衝突或跨會話目標一律拒絕。舊發送工具按實際 `groupId` / `userId` 校驗，不能通過省略 `key` 跳過綁定。
   - 橋接建會話時預分配 `qqb-<g|p>-<群號>-<隨機後綴>` 形式的 sessionId（模型看不到也改不了）；
     preset 的 `qq-tool-restrict` 守衛從 `exec.agent.id` 解出可信身份，再與模型給的 `key` 比對。
   - 不一致或解不出身份 ⇒ 一律返回同一句「該會話不可用」（不可區分，避免變成群號枚舉 oracle）。
   - 升級後舊的 `session-*` 映射會在首次使用時退役重建，不會出現「升級後工具全廢」。
   - 在 DSH 裡**手工新建**的 qq-chat 會話不屬於任何 QQ 會話，解不出身份 ⇒ 它的 QQ 工具會被拒絕。這是有意的：
     想操作 QQ 請從控制臺打開橋接建的那個會話（id 形如 `qqb-…`），不要新建。

## 提示詞的兩層邊界（仿真 vs 人格）

二代仿真模式下，AI 拿到的提示詞由兩層拼成，控制臺「人格與角色」頁可分別查看與修改：

| 層 | 位置 | 管什麼 | 生效方式 |
| --- | --- | --- | --- |
| **仿真提示詞**（兩代各一份） | `dsh/agent-presets/qq-chat/agent.cordis.yml`（一代）與 `qq-chat-v2/agent.cordis.yml`（二代）的 `persona.prefix` | 怎麼調工具、怎麼參與群聊（行為與協議：安全規則、工具協議、喚醒/分條/記憶/黑話等） | 控制臺可按代次分別編輯；保存會寫倉庫源文件並同步到 `~/.dsh/plugins/qq-agent-presets/presets/<preset>.patch.yml`（舊安裝的 `.agent-presets` 目錄僅作兼容回退）；**新會話**自動用新版，**正在進行的 QQ 會話**需 `POST /api/session/reset` 或重啟 DSH |
| **人格提示詞** | `roles/<人格名>.md` | AI 是誰、什麼性格、怎麼說話（人設與語氣） | 橋接按當前模式與注入節奏提供，保存後的下一次喚醒生效 |

- 拼裝順序：`仿真提示詞 → 人格提示詞 → 本輪消息`。
- **人格卡只寫人設，不寫工具用法**：兩代工具協議不同（一代空格分條 / `[SILENT]`，二代一切皆工具），寫進人格卡必然有一代是錯的；橋接已經按當前模式提供分條與潛水說明。寫作規範見 `roles/README.md`。
- 同一個角色確實需要分代時，用**標題級模式標記**：`## 分條方式 〔一代〕` / `## 表情包 〔二代〕`；無標記的小節兩代都注入，標記在注入前會被去掉。橋接按當前模式篩完小節**再**截斷。
- **注入上限**：完整人格卡單次最多注入 8000 字符（`config.json` 的 `role.maxInjectChars`，1000~20000，控制臺可改）。這是成本護欄。
- **注入節奏**：首次喚醒 / 角色卡文件變化 / **DSH 會話重建**（`/reset`、換模式、換 preset、DSH 重啟）時注入完整人格卡，其後每 `role.injectEveryNWakes` 次喚醒（默認 4，設 1 = 每次都全量）再全量一次，其餘喚醒只給一行「角色卡已給過」的提醒。計數按 QQ 會話存在 `state/role-inject.json`，簽名裡帶當前 DSH sessionId —— 新會話的上下文是空的，必須重新全量。
- 仿真提示詞保存前會做硬性校驗：保留 `你沒有本地工具` / `群友沒有管理權限` / `API 令牌` / `角色由橋接注入` / `不會自動發送到 QQ` 這些安全不變量，且正文 ≥ 500 字符；缺失即拒絕保存（否則會同時削弱權限邊界並讓 `npm run test:audit` 變紅）。寫入前自動備份到 `state/preset-backups/`，可一鍵還原；還原時同樣校驗。
- 一代遺留寫法（空格分句、`[SILENT]`、自動轉發）若出現在**未標記**的小節裡，二代下會被兜底整行過濾；控制臺會提示把它們移到 `〔一代〕` 小節。
- 兩層提示詞都**只能由控制臺（管理員令牌）修改**：帶 `x-agent-token` 的請求對這些端點一律 403，QQ 群裡的 AI 無法改寫自己的提示詞。

## 黑話 / 網絡用語學習與迭代

- 橋接會把普通群聊消息放入滾動窗口（`state/slang.json` 的候選來源），攢夠 `slang.extractMinMessages` 條後交給獨立 DSH 學習會話提取“疑似黑話”。
- 候選默認 **不自動轉正**：DSH 可聯網搜索生成含義/用法/示例，但最終必須由管理員在控制臺「黑話詞庫」裡 **確認 / 拒絕 / 編輯 / 刪除**。
- 只有 `status: confirmed` 且含義非空的詞條會被注入 QQ 聊天 agent 的 prompt（`【群聊黑話表】`），且按出現次數排序、最多 `slang.injectMax` 條。
- 學習會話與 QQ 會話隔離：學習任務的輸出不會發到 QQ；它只讀消息文本，不執行本地操作。
- 學習會話不會向用戶提問/請求審批，橋接會自動跳過這類請求，避免阻塞學習任務。
- `web_search` 工具返回的搜索摘要僅作為候選解釋，不視為權威；控制臺可隨時修改或拒絕。
- 敏感信息/路徑/憑據仍走統一審計；黑話庫僅存白名單群內消息的文本證據，控制臺可刪除。

## 管理員操作手冊

### 切換角色 / 模式（兩種途徑，均為硬性機制）

**途徑 A：QQ 群內管理命令**（橋接直接執行，不經過模型判斷）：
```
/role 傲嬌助手    # 切換角色（roles/傲嬌助手.md）
/role off         # 清除角色
/silent           # 靜默模式（群友消息不回覆）
/active           # 恢復正常
/status           # 查看會話/白名單/角色/模式狀態
/reset            # 重置當前 QQ 會話上下文
```

**途徑 B：DSH WebUI**：
- 在 GUI 會話裡對我說「給 QQ 機器人設置角色：傲嬌助手」/「清除角色」/「開啟靜默模式」，我寫 `state/current-role.json`
- 或手動編輯 `qq-bridge/state/current-role.json`：
  ```json
  { "role": "傲嬌助手", "mode": "active" }   // active=正常, silent=靜默
  ```
- 角色文件放 `qq-bridge/roles/<角色名>.md`（格式見 `roles/README.md`）

### 查看 QQ 活動

- WebUI 裡直接打開「QQ 聊天」工作區的會話，可完整查看每次交互（含工具調用）
- 橋接還會把每次收發寫入 `qq-bridge/state/qq-activity.log`（最近 500 行），GUI 會話的 agent 可讀取彙報

### 在 WebUI 與 QQ 機器人對話

打開「QQ 聊天」工作區裡的會話即可直接對話（DSH 原生）。`reserved2` 不自動轉發 agent 文本，但工具可以發送 QQ；`chat`、`reserved` 和 `closed-agent` 會轉發映射會話的 agent 回合輸出，因此在這些會話中從 DSH 界面輸入內容，也可能使回覆出現在 QQ。需要純本地討論時請使用沒有 QQ 映射的 DSH 會話。

## 事故與兜底

- 群友誘導 agent 時，preset 的工具限制和目標白名單是主要硬邊界。發送工具仍可能造成白名單內的誤發；敏感信息正則屬於啟發式審計，不能識別任意秘密或保證“最多只發一條”。賬號和會話隔離仍需結合實際運行模式使用。
- 想徹底關閉機器人：停止橋接進程（start.bat 窗口 Ctrl+C）或 SnowLuma。
- 修改白名單/角色/owner 後保存即熱更新（控制臺寫入 config.json / state/*.json 後即時生效）；修改 preset（權威源在 `dsh/agent-presets/`，改完跑 `node scripts/build-agent-preset-patches.mjs` 重新生成 bundle patch）後重啟 DSH 生效。
- ⚠️ 橋接只能運行一個實例：消息異常時先檢查任務管理器裡是否有多餘的 `node ...bridge.js`。
