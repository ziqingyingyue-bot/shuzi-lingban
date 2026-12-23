# DSH 0.2.1 適配記錄（qq-bridge v0.2.1-r1）

> **本文的邊界**：只記錄**為適配 DSH 0.2.1-rc.2 而做的改動**。每一條給出四件事：
> 現象 / 為什麼必須改 / 證據 / 怎麼驗證。
>
> 複核後**判定兼容、因此沒改**的部分在 **§4** —— "沒改"同樣是結論。
>
> 適配目標：`@deepseek-ai/dsh` **0.2.1-rc.2**（上一版適配目標 0.2.0-rc.2，
> 記錄見 [DSH_020_ADAPTATION.md](DSH_020_ADAPTATION.md)）。本文寫於 2026-10-22。
>
> **上游行為標註**：文中“協議層/線協議/實測”等指 DSH API 的兼容性驗證；“本機簽名密鑰/Cookie 生成”等指 qq-bridge 自身的本機鑑權行為，不是 SnowLuma 或 DSH 的機制。
>
> 版本身份：橋接 `v0.2.1-r1`（版本號方案見 DSH_020 附錄 H：主版本與 DSH 同步，
> `r1` = 0.2.1 線第 1 次發佈）。不用裸 `v0.2.1` 是因為歷史上那次被撤回的標籤
> 已經用過這個名字（commit `9bb7b98` 仍在歷史裡），重名只會讓標籤列表更難解釋。
>
> **腳本改名提示**：本文寫於 0.2.1 適配期間，當時的驗證腳本叫
> `verify-dsh-021-adaptation.mjs`；0.2.2 適配時已改名為
> [`verify-dsh-022-adaptation.mjs`](../../scripts/verify-dsh-022-adaptation.mjs)。
> 文中出現的舊命令僅作歷史記錄，當前請用 `npm run verify:adaptation`。

---

## 0. 一句話結論

**協議面零漂移，但有兩處真實斷裂**，第一處會讓 QQ 側**完全不回**：

| 級別 | 問題 | 影響 |
|---|---|---|
| **P0** | 提示詞變量 **`{{cwd}}` 在 0.2.1 被刪除**（agent loop 現在只註冊 `provider` / `model`） | 兩個 QQ preset 的**每一次回合**都在 `turn/start` 後立刻 `error`，模型一次都不跑 ⇒ QQ 上表現為「發消息完全沒反應」，且日誌裡只有一行 error |
| **P1** | `dsh-base` 新增默認掛載 `working-directory`，全局層多出 **`working_directory`** 工具 | QQ 仿真會話的 schema 會繼承它（L7 的"註冊期不得含本地能力"被破壞）；執行期白名單仍會拒絕調用 |

外加兩族"潛在口子"（terminal / session-query / plugin_market）已列進守衛迴歸網；
Codex / Claude Code 改為按需安裝，兩個老工具名改判為「可選項」。

業務邏輯（bridge.js）一行沒動，改動全部落在 **preset persona 文本 + 守衛名單 + 對賬腳本**。

---

## 1. DSH API 兼容性實測：沒動

`node scripts/verify-dsh-021-adaptation.mjs`（改名自 `verify-dsh-020-adaptation.mjs`）
在**運行中的 0.2.1** 上逐項斷言，**75 通過 / 0 失敗**：

| 契約 | 0.2.1 實測 |
|---|---|
| 本機會話 Cookie 生成 | 成功（224 字節） |
| `settings/describe` / `settings/update`（平鋪多參數） | 可用，`qq-mode` 命名空間在列且可寫 |
| `agentPresets/list` | `standard, ptc, minimal, cordis, qq-chat, qq-chat-v2` |
| `session/create` 掛 preset + `selectModel(deepseek-flash)` | 成功 |
| `session/projections` | 一元 RPC 可用，帶 `values.inbox` |
| `session/control` baseline | 仍是 `value.projections[<id>].values.*`（0.1.7 的 `queues` 形狀依舊不存在） |
| `stopSessionWork` | 成功返回（隊列退役路徑無迴歸） |
| `$events` | 下發 ready 幀並帶 clientId |
| `session/modelCatalog` | 可用（1 組） |
| 點號 endpoint `/api/session.list` | 仍 404（斜槓式協議未變） |
| **preset 真跑一回合** | 文本 `"收到"`（本輪新增斷言，見 §2） |
| **preset 內 MCP 工具真調用** | `mcp__snowluma-host__snowluma_status` → `isError:false`，隨後回覆 `"完成"` |

> 順帶記錄：`src/dsh-client.js` 的傳輸層仍釘在 `@deepseek-ai/dsh-host-apiproxy@0.1.1-rc.2`
> （`NodeApiClient extends AbstractApiClient`）。它**仍然講得通 DSH 0.2.1 的 API**——
> 上面所有斷言都是它的實測結果。這是唯一一個版本滯後的依賴，每次升級都要靠
> `verify:adaptation` 盯住，不能假設它一直兼容。

---

## 2. 斷裂點一（P0）：`{{cwd}}` 變量被刪除 ⇒ 每一回合直接 error

### 2.1 現象

用 `qq-chat-v2` 建一個會話、發一句普通 prompt，事件流裡只有：

```
turn/start {"turn":1}
turn/end   {"turn":1,"reason":{"kind":"error","error":{
             "message":"unknown prompt variable \"{{cwd}}\" in section \"deployment:persona-suffix\";
                        registered variables: provider, model","code":"UNKNOWN"}},"text":""}
```

**沒有 `assistant/message`、沒有 `tool/call`**——模型根本沒被調用。
QQ 側的現象就是"發消息沒反應"，而橋接日誌裡只有一行 `AI 內部輸出：...`（空）。

### 2.2 為什麼必須改

- `dsh-agent-loop` 在 0.2.1 只註冊兩個提示詞變量：
  ```js
  ctx.systemPrompt.variable("provider", ...);
  ctx.systemPrompt.variable("model", ...);
  ```
  0.2.0 還有 `cwd`，0.2.1 把它刪了。
- `dsh-system-prompt` 對未知變量是 **fail loud**（不是渲染成空串）：
  `interpolate()` 直接 `throw new Error('unknown prompt variable ...')`。
- 於是兩個 preset 的 persona suffix `Your working directory is {{cwd}}.` 讓**每一次**
  系統提示詞裝配都拋錯。這不是"少一條信息"，是**整條對話鏈 100% 不可用**。
- 工作目錄**並沒有丟**：0.2.1 新增的 `dsh-working-directory` 會以
  `working-directory:current` 的**運行時上下文**（`required: true`、`interpolate: false`）
  提供當前目錄，persona 的 `includeRuntimeContext` 默認 true，模型照樣看得到。

### 2.3 改法

刪掉兩個 preset 的 persona `suffix`（並在註釋裡寫明為什麼不能再寫 `{{cwd}}`）：

- `dsh/agent-presets/qq-chat/agent.cordis.yml`
- `dsh/agent-presets/qq-chat-v2/agent.cordis.yml`

然後 `node scripts/build-agent-preset-patches.mjs` 重新生成
`plugins/qq-agent-presets/presets/*.patch.yml`（產物是純生成物，不許手改）。

> **好消息**：preset 文本的改動**不需要重啟 DSH**——新建/恢復會話時按當前 patch 解析，
> 實測改完立刻生效（見 §5 的活體回合與工具調用）。

### 2.4 怎麼驗證

1. 靜態：`verify:adaptation` 裡的「只引用 DSH 已註冊的提示詞變量」——
   拿 persona 配置裡出現的**所有** `{{var}}` 與 `{provider, model}` 求差，不只看有沒有 `{{model}}`。
   `verify-persona-config.mjs` 同樣改成了這個口徑。
2. 活體（本輪新增，**這就是當初該有的那條網**）：
   `verify:adaptation` §5g 真建一個 `qq-chat-v2` 會話、發一句 prompt、等 `turn/end`，
   斷言 `reason.kind === 'completed'` 且文本非空。靜態斷言只能看出"寫了什麼變量"，
   只有真跑一回合才能證明它**可解析**。
3. 端到端：`node scripts/probe-tools.mjs qq-chat-v2` → MCP 工具可調用、未調用本地工具。

---

## 3. 斷裂點二（P1）：`working_directory` 進了仿真會話

### 3.1 證據

`state/tool-restrict.log`（升級重啟後第一輪 preset apply）裡 known global tools 從 3 個變 4 個：

```
restrict ok=3 failed=64 原因: tools.restrict() names unknown global tool "pwsh";
known global tools: list_mcp_resource_templates, list_mcp_resources, read_mcp_resource, working_directory
```

來源可查：`dsh-base/cordis.patch.yml` 現在無條件掛載兩行：

```yaml
- id: working-directory
  name: '@deepseek-ai/dsh-working-directory'
- id: tool-working-directory
  name: '@deepseek-ai/dsh-tool-working-directory'
```

### 3.2 為什麼這是安全問題而不是清潔問題

L7 要求仿真會話的 preset **註冊期**就不得含本地能力。`tools.guard` 只在執行期拒絕，
工具名仍留在模型 schema 裡——既違反註冊期要求，也會誘導模型去調它。
`working_directory` 能改寫會話工作目錄，屬於"本地環境狀態"，不是 QQ 動作面能力。

> 執行期白名單這一層**沒有失效**：`working_directory` 不在 `SAFE_EXACT` / MCP 前綴裡，
> 調用照樣被拒。這是"第二層兜住了"，不是"沒問題"。

### 3.3 同輪新增的潛在口子（當前未啟用，先列進迴歸網）

| 名字 | 來源包 | 為什麼算危險 |
|---|---|---|
| `terminal_open` / `terminal_send` / `terminal_read` / `terminal_signal` / `terminal_close` / `terminal_list` | `dsh-tool-terminal`（0.2.1 轉正） | 終端 = 直接 shell |
| `session_search` / `session_trace` / `session_event_read` / `session_event_search` / `session_event_trace` | `dsh-tool-session-query`（0.2.1 新增） | 能跨會話讀事件正文 ⇒ 把別的聊天記錄遞給 QQ 群 |
| `plugin_market` | `dsh-plugin-market`（0.2.1 新增） | 插件裝載權 = 任意代碼執行（等價 `plugin_manager`） |
| `create_worktree` / `wait_agent` | 兩個實驗包 | 寫盤 + git 進程 / team 家族同族 |

### 3.4 改法

1. `plugins/qq-agent-presets/qq-tool-restrict.mjs`：`LOCAL_EXECUTION_TOOLS` 增 13 個名字；
   新增導出 `OPTIONAL_BUNDLE_TOOL_NAMES = ['subagent_codex','subagent_claude_code']`
   （0.2.1 把 Codex / Claude Code 改成按需安裝，默認掃不到；仍進名單，裝上就擋）。
2. `scripts/scan-dsh-tool-names.mjs`：假名判定排除可選組，並在輸出裡點名說明。
3. `scripts/verify-dsh-021-adaptation.mjs`：新增 `GUARD_021_NAMES` 斷言。
4. `scripts/test-preset-local-tools.mjs`：本地執行工具清單同步補齊（restrict 覆蓋 + 執行期拒絕兩條斷言）。

### 3.5 怎麼驗證

```powershell
node scripts/scan-dsh-tool-names.mjs --missing   # 懸空 0，未覆蓋危險名 0
node scripts/test-preset-local-tools.mjs         # 7/7
node scripts/verify-dsh-021-adaptation.mjs       # 75 通過 0 失敗
```

守衛是 preset 行 import 的模塊，運行中的 DSH 按 URL 緩存；**已經開著的會話**仍用舊名單，
新建會話才用新名單。徹底生效（含既有會話）重啟一次 `dsh web` 即可，確認信號：
`state/tool-restrict.log` 裡 `restrict ok=3` → `ok=4`，且失敗樣例裡不再有全局工具。

---

## 4. 逐條核對 0.2.1 發佈說明：判定"無需改動"

| 0.2.1 變更 | 對橋接的影響 | 處置 |
|---|---|---|
| 移除運行時 `invariant` 插件與 `./invariant` 導出 | 橋接與三個 bundle 都沒用 | 無 |
| 子路徑插件不再讀獨立 `package.json` | `qq-mode-console` 是普通單入口插件 | 無 |
| 輸入區統計擴展拆成 `activity` / `usage` | 橋接與插件都沒有 composer 統計擴展 | 無 |
| 移除工具展示 `both` 混合模式 | preset 裡沒有配置 `presentation` | 無 |
| `agent-instructions` 逐行 `dshHome` 移除 | QQ preset 未掛 `agent-instructions` | 無 |
| Agent Team 消息改投目標 Inbox | 未啟用 team 模式 | 無 |
| 子代理工具立即返回 child ID | 橋接不依賴子代理返回體 | 無 |
| 自動化任務改為 Web 內置（`schedule` 轉正） | 守衛早已覆蓋 `schedule_*` | 無 |
| 第三方插件兼容性優先看 `engines.dsh` | 三個 bundle 未聲明 `engines`，回退 peer 規則，實測全過 | 無 |
| API Key 優先級變更（Web 優先已保存憑據） | 橋接走本機憑據鑑權 + MCP，不讀 API Key | 無 |
| pi-ai 1.0.2、DeepSeek-V4.1-Flash-1017 | `modelCatalog` 仍給 `deepseek-flash`，橋接默認模型不變 | 無 |
| `dsh-client-ui-primitives` 等不再隨 dsh 附帶 | 與橋接無關 | 無 |
| **提示詞變量表移除 `cwd`** | **兩個 preset 的 persona suffix** | **§2 已修** |
| **`dsh-base` 默認掛 `working-directory`** | **全局工具面多一個名字** | **§3 已修** |

---

## 5. 驗證記錄（2026-10-22，運行中的 0.2.1-rc.2）

| 套件 | 結果 |
|---|---|
| `verify:adaptation`（活 DSH，75 項，含真跑一回合） | **75 通過 / 0 失敗** |
| `probe-tools qq-chat-v2`（真調 MCP 工具） | 工具調用成功、未調本地工具 |
| `scan:tool-names` | 82 個名字；懸空 0；未覆蓋危險名 0 |
| `verify-persona-config` | 14 項全過（含"只引用已註冊變量"） |
| `test:plugin`（qq-mode 宿主插件） | 6/6 |
| `test:mcp-servers`（三個 MCP server 握手 + 工具表） | 33 + 1 + 2 工具，全部正常 |
| `test:dsh-auth` | 17/17 |
| `test:dsh-inbox` | 12/12 |
| `test:session-retire:e2e` | 10/10 |
| `self-test`（真起會話 + prompt + 回合完成） | 通過（回覆"收到"） |
| `test:setup-idempotent` / `test:preset-prompt` / `test:reply-wait` | 通過 / 12 通過 / 10 通過 |
| `test:hardening` / `test:issues` / `test:audit-regressions` | 全部通過 |
| `test:audit` | 35/35 腳本通過 |
| 兩個 preset 的實際掛載 | `qq-chat`、`qq-chat-v2` 均成功 |

---

## 6. 下次 DSH 升級的增量清單

沿用 [DSH_020_ADAPTATION.md §10](DSH_020_ADAPTATION.md#10-下次-dsh-升級的操作清單可複用)，本輪補充三條：

1. **`verify:adaptation` 必須有"真跑一回合"**：靜態斷言看不出提示詞變量被刪。
   本輪之前它只查"preset 裡有沒有 `{{cwd}}`"，而 `{{cwd}}` 恰恰是壞的那個。
2. **先看 `state/tool-restrict.log` 的 `known global tools`**——它是"全局層到底有什麼"的第一手證據，
   新增名字基本等於 1 個必須補的守衛條目。別只看 `restrict ok=` 的分子：大部分名字是 scoped 工具，
   restrict 對它們本來就拋錯，要看的是**失敗樣例裡有沒有全局工具**。
3. **升級後立刻跑一次 `node scripts/probe-tools.mjs qq-chat-v2`**：它同時覆蓋
   persona 裝配、工具面、MCP 調用三條鏈路，是全倉庫最便宜的一次端到端體檢。
