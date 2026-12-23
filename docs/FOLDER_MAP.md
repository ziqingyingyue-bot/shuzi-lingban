# 倉庫目錄地圖（FOLDER_MAP）

> 說明頂層目錄、主要腳本和公開 / 本地文檔邊界。本文描述當前結構，不作為刪除文件的指令。
> 文檔索引見 [README.md](README.md)。最後核對：2026-11-01。

## 一、工作區與倉庫佈局

典型本地工作區如下；倉庫外目錄不是 qq-bridge 的組成部分：

```text
DSH/                         ← 工作區根（不是倉庫根）
├── qq-bridge/               ← 本倉庫
├── voice-tool/              ← 可選的獨立語音工具
├── 發語音-圖形界面.cmd      ← 工作區啟動器
└── 重啟DSH-加載語音工具.cmd  ← 工作區運維啟動器
```

`qq-bridge/` 內部的主要路徑：

| 路徑 | 作用 | 修改注意事項 |
| --- | --- | --- |
| `src/` | 橋接主程序、DSH 客戶端、MCP server、共享庫和核心模塊 | 包含 `.js` 與 `.mjs`。`bridge.js` 約 1.3 萬行；`state-acl.mjs`、`core/*.mjs` 同樣屬於源碼 |
| `scripts/` | 離線迴歸、安裝、診斷、探針和運維腳本 | 文件以 Git 跟蹤清單為準；新增迴歸腳本應加入 `scripts/test-audit.mjs` |
| `dsh/agent-presets/` | `qq-chat` / `qq-chat-v2` 的權威 preset 源 | 修改後運行 `node scripts/build-agent-preset-patches.mjs` 重新生成 bundle patch |
| `plugins/` | DSH bundle：`qq-agent-presets` 與 `qq-mode-console` | 修改後需重新同步安裝並重啟 DSH；`qq-mode-console` 目前只有 host 半 |
| `public/console.html` | 橋接自帶本地控制臺 | 修改前端契約時同步 fixture、基線和離線迴歸 |
| `roles/` | 人格卡與人格寫作說明 | 屬於用戶可編輯內容；權限和注入規則見 `RULES.md`、`roles/README.md` |
| `assets/` | 倉庫用圖片等資源 | 當前僅跟蹤 `deepseek娘.png`；演示視頻作為 Release 附件管理，不入庫 |
| `audio/` | 本地語音庫，默認被 `.gitignore` 排除 | 用戶音頻不應提交或隨意刪除 |
| `state/` | 會話、模式、日誌、鎖、令牌等運行時數據 | 被 `.gitignore` 排除；不要提交，也不要在測試中使用生產副本 |
| `docs/` | 公開指南、歷史記錄和本地文檔目錄約定 | 公開 / 本地邊界見第三節 |
| `node_modules/`、`.npm-cache/` | 依賴與緩存 | 不入庫 |
| `config.example.json` | 配置模板 | 修改配置結構時同步代碼、文檔和相關測試 |
| `config.json` | 用戶真實配置 | 不入庫，測試不得依賴它 |

## 二、`scripts/` 命名與用途

以下是主要約定，不是允許隨意刪除的清單。是否仍被使用應結合 `package.json`、
`scripts/test-audit.mjs` 和實際引用判斷。

| 前綴 / 文件 | 用途與注意事項 |
| --- | --- |
| `test-*.mjs` | 自動化測試。只有加入 `scripts/test-audit.mjs` 的測試才會隨 `npm run test:audit` 執行 |
| `test-audit-*.mjs` | 離線審計子模塊，覆蓋橋接、協議、網絡、運行時、權限和安裝邊界 |
| `test-dsh-*.mjs` | DSH 契約測試；有些使用離線夾具，有些需要活的 DSH，環境要求以各文件和 `package.json` 為準 |
| `console-ui-*` | 控制臺離線預覽、fixture 和 API 基線；說明見 [CONSOLE-UI-TESTING](guides/CONSOLE-UI-TESTING.md) |
| `setup-*.mjs` | DSH 插件、preset 與 MCP 的冪等安裝 |
| `verify-*.mjs` | DSH 適配和 persona 一致性檢查 |
| `probe-*.mjs` | 本機兼容性檢查，鑑權路徑以各腳本為準（部分使用 `probe-auth.mjs`）。`probe-snowluma-heartbeat` 只讀；`probe-020-settings` 將讀取的 mode 原值寫回以驗證寫入路徑；`probe-020-protocol` 會創建測試會話 / 工作區，結束後歸檔會話、刪除工作區並清理臨時目錄。可能連接真實本機服務，不屬於純離線套件 |
| `scan-*.mjs` | 工具名、依賴或其他靜態對賬 |
| `privacy-scan.mjs` | 工作樹與歷史隱私掃描；本地規則模板為 `privacy-rules.example.json` |
| `patch-*.mjs` | 兼容性修補。`patch-snowluma-sdk.mjs` 是 `postinstall` 依賴，不能當作一次性腳本刪除 |
| `stop-bridge-instance.mjs` | 供 `restart.bat` 使用；結合鎖 PID、控制臺端口和當前倉庫絕對腳本路徑驗證實例，無法證明歸屬時拒絕停止 |
| `harden-state-acl.mjs`、`diagnose-acl.mjs` | Windows ACL 收緊與只讀診斷 |
| `send-*.mjs` | 可能向真實 QQ 發送內容的小工具，運行前必須核對目標和環境 |
| `cleanup-*`、`fix-*`、`diag-*`、`debug-*` | 清理、一次性修復或調試腳本；刪除前仍需檢查引用，不能僅憑前綴認定無用 |

### 不應誤刪的基礎文件

- `scripts/test-audit.mjs` 清單中的迴歸腳本；
- `scripts/audit-bridge-harness.mjs`、`scripts/dsh-modules.mjs` 等共享實現；
- `scripts/console-ui-*` 的 fixture 與基線；
- `scripts/patch-snowluma-sdk.mjs`；
- `scripts/privacy-rules.example.json`。

## 三、公開與本地文檔邊界

入庫文檔主要是：

```text
docs/
├── README.md     # 公開文檔索引
├── FOLDER_MAP.md # 本文件
└── guides/       # 安裝、運維、安全、隱私、控制臺、適配與帶日期的工程記錄
```

以下目錄或文件可能存在於本地工作副本，但被 `.gitignore` 排除，不屬於公開倉庫：

- `docs/audits/`、`docs/design/`、`docs/legacy/`、`docs/research/`；
- `docs/guides/PROJECT_GUIDE.md`、`docs/guides/VOICE.md`。

公開文檔不要給這些本地資料提供鏈接。`PROJECT_GUIDE.md` 是歷史說明書，不是當前實現的唯一權威來源；
當前行為以代碼、入庫指南和帶日期的驗證記錄為準。

根目錄主要保留 `README.md`、`README.en.md`、`RULES.md`。`LICENSE`、`NOTICE.md`、`SECURITY.md`、
`CONTRIBUTING.md` 及 `.github/` 社區健康文件是約定例外，不適用於“其他文檔一律進 `docs/`”的規則。

## 四、倉庫外獨立語音工具

`voice-tool/` 位於工作區而非本倉庫。它可以複用本倉庫的 `src/voice-core.js` 與
`src/snowluma-conn.js`，但獨立部署和運行。相關測試通過 `scripts/voice-tool-locator.mjs` 查找它；
目錄不存在時應明確跳過對應檢查，而不是把“缺少可選工具”誤判為通過或失敗。

本地語音庫、工具配置和運行狀態仍按各自 `.gitignore` 規則處理，不應因文檔整理而移動或刪除。
