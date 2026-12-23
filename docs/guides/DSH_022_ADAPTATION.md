# DSH 0.2.2 適配記錄（qq-bridge v0.2.2-rc1）

> **本文的邊界**：只記錄**為適配 DSH 0.2.2-rc.1 而做的改動**。每條給出四件事：
> 現象 / 為什麼必須改 / 證據 / 怎麼驗證。
>
> 複核後**判定兼容、因此沒改**的部分在 **§3** —— “沒改”同樣是結論。
>
> 適配目標：`@deepseek-ai/dsh` **0.2.2-rc.1**（上一版適配目標 0.2.1-rc.2，
> 記錄見 [DSH_021_ADAPTATION.md](DSH_021_ADAPTATION.md)）。本文寫於 2026-11-05。
>
> 版本身份：橋接 `v0.2.2-rc1`，是 0.2.2 線第 1 個候選發佈，GitHub Release 標記為
> prerelease；橋接的 `rc1` 與上游 DSH 的 `rc.1` 是各自獨立的版本身份。
>
> **上游行為標註**：文中“協議層/線協議/實測”等指 DSH API 的兼容性驗證；
> “本機簽名密鑰/Cookie 生成”等指 qq-bridge 自身的本機鑑權行為，不是 SnowLuma 或 DSH 的機制。

---

## 0. 一句話結論

**Web API / 會話協議形狀未變。** 本分支的功能改動包括 `session/follow` 顯式激活、
自定義模型思考強度和 `none`（不指定）選項。工具面守衛名單的更新是**對賬/迴歸網**：
0.2.2 默認並不把 `apply_patch` 或調度工具暴露給 QQ preset。

| 級別 | 問題 | 影響 |
|---|---|---|
| **P2** | 工具定義對賬：`apply_patch` 進入 0.2.2 安裝樹（`applyPatch` 默認 `false`） | QQ preset 不掛 `tool-fs`，默認不暴露；守衛新增是迴歸網，不是修復活躍暴露 |
| **P2** | 調度面 `schedule_update` / `schedule_delete` 改名 `schedule_view` / `schedule_edit`，舊名不再註冊 | QQ preset 不掛 `dsh-tool-schedule`；舊名刪除、新名補進迴歸網 |
| **P2** | `session/follow` 從 0.2.1-rc.3 起默認不再激活冷會話 | 顯式激活；DSH 重啟後恢復帶 pending inbox 的會話 |
| **P2** | 模型適配器可提供自定義思考檔位或空檔位清單 | 保留自定義 ID，支持 `none` 不下發強度；不支持指定強度時去字段重試 |
| **P3** | DSH 0.2.2 要求 Node.js ≥ 24.9 | 文檔/CI 基線；橋接本身仍兼容 22.13+ |

改動涉及模型強度配置與選擇、守衛名單、follow 請求體、對賬腳本及文檔/版本。
思考強度的配置說明見 [README](../../README.md#2-填寫配置)。

---

## 1. DSH API 兼容性實測：沒動

2026-11-05，`node scripts/verify-dsh-022-adaptation.mjs` 在**運行中的 0.2.2-rc.1** 上逐項斷言，
**77 通過 / 0 失敗**（含 8 項語法檢查；workspace-write 沙箱下跳過語法檢查，計 69）：

這是當時版本的驗證記錄；2026-11-06 修復了探針錯誤處理並新增清理斷言，當前腳本的
檢查總數已有變化，尚未重新執行活體探針。離線複查結果見 §9。

| 契約 | 0.2.2 實測 |
|---|---|
| 本機會話 Cookie 生成 | 成功（224 字節） |
| `settings/describe` / `settings/update`（平鋪多參數） | 可用，`qq-mode` 命名空間在列且可寫 |
| `agentPresets/list` | `standard, ptc, minimal, cordis, qq-chat, qq-chat-v2` |
| `session/create` 掛 preset + `selectModel(deepseek-flash)` | 成功 |
| `session/projections` | 一元 RPC 可用，帶 `values.inbox` |
| `session/control` baseline | 仍是 `value.projections[<id>].values.*`（0.1.7 的 `queues` 形狀不存在） |
| `stopSessionWork` | 成功返回（隊列退役路徑無迴歸） |
| `$events` | 下發 ready 幀並帶 clientId |
| `session/modelCatalog` | 可用（1 組） |
| 點號 endpoint `/api/session.list` | 仍 404（斜槓式協議未變） |
| **preset 真跑一回合** | 文本 `"收到"`（提示詞變量可解析） |

> MCP 工具真調用**不在**這 77 項裡：verify 的活體回合只發文本 prompt；
> MCP 調用由 §6 的 `probe-tools` 單獨覆蓋。
>
> 傳輸層仍釘在 `@deepseek-ai/dsh-host-apiproxy@0.1.1-rc.2`
> （`NodeApiClient extends AbstractApiClient`）。它**仍然講得通 DSH 0.2.2 的 API**——
> 上面所有斷言都是它的實測結果。這是唯一一個版本滯後的依賴，每次升級都要靠
> `verify:adaptation` 盯住，不能假設它一直兼容。

---

## 2. 工具面定義對賬：兩份名單 + 一個執行期白名單

### 2.1 現象：定義變了，默認沒有暴露

0.2.2 安裝樹的工具**定義/默認配置**發生變化，但這不等於 QQ preset 默認暴露：

- `dsh-tool-fs` 提供 `apply_patch`（一次多文件新增/編輯/刪除/移動），但
  `applyPatch` 默認 `false`（`dsh-base/cordis.patch.yml` 與
  `dsh-web-app/presets/standard.patch.yml` 都是 false）；
- 調度工具 `schedule_update` / `schedule_delete` 改名為
  `schedule_view` / `schedule_edit`，舊名不再註冊；
- 兩個 QQ preset 只掛 persona / tool-web / tool-ask-user / tool-todo / 守衛 /
  compaction，**不掛** `tool-fs` 或 `dsh-tool-schedule`；
- `state/tool-restrict.log` 的 `known global tools` 仍只有 4 個
  （3 個 MCP resource + `working_directory`），說明這些名字默認不在
  QQ 會話的全局層。

`state/tool-restrict.log` 裡能看到守衛對未知名字的報錯
（`tools.restrict() names unknown global tool ...`），隨後 3 秒重試補藏；
默認 QQ 會話裡這些名字本來就不在，所以那幾條失敗不構成活躍暴露。

### 2.2 為什麼仍然要改

- 執行期白名單（`ctx.tools.guard`）是最終邊界：任何不在 `SAFE_PREFIXES` /
  `SAFE_EXACT` 的調用都會被拒絕；默認 0.2.2 的 QQ 會話沒有因為這三個名字
  產生新的可執行能力。
- 但守衛名單是**迴歸網**：一旦某個 composition / 用戶自定義 preset 打開
  `applyPatch`，或把調度工具掛到全局層，名字必須已經在名單裡；否則
  `tools.restrict()` 對未知名字拋錯、被 try/catch 吞掉 = 靜默漏藏。
- 舊調度名已不存在，留著只會製造 `known global tools` 噪聲，並掩蓋真正的名字。

### 2.3 改法

- [plugins/qq-agent-presets/qq-tool-restrict.mjs](../../plugins/qq-agent-presets/qq-tool-restrict.mjs)：
  - `LOCAL_EXECUTION_TOOLS` 增加 `apply_patch`；
  - 調度面改成 `schedule_create / schedule_list / schedule_view / schedule_edit`；
  - 刪除 `schedule_update / schedule_delete`。
- [scripts/test-preset-local-tools.mjs](../../scripts/test-preset-local-tools.mjs)：與守衛保持同一份名單。
- [scripts/verify-dsh-022-adaptation.mjs](../../scripts/verify-dsh-022-adaptation.mjs)：新增 `GUARD_022_NAMES` 斷言。

### 2.4 怎麼驗證

1. `npm run scan:tool-names` —— 325 個包、83 個候選名；**懸空 0 / 未覆蓋危險名 0**。
2. `node scripts/test-preset-local-tools.mjs` —— 7/7，含“守衛名單裡的每個名字都是
   DSH 真實註冊的工具”。
3. `verify:adaptation` 的 `GUARD_022_NAMES` 斷言。
4. 活體：`probe-tools.mjs qq-chat` / `qq-chat-v2` 都只調 MCP 工具、未出現本地工具調用
   （`apply_patch` / `str_replace_editor` 已補進探針正則）；它證明當前回合沒有本地調用，
   不能單獨證明工具面已隱藏，需結合 §2.1 的 preset 行與 `known global tools`。

---

## 3. 逐條核對 0.2.2 / rc.3 / rc.4：判定“無需改動”

上次適配停在 0.2.1-rc.2，因此這次把 rc.3、rc.4、0.2.2 的 upgrade-guide 一起核對了。

| 變更 | 對橋接的影響 | 處置 |
|---|---|---|
| projection 實時幀改為 `{ seq, changes: [{key,val}] }` | 橋接只讀 `session/control` 的 baseline 和一元 `session/projections`，不消費 live `projection` 幀 | 無 |
| `session/list` summary 去掉 `contextPressure` / `contextBreakdown` | 橋接只讀 `cwd` / `origin` / `parentSessionId`，不讀 projections | 無 |
| `session/attachment` 要求完整 `ImageAttachmentRef` | 橋接不調用 `session/attachment`，也不從 DSH 讀回圖片 | 無 |
| `session/follow` 默認不激活冷會話（rc.3） | 橋接啟動時會重放全部 `state.sessions` 的 follow；冷會話帶 pending inbox 時不會續跑 | **§4 已改：`activate: true`** |
| `independent-session-forks`（rc.3） | 橋接不 fork；`session/list` 的 `origin`/`parentSessionId` 僅用於 `workspace/reset` 過濾 | 無 |
| `attachment-read-access`（rc.3） | 同上，不讀附件 | 無 |
| `model-listing-refresh` / `reasoning-body-props`（rc.4） | 橋接只用 `session/modelCatalog` 的 `groups[].models[].reasoning.efforts`，形狀未變 | 無 |
| `tools.mode` 在 0.2.2 變成 `z.never()`（改掛 executor） | 兩個 QQ preset 都沒有配置 `tools.mode`；守衛用 `ctx.tools.restrict`，不讀該字段 | 無 |
| `sessionProjections.register` 改異步（0.2.1-rc.2 起） / `agent/request` 路由限制 | 橋接不註冊 projection、不監聽該 waterfall | 無 |
| `cordis-loader-entry-trees`（EntryTree.commit / Include journal） | 橋接直接寫 profile 文件（`cordis.patch.yml` / `package.json`），不實現 `EntryTree` | 無 |
| `fs-observation-policy` 默認 off | QQ preset 不掛 fs 工具；主 profile 是否恢復 read-before-write 是部署選擇（見 §5.3） | 無（環境側） |
| `llm-request-purpose-declarations` / `pi-ai-request-image-count` / `sdk-run-commands` | 橋接不構造輔助 LLM 請求、不走 pi-ai、不用 Python/TS SDK | 無 |
| `schedule-remote-host-tasks` | 橋接不管理調度任務 | 無 |
| `new-session-blank-reuse`（rc.2 起） | 橋接每次創建都用 `qqb-<g 或 p>-<id>-<32hex>` 的**隨機後綴**，不會命中已持久化的同 id 會話 | 無 |
| `node-24` | 本機 24.19；橋接代碼無 24 專屬 API | 文檔/CI 基線（見 §5） |

---

## 4. `session/follow` 顯式請求激活

### 4.1 現象

DSH 0.2.1-rc.3 起，`session.follow` 在省略 `activate` 時**只讀歷史、不恢復冷 Agent**
（官方 Web 客戶端會顯式傳 `activate: true`）。橋接在啟動時會為 `state.sessions`
裡的每個 QQ 會話重放 follow；DSH 重啟後這些會話都是冷的。如果斷線前 DSH inbox 裡
還排著消息（例如用戶連發兩條，第二條停在隊列裡），沒有激活就永遠不會再跑，
QQ 上表現為“它不理我了”，而橋接日誌裡沒有報錯。

### 4.2 改法

[src/dsh-client.js](../../src/dsh-client.js) 的 `sendOpen` 請求體加：

```js
request: {
  address: { kind: 'session', sessionId },
  activate: true,
  maxMessages: FOLLOW_SNAPSHOT_MESSAGES
}
```

並在 [scripts/test-audit-protocol.mjs](../../scripts/test-audit-protocol.mjs) 加一條
協議斷言，防止以後又被“簡化”掉。

### 4.3 為什麼安全

- 激活只是把冷 Agent promote 起來，不等同於發 prompt：**沒有 pending inbox 時不會憑空多出一個用戶回合**。
- 這正是 0.2.1-rc.2 之前 follow 的默認行為，橋接本來就是按那個語義寫的。
- 與官方 Web 客戶端一致。
- 啟動和事件流重連前，橋接先在線讀取模式、管理員與 preset 清單，並退役已撤權的
  持久化會話，再發送激活型 follow。讀取失敗或 preset 清單為空時暫不恢復，避免先運行
  舊 `closed-agent` 待辦任務、後做權限檢查。

### 4.4 怎麼驗證

- 協議層：`test-audit-protocol.mjs` 斷言 `follow.payload.args.request.activate === true`。
- 活體：`node src/self-test.js` 通過（橋接客戶端 follow + prompt + turn/end + 歸檔），
  證明 0.2.2 接受該字段；`verify` §5g 的活體 follow 也帶 `activate: true`，
  字段被拒時回合測試會直接失敗。
- **冷會話 promote 的端到端場景需要 DSH 重啟/有 pending inbox，未在本機人為製造**；
  這一項的語義依據是 DSH 0.2.1-rc.3 的 upgrade guide 與官方 Web 客戶端請求體。
- `test-audit-session-boundaries.mjs` 離線驗證啟動/重連等待權限查詢、撤權退役及查詢失敗
  時不打開激活型事件流。

### 4.5 思考強度兼容與熱切換

- 控制臺使用 DSH 目錄中的精確檔位 ID（保留大小寫，包含適配器自定義值和 `off`）。
  模型未聲明 `reasoning` 能力時，API 能力列表僅公佈 `none`；目錄不可用時回退 `low / high / max / none`。
  控制臺仍保留未列出的當前配置，並標註“當前配置，目錄未列出”，供管理員識別和切換。
- `none` 表示 `selectModel` 不攜帶 `reasoningEffort`，使用適配器默認值；不代表關閉思考。
  `none` 是橋接保留值，大小寫變體也按此解釋；其他檔位須填寫目錄中的精確 ID。
- 明確拒絕指定強度時，保持 provider/model 並去掉強度重試；其他臨時失敗仍保留原參數重試。
- 控制臺保存強度後，下一條消息重新應用模型選擇。異步選擇只緩存請求開始時的配置代號，
  防止舊請求返回後誤將新配置標記為已應用。`test-issue-followup-runtime.mjs` 覆蓋此併發場景。

---

## 5. Node.js 24.9 基線

### 5.1 上游要求

DSH 0.2.2 的 `package.json` 寫死 `engines.node >= 24.9.0`；本機是 24.19.0。
橋接自身沒有 24 專屬 API，`package.json` 仍保留 `>=22.13.0`，表示“橋接進程
可以跑在 22.13+；與 DSH 0.2.2 同機部署時由 DSH 要求 24.9+”。文檔按這個口徑寫，
CI 的 audit 主 job 保留原名、跑 Node 24；另加一條 Node 22 兼容 job，
避免只在其中一條線上“綠”。

### 5.2 沙箱假失敗：不要據此改代碼

在 DSH 的 `workspace-write` 文件沙箱裡跑 `test:audit`，會看到 3 個假失敗：

- `test-audit-runtime-boundaries`：沙箱把 Node 創建的 junction 當普通目錄，
  `fs.realpathSync` 不解析；普通終端 / `danger-full-access` 下 10/10 通過。
- `test-audit-setup` / `test-qq-model-view`：`spawnSync` 管道 stdio 被沙箱拒絕（EPERM）；
  普通終端下通過。

**結論：這是運行環境限制，不是代碼迴歸。** 生產橋接在沙箱外運行，
不要為了這 3 項把 `fs.realpathSync` 改成 `.native`（會改變 dangling link 的判定）。

### 5.3 主 profile 的 `fs-observation-policy`

0.2.2 把 `fs-observation-policy` 默認設為 `disabled: true`。本機
`~/.dsh/profiles/web/cordis.patch.yml` 已手動加回：

```yaml
- id: fs-observation-policy
  disabled: false
```

這是**部署側**選擇，不屬於 qq-bridge 安裝邏輯；QQ preset 不掛 fs 工具，
不受影響。若希望新機器也保持 read-before-write，可在部署文檔裡複製這一段。

---

## 6. 驗證記錄（2026-11-05，運行中的 0.2.2-rc.1）

| 套件 | 結果 |
|---|---|
| `verify:adaptation`（活 DSH，77 項，含真跑一回合） | **77 通過 / 0 失敗** |
| `probe-tools qq-chat` / `qq-chat-v2`（真調 MCP 工具） | 兩個 preset 均成功、未調本地工具 |
| `self-test`（橋接客戶端 follow + 真回合） | 通過（回覆“收到”，會話已歸檔） |
| `scan:tool-names` | 325 包 / 83 名；懸空 0；未覆蓋危險名 0 |
| `verify-persona-config` | 17 項全過 |
| `test:plugin`（qq-mode 宿主插件） | 6/6 |
| `test:mcp-servers` | 33 + 1 + 2 工具，全部正常 |
| `test:dsh-auth` | 17/17 |
| `test:session-retire:e2e` | 11/11（removed=1，隊列清空） |
| `test:audit`（普通終端） | 57/57 腳本通過 |
| `test:setup-idempotent` | 通過 |
| 兩個 preset 的實際掛載 | `qq-chat`、`qq-chat-v2` 均成功 |

> 在 `workspace-write` 沙箱裡：語法檢查 8 項顯式跳過；`test:audit` 的 3 項
> junction/spawn 假失敗見 §5.2。普通終端重跑即可覆蓋。

`verify:adaptation` 是活體探針：會寫回 `qq-mode` 設置，並選擇
`deepseek-official / deepseek-flash / max`。DSH 的 `selectModel` 同時更新全局默認，
所以運行探針會影響 Web 新會話的默認模型/強度，且不自動還原；請在測試實例運行，
或運行後核對設置。探針結束時會停止並歸檔測試會話；清理失敗記為驗證失敗。
這類活體驗證不能由離線迴歸的通過結果替代。

---

## 7. 下次 DSH 升級的增量清單

沿用 [DSH_020_ADAPTATION.md §10](DSH_020_ADAPTATION.md#10-下次-dsh-升級的操作清單可複用)，
本輪補充四條：

1. **先看 `state/tool-restrict.log` 的 `known global tools`**：新增名字基本等於
   1 個必須補的守衛條目；別只看 `restrict ok=` 的分子——大部分名字是 scoped 工具，
   restrict 對它們本來就拋錯，要看失敗樣例裡有沒有全局工具。
2. **升級後立刻跑 `node scripts/probe-tools.mjs qq-chat-v2`**：同時覆蓋 persona 裝配、
   工具面、MCP 調用三條鏈路，是全倉庫最便宜的一次端到端體檢。
3. **`verify:adaptation` 必須在活 DSH 上跑**：靜態斷言看不出提示詞變量被刪、
   `activate` 語義變化、projection 形狀變化。
4. **不要在 DSH 沙箱裡把 junction/spawn 假失敗當代碼 bug**：先看 §5.2，再到普通終端復跑。

---

## 8. 版本與發佈

- 本倉庫版本：`0.2.2-rc1`（`package.json` / `package-lock.json` / 兩個插件 /
  三個 MCP server 的 `serverInfo.version` 全部一致，由 `verify:adaptation` §3 強制）。
- 適配目標：DSH `0.2.2-rc.1`；上一版適配目標 `0.2.1-rc.2`，發佈線
  `v0.2.1-r1` / `v0.2.1-r2` 保留為歷史。
- 發佈流程：適配分支最終驗證並提交 → 合入 `dev` → 通過 PR 將 `dev` 合入受保護的
  `main` → 將合併提交快進同步回 `dev` → 打 `v0.2.2-rc1` 標籤並創建 GitHub
  prerelease（不替換 stable latest）；**不**在 `main` 上直接改代碼。
- 0.2.2 線使用 `rcN` 表示候選發佈；舊版 `rN` 標籤維持歷史含義，見
  [DSH_020 附錄 H](DSH_020_ADAPTATION.md#h-版本號方案歷史-rn-與當前候選發佈)。

---

## 9. 分支複查（2026-11-06）

以 `origin/main` 的 `b80fa51` 為基線，對適配分支代碼、協議、安全邊界和公開文檔進行復查，
並修復以下問題：

- 啟動/重連激活冷會話前先校驗當前權限，防止舊高權限會話提前恢復待辦任務。
- 修復模型選擇期間保存新強度的競態，保證後續消息仍會應用新配置。
- 發佈前獨立審查補齊真實模型目錄邊界：沒有 `reasoning` 字段時只提供 `none`；
  自定義 `HIGH` / `Low` / `MAX` 等檔位 ID 從配置到 `selectModel` 均保留大小寫。
- 適配探針不再把必要協議失敗記為跳過；使用獨佔臨時目錄，等訂閱快照後再投遞，
  超時取消請求，清理時先停止再歸檔，並檢查 RPC 錯誤結果；`turn/end` 也必須等待
  prompt 接受結果，避免將遲到的 RPC 拒絕誤判為成功。
- 模式探針按用戶設置層和 revision 寫回，避免將尚未熱更新的舊模式覆蓋回去；
  明確說明探針對全局默認模型的持久影響。
- 校準安全支持版本、preset 回退條件、`self-test` 範圍與本分支思考強度變更說明。
- 修復瀏覽器迴歸的基線漂移和圖表異步等待：保留歷史 24 次請求基線，新增 ACL 操作與
  語音開關獨立驗證，範圍切換等待對應圖表數據更新。
- 發佈前 CI 追查修復分條發送邊界：先對整批文本預檢會話令牌，命中則零外發；
  對應迴歸使用固定間隔並檢查 OneBot 傳輸記錄，避免隨機長間隔造成測試超時。

普通執行環境驗證：Node 22.23.2 和 Node 24.19.0 的 `test:audit` 均為 **58/58 腳本通過**；
新增探針協議迴歸 **13/13**，權限恢復迴歸覆蓋啟動、重連、撤權及查詢失敗；
瀏覽器迴歸 **24/24**，凍結原版對照 **10/10**；依賴漏洞檢查為 **0**，
包含新增文件的隱私掃描通過，全部 135 個 JS 文件語法與 8 個 JSON 清單解析通過。

本輪未運行會改變全局默認模型並消耗模型回合的活體探針，未製造 DSH 重啟帶待辦隊列的
端到端場景，也未向真實 QQ 發送測試消息；§6 的活體結果保留為 2026-11-05 歷史記錄。
