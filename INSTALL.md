<!-- SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 -->

# 數字靈伴 · 安裝渠道與步驟

本文只使用公開下載地址、通用指令與本機佔位符。請使用自己的 QQ 帳號、模型憑據與本機設定；不要把自己填好的 `config.json`、令牌或角色卡提交到倉庫。

## 一、安裝渠道

| 渠道 | 適合對象 | 入口 |
| --- | --- | --- |
| **GitHub Releases（推薦）** | 想直接下載可攜原始碼包的使用者 | <https://github.com/ziqingyingyue-bot/shuzi-lingban/releases/latest> |
| **GitHub 倉庫 Clone** | 想用 Git 追蹤更新、閱讀原始碼或參與開發 | `git clone https://github.com/ziqingyingyue-bot/shuzi-lingban.git` |
| **GitHub 原始碼頁** | 只想查看檔案或下載 GitHub 自動封存的原始碼 | <https://github.com/ziqingyingyue-bot/shuzi-lingban> |
| **npm 公共依賴來源** | 安裝本專案宣告的第三方 npm 模組 | 執行 `npm ci`，由 `package-lock.json` 自公共 npm registry 還原；本專案本身未發佈到 npm |

Release 附件命名為 `shuzi-lingban-v0.2.2-rc1-source.zip`，同一版本另附 `SHA256SUMS.txt`。本專案目前只有 GitHub 這一個官方原始碼渠道；其他站點若轉載，請以 GitHub 倉庫與 Releases 為準。

## 二、環境準備

- Windows 10 / 11 x64。Release 已隨附供本專案使用的 SnowLuma `2.4.2` win32-x64 運行時與 Node.js `24.22.1`，但橋接本身仍需系統安裝 Node.js。
- Node.js ≥ 22.13 與 npm；與 DSH 同機執行時，請採 DSH 要求的較新 Node.js 版本（例如 24.9 以上）。
- 可用的 DeepSeek Harness Web 服務，以及你自己的模型提供方設定。DSH 不在本專案安裝包內，請依其官方文件安裝。
- 一個願意用來登入 QQ 的帳號，以及明確允許機器人參與的私聊或群聊白名單。請勿使用他人的帳號或未獲准的會話。

## 三、渠道 A：從 GitHub Releases 安裝

1. 開啟 Releases 頁面，下載 `shuzi-lingban-v0.2.2-rc1-source.zip` 與 `SHA256SUMS.txt`。
2. 在 PowerShell 核對下載檔案的 SHA-256：

   ```powershell
   Get-FileHash .\shuzi-lingban-v0.2.2-rc1-source.zip -Algorithm SHA256
   ```

   將輸出的十六進制摘要與 `SHA256SUMS.txt` 中對應檔案的摘要比對，一致後再解壓。
3. 解壓後進入 `數字靈伴` 資料夾，安裝鎖定的 npm 模組：

   ```powershell
   cd .\數字靈伴
   npm ci
   ```

   `npm ci` 會安裝 `package.json`／`package-lock.json` 宣告的相依套件，並執行 `postinstall` 修補本機 `@snowluma/sdk` 的 ESM 匯入。

## 四、渠道 B：從 GitHub Clone 安裝

```powershell
git clone https://github.com/ziqingyingyue-bot/shuzi-lingban.git
cd shuzi-lingban
npm ci
Copy-Item .\config.example.json .\config.json
```

後續設定步驟與 Releases 版本相同；Release 版本解壓後的資料夾名稱為 `數字靈伴`，Clone 版本為 `shuzi-lingban`，兩者的程式內容相同。

## 五、建立自己的本機設定

1. 複製範例設定（Releases 解壓版若尚未建立）：

   ```powershell
   Copy-Item .\config.example.json .\config.json
   ```

2. 用編輯器打開 `config.json`，填入自己的值。以下均為佔位說明，不是任何人的真實資料：

   | 欄位 | 應填內容 |
   | --- | --- |
   | `dsh.baseUrl` | 你的 DSH Web 本機地址，範例為 `http://127.0.0.1:3080` |
   | `dsh.provider`／`model`／`reasoningEffort` | 你的模型提供方、模型名稱與思考強度；需與 DSH 可用設定一致 |
   | `snowluma.wsUrl`／`httpUrl` | 你的 SnowLuma OneBot WebSocket／HTTP 本機地址，範例為 `ws://127.0.0.1:3001` 與 `http://127.0.0.1:3000`，請按自己設定的端口填寫 |
   | `snowluma.accessToken`／`homeDir` | 留空時由本機探索；若要手填，請使用你自己網關的令牌與安裝目錄 |
   | `ownerQQ` | 你的管理員 QQ 號（只寫在本機 `config.json`） |
   | `allow.private`／`allow.groups` | 只填入你知情並獲准接入的 QQ 號或群號；保持空白時不回應任何會話 |
   | `webSearch.apiKey` | 留空並改用環境變數，或填自己的搜索服務密鑰；不要提交或分享 |
   | `consoleToken` | 可留空讓程式首次啟動時自動產生；也可自己設定高強度本機令牌 |

3. `config.json`、`.env`、`state/`、`audio/`、真實角色卡與各種密鑰都已列入忽略規則，**不要強制加入 Git，也不要貼到 issue、截圖或聊天記錄**。

## 六、啟動 SnowLuma（使用隨包運行時）

Release 與倉庫的 `vendor/snowluma/` 已包含未修改的官方運行時、原生模組、Node.js `24.22.1` 與脫敏自建腳本，不需另尋他人的設定檔。

1. 首次建議在專案根目錄執行：

   ```powershell
   .\vendor\snowluma\start-clean.cmd
   ```

   它會使用隨包 Node.js 啟動，並把暫存資料、執行輸出放在 `vendor/snowluma/.tmp/`、`vendor/snowluma/logs/` 或該目錄的執行日誌中。首次啟動所產生的帳號設定與登入資料只留在你的電腦。
2. 若使用 `vendor\snowluma\start-system-node.cmd`，它會使用系統 PATH 中的 Node.js。WebUI 初始口令只由你自己的環境變數 `SNOWLUMA_WEBUI_BOOTSTRAP_PASSWORD` 或本機未入庫的 `vendor/snowluma/config/bootstrap.local.cmd` 提供：

   ```powershell
   Copy-Item .\vendor\snowluma\config\bootstrap.local.example.cmd .\vendor\snowluma\config\bootstrap.local.cmd
   ```

   打開複製後的 `bootstrap.local.cmd`，取消註解並填入你自己設定的高強度口令。這個檔案已被忽略，**不要上傳**；若不想用檔案，也可只在自己的 shell 設定同名環境變數。
3. 用你自己的 QQ 完成登入，於 SnowLuma 設定啟用 OneBot **WebSocket 服務端**與 **HTTP API**，端口需與 `config.json` 一致。
4. `vendor\snowluma\boot.cmd` 可透過 Windows Script Host 隱藏啟動；`startup-snowluma.cmd` 適合登入後延遲啟動。詳細腳本用途見 [`vendor/README.md`](vendor/README.md)。

## 七、接入 DSH、啟動與測試

```powershell
node scripts/setup-dsh.mjs
npm start
```

1. `node scripts/setup-dsh.mjs` 會把聊天預設與 MCP 工具接入 DSH；首次安裝必須執行，完成後重啟 DSH。非 `web` profile 的細節見 [`docs/guides/DSH_SETUP.md`](docs/guides/DSH_SETUP.md)。
2. `npm start` 啟動橋接。打開 `http://127.0.0.1:3100`，輸入你自己的控制臺令牌；若未在設定中指定，令牌保存在本機 `state/console-token`，不要公開。
3. 先用白名單中的測試會話驗證收發；預設為二代群聊仿真模式，可先切到 `chat` 再測試。Windows 也可雙擊 `start.bat`。

## 八、升級與清理

- **Releases 升級**：下載新版壓縮包，解壓到新目錄；只把自己的 `config.json`、`state/`、自行撰寫的角色卡與必要的 SnowLuma 本機設定遷移過去，不要把舊版整個目錄覆蓋回去。
- **Git 升級**：先備份自己的本機設定與狀態，再拉取新版並執行 `npm ci`；若依賴版本已更新，讓鎖檔決定實例。
- **不要分享的內容**：`config.json`、`.env`、`state/`、`roles/` 的真實角色卡、`vendor/snowluma/config/`（除範例模板）、`vendor/snowluma/data/`、`logs/`、`.tmp/`、`integrity-probe.txt`、任何 QQ／OneBot／控制臺令牌、模型或搜索 API key。上述檔案皆不屬於可公開的安裝渠道內容。
- 遇到安裝問題時，可先閱讀 [`docs/guides/DSH_SETUP.md`](docs/guides/DSH_SETUP.md) 與 [`vendor/README.md`](vendor/README.md)；公開提問前請先遮蔽日誌中的帳號、群號、本機路徑與憑據。

## 九、授權與致謝

數字靈伴基於 qq-bridge 的本地改版，上游原代碼依其原有 [PolyForm Noncommercial License 1.0.0](LICENSE) 發布，僅限非商業用途。SnowLuma、DeepSeek Harness、OneBot 社群與其他第三方組件的出處、原有許可與致謝見 [`ACKNOWLEDGEMENTS.md`](ACKNOWLEDGEMENTS.md)；版本與套件來源見 [`docs/THIRD_PARTY_COMPONENTS.md`](docs/THIRD_PARTY_COMPONENTS.md)。
