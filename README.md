# 數字靈伴

[English](README.en.md) · [專案介紹](INTRODUCTION.md) · [安裝渠道與步驟](INSTALL.md) · [DSH 指南](docs/guides/DSH_SETUP.md) · [上游問題反饋](https://github.com/Derpyu520/qq-bridge/issues)

> 不只回覆訊息，而是學著在對話裡好好存在。

**數字靈伴（Digital Lingban）** 是一套在本地部署、以**較高擬人度**為目標的 QQ AI 陪伴與群聊互動專案。它經 SnowLuma 提供的 **OneBot v11 接口**連接 QQ，再透過 [DeepSeek Harness（DSH）](https://github.com/deepseek-ai/deepseek-harness) 把訊息交給所選模型，讓有名字、有性格、有節奏的回覆回到對話裡。

它追求的不是高頻刷屏，而是更像真人的相處質地：**群聊裡懂得接話，也懂得留白；私聊裡不讓一句話落空；回覆會分成自然的幾條短句，記得一點聊過的以前，也保留自己的性格與邊界。** 較高「真人性」源自可設定的喚醒分寸、節奏化分條、表情與語音、上下文與輕量記憶、可自訂角色，以及經過限制的工具能力，而不是宣稱程式是真人。

想先認識它為什麼叫「數字靈伴」、較高擬人度體現在哪裡，以及 **Cinder** 是誰，請讀 **[專案介紹 · INTRODUCTION](INTRODUCTION.md)**。

**技術基礎**：專案源於 qq-bridge 的本地改版，在 SnowLuma 與 DSH 之間橋接訊息事件和 AI 回覆。當前基礎版本為 `v0.2.2-rc1`（上游 GitHub prerelease），上游適配目標為 DSH `0.2.2-rc.1`；本副本的本地修訂見下文。

> **OneBot 與 SnowLuma（SL）致謝**：**OneBot v11** 是 OneBot 社群維護的公開聊天機器人應用接口規範，原倉庫為 <https://github.com/botuniverse/onebot-11>；本專案經 SnowLuma 提供的 OneBot v11 WebSocket／HTTP 接口與 QQ 互通，感謝 OneBot 社群。**SnowLuma（SL）** 是 SnowLumaDevs 獨立開發的第三方 QQ 網關，原倉庫為 <https://github.com/SnowLuma/SnowLuma>，與本專案無隸屬或背書關係；本發佈副本隨附其官方 `2.4.2` 運行時，衷心感謝 SnowLumaDevs 與所有貢獻者。完整說明見[專案介紹](INTRODUCTION.md#模組匯入與第三方數字靈伴如何連接)與[致謝](ACKNOWLEDGEMENTS.md)。
>
> **模組與匯入**：第三方 npm 模組宣告於 `package.json`／`package-lock.json`，首次請執行 `npm ci` 重建 `node_modules/`；DSH 插件以 `node scripts/setup-dsh.mjs` 安裝連結，SnowLuma 原生模組與自建啟動腳本位於 `vendor/snowluma/`。架構與各模組用途詳見[專案介紹](INTRODUCTION.md#模組匯入與第三方數字靈伴如何連接)。

> [!NOTE]
> **關於數字靈伴與本副本**：對外名稱為「數字靈伴」（npm 套件識別名 `shuzi-lingban`）。本目錄是從 Derpyu520/qq-bridge 的 `v0.2.2-rc1` 快照整理的本地改版，包含本地修訂、品牌整理與繁體字形轉換；上游倉庫現已歸檔，因此**這不是上游官方發行版**。上游版權與許可見 [`LICENSE`](LICENSE) 和 [`NOTICE.md`](NOTICE.md)，主要開源組件、引用來源與致謝見 [`ACKNOWLEDGEMENTS.md`](ACKNOWLEDGEMENTS.md)，完整依賴清單見 [`docs/THIRD_PARTY_COMPONENTS.md`](docs/THIRD_PARTY_COMPONENTS.md)。發佈包不包含真實配置、密鑰、角色卡或運行狀態；首次使用請從 `config.example.json` 創建自己的配置。
>
> **隨包 SnowLuma 運行時**：[`vendor/snowluma/`](vendor/snowluma) 隨附未經修改的官方運行時 `2.4.2` win32-x64、Node.js `24.22.1` 及脫敏後的自建啟動腳本；不含本機賬號配置、令牌、日誌或數據。隨包佈局見 [`vendor/README.md`](vendor/README.md)，SnowLuma 許可見 [`vendor/snowluma/EULA.md`](vendor/snowluma/EULA.md)。

> [!IMPORTANT]
> **qq-bridge 是獨立維護的第三方工具，不是 SnowLuma 的子項目，也不隸屬於 SnowLuma、DeepSeek 或騰訊 / QQ。**
> 本項目通過 SnowLuma 提供的 **OneBot v11 接口**互通；橋接與 SnowLuma 後端分別部署、獨立維護，無隸屬、合作或背書關係。OneBot v11 是公開協議，並非 SnowLuma 專有協議。
>
> **術語與邊界**：本項目不向 QQ 客戶端或 SnowLuma 進程注入、掛鉤，不修改 SnowLuma 本體或其原生組件；但會讀取本機 OneBot 配置與接入令牌、連接 OneBot 接口，並在 `npm install` 時修補本機 `@snowluma/sdk` 的 ESM 導入。文檔中的“人格注入”指提示詞寫入，“提示注入”指不可信內容攻擊；上游 `[Hook]` 僅指 SnowLuma 的接入機制，不是本項目的行為。

```text
QQ ↔ SnowLuma ↔ 數字靈伴（qq-bridge 核心）↔ DeepSeek Harness ↔ 模型服務
             OneBot v11
```

## 能做什麼

| 場景 | 功能 |
| --- | --- |
| 消息橋接 | 按群聊 / 私聊維護獨立會話，支持文本、圖片、表情與引用回覆 |
| 聊天與仿真 | 普通聊天（`chat`）、兩代群友仿真（`reserved` / `reserved2`）、自定義角色 |
| 個人助手 | `closed-agent` 僅限管理員私聊，可使用完整 DSH 工具；請謹慎開啟 |
| 本地管理 | 控制臺切換模式、管理白名單與審批、查看日誌和模型用量 |

## 安裝渠道

| 渠道 | 入口 | 說明 |
| --- | --- | --- |
| **GitHub Releases（推薦下載）** | <https://github.com/ziqingyingyue-bot/shuzi-lingban/releases/latest> | 下載 `shuzi-lingban-v0.2.2-rc1-source.zip` 與 `SHA256SUMS.txt`，核對摘要後解壓 |
| **GitHub 官方倉庫 Clone** | `git clone https://github.com/ziqingyingyue-bot/shuzi-lingban.git` | 取得最新 `main` 分支，適合開發或追蹤更新 |
| **GitHub 原始碼頁** | <https://github.com/ziqingyingyue-bot/shuzi-lingban> | 線上閱讀、下載原始碼或提交 issue |
| **npm 公共依賴來源** | 在專案目錄執行 `npm ci` | 依 `package-lock.json` 還原第三方模組；本專案本身未發佈至 npm |

完整環境需求、下載驗證、SnowLuma 啟動、設定欄位、DSH 插件接入、升級與隱私注意事項見 **[安裝渠道與步驟 · INSTALL](INSTALL.md)**。以下為最短流程：

```powershell
# 方式一：從 Releases 下載並校驗後解壓，進入資料夾
cd .\數字靈伴

# 方式二：或從 GitHub Clone
# git clone https://github.com/ziqingyingyue-bot/shuzi-lingban.git
# cd shuzi-lingban

npm ci
Copy-Item .\config.example.json .\config.json
node scripts/setup-dsh.mjs
npm start
```

- 作業系統建議 Windows 10 / 11 x64；橋接需要 Node.js ≥ 22.13，與 DSH 同機時請採 DSH 要求的版本。Release 已隨附官方 SnowLuma `2.4.2` 運行時（`vendor/snowluma/`），但 DSH Web 仍需另行安裝並啟動。
- 用編輯器填寫**自己的** `config.json`；所有帳號、令牌、群號、模型 key 都只屬於你的本機，不要使用他人的憑據，也不要上傳這個檔案。隨包僅有空白或佔位模板。
- 啟動 SnowLuma 可先用 `.\vendor\snowluma\start-clean.cmd`，再依 `vendor/README.md` 以自己的帳號登入並開啟 OneBot WebSocket／HTTP。需要 WebUI 初始口令時，只寫入本機環境變數或未入庫的 `vendor/snowluma/config/bootstrap.local.cmd`。
- `node scripts/setup-dsh.mjs` 首次安裝必須執行，之後重啟 DSH；再以 `npm start`（或雙擊 `start.bat`）啟動橋接。本機控制臺為 `http://127.0.0.1:3100`，令牌由本機自動產生於 `state/console-token` 或使用你自己的設定。

## 文檔與開發

| 我想…… | 入口 |
| --- | --- |
| 先認識數字靈伴、較高擬人度與 Cinder | [專案介紹](INTRODUCTION.md) |
| 下載、安裝、設定、升級 | [安裝渠道與步驟](INSTALL.md) |
| DSH 接入、兼容性與排查 | [DSH 安裝指南](docs/guides/DSH_SETUP.md) |
| 瞭解模式、權限與管理命令 | [使用規則](RULES.md) |
| 查看模型用量與費用口徑 | [用量看板](docs/guides/TOKEN_USAGE_CONSOLE.md) |
| 參與開發 | [貢獻指南](CONTRIBUTING.md) · [安全基線](docs/guides/SECURITY_BASELINE.md) |
| 報告安全漏洞 | [安全報告](SECURITY.md) |
| 查看開源引用與致謝 | [致謝與開源引用](ACKNOWLEDGEMENTS.md) · [第三方組件清單](docs/THIRD_PARTY_COMPONENTS.md) · [SnowLuma 隨包佈局](vendor/README.md) |
| 查看授權範圍（禁止商用） | [授權範圍](LICENSE-SCOPE.md) · [非商業許可原文](LICENSE) |
| 查找其他說明 | [文檔索引](docs/README.md) |

開發基於 `dev`，提交 PR 前運行離線迴歸：

```powershell
npm run test:audit
```

## 使用邊界

- 僅在知情並獲準的會話中使用，遵守平臺規則；使用非官方 QQ 後端可能導致賬號受限。
- 聊天內容會經 DSH 發送給所配置的模型服務；黑話自動研究默認開啟，可能將提取的關鍵詞發送給搜索服務。數據流與關閉方式見 [NOTICE](NOTICE.md#四數據傳輸)。
- 保護 `config.json`、`state/` 與控制臺令牌，保持服務僅在本機可訪問。
- DSH 離線期間的消息隊列僅保存在內存中，每個會話最多 50 條；橋接進程退出後隊列丟失，不保證送達。
- qq-bridge 橋接進程不實現 QQ 登錄或底層協議，也不會自動安裝、啟停 SnowLuma 後端。本發佈副本在 `vendor/snowluma/` 隨附官方運行時與脫敏自建腳本，需由使用者按 [`vendor/README.md`](vendor/README.md) 自行啟動並配置；當前客戶端仍依賴 `@snowluma/sdk` 等包，第三方組件適用各自條款。

**上游原有許可**：qq-bridge 上游原代碼及隨附插件按 [PolyForm Noncommercial 1.0.0](LICENSE) 發布，限非商業用途；`v0.2.1-r1` 及更早版本沿用其當時的 MIT 許可。原著作權與許可聲明見 [`LICENSE`](LICENSE) 與 [`NOTICE.md`](NOTICE.md)；第三方組件依各自原有許可使用，來源見[致謝](ACKNOWLEDGEMENTS.md)與[第三方組件清單](docs/THIRD_PARTY_COMPONENTS.md)。

**原創部分許可（禁止商用）**：本專案可獨立分割的原創內容（如專案介紹、安裝說明、致謝的原創文字、第三方清單編排與自建啟動腳本）著作權歸本專案原創作者所有，同樣以 **PolyForm Noncommercial License 1.0.0** 提供，**僅限非商業用途**。完整清單與邊界見 [`LICENSE-SCOPE.md`](LICENSE-SCOPE.md)，完整條款見 [`LICENSE`](LICENSE)。上游代碼、修改後的衍生檔案與 SnowLuma 運行時仍依各自原有非商業或其他許可；第三方套件依其原許可，不得將整體專案用於商業用途。
