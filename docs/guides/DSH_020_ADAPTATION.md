# DSH 0.2.0 適配改動記錄（qq-bridge v0.1.7 → v0.2.0）

> **本文的邊界**：只記錄**為適配 DSH 0.2.0-rc.2 而做的改動**。每一條給出四件事：
> 現象 / 為什麼必須改 / 證據 / 怎麼驗證。
>
> 同批但不屬於適配本身的改動（依賴告警清理、沙箱 ACL 診斷工具）在 **§7** 單獨列，
> 避免把"順手做的"算進"適配必須做的"。
> 複核後**判定兼容、因此沒改**的部分在 **§8** —— "沒改"同樣是結論，而且是省下返工的那種。
>
> 適配目標：`@deepseek-ai/dsh` **0.2.0-rc.2**（上一版適配目標是 0.1.7-rc.2）。
> 對應提交：`e43186a`（主體）；本文寫於 2026-10-02。
>
> **上游行為標註**：文中出現的 SnowLuma `[Hook]`、原生組件、逐字節比對、運行時源碼等，均為對 SnowLuma 行為的記錄或觀測；qq-bridge 自身不注入、不掛鉤、不修改其本體。
>
> **腳本改名提示**：本文寫於 0.2.0 適配期間，當時的驗證腳本叫
> `verify-dsh-020-adaptation.mjs`；後續已改名為
> [`verify-dsh-022-adaptation.mjs`](../../scripts/verify-dsh-022-adaptation.mjs)。
> 文中出現的舊命令僅作歷史記錄，當前請用 `npm run verify:adaptation`。

---

## 0. 一句話結論

**0.2.0 的協議面基本沒動**：橋接用到的 14 個 RPC、`$events`/waterfall 幀、`session/follow` 快照、
`settings/update` 參數形狀、三個 MCP server 的握手與工具命名，全部實測兼容。

**真正需要改的是三處**，而且其中**最嚴重的一處並不是 0.2.0 造成的**（見 §2.1 的事實核對）：

1. 會話待處理隊列讀不出來 ⇒ **每一次**退役/重置 QQ 會話都在拋錯，舊任務繼續跑；
2. QQ 安全守衛的名單沒跟上 0.2.0 的真實工具面（新增了能繞過 L7 的口子）；
3. `qq-mode` 設置命名空間的註冊 API 被 0.2.0 刪除（舊代碼靠一句早退"看起來正常"）。

外加一處**0.1.7 時代遺留、本輪一併清零**的適配缺口：9 個診斷/運維腳本的鑑權路徑早已失效（§5）。

---

## 1. 改動總覽

| # | 文件 | 改動 | 對治的問題 |
| --- | --- | --- | --- |
| 1 | `src/dsh-client.js` | 新增 `inboxItemsOfProjections` / `inboxItemIds` / `controlBaselineInboxItems`；`_readSessionQueue` 改為「`session/projections` 主路徑 + `session/control` 回退」；`METHOD_ARG_WRAPPERS` 增加 `session/projections` | §2 隊列讀不出來 |
| 2 | `plugins/qq-agent-presets/qq-tool-restrict.mjs` | restrict 名單 **52 → 67**，補 15 個名字 | §3 工具面漂移 |
| 3 | `scripts/dsh-tool-names.mjs`（新增） | 工具名抽取的**唯一實現**（原測試裡那份模糊抽取器誤報真名） | §3 對賬工具 |
| 4 | `scripts/scan-dsh-tool-names.mjs`（新增） | 拿安裝包與守衛名單雙向求差的 CLI（`npm run scan:tool-names`） | §3 對賬工具 |
| 5 | `plugins/qq-mode-console/lib/index.js` | 刪掉 0.2.0 已移除的 `ctx.settings.register()` 死路，`apply()` 改為顯式空實現 | §4 設置命名空間 |
| 6 | `scripts/test-qq-mode-plugin.mjs` | 重寫為 6 項，釘住命名空間可用的三點前提 + 「不許把已刪除的 API 加回來」 | §4 |
| 7 | `scripts/probe-auth.mjs`（新增）+ 5 個探針 + 4 個運維腳本 | 鑑權統一走本機 DSH 會話憑據生成 Cookie；夾具改到系統臨時目錄 | §5 遺留缺口 |
| 8 | `scripts/probe-020-protocol.mjs`、`probe-020-settings.mjs`（新增） | 0.2.0 契約探針（幀結構 / settings 命名空間） | §2 §4 取證 |
| 9 | `scripts/test-dsh-inbox-projection.mjs`（新增，12 項） | 用**真實 0.2.0 幀骨架**釘住隊列解析（離線，已進 `test:audit`） | §2 迴歸網 |
| 10 | `scripts/test-dsh-session-retire.mjs`（新增，11 項） | 活 DSH 端到端：退役會話必須成功且真的清掉隊列 | §2 迴歸網 |
| 11 | `scripts/test-audit-protocol.mjs` | 3 條會話退役用例按兩條路徑重寫（含 0.2.0 形狀斷言） | §2 迴歸網 |
| 12 | `scripts/verify-dsh-015-adaptation.mjs` → `verify-dsh-020-adaptation.mjs` | 活 DSH 段重寫為 0.2.0 契約；語法檢查在禁止 spawn 的環境改為**顯式跳過**而非假失敗 | §6 |
| 13 | `scripts/test-preset-local-tools.mjs` | 刪掉自帶的模糊抽取器，改用 §3 的唯一實現；名單同步 | §3 |
| 14 | `scripts/test-audit.mjs` | 清單加入 2 個新腳本（28 → 30） | §6 |
| 15 | 版本身份：`package.json`、`package-lock.json`、兩個插件包、三個 MCP serverInfo | 0.1.7 → **0.2.0** | §6 |
| 16 | 文檔：`README.md`、`README.en.md`、`RULES.md`、`docs/FOLDER_MAP.md`、`docs/guides/DSH_SETUP.md`、`docs/guides/SECURITY_BASELINE.md`、`docs/guides/PROJECT_GUIDE.md` | 版本行、preset 安裝位置、鑑權說明、腳本清單、過期清單 | §6 |

---

## 2. 斷裂點一：會話待處理隊列讀不出來（改動最大，也最容易被忽略）

### 2.1 事實核對：**這不是 0.2.0 引入的**

這一點必須寫在最前面，因為它改變了這條改動的定性：

- 讀隊列的代碼（`frame.value.value?.queues`）由提交 `288642d`（**2026-09-18**）引入，
  並**隨 v0.1.7 發佈**（`git merge-base --is-ancestor 288642d ce726bb` 成立）。
- `state/bridge.log` 裡有 `invalid session/control baseline` 報錯，時間是 **9/27 21:37** 與 **9/28 08:16**。
- DSH `0.2.0-rc.2` 的發佈時間是 **2026-09-29**。

⇒ 報錯**全部發生在 0.1.7-rc.2 上**。也就是說：**這段解析從來沒有工作過**，不是 0.2.0 改壞了它，
而是 0.2.0 期間做契約探測時才被翻出來。

> ⚠️ 勘誤：v0.2.0 的 README 與提交信息把這個缺陷描述成「0.2.0 把隊列挪進了 projections」，
> 那個歸因是**錯的**（已在本輪修正 README）。本倉庫不再保留 0.1.7 安裝，因此**無法斷言
> 0.1.7 的 baseline 形狀到底是什麼**；能確定的只有：`queues` 不是它。

### 2.2 現象

橋接退役/重置 QQ 會話時要先清掉 DSH 側還沒跑的隊列，再取消當前 turn（`stopSessionWork`）。
日誌裡每次都是：

```
⚠️ 停止舊會話失敗 session-…: invalid session/control baseline；請在 DSH 檢查舊任務
```

後果不是"少清幾條"：**隊列清不掉 ⇒ 舊任務繼續在 DSH 裡跑、繼續燒 token**，
而唯一的信號就是那一行警告（不影響啟動、不影響收發，所以很容易被當成噪音）。

### 2.3 0.2.0 的實際契約（實測）

`session/control` 的開場 baseline（`scripts/probe-020-protocol.mjs` 採樣，逐鍵確認）：

```
{ type: 'baseline',
  value: { projections: {
    '<sessionId>': { asOfSeq, values: {
      inbox: { 'next-turn': UserMessage[], 'next-step': UserMessage[] },
      title, goal, tokenUsage, ... } } } } }
```

每條 inbox 項的形狀（**這就是 `session/updateQueue` 需要的 `itemId` 來源**）：

```
{ content: [{ type:'text', text }], source: { kind:'user', rpcId }, role:'user', id }
```

同時確認 0.2.0 提供一元 RPC `session/projections`（非激活讀取）：

```
POST /api/session/projections   { request: { sessionId } }
  → { asOfSeq, values } | null      （null = 會話不在宿主註冊表裡）
```

### 2.4 改法

- **主路徑**改為 `session/projections`：一條普通 HTTP RPC，不開 WebSocket、可取消、可超時、可單測；
  `null` 視為「沒有待處理項」（會話已歸檔/未掛載）。
- **回退路徑**保留 `session/control`，但按 0.2.0 形狀解析 `projections[<id>].values.inbox`。
- 解析邏輯抽成**具名導出**（`inboxItemsOfProjections` / `inboxItemIds` / `controlBaselineInboxItems`），
  測試可以直接釘住，不必去戳私有方法。
- **結構不符就顯式拋錯**：靜默返回空數組正是這個缺陷的形態——"清不掉卻毫無提示"。
  但"能力缺失"（沒有 inbox 鍵 / `values` 為 null）與"結構變了"要分開：前者返回空，後者拋錯。
- `stopSessionWork` 的讀隊列失敗**不阻斷** `session/cancel`（保持原設計：讀不到也要停當前 turn）。

### 2.5 怎麼驗證

| 測試 | 類型 | 內容 |
| --- | --- | --- |
| `npm run test:dsh-inbox`（12 項） | 離線，已進 `test:audit` | 用真實採樣幀骨架釘住層級與鍵名；斷言舊 `queues` 形狀**不再被接受**；斷言結構異常必須拋錯 |
| `npm run test:session-retire:e2e`（11 項） | 需活 DSH | `session/projections` 可用、baseline 帶 `projections` 且**沒有** `queues`、`stopSessionWork` 成功返回、排隊中的消息真的被清掉（實測 `removed: 1`）、退役後隊列為空 |
| `test-audit-protocol.mjs`（4 項） | 離線夾具 | 主路徑不開 socket；回退路徑按 0.2.0 形狀只刪自己的項；超時關 socket；讀失敗仍取消 turn |

---

## 3. 斷裂點二：QQ 安全守衛名單沒跟上 0.2.0 的工具面

### 3.1 為什麼這是安全問題而不是清潔問題

守衛有兩道閘門：註冊期 `tools.restrict({deny})`（把工具從模型 schema 裡**隱藏**）與
執行期 `tools.guard` 白名單。`restrict` 對**不存在的**工具名會拋錯，而守衛是逐個 `try/catch`
的 ⇒ 拼錯/過期的名字 = **靜默 no-op**；反過來，DSH 新版本**新增**的能力若沒進名單 =
該隱藏的工具留在仿真會話的 schema 裡。兩類漂移都只能靠"拿安裝包重新對賬"發現。

### 3.2 對賬工具（新增）

- `scripts/dsh-tool-names.mjs`：從已安裝的 `@deepseek-ai/dsh-*` 與用戶插件裡抽真實工具名
  （錨定 `register(defineTool({ name }))` / `toolName:` / 任意層級的 `*.patch.yml`）。
- `scripts/scan-dsh-tool-names.mjs`：`npm run scan:tool-names`，雙向求差並給退出碼。
- **抽取實現只有一份**，掃描器與 `test-preset-local-tools.mjs` 共用。

> 順帶修掉一個危險缺陷：`test-preset-local-tools.mjs` 原先自帶一份**模糊**抽取器
> （全文件亂掃 `name: 'x'` + 只認少數包名前綴 + 只讀包根目錄的 patch）。0.2.0 對賬時它把
> **10 個真實存在**的工具名報成"假名"——`dsh-mcp-resources`、`dsh-experimental-tool-agent-team`
> 不匹配它的包名白名單，`subagent_codex` 寫在 `dsh-web-app/presets/*.patch.yml` 而非包根。
> **誤判方向很危險：它會逼人把真名字從安全名單裡刪掉。**

### 3.3 對賬結論：舊名字全在（0 假名），新增 15 個

掃描器按"危險語義"報出 13 個，人工補齊 `read_mcp_resource` 的兩個兄弟後實際新增 **15** 個
（守衛 52 → 67）。逐條判定：

| 組 | 名字 | 為什麼必須隱藏 |
| --- | --- | --- |
| ① **全局層默認啟用，仿真會話真的會繼承** | `list_mcp_resources`、`list_mcp_resource_templates`、`read_mcp_resource` | `dsh-base` 的 `mcp-resources` 行**沒有被 disabled**，所以每個 QQ 會話都拿到這三個工具。`read_mcp_resource` 的 `server` 參數可以指向**任意已配置的 MCP server**：用戶一旦掛了 filesystem 之類的能力型 MCP，QQ 群就通過它拿到了文件讀取權 |
| ② 派生 agent / 執行外部代碼 | `subagent_codex`、`subagent_claude_code`、`spawn_teammate`、`team_task_{create,get,list,update}` | Codex / Claude Code 子智能體與實驗性 Team 模式都能間接拿到 shell。當前只在 DSH 自帶 preset 裡掛載，列進來是**迴歸網**（別的 composition 一旦推進全局層就被擋住） |
| ③ 插件裝載權 = 任意代碼執行 | `plugin_manager` | 安裝/卸載/啟停插件，內部會 spawn pnpm |
| ④ 無人值守的自我調度 | `schedule_{create,list,update,delete}` | 0.2.0 起 `dsh-schedule` 是可選 bundle，裝上就是"agent 給自己排定時任務" |

### 3.4 怎麼驗證

`npm run scan:tool-names` → 懸空（假名）0 個、未覆蓋的危險名 0 個；
`node scripts/test-preset-local-tools.mjs` 7 項全過；`verify:adaptation` 增加兩條對應斷言。

---

## 4. 斷裂點三：`qq-mode` 設置命名空間的註冊 API 被刪除

### 4.1 現象（不明顯，因為被一句早退擋住了）

DSH 0.2.0 刪除了 `ctx.settings.register(ns, schema, opts)`——`SettingsForms` 的公開面只剩
`configure` / `writable` / `documentPath` / `prepareDocument` / `describe` / `update` / `replace` / `mutate`。
命名空間改為**從 profile 的 loader entry 推導**。

插件原來的 `apply()` 第一句就是 `if (!settings || typeof settings.register !== 'function') return;`，
所以它**靜默早退**：不報錯、不影響功能，但那段代碼變成了死路，而且註釋還在教後來人用已刪除的 API。

### 4.2 實測：命名空間本身完全正常

在 0.2.0 上實測（`npm run probe:settings` / `verify:adaptation`）：

- `settings/describe` 列出 **20 個**命名空間，其中**有** `qq-mode`，`value = {"mode":"reserved2"}`，帶 `revision`；
- `settings/update` 寫回成功並返回 `SettingsNamespaceView`。

即三點前提在 0.2.0 依然成立且是唯一路徑：**① entry id 恰好等於命名空間名**（`cordis.patch.yml` 的
`id: qq-mode`）、**② 插件模塊導出 `Config`**、**③ `Config` 至少一個 `volatile` 字段**。

> 附帶更正一條 0.2.0 的接口形狀：`settings/update` 是**多參數** RPC，args 是
> `{ ns, patch, expectedRevision }` **平鋪**，不是 `{ request: {...} }`
> （傳 request 會被網關拒為 `gateway/arguments-invalid: missing "ns", "patch"; unexpected "request"`）。
> 橋接原本就是平鋪調用，**無需改動**——但這條值得寫下來，因為它極易踩。

### 4.3 改法

- `apply()` 改為顯式空實現 + 一行診斷日誌（證明 entry 真的被裝配過），**不再觸碰 `settings.register`**；
  也不改成 `settings.configure({auto:false})`——那會關掉自動設置頁策略，與默認行為相反。
- 註釋按 0.2.0 重寫，說明為什麼 0.2.0 下"什麼都不用做"。

### 4.4 怎麼驗證

`test-qq-mode-plugin.mjs` 重寫為 6 項：導出形狀、entry id 等於命名空間名、`Config` 可用且帶 volatile
（含 schemastery `toJSON()` 的**引用表**形狀——頂層是 `{uid, refs}`，dict 在 refs 裡）、
schema 接受全部 mode 拼寫、**不再出現 `settings.register`**（只看可執行代碼，剝註釋）、
以及缺 settings 服務時不拋。活 DSH 側由 `verify:adaptation` 的 qq-mode 段覆蓋。

---

## 5. 適配缺口四：探針與夾具的鑑權/落盤路徑（0.1.7 遺留，本輪清零）

**這一條不是 0.2.0 造成的**，是 0.1.7 改動留下的尾巴，因為這次要大量用探針才暴露出來。

- **鑑權**：六個探針 + 四個運維腳本各自複製了一份"從 `~/.dsh/guard/logs/server-*.out.log` 抓
  `?token=` 再換 Cookie"的引導。這條路在 0.1.7 就死了（啟動 token 只存在內存、日誌裡是上一個進程的
  陳舊值），於是一律 401 —— **診斷工具本身壞了，而且沒人會注意到**（探針不在迴歸套件裡；
  生產代碼當時修好了，工具沒跟上）。
  → 新增 `scripts/probe-auth.mjs`，統一走本機 DSH 會話憑據生成 Cookie，並提供
  `probeRpc` / `probeMuxSocket` / `probeWorkspaceDir`；9 個腳本全部改用它。
- **落盤**：探針與測試夾具原先寫在倉庫 `state/` 下。`state/` 被 `harden-state-acl.mjs` 收緊了 ACL
  （見 §7.2），在 DSH 沙箱會話裡**寫不進去**（EPERM）。
  → 探針、`self-test`、`test-setup-dsh-idempotent`、`test-dsh-v2-wait` 的臨時產物全部改到系統臨時目錄。
  遷完後 `npm run self-test` 在沙箱裡也能完整跑通。
- 刪除 `scripts/probe-015.mjs`（0.1.5 專用，已被 verifier 取代，走的是舊點號協議路徑）；
  同一用途由 `probe-020-protocol.mjs` 承擔。

---

## 6. 版本身份、驗證腳本與文檔

### 6.1 版本身份 0.1.7 → 0.2.0

沿用項目約定（版本號與 DSH 對齊）。改動點：`package.json`、`package-lock.json`（頂層 + `packages[""]`）、
`plugins/qq-mode-console/package.json`、`plugins/qq-agent-presets/package.json`、三個 MCP server 的
`serverInfo.version`。全部由 `verify:adaptation` 的既有斷言釘住（防止再次出現"自報版本與包版本不一致"）。

### 6.2 驗證腳本改名與重寫

`verify-dsh-015-adaptation.mjs` → **`verify-dsh-020-adaptation.mjs`**
（0.1.7 那次為了不打斷調用方沿用了舊文件名，結果留下一個"自稱 015 卻在驗 0.2.0"的腳本；
`npm run verify:adaptation` 入口名保持不變，所以既有調用不受影響）。

活 DSH 段按 0.2.0 重寫，新增/保留：qq-mode 可列可寫、`session/projections`、
**control baseline 形狀（有 `projections`、無 `queues`）**、`stopSessionWork` 不拋、
`$events` ready 幀、`session/modelCatalog`、點號 endpoint 仍 404。
語法檢查在禁止 spawn 的環境裡改為**顯式記 `⏭ 跳過`**，而不是輸出 8 條假失敗把真失敗淹掉。

### 6.3 文檔糾偏（原文與代碼不符的地方）

| 文檔 | 原問題 |
| --- | --- |
| `README.md` / `README.en.md` | 版本行停在 0.1.7；`README.en.md` 更舊，仍停在 v0.1.5，且**仍在介紹已刪除的 `start_snowluma`/`stop_snowluma`**；preset 安裝位置寫成已廢棄的 `~/.dsh/.agent-presets/`；`dsh.authToken` 說明仍在講"從 guard 日誌自動發現" |
| `docs/guides/DSH_SETUP.md` | 同上（preset 位置、命名空間機制、401 排查步驟）；斷言項數 45 → 65；EPERM 的說明改為"顯式跳過" |
| `docs/FOLDER_MAP.md` | 腳本數、被刪/新增腳本、探針狀態 |
| `docs/guides/SECURITY_BASELINE.md` | 守衛兩道閘門與對賬工具；迴歸清單腳本數與新增命令 |
| `RULES.md` | preset 修改說明指向已廢棄目錄 |
| `docs/guides/PROJECT_GUIDE.md` | 它是歷史說明書（文首自帶"已過時"清單），補了第 3、4 條：preset 機制、鑑權鏈路 |

---

## 7. 同批但**不屬於** 0.2.0 適配的改動

寫在這裡是為了不把它們混算成"適配必須做的"。

### 7.1 依賴告警清理（提交 `0595862`）

`fast-uri` 3.1.7→3.1.8、`ip-address` 10.5.0→10.7.3。兩者都是
`@modelcontextprotocol/sdk@1.30.0` 的**傳遞依賴**（經 `ajv` / `express-rate-limit`），
在 0.1.7 時代就存在，與 0.2.0 無關。影響面也小：告警文案提到 SSRF 繞過，而本項目自己的
SSRF 防護 `src/safe-fetch.js` 是獨立實現、**沒有用 `ip-address`**；`express-rate-limit` 只在
HTTP transport 下起作用，而三個 MCP server 全是 stdio。清掉是為了讓已發佈版本的門面乾淨：
`npm audit` → 0，GitHub 上 5 條告警全部轉為 fixed。

### 7.2 沙箱 ACL 與 `state/` 收緊的交互（提交 `ede38e3`）

適配過程中發現「DSH 沙箱會話寫不進 `state/`」。查清後**結論是"這是有意的取捨，不是缺陷"**：

- DSH 沙箱按**能力 SID**（`sha256(規範化工作區路徑)` 派生）授權，寫權限**只能靠工作區根上那條
  可繼承 ACE 沿繼承鏈傳下來**；DSH 只在首次進入工作區時下發一次，之後既不重發也不修復。
  被 `/inheritance:r` 切斷繼承的對象對它**永久不可寫，且失敗是靜默的**。
- 而 `harden-state-acl.mjs` 正是用 `/inheritance:r` 收緊 `state/` 與 `config.json`——
  Windows 上 `mode 0o600` 是空操作，這是防"本機其他用戶讀走令牌"的唯一手段。
  **代價（沙箱裡寫不了 state/）已被接受**，項目的規矩隨之明確：沙箱裡跑的東西一律不寫 `state/`（§5 已落實）。
- ⛔ 因此**絕不能**用 `/inheritance:e` 去"修好" `state/`：實測確認恢復繼承會把父目錄的
  `Authenticated Users: Modify` 與 `BUILTIN\Users: ReadAndExecute` 一起帶回來，等於把憑據重新開放。
- 順帶發現 `plugins/qq-agent-presets/**` 與 `plugins/qq-mode-console/**` 的內容也被切斷了繼承，
  而**本倉庫沒有任何腳本這麼做**（全歷史 `-S` 搜索 + 已安裝插件掃描都沒有），來源不明。
  這兩處不含憑據，是否恢復由使用者決定。

新增 `npm run diagnose:acl`（只讀盤點，只對"非預期"那類打印恢復命令），
並在 `SECURITY_BASELINE.md` 加 §2.6 與殘餘風險 R10/R11。

---

## 8. 複核為「兼容、無需改動」的部分（這些"沒改"也是結論）

| 面 | 結論與證據 |
| --- | --- |
| **RPC 面** | 枚舉 0.2.0 全部遠端 endpoint（約 140 個）後逐條比對：橋接用到的**每一個都還在**——`session/{list,create,prompt,cancel,selectModel,rename,fork,updateQueue,page,search,follow,modelCatalog}`、`workspace/{create,rename,delete,archiveSession,insertBefore,insertSessionBefore}`、`agentPresets/list`、`settings/describe`。點號 endpoint 仍 404（協議確為斜槓式） |
| **`$events` / 審批提問鏈路** | `$events`、`$events/result` 仍在；waterfall 幀形狀不變 `{type:'waterfall', event, eventId, agentId, request}`；`approval/request` 與 `user-questions/request` 仍在 `API_REMOTE_FORWARDED_EVENTS` 白名單裡；`request.toolName/callId/reason` 與 `request.questions` 字段未變；outcome 形狀 `{kind:'next'|'result'|'rejected'}` 與網關校驗一致 |
| **`session/follow`** | 請求形狀 `{ address:{kind:'session',sessionId}, maxMessages }` 未變；快照鍵集與 `projections` 仍在 |
| **三個 MCP server** | DSH 客戶端已升級到官方 SDK **v2**，而 server 用的是 v1.30.0：實測五個協議修訂版本兩側完全一致，`server/discover` 探測失敗會**乾淨回落**到 2025 握手；`toolCallTimeoutMs` / `serverName` / `mcp__<server>__<tool>` 命名規則 / `serverInfo` 形狀均未變；MCP 輸入 schema **原樣透傳**（harness 的 JSON Schema 子集只約束 output schema，因此 ~20 處 `z.union` 產生的 `anyOf` 不受影響）。活鏈路實測：`mcp__snowluma__qq_status` 返回真實賬號信息，三個 server 共 **38** 個工具 |
| **模型目錄** | `deepseek-flash` 仍在（新增 `deepseek-v4-pro`），思考檔位 `off/low/high/max`。控制臺把 `off` 過濾掉是**有意的產品決策**（QQ 聊天助手依賴思考），與內置白名單自洽，未改；實測 `/api/dsh/model` 返回 `options:["low","high","max"]` 且 `labels` 裡帶 `off`，說明動態讀取鏈路在 0.2.0 正常 |
| **`settings/update` 參數形狀** | 是平鋪多參數（見 §4.2），橋接原本就對 |
| **preset / bundle 機制** | `@deepseek-ai/dsh-agent-preset` 行 + `plugins/qq-agent-presets` bundle patch 仍有效；兩個 preset 的 persona schema 仍通過；`id: qq-mode` 行 + 導出的 `Config` 仍能讓命名空間可讀寫（§4.2） |
| **`session/create` + preset** | 活 DSH 實測：掛 `qq-chat-v2` 成功，`agentPresets/list` 含 `qq-chat` 與 `qq-chat-v2` |
| **`session/modelCatalog`** | 仍可用，返回 `default` / `routableProviders` / `groups` / `failures`，橋接的思考強度下拉依賴它 |

---

## 9. 驗證記錄（2026-10-02）

### 9.1 自動化

| 命令 | 結果 |
| --- | --- |
| `npm run test:audit` | **30/30 腳本通過**（清單新增 `test-dsh-inbox-projection.mjs`、`test-qq-mode-plugin.mjs`） |
| `npm run verify:adaptation` | **73 通過 / 0 失敗**（含 8 項語法檢查；在禁止 spawn 的環境裡這 8 項顯式跳過，計 65） |
| `npm run test:dsh-auth` | 17 項通過 |
| `npm run scan:tool-names` | 懸空假名 0 / 未覆蓋危險名 0（掃 282 個包） |
| `npm run verify:persona` | 全過 |
| `npm run test:mcp-servers` | 3 個 server 共 38 個工具全部接入正常 |
| `npm run self-test` | 端到端：DSH 連接 → 建會話 → prompt → 收到回覆 → 歸檔，通過 |
| `npm run test:setup-idempotent` | 通過 |
| `npm run privacy-scan` | `git ls-files` 139 個文件，未發現敏感信息 |

> 環境說明：語法檢查、MCP stdio、setup 夾具這幾類需要 spawn 子進程，
> 在 DSH 沙箱會話裡會被系統攔成 EPERM。**那是環境限制，不是代碼問題**——
> 上面這些數字是在無沙箱終端下取得的；只在沙箱裡跑時，相關項會顯式標為跳過。

### 9.2 真實 QQ 鏈路實測（活群）

在真實白名單群裡跑通了一個完整來回（記錄取自 `state/`）：

| 時刻 | 發生的事 |
| --- | --- |
| 22:07:45 | 入站：`@小鯨魚`（owner）→ 進未讀隊列 |
| 22:07:54 | 橋接**新建 DSH 會話**、掛上 `qq-chat-v2` preset、模型固定 `deepseek-official/deepseek-flash (max)` |
| 22:07:56 | agent 調 `qq_get_prompt` → 拿到會話令牌與人設 ✅ |
| 22:08:02 | agent 調 `qq_send_message` → **成功 2/2 條** |
| 22:08:15 | 入站：`沒事` |
| 22:08:29 | agent 再發 1 條 → **成功 1/1** |

一條鏈路同時驗證了：0.2.0 的 **preset bundle 機制**、**本機會話 Cookie 生成**、
`session/selectModel`、三個 **MCP 工具**的活調用，以及人設確實在起作用（短句、不像客服、不彙報）。

### 9.3 迴歸網的意義

§2 那個缺陷此前**沒有任何測試覆蓋**——線上只表現為一行日誌，兩個版本都沒人發現。
本輪補的兩個測試（一個離線釘結構、一個活 DSH 釘行為）就是針對這個失敗形態：
**契約變了要紅，而不是靜默漏水**。

---

## 10. 下次 DSH 升級的操作清單（可複用）

1. `npm run verify:adaptation`（先看紅在哪；活 DSH 段是主要信號；腳本文件名隨 DSH 版本改名，入口名不變）。
2. `npm run scan:tool-names` —— **每次升級必跑**。守住兩類漂移：假名靜默失效、新能力漏隱藏。
3. `node scripts/probe-020-protocol.mjs` —— 採樣 `session/control` / `session/follow` / `$events` /
   `session/cancel` 的**DSH RPC 返回結構（原始幀）**，與本文 §2.3 §8 對照。
4. `node scripts/probe-020-settings.mjs` —— 命名空間是否還在、是否還可寫。
5. `npm run test:dsh-inbox` + `npm run test:session-retire:e2e` —— 隊列與退役路徑。
6. `npm run test:audit`（腳本數量以當前 `scripts/test-audit.mjs` 為準）與 `npm run verify:persona`。
7. 若 DSH 改了 preset / 插件裝載機制：`node scripts/setup-dsh.mjs` 後重啟 DSH，再看
   `npm run test:setup-idempotent`。
8. `npm run privacy-scan` + `npm run diagnose:acl`（後者需在**無沙箱**終端跑）。

---

## 附：v0.2.0-r3 —— SnowLuma 上游健康、客戶端庫升級、全新 clone 可移植性

> **版本說明**：本節內容曾以 `v0.2.1` 這個標籤發佈過約 26 分鐘，隨後因改用
> 「主版本與 DSH 同步 + `rN` 後綴」的方案，該標籤與對應 Release **已撤回**。
> 提交本身仍在 `main` 歷史裡，內容 100% 包含在 `v0.2.0-r3`，撤回不影響任何功能。
> 完整序列見本節 H。

v0.2.0 發佈後，有人反饋「**QQ 注入失敗**」。調查後修了三類問題。
**這一節與 DSH 無關**，屬於 SnowLuma 側觀測能力與打包質量。

### A. 起因與結論：那個報障**不是**本橋接造成的

「注入」在這個技術棧裡只發生在一處：**SnowLuma 用原生組件掛進 QQ 客戶端進程**
（它日誌裡叫 `[Hook]`，載體是安裝目錄的 `native/snowluma-win32-x64.{dll,node}`）。
本橋接**沒有任何原生/注入面**：7 個依賴全為純 JS，`src/` 裡沒有 `.dll`/`.node`/FFI/進程注入，
也不啟動、不控制 SnowLuma 或 QQ（v0.1.5 起按 EULA §5.4 移除了啟停工具）。

但**橋接讓這個失敗無法診斷** —— 這才是要修的：

| SnowLuma 的 `[Hook]` 退化時 | 橋接此前看到的現象 |
| --- | --- |
| 進程與 OneBot WebSocket **都還活著** | `bot.on('open')` 打過「SnowLuma 已連接」 |
| 但收不到 QQ 側數據（`receive path stale`） | 群裡一條消息都不來 |
| 它自己報 `good=false` | 橋接**從不讀 `good`**；沒有看門狗（對比：DSH 有 5 秒探活）、`/api/status` 沒有字段、控制臺沒有指示、文檔沒有排查分支 |

⇒ 症狀是「接了但沒反應」，而**沒有任何證據指向 SnowLuma**，於是被報成「qq-bridge 注入失敗」。
用戶自己的 SnowLuma 日誌裡 `receive path stale` 出現過 4 次（3 次自愈）—— 這個狀態是**常態化偶發**，
不是別人的特殊環境。

**修復**：橋接現在把上游健康報出來（`/api/status.snowluma` + 控制臺「運行總覽」卡片 +
「訪問與安全」告警條 + 邊沿觸發日誌），並明確指向 SnowLuma 的 `[Hook]` 日誌。判定分兩級：
`good=false` 是**確認**；「連心跳都沒有」是**另一個故障面**（進程/WS 層面），措辭分開。

### B. 上游健康的兩處實現錯誤（做完就發現是錯的，已修）

這兩條值得單獨記，因為它們是**同一個失敗形態的復現** —— "看起來在工作，其實永遠不會觸發"：

| 錯法 | 後果 | 正確做法 |
| --- | --- | --- |
| `good` 取自 **`get_login_info`** | 它只返回 `{user_id, nickname}`，`good` 永遠 `undefined`；而 SDK **只校驗 status/retcode 信封、不校驗 data 載荷** ⇒ 不報錯、`good` 永遠停在 `null`，那條"權威信號"整條是**死代碼** | 取自 **`get_status`**（`{online, good}`），以及**每 30 秒心跳載荷裡的 `status.good`** |
| 用心跳/事件**靜默**判斷上游接入死活 | 心跳由 SnowLuma **自己的定時器無條件**發出（`HEARTBEAT_INTERVAL = 3e4`），不經過 QQ 事件流水線 ⇒ 靜默**永遠不觸發**，檢測不到它聲稱要檢測的東西 | 接收鏈路的健康度只在 `status.good` 裡；靜默只能說明**進程/WS 卡住**，是另一個故障面 |

兩條都實測核對過 SnowLuma 1.14.9 運行時源碼，並用 `npm run probe:heartbeat` 連真實網關驗證：
`status = {"online":true,"good":true}`、`interval = 30000`。
新增 `test-snowluma-upstream-health.mjs`（9 項）把這兩條釘住 —— 特別是**反面斷言**：
不得從 `get_login_info` 取 `good`、靜默分支不得把結論指向 SnowLuma `[Hook]`。

### C. 客戶端庫升級 1.14.9/1.14.10 → 1.14.20

- 上游 1.14.9→1.14.20 共 **139 次提交 / 300 個文件**。逐面核對（含 190→195 動作目錄雙向 diff）：
  **無移除動作、無參數改名、無入站事件形狀變化、無 stdout 風險**（`@snowluma/mcp` 在 `src/` 裡零引用，
  且它只往 stderr 寫）。
- **上游打包 bug 仍在**（dist 相對導入缺 `.js`），`postinstall` 補丁依舊必需（仍命中 13 個文件）。
- 順帶修兩處**只影響升級運行時之後**的正確性問題：
  `markdown` 段落此前落到 default 分支、被喂字面量 `[markdown]`（上游 1.14.17 的 changelog 裡列為 `1934e4e7`；
  **實測 1.14.20 的線上段落是 `data:{content}`**，橋接讀 `d.text ?? d.content`，兩個形狀都覆蓋）；
  圖片段落讀的是 camelCase `subType` 而線上字段是 snake_case `sub_type`（一直是空串，且不報錯）。
- 新增 `npm run probe:heartbeat`：只讀探針，驗證心跳字段是否真的存在。

### D. 端點自愈會覆蓋用戶寫的 `wsUrl`

`applyHealedTokens` 會把**發現到的** `wsUrl` 無條件寫回 `config.json`。主場景（換賬號端口變了）是對的，
但它不區分「配置裡是過期值」與「用戶就是要指向別處」。實測踩到：把 `wsUrl` 指向死端口想讓它別連，
啟動後仍被改回真實端點並連上 —— **想跑第二實例/指向另一份 SnowLuma 安裝時會連錯賬號**。
新增 `snowluma.followDiscoveredEndpoint`（默認 `true`＝保持既有行為），設 `false` 則只自愈 token、絕不動 URL。

### E. 全新 clone 上 `npm run test:audit` 會失敗 7 個腳本（真實的打包缺陷）

用一個真的 `git clone` 復現的（作者機器上全綠，所以一直沒人發現）：

| 原因 | 影響的腳本 |
| --- | --- |
| 引用 `../voice-tool/...` —— 語音工具是**倉庫上一級**的獨立工具，不在本倉庫裡，測試卻按固定相對路徑讀它 | 6 個 |
| 讀 `config.json` —— 它按設計是 gitignore 的，倉庫裡只有 `config.example.json` | 2 個（其中一個被前一個崩潰掩蓋了） |

⇒ 任何照 README 克隆的人跑自檢都會看到一堆紅，**看起來像"這個項目裝出來就是壞的"**。

**修復**：新增 `scripts/voice-tool-locator.mjs` 統一解析位置（支持 `QQ_BRIDGE_VOICE_TOOL_DIR` 覆蓋），
缺目錄時**明確跳過**（`⏭ 跳過…（這是跳過，不是通過）`）而不是崩潰；`config.json` 相關斷言改為
只斷言 `config.example.json` 的**出廠默認** —— 順帶修掉一個語義錯誤：原先它斷言的是**用戶當前狀態**，
於是用戶按文檔打開「AI 發語音」之後測試就會變紅（測試不該因為用戶用了功能而失敗）。

驗證（兩種模式都 **31/31**）：把工具目錄指向不存在時輸出 19 條明確的跳過、依舊 31/31。
另用**負向對照**確認這是誠實跳過而非刷綠：故意破壞一個倉庫內斷言 → 仍然 `exit=1`。

### F. 順帶記錄：HTTP token 與 WS token 是兩個不同的值

SnowLuma 同一賬號的 **HTTP token（3000）與 WS token（3001）不同**，而 `config.json` 只能存一個（存 HTTP 的）。
所以橋接**每次啟動的首次 WS 連接幾乎必然失敗一次**（`連接斷開(1006)` → 自愈 → `已連接`）。
這條序列是正常的，日誌文案已改清楚；真正會一直連不上的是**自愈無從下手**
（`homeDir` 沒配/被移動/讀不到 `config/onebot_<QQ>.json`）—— 那才要查。

### G. 運行時升到 1.14.20 的實測（2026-10-03）

把用戶的運行時從 1.14.9 升到 1.14.20 並逐項實測（**安裝/啟動由用戶自己做**，本次只做了下載、校驗、
遷移與核對）。結論：

| 檢查 | 證據 |
| --- | --- |
| 包完整性 | `SnowLuma-v1.14.20-win-x64-lite.zip` SHA256 == 官方發佈資產 `digest` |
| **SnowLuma 原生組件跨版本未變** | 官方 1.14.9 包 == 本機 1.14.9 == 官方 1.14.20，`native/snowluma-win32-x64.{dll,node}` 與 `websocket-win32-x64.node` **逐字節相同（發佈包核對）**；`index.mjs` 7,062,899 → 7,476,546 B |
| 配置遷移無損 | 橋接的 `readOneBotTokens()` 在新裝目錄解析出兩個賬號，HTTP/WS token 與舊裝**逐一相同** |
| 心跳主信號仍成立 | `status = {"online":true,"good":true}`、`interval = 30000` |
| `bot_status` 真的出現了 | 1.14.9：**0** 次；1.14.20：**3** 次（帶 `sub_type`/`user_id`） |
| 橋接連通 | 走完「首次 1006 → 自愈 WS token → 已連接」；`/api/status.snowluma` 給出 `good:true`、**`goodSource:"heartbeat"`** |
| 收到 QQ 消息 | `lastPacketKind: message/group`；靜默態下正確「僅入庫不喚醒」 |
| **完整往返** | 喚醒 → DSH 建會話並掛 `qq-chat-v2` → 工具發送 `成功 1/1 條` → 群裡實際出現兩條回覆 |

> ⚠️ **更正**：本附錄 A 一度暗示「升級 SnowLuma 可能修注入（1.14.17 刷新過原生組件）」。
> SnowLuma 發佈包字節級證據表明**原生組件根本沒有變**，那條推斷是錯的。升級只換 JS 層
> （事件流水線訂閱更全、`bot_status`、markdown 帶 text、收發修復），
> **不會修「原生 hook 掛不上 QQ」**——那類問題要走 SnowLuma 自己的排查（QQ 版本、殺軟攔注入、權限）。

### H. 版本號方案（歷史 rN 與當前候選發佈）

歷史發佈的主版本號與 DSH 同步，後綴 `rN` 表示「同一 DSH 版本下橋接的第 N 次發佈」。
0.2.2 線改用 `rcN` 表示橋接的候選發佈，並在 GitHub 標記為 prerelease；
已經發布的歷史標籤保持原名：

| 標籤 | 說明 |
| --- | --- |
| `v0.2.0` | r1 —— DSH 0.2.0-rc.2 適配 |
| ~~`v0.2.1`~~ | r2 —— 採用本方案**之前**的一次性發布：標籤與 Release **已撤回**（提交 `9bb7b98` 仍在歷史裡）。本節全部內容都包含在 r3 中，撤回無功能影響。撤回理由：它不符合「主版本與 DSH 同步」的方案，且發佈僅約 26 分鐘、無二進制資產、無下游依賴，改寫代價為零；留著則每次看標籤列表都要額外解釋一次 |
| `v0.2.0-r3` | r3 —— 上游健康 + 客戶端庫升級 + clone 可移植性 + 1.14.20 實測 |
| `v0.2.0-r4` | r4 —— 表情包/動圖鏈路、DSH 同源聯網搜索、issue 修復、整體體檢（見附錄 J） |
| `v0.2.1-r1` | r1（0.2.1 線）—— DSH 0.2.1-rc.2 適配，P0 `{{cwd}}` 提示詞變量修復 + 工具面守衛補齊（見 [DSH_021_ADAPTATION.md](DSH_021_ADAPTATION.md)）。用 `-r1` 而不是裸 `v0.2.1`：那個標籤已被上表撤回的 r2 佔用過 |
| `v0.2.1-r2` | r2（0.2.1 線）—— 會話隔離、安全加固、斷線投遞與實例歸屬修復；繼續沿用 `rN` 方案 |
| `v0.2.2-rc1` | 0.2.2 線第 1 個候選發佈 —— DSH 0.2.2-rc.1 適配：自定義思考強度、冷會話恢復與權限先驗、工具面迴歸網、Node 24 基線（見 [DSH_022_ADAPTATION.md](DSH_022_ADAPTATION.md)） |

`package.json` 是 `"private": true`（不發佈到 npm）；包版本與標籤保持一致，便於
`verify:adaptation` 對賬。橋接 `0.2.2-rc1` 與上游 DSH `0.2.2-rc.1` 分別計數，
不應互相替換。

### I. r3 時**未**修、r4 已修的問題

工具流水裡 `mcp__snowluma__qq_wait_for_messages` 出現過 `ok:false` 且
`error: "\"Error: [object Object]\""`（2026-09-28、2026-10-03 各一次）。錯誤對象被 `String()` 成了
`[object Object]`，**運維與智能體都看不到任何信息**。

r4 已修：MCP 側統一走 `errorText()`（對象 → `JSON.stringify` 或取 `message`，限長 500），
兩條傳輸通道（普通 fetch 與長輪詢）與兩個圖片工具都用它；並補了「對象形態的 error 必須可讀」的迴歸。
同輪還把 `qq_wait_for_messages` 整體改走 `node:http` 長輪詢，繞開 undici 的 300 秒 `headersTimeout`
（見附錄 J）。

---

## 附：本文沒有覆蓋的

- **不是適配範圍**：依賴告警、沙箱 ACL（見 §7）。
- **無法驗證的**：DSH 0.1.7 的 baseline 真實形狀（本機已無 0.1.7 安裝，只有報錯日誌）；
  本文 §2.1 只斷言"`queues` 不是它"，沒有替 0.1.7 編一個形狀。
- **已知的上游缺口**（值得反饋給 DSH）：被切斷 DACL 繼承的路徑對沙箱**永久不可寫且無任何提示**，
  而 DSH 自帶的 ACL 診斷技能修的是另外兩類（缺 `WRITE_DAC` 的目錄鏈、AppContainer 包 ACE），
  對這種形狀會報 `NOT_THIS_CLASS`。這條在任何"自己管 ACL"的項目裡都會踩到。

---

## 附：v0.2.0-r4 主要改動

> 完整版見 [Release v0.2.0-r4](https://github.com/Derpyu520/qq-bridge/releases/tag/v0.2.0-r4)。
> 本附錄只記錄「改了什麼 / 為什麼」的要點，便於在倉庫內追溯。

### J.1 圖片/表情（含動圖）鏈路

**根因**：QQ 表情 CDN（`gxh.vip.qq.com` / `p.qpic.cn` / `multimedia.nt.qq.com.cn`）的 DNS 應答裡
AAAA 排在 A 前面，而本機沒有 IPv6 出口；舊 `safe-fetch` 只取 `addresses[0]` 並釘死連接 ——
搶到 AAAA 的那次請求白等 20 秒超時，DNS 順序又是輪轉的，於是表現為「**部分**表情/圖片時好時壞」。

- `safe-fetch`：全部解析結果校驗後按 **IPv4 優先、兩族交替**排序；多地址時逐地址嘗試
  （單次 8s、最多 4 個、總預算 20s），僅網絡層失敗才換地址。
- 表情包：解析保留 `emoji_id`/`summary`/`sub_type`（含 `mface` 段）；**表情優先走 CDN**
  （市場表情不在網關緩存，`get_image` 必失敗），無 URL 時用 `emoji_id`（或文件名裡的 32 位 hex）
  推出 `gxh.vip.qq.com/.../raw300.gif` 兜底。
- 落庫（`appendSocialV2Message`）不再丟 `kind`/`emojiId`/`summary`/`subType`；`summary` 單行化並限長 60。
- 單條媒體上限：8MB / 64MP / 5 張（`socialV2.media` 可調）。

實測：29 個收藏表情 29/29 抓取成功（修復前抽樣 5/6，失敗那次 20003ms）；會話裡的 GIF 表情
`20s 超時 → 421ms`。

### J.2 聯網搜索

`src/web-search.js`（新）：與 `@deepseek-ai/dsh-web-search-deepseek` 相同的
`POST https://api.deepseek.com/anthropic/v1/messages` + `web_search_20250305` 服務端工具，
憑據順序 `webSearch.apiKey` → 環境變量（默認 `DEEPSEEK_API_KEY`）→ `$DSH_HOME/.credentials.yaml`；
Bing **RSS** 僅作兜底；5 分鐘查詢緩存；空結果顯式 `note`。安全：key 只發往校驗過的
**https + 公網**端點、禁止跟隨重定向、響應體 2MB、總超時 35s、key 不落日誌；
`web_fetch` 仍走 SSRF 防護傳輸。

### J.3 reserved2 狀態機與長輪詢

- `refreshMode` 讀 DSH settings 時 **user 層優先**（0.2.0-rc.2 寫完 `value` 不熱更新，
  否則控制臺切的模式會被 5 秒輪詢改回去）。
- 回合判忙改為「起始時間 + 15 分鐘租約」：無起始時間的殘留 collector 不再永久 busy；
  `rebuildInFlightCollector` 補起始時間；learner collector 同型修復；busy 日誌帶原因。
- `qq_wait_for_messages` 改走 `node:http` 長輪詢（undici 默認 300s headersTimeout 會讓
  5 分鐘沉睡前觀察必然失敗）；錯誤對象統一 `errorText()` 可讀。
- DSH 控制調用（停任務/歸檔/列會話）全部 15s 超時；事件流重連指數退避 + 「已結束」日誌；
  SnowLuma `error` 事件也觸發 token 自愈。
- 機器人身份（暱稱 + QQ 號）注入喚醒 prompt、收尾提醒與 `qq_get_prompt`。

### J.4 體檢修復

`/api/send/*` 失敗路徑的 `catch` 引用了 `try` 內塊級變量（發送失敗拋 ReferenceError、額度不回滾）；
媒體落庫丟表情字段；搜索空結果 note 寫在緩存之後；對象形態的 error 被 String 成 `[object Object]`。

### J.5 驗證

`npm run test:audit` **33/35**（僅 `test-audit-setup` / `test-qq-model-view` 的沙箱 `spawn EPERM`）；
新增/更新離線迴歸：`test-media-search`、`test-issue-regressions`、`test-audit-regressions`（R15/R16）、
`test-audit-security-mcp`（長輪詢 + 對象 error）；`privacy-scan` 未發現敏感信息。

### J.6 仍已知未修

- `saveSocialV2State()` 寫盤失敗只記日誌、接口仍回 `ok:true`（需寫盤隊列，改動面大）；
- `auditAndSend` 的返回值不反映真實發送結果（主回覆路徑已由 `lastSendSucceeded()` 兜住）；
- `toolCallNames` 在 `turn/end` 丟失時不回收（有 15 分鐘租約兜底，增長極慢）。
