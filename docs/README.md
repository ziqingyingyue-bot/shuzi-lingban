# 文檔索引

> 本索引優先列出**已入庫、可在公開倉庫閱讀**的文檔。根目錄主要保留 `README.md`、`README.en.md`、
> `RULES.md`；GitHub 社區健康文件與許可文件按慣例也放在根目錄或 `.github/`，包括 `LICENSE`、
> `NOTICE.md`、`SECURITY.md` 和 `CONTRIBUTING.md`。
>
> 狀態標記：✅ 當前使用說明 · 🗄️ 帶日期的歷史記錄（用於追溯，不代表當前實現或最新驗證結果）。
> 倉庫目錄結構與 `scripts/` 命名約定見 [FOLDER_MAP.md](FOLDER_MAP.md)。
>
> **術語邊界**：文中出現的 `[Hook]`、原生組件、逐字節比對、運行時源碼等，均指 SnowLuma 行為或其觀測記錄；qq-bridge 不注入、不掛鉤、不修改 SnowLuma 本體。

## 安裝、使用與運維

| 文檔 | 內容 | 狀態 |
| --- | --- | --- |
| [DSH 安裝指南](guides/DSH_SETUP.md) | 兼容範圍、依賴安裝、DSH 插件與 preset、啟動驗證和常見故障排查 | ✅ |
| [權限與安全規則](../RULES.md) | 四種模式、權限分層、人格與仿真提示詞、黑話學習和管理命令 | ✅ |
| [控制臺「令牌與花費」看板](guides/TOKEN_USAGE_CONSOLE.md) | 用量來源、計價口徑、API、配置和存儲 | ✅ |
| [控制臺離線預覽與迴歸](guides/CONSOLE-UI-TESTING.md) | `npm run preview:console`、`npm run test:console-ui` 與基線維護 | ✅ |
| [發佈前隱私檢查](guides/PRIVACY.md) | 工作樹與歷史掃描、命中判讀、CI 用法及歷史掃描存檔 | ✅ |
| [安全基線與威脅模型](guides/SECURITY_BASELINE.md) | 已實現的安全邊界、殘餘風險、發佈檢查和改動檢查單 | ✅ |
| [第三方組件與數據傳輸說明](../NOTICE.md) | 著作權、許可、第三方組件、獨立關係、主要網絡出口和使用風險 | ✅ |
| [安全報告策略](../SECURITY.md) | 私密漏洞報告渠道、支持範圍與部署側要求 | ✅ |
| [參與貢獻](../CONTRIBUTING.md) | 環境、測試、PR 和分支協作方式 | ✅ |

## 當前工程記錄

| 文檔 | 內容 | 狀態 |
| --- | --- | --- |
| [DSH 0.2.2 適配記錄](guides/DSH_022_ADAPTATION.md) | DSH 0.2.2-rc.1 適配證據、思考強度、會話恢復權限與 Node 24 基線 | ✅ 2026-11-05 實測 / 11-06 分支複查，對應 `v0.2.2-rc1` |
| [2026-10-31 倉庫體檢](guides/AUDIT_2026-10-31.md) | 會話資料隔離、發送撤權、網絡與路徑邊界、依賴和歷史隱私掃描 | 🗄️ 2026-10-31 |
| [2026-10-31 issues 核查](guides/ISSUE_STATUS_2026-10-31.md) | 當時未關閉 issues 的逐項結論、驗證範圍與未復現事項 | 🗄️ 2026-10-31 |
| [2026-10-31 Code scanning 核查](guides/CODE_SCANNING_2026-10-31.md) | 當時 14 條告警的風險判斷、修復與復掃邊界 | 🗄️ 2026-10-31 |

## 歷史適配記錄

| 文檔 | 內容 | 狀態 |
| --- | --- | --- |
| [DSH 0.2.1 適配記錄](guides/DSH_021_ADAPTATION.md) | DSH 0.2.1-rc.2 適配證據、失效提示詞變量與工具守衛 | 🗄️ 2026-10-22，對應 `v0.2.1-r1` |
| [DSH 0.2.0 適配記錄](guides/DSH_020_ADAPTATION.md) | DSH 0.2.0-rc.2 適配及後續 `v0.2.0-rN` 發佈記錄 | 🗄️ 歷史資料；當前 DSH 適配說明優先看 0.2.2 記錄 |

## 本地未入庫資料

以下目錄或文件可能存在於維護者的本地工作副本，但被 `.gitignore` 排除，**不屬於公開倉庫文檔**：

- `docs/audits/`、`docs/design/`、`docs/legacy/`、`docs/research/`；
- `docs/guides/PROJECT_GUIDE.md`、`docs/guides/VOICE.md`。

這些資料只用於本地追溯，可能包含舊配置、舊實現或個人信息。`PROJECT_GUIDE.md` 是歷史說明書，
不是當前實現的“唯一權威來源”；當前行為以代碼、上述入庫指南和帶日期的驗證記錄為準。
本地索引如需保留這些條目，應使用純文本說明，不要給公開讀者提供無效鏈接。

## 按需求查找

| 需求 | 入口 |
| --- | --- |
| 安裝、升級或排查連接 | [DSH 安裝指南](guides/DSH_SETUP.md) |
| 瞭解模式、權限與管理命令 | [使用規則](../RULES.md) |
| 修改人格卡 | [人格卡寫作規範](../roles/README.md) |
| 查看用量與費用口徑 | [用量看板](guides/TOKEN_USAGE_CONSOLE.md) |
| 修改控制臺並運行離線迴歸 | [控制臺測試指南](guides/CONSOLE-UI-TESTING.md) |
| 修改安全相關代碼 | [安全基線](guides/SECURITY_BASELINE.md) |
| 核查 DSH 版本適配 | [0.2.2 適配記錄](guides/DSH_022_ADAPTATION.md) |
| 查找目錄或腳本用途 | [FOLDER_MAP](FOLDER_MAP.md) |
| 報告安全問題 | [安全策略](../SECURITY.md) |
