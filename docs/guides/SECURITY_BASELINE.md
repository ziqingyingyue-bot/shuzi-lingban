# 安全基線與威脅模型（qq-bridge）

> 本文把項目裡**已經實現的**安全邊界、**已知的**殘餘風險、以及**每次發佈必須迴歸**的
> 檢查項集中到一處。與之配套的承諾性文檔是 [../../RULES.md](../../RULES.md)（面向使用者的
> 權限說明）；本文偏工程實現，供改動代碼前後對照。
>
> 維護規則：任何改動如果改變了下面任一條目，**必須在同一個 PR 裡更新本文**。

---

## 一、威脅模型（我們要防誰、防什麼）

| 威脅主體 | 能力假設 | 我們不防的 |
| --- | --- | --- |
| **QQ 群友 / 陌生人** | 能給機器人發任意文本、圖片、表情、拍一拍；能嘗試提示注入 | 他們能看到的公開信息 |
| **被注入的模型** | 會嘗試調用任意工具名、傳任意參數、嘗試外發本機內容 | —— |
| **本機其他用戶** | 能登錄同一臺機器，能讀文件系統 | 已取得管理員/root 的主體 |
| **本機其他進程 / 瀏覽器頁面** | 能訪問 `127.0.0.1`，能構造任意 HTTP 請求 | 已能讀寫本項目 `state/` 的主體 |
| **DSH 側 agent（QQ 會話）** | 擁有 MCP 工具面，但**沒有**本地工具 | —— |

**不在此模型的範圍內**：QQ 賬號本身被盜、SnowLuma 網關被攻陷、DSH 本體漏洞、
操作系統級攻擊者。這些情況下本項目無法提供額外保護，README 中已聲明。

---

## 二、已實現的邊界（按攻擊面）

### 1. 准入（誰能觸發 agent）

| 機制 | 位置 | 行為 |
| --- | --- | --- |
| 白名單 | `src/bridge.js` `allowed()` | `deny` 優先於 `allow`；兩側統一 `String()` 比較（兼容 OneBot int64 的數字/字符串差異）；allow 為空時返回 `allowAllWhenEmpty`（**默認 false**） |
| 模式門 | `modeAllowed()` / `isSessionAllowedInCurrentMode()` | 會話 key 必須嚴格匹配 `^(group\|private):\d+$`；`closed-agent` 只放行 `private:<ownerQQ>` |
| 冷會話恢復 | `sessionEvents()` + `reconcileSessionPolicies()` | 啟動和每次事件流重連前，必須在線讀取當前模式及 preset 清單，退役權限已失效的映射後才發送激活型 follow；查詢失敗或清單為空時保持冷會話未激活 |
| 配置失敗 | `loadConfig()` | `config.json` 缺失/解析失敗 → **fail-fast 退出**（不是"用默認值繼續跑"） |
| 管理員識別 | `handleIncoming()` | `String(event.user_id) === String(cfg.ownerQQ ?? '')`；未配置 `ownerQQ` 時啟動日誌明確告警（審批/管理命令/封閉 agent 全部不可用） |

### 2. 工具面（agent 能做什麼）

| 機制 | 位置 | 行為 |
| --- | --- | --- |
| 預設工具守衛 | `plugins/qq-agent-presets/qq-tool-restrict.mjs`（唯一權威實現，`dsh/agent-presets/*/qq-tool-restrict.mjs` 只是 re-export 殼） | 兩道閘門：① 註冊期 `tools.restrict({deny})` 把本地執行/宿主運行期工具**從模型 schema 裡隱藏**（具體名單以當前守衛實現和 `npm run scan:tool-names` 對賬為準）；② 執行期 `tools.guard` 精確白名單：僅 `mcp__snowluma__*` / `mcp__snowluma-host__*` / `mcp__web-search-safe__*` + `ask_user_question` / `todo_write`；空/未知名字一律拒絕；內置 `tool-web` 的 search/fetch 關閉。**每次升級 DSH 後應重新對賬**：不存在的名字可能被靜默跳過，新能力若未補進名單則可能漏隱藏 |
| 預設 fail-closed | `resolvePresetName()` + `ensureSession()` | 群聊/仿真會話拿不到受限預設時**拒絕建會話**，絕不回退到含本地工具的 DSH 默認預設；只有 `closed-agent`（管理員私聊）允許回退 |
| 發送強制白名單 | 所有 `/api/send/*`、`/api/socialV2/send-*` | 目標必須命中 `allow.groups` / `allow.private`（每次都重新校驗，不做緩存） |
| 動態 ACL | `resolveVoicePathForV2()` / `voicePathInsideLibrary()` | 語音只能取語音庫目錄內的文件；貼紙只能發收藏庫內的表情；圖片只能讀 SnowLuma home 內的本地文件（realpath 複核防符號鏈接逃逸） |
| 工具參數 | MCP 註冊與執行期會話守衛 | 未知鍵嚴格拒絕；支持的別名須顯式聲明、無衝突並歸一化，目標別名同樣接受可信會話綁定檢查 |
| **只探測、不部署**（L6 設計不變量） | `mcp-host-server.js` | 該 MCP server **只提供 `snowluma_status`（只讀探活 `get_login_info`）**。⚠️ **v0.1.5 起刪除了 `start_snowluma` / `stop_snowluma` 與 `snowluma.allowProcessControl`**：SnowLuma EULA §5.4 規定「將其併入第三方安裝包或 Docker 鏡像、**通過自動化腳本部署**」須事先書面授權，原生組件屬**專有組件**。⇒ 本程序不安裝、不復制、不打包、不程序化啟停 SnowLuma；用戶自行安裝與啟動。詳見 [NOTICE](../../NOTICE.md) |

### 3. 出站內容（模型能說什麼、能發什麼）

| 機制 | 位置 | 行為 |
| --- | --- | --- |
| 敏感信息攔截 | `auditAndSend()` / `SENSITIVE_RE` / `assertOutboundAuditOk()` | 回覆含本機路徑、UNC、憑據賦值形態 → **整條攔截不發**；語音按文件名審計；錯誤文本、審批理由、工具名同樣過審 |
| 會話令牌防外發 | `redactKnownTokensOnly()` + `sendMessagesV2()` + `onebotSend()` | 已知 agent token 在發送前脫敏；分條批次先拼接預檢，命中則整批不發，防止短片段逐條通過；實際發送前仍逐條複核 |
| CQ 注入 | `onebotSend()` | 出站文本一律包成 `{type:'text'}` 段並做 `[CQ:` → `[CQ：` 轉義，杜絕 CQ 碼注入 |
| @ 限制 | `onebotSend()` | `atUserId` 只接受正整數，禁止 `@all` |
| 發送限流 | `socialV2.send.*` / `voice.*` / `sticker.collect.*` | 每分鐘/每小時硬上限，超限拒絕並退避 |
| 回合錯誤通知 | `reportTurnFailure()` | 二代錯誤只保留本地診斷；其他模式只發通用提示並節流，不把上游異常正文直接送到 QQ |
| 排隊期間撤權 | `captureSendGuard()` | AI 文本、語音、表情和拍一拍在異步準備前捕獲權限，並在實際發送前重查會話、模式、白名單、暫停與靜默狀態 |

黑話按「內容 + 會話 scope」分別保存；查詢、提示詞、提交和研究回寫都按歸屬過濾。
無法識別/寫錯的歸屬一律隔離（`invalid:` 前綴，任何會話都不可見），不退回 `global`；只有缺失歸屬的舊條目按 `global` 兼容。
研究按 scope 分批，切換 scope 時退役舊學習會話，避免模型上下文混入其他群的資料。
貼紙本身和 QQ 收藏描述仍屬於賬號共享資料；AI 備註、標籤、用途在返回 API 結果和搜索前按 scope 淨化，
切換備註歸屬時清空未被本次覆蓋的舊私有字段。舊版本已經丟失歸屬的數據見下表 R12。

`socialV2.privacy.exposeUserId` 是**局部開關**，不是全局脫敏：設為 `false` 時只隱藏
`/api/socialV2/active-members` 返回給 agent 的 `userId` / `isOwner`；`group-members`
（按設計需要 `userId` 才能用 `atUserId` 點名）、`message-detail` 以及普通消息/工具返回
仍會帶 `userId`。如果目標是「模型完全看不到 QQ 號」，需要另行改造這些出口，不能只依賴該開關。

### 4. 控制臺（本機最高權限入口）

| 機制 | 位置 | 行為 |
| --- | --- | --- |
| 只監聽迴環 | `server.listen(port, '127.0.0.1')` | 永不綁 `0.0.0.0` |
| 令牌門 | 請求最前面 | **所有**路由（讀+寫）都要 `x-console-token` 或 `?token=`；未配置時啟動自動生成 192 bit 隨機值 |
| 定長比較 | `crypto.timingSafeEqual` | 比較前先比長度，避免 `!==` 短路帶來的時延側信道 |
| Host 校驗 | 請求最前面 | Host 必須是 `127.0.0.1:<port>` / `localhost:<port>` / `[::1]:<port>`，否則 403（DNS rebinding 硬化） |
| CSRF | 非 GET 請求 | 必須 `content-type: application/json`；若帶 `Origin`，其 host 必須等於本機 |
| agent 令牌隔離 | 請求前綴白名單 | 帶 `x-agent-token` 的請求默認拒絕，僅放行 `/api/status`、`/api/socialV2/*`、`/api/send/*`、`/api/images/*`、`/api/authorize/read`；管理端點（人格/提示詞/思考強度/白名單/重啟/令牌）一律 403 |
| 空令牌拒絕 | `x-agent-token === ''` | 一律 403，避免"空 = 管理端"的繞過 |
| 寫操作不掛 GET | 全路由審查 | 會觸發副作用的接口（表情強制同步、語音同步）一律 POST；GET 只讀 |
| 請求體限制 | `readBody()` | 聲明長度或實際累計超過 1 MB → 413；30 秒讀取超時 |
| 安全響應頭 | 全部響應 | `X-Frame-Options: DENY`、CSP、`nosniff`、`Referrer-Policy: no-referrer`、`Cache-Control: no-store` |

### 5. 秘密與落盤

| 機制 | 位置 | 行為 |
| --- | --- | --- |
| 原子寫 | `atomicWriteJson/Text()` | 唯一隨機臨時名 + rename（Windows EPERM 退避重試），不會寫壞配置 |
| Windows ACL 收緊 | `hardenStateDirAcl()` + `scripts/harden-state-acl.mjs` | Windows 上 `mode: 0o600` 是**空操作**，因此啟動時切斷 `state/` 的繼承鏈，只保留當前用戶/SYSTEM/Administrators。改 ACL 需要 WRITE_DAC —— **目錄屬主通常本來就有，所以一般不彈 UAC**；失敗時用 `Start-Process -Verb RunAs` 提權重試一次（`--elevated` 短路自身，杜絕遞歸），再失敗就打印可複製命令並**以 0 退出、絕不阻斷啟動**。控制臺「訪問與安全」頁顯示告警條與「重新檢測」按鈕 |
| ACL 防自鎖 | `src/state-acl.mjs` | 先為現有條目顯式授權，再斷繼承，最後移除寬鬆主體；命令失敗即停止，每步回讀驗證，空 DACL 不作為成功 |
| 令牌不回顯 | 日誌/活動/工具日誌 | 控制臺及連接自愈日誌只記已配置/已生成，不打印令牌前後綴；活動日誌與工具調用參數過 `redactSensitiveText` / `redactSensitive`（遞歸處理 JSON 字符串葉子） |
| 令牌只發迴環 | `dsh-client.ensureAuth()` | DSH launch token 換 Cookie 時必須放進 URL，因此**默認拒絕非迴環 baseUrl**；遠程部署需顯式 `dsh.allowRemote: true` |
| 自動探測與重定向 | `dsh-endpoint.js` / `dsh-client.js` | 自動發現只為迴環地址鑄造本機 Cookie；拒絕 URL 內嵌憑據；探測不跟隨重定向並關閉響應體，RPC 拒絕重定向，避免轉交聊天主體 |
| 路徑校驗（讀點） | `roleRawContent()` 等 | 人格名在**讀取點**也做 `sanitizeRoleName` + `path.resolve` 包含性校驗（`state/current-role.json` 是用戶可直接編輯的文件） |
| 原型汙染 | 記憶寫入/加載 | `__proto__` / `constructor` / `prototype` 鍵在寫入與加載兩側都被拒絕；配置合併用對象展開（不觸發 setter） |

### 6. 與 DSH 沙箱的 ACL 交互（DSH 0.2.0 起；**這是有意的取捨，不是缺陷**）

DSH 的 Windows 文件沙箱按**能力 SID** 授權：SID 由 `sha256(規範化工作區路徑)` 派生
（形如 `S-1-4-<a>-<b>`；同一個工作區路徑每次會話派生出同一個 SID，**重命名工作區會換一個**），
沙箱進程跑在 `WRITE_RESTRICTED` + Low 完整性的令牌裡，**寫權限要靠工作區根上那條
可繼承 ACE 沿繼承鏈傳下來**。DSH 只在首次進入工作區時下發一次
（之後有 exact-ACE 跳過，不會重新下發），也從不修改任何對象的保護標誌。

由此產生一條必須知道的交互：

| 事實 | 後果 |
| --- | --- |
| `harden-state-acl.mjs` 用 `/inheritance:r` 切斷 `state/` 與 `config.json` 的繼承鏈 | 這兩處的 DACL 裡**沒有**能力 SID ⇒ **DSH 沙箱會話寫不進去**（EPERM / Access denied），而無沙箱終端完全正常 |
| 這是收緊憑據的**唯一手段**（Windows 上 `mode 0o600` 是空操作） | 取捨明確：**保住憑據不外洩** > 沙箱內可寫 |

因此本項目的規矩是：**任何從沙箱裡跑的東西都不得寫 `state/`**。
測試夾具、探針、self-test 的臨時產物一律落在系統臨時目錄
（見 `scripts/probe-auth.mjs` 的 `probeWorkspaceDir`）。

診斷：`npm run diagnose:acl` —— 只讀掃描，列出全部被切斷繼承的路徑並分成
「有意收緊（`state/`、`config.json`）」與「非預期收緊」兩類。

> ⛔ **絕不要用 `/inheritance:e` 去"修好" `state/` 的沙箱寫入**：恢復繼承會把父目錄的
> 可繼承 ACE 一起帶回來，其中包含 `NT AUTHORITY\Authenticated Users: Modify` 與
> `BUILTIN\Users: ReadAndExecute` —— 那正是收緊時要摘掉的兩條，等於把控制臺令牌、
> SnowLuma OneBot 令牌與全部 QQ 聊天記錄重新開放給本機任何已登錄用戶。

> ⚠️ 已知的**非預期**收緊（2026-09-29 實測）：`plugins/qq-agent-presets/**` 與
> `plugins/qq-mode-console/**` 的內容也被切斷了繼承（`plugins/` 自身沒有）。
> **本倉庫沒有任何腳本這麼做**，來源不明（手工 icacls 或倉庫外工具）。
> 它的副作用是沙箱會話裡改不動 L7 守衛（`qq-tool-restrict.mjs`）。
> 這兩處不含憑據，恢復繼承不涉及洩密風險 —— 是否恢復由使用者決定（`npm run diagnose:acl`
> 會打印命令）。`state/` 不在此列。

### 7. 網絡

`src/safe-fetch.js`（僅暴露給 agent 的只讀聯網）：

- 只允許 `http` / `https`；拒絕 URL 內嵌憑據；拒絕 `file:` / `gopher:` 等 scheme
- 解析出的**每一個** DNS 結果都要過私有地址判定（含 IPv4-mapped IPv6、NAT64、6to4、ULA、link-local、zone-id、十進制/八進制/十六進制 IPv4）
- **連接到已校驗的 IP**，同時保留原 `Host` 與 TLS SNI ⇒ 關閉 DNS rebinding 的檢查-連接間隙
- 每一跳重定向都重新校驗，最多 5 跳，重定向響應體立即銷燬
- 響應體大小與圖片像素上限；圖片按 magic number 校驗
- 不讀取任何代理環境變量（不存在 `HTTP_PROXY` 繞過）
- 拒絕 Azure WireServer 等特殊雲平臺地址；`web_fetch` 與媒體抓取統一只允許 80/443/8080/8443 端口

聯網搜索不把上游 HTTP 錯誤主體傳給模型；成功結果中的已知 API key 在字段截斷前精確脫敏，
避免兼容端點回顯憑據。此措施不改變響應協議字段，也不取代憑據和目標地址校驗。

---

## 三、已知殘餘風險（明確不修 / 修不了，必須讓用戶知道）

| # | 風險 | 現狀與緩解 | 為什麼不修 |
| --- | --- | --- | --- |
| R1 | **敏感信息審計是啟發式的** | 能抓"帶賦值關係的憑據"和本機路徑；抓不到任意形態的秘密 | 通用秘密檢測無法在沒有密鑰的情況下做對；硬邊界在白名單與工具面，審計是兜底 |
| R2 | **`state/` 裡的令牌是明文** | 當前支持的 Windows 部署通過 ACL 收緊訪問權限 | 引入憑據庫或 DPAPI 會增加部署與遷移複雜度；是否採用需結合本項目後續憑據保護設計評估 |
| R3 | **貼紙賬號庫仍共享，AI 備註僅保留一個歸屬版本** | 私有認知已在 API、搜索和注入路徑按 scope 隔離；其他會話更新認知會替換舊歸屬並清空舊私有字段 | QQ 收藏本來是全局資源；每會話多版本備註屬於後續存儲設計 |
| R4 | **遠程停止不是原子的** | `session/control` + `updateQueue` + `cancel` 是盡力而為，已執行的工具副作用無法回滾 | DSH 協議沒有事務語義 |
| R5 | **離線隊列不保證送達** | 每會話最多 50 條，進程退出即丟 | 一致性代價過高；README 已寫明 |
| R6 | **預設不變量檢查是子串存在性** | 防誤刪，不防惡意 | 能改這個文件的人本來就是管理員，真正的硬邊界在工具守衛與白名單 |
| R7 | **`self-test.js` 只證明鏈路通** | 不做斷言 | 它是連通性探針，不是迴歸套件（迴歸在 `npm run test:audit`） |
| R8 | **單人維護、無外部安全審計** | 有離線迴歸 + 本文檔 | 內部審查不能替代獨立的外部或對抗式安全評估 |
| R9 | **`state/` 的 ACL 收緊可能失敗**（未提權且目錄屬主權限被策略收走時） | `scripts/harden-state-acl.mjs` 會自動提權重試一次；仍失敗則明確告警 + 給出可複製命令 + 控制臺告警條 | 改 ACL 屬於需要特權的操作；**降級為"明確告警"而不是"阻斷啟動"**是刻意的取捨（否則用戶會為了能啟動而關掉整條安全鏈路）。其他憑據保護方案需在後續設計中單獨評估，不能視為已經實現 |
| R10 | **收緊 `state/` 後，DSH 沙箱會話寫不進 `state/`**（見 §2.6） | 有意取捨，非缺陷；診斷見 `npm run diagnose:acl` | 在當前 Windows 實現中，能力 SID 依賴繼承下發，而切斷繼承是本項目阻止本機其他用戶讀取令牌的直接手段。**代價已被接受並寫進文檔**，項目自己的測試夾具/探針據此改用系統臨時目錄 |
| R11 | **`plugins/**` 內容被意外切斷繼承，沙箱裡改不動 L7 守衛** | 來源不明（本倉庫無此腳本）；`npm run diagnose:acl` 會列出並打印恢復命令 | 該處不含憑據，恢復繼承無洩密風險；但若不恢復，被沙箱約束的 DSH agent 就無法維護工具守衛 —— 需要人工在無沙箱終端改 |
| R12 | **舊版本 AI 黑話可能已錯誤標成 `global`，或混入多群證據** | 新寫入與所有讀取路徑已按 scope 隔離，但現有 `global` 條目繼續按全局語義可見；升級後需管理員複核、刪除或重新指定歸屬 | 錯誤保存時已丟失可靠歸屬，無法自動區分有意共享與歷史汙染，也不能可靠拆分混合解釋 |

---

## 四、發佈前必須跑的檢查（迴歸清單）

```bash
npm run test:audit          # 離線迴歸腳本（含安全專項），必須全綠
npm audit --omit=dev --audit-level=high # CI 阻止已知高危和嚴重依賴漏洞
npm run verify:adaptation   # DSH 適配一致性（preset/工具守衛/MCP 掛載/活 DSH 實測）
npm run verify:persona      # 人格配置一致性
npm run diagnose:acl        # ACL 收緊路徑盤點（只讀；需在**無沙箱**終端跑，見 §2.6）
npm run scan:tool-names     # 守衛名單 vs 已安裝 DSH 的真實工具名（每次升級 DSH 後跑）
node --check src/bridge.js  # 語法門禁（大文件改動後必跑）
```

安全專項必須覆蓋（缺一不可）：

- [x] 白名單/黑名單/空白名單 fail-closed（含單複數與字符串/數字兩種寫法）
- [x] `closed-agent` 只對 `private:<ownerQQ>` 放行；模式切換會退役舊會話
- [x] 預設清單不可用時**拒絕**建群聊會話（不回退到默認預設）
- [x] agent token 無法訪問任何管理端點；空 agent token 被拒
- [x] 控制臺偽造 `Host` 被拒；錯令牌（含錯長度、大小寫、尾空格）被拒
- [x] `/api/authorize/read` 空令牌被拒
- [x] agent 令牌只能讀自己會話；跨會話讀返回 403
- [x] 語音只能取語音庫內的文件（含 `allowAbsolutePath=true` 與相對穿越兩種情形）
- [x] 出站文本命中敏感信息時整條攔截；含已知會話令牌時直接拋錯
- [x] SSRF：scheme、URL 憑據、私有 IP、重定向、超時、大小限制（11 項）
- [x] 橋接 `200 + {ok:false}` 會被 MCP 當作失敗上報（不產生靜默假成功）
- [x] 舊只讀工具在非 `closed-agent` 模式下 fail-closed
- [x] `state/` ACL 助手：非阻斷、防遞歸、`start.bat` 純 ASCII+CRLF 且先於橋接調用（**結構級斷言**）
- [ ] **`state/` ACL 的真實 icacls/UAC 行為**：需在普通終端手動復跑 `node scripts/harden-state-acl.mjs` 確認（沙箱/CI 裡改 ACL 會被拒，無法自動化）

---

## 五、改動檢查單（每個 PR 自問）

1. 這次改動有沒有讓某個"不確定"變成"放行"？（違反 fail-closed 即阻斷）
2. 有沒有新增一個**只有控制臺該用**的端點卻沒進 agent 白名單的默認拒絕？
3. 有沒有新增讀寫文件的路徑參數？它是否做了包含性校驗與 realpath？
4. 有沒有把外部數據（QQ 內容、文件名、配置值）直接插進 HTML / 日誌 / 提示詞？
5. 新增的定時器、Map/Set、監聽器，在會話退役與進程退出路徑上都清理了嗎？
6. 是否更新了對應的測試與本文檔？
