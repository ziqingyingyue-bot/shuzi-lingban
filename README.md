# 數字靈伴

[English](README.en.md) · [專案介紹](INTRODUCTION.md) · [安裝指南](docs/guides/DSH_SETUP.md) · [上游問題反饋](https://github.com/Derpyu520/qq-bridge/issues)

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

## 快速開始

準備好 **Windows 10 / 11、Node.js ≥ 22.13**（與 DSH 0.2.2 同機部署需 ≥24.9），以及以下兩個獨立運行的服務：

- **DSH Web**：當前有 `0.2.2-rc.1` 的驗證記錄（上一版為 `0.2.1-rc.2`），其他版本見[兼容範圍](docs/guides/DSH_SETUP.md#兼容範圍)。
- **SnowLuma**：請自行按[上游文檔](https://github.com/SnowLuma/SnowLuma)安裝、啟動並登錄，開啟 OneBot **WebSocket 服務端**和 **HTTP API**。

### 1. 獲取項目

在 PowerShell 中運行：

```powershell
git clone https://github.com/Derpyu520/qq-bridge.git
cd qq-bridge
npm install
Copy-Item config.example.json config.json
```

默認分支 `main` 為正式發佈線；`dev` 用於開發與測試。

### 2. 填寫配置

編輯 `config.json`，至少核對這些字段：

| 字段 | 填寫內容 |
| --- | --- |
| `dsh.baseUrl` | DSH Web 地址，默認 `http://127.0.0.1:3080`；模型選擇需與 DSH 中可用的配置一致 |
| `dsh.provider` / `model` / `reasoningEffort` | 模型提供方、模型名與思考強度；強度可使用 DSH 模型目錄公佈的檔位，設為 `none` 表示不下發該字段、跟隨模型默認 |
| `snowluma.wsUrl` / `httpUrl` | OneBot WebSocket / HTTP 地址，示例分別為 `ws://127.0.0.1:3001` / `http://127.0.0.1:3000`，不要混用端口 |
| `snowluma.accessToken` / `homeDir` | 按實際配置填寫令牌與 SnowLuma 安裝目錄；HTTP、WS 令牌不同時，需能從該目錄發現各自令牌 |
| `ownerQQ` | 你的管理員 QQ 號 |
| `allow.private` / `allow.groups` | 允許接入的 QQ 號 / 群號；默認空白名單不響應任何會話 |

同機運行時，`dsh.authToken` 通常留空，由橋接使用本機 DSH 憑據完成鑑權。完整配置與連接排查見[安裝指南](docs/guides/DSH_SETUP.md)。

### 3. 安裝 DSH 插件

```powershell
node scripts/setup-dsh.mjs
```

這一步會把聊天預設和 MCP 工具接入 DSH，**首次安裝也必須執行**。完成後重啟 DSH；使用非 `web` profile 時見[安裝指南](docs/guides/DSH_SETUP.md#安裝步驟)。

### 4. 啟動並測試

```powershell
npm start
```

打開 [本地控制臺](http://127.0.0.1:3100) 並輸入控制臺令牌。自動生成的令牌保存在 `state/console-token`；如果已在 `config.json` 配置 `consoleToken`，則使用該值。啟動日誌不會打印令牌。新裝默認使用二代仿真模式（`reserved2`），會選擇性發言；測試收發時可先切到 `chat`，再從白名單會話發送消息。

Windows 也可雙擊 `start.bat` 以守護模式運行，關閉窗口即停止。

## 文檔與開發

| 我想…… | 入口 |
| --- | --- |
| 先認識數字靈伴、較高擬人度與 Cinder | [專案介紹](INTRODUCTION.md) |
| 安裝、升級或排查連接 | [DSH 安裝指南](docs/guides/DSH_SETUP.md) |
| 瞭解模式、權限與管理命令 | [使用規則](RULES.md) |
| 查看模型用量與費用口徑 | [用量看板](docs/guides/TOKEN_USAGE_CONSOLE.md) |
| 參與開發 | [貢獻指南](CONTRIBUTING.md) · [安全基線](docs/guides/SECURITY_BASELINE.md) |
| 報告安全漏洞 | [安全報告](SECURITY.md) |
| 查看開源引用與致謝 | [致謝與開源引用](ACKNOWLEDGEMENTS.md) · [第三方組件清單](docs/THIRD_PARTY_COMPONENTS.md) · [SnowLuma 隨包佈局](vendor/README.md) |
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
