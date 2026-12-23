<!-- SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 -->

# 致謝與開源引用

**數字靈伴**的這份發佈副本不是從零寫成的。它建立在上游作者、開源社區和眾多第三方組件的工作之上。謹向所有讓這個項目得以存在和運轉的人，致以誠摯的感謝。

### 原倉庫與專案地址速覽

| 項目 | 原倉庫或原始出處 | 在本專案中的角色 |
| --- | --- | --- |
| **qq-bridge（上游）** | <https://github.com/Derpyu520/qq-bridge> | 本副本所基於的訊息橋接上游；版權屬 Derpyu520 及貢獻者 |
| **DeepSeek Harness（DSH）** | <https://github.com/deepseek-ai/deepseek-harness> | Agent 執行時、會話與工具協議；本包不含 DSH 本體 |
| **SnowLuma（SL）** | <https://github.com/SnowLuma/SnowLuma>（整理時原倉庫已不可公開訪問） | SnowLumaDevs 的獨立第三方 QQ 網關；本包在 `vendor/snowluma/` 隨附官方 `2.4.2` 運行時 |
| **OneBot v11 公開協議** | <https://github.com/botuniverse/onebot-11> | OneBot 社群制定的聊天機器人應用接口規範；本專案經 SnowLuma 的 OneBot v11 實作互通，不聲稱擁有該協議 |
| **MCP TypeScript SDK** | <https://github.com/modelcontextprotocol/typescript-sdk> | 模型與工具之間的 MCP 協議實現 |
| **js-yaml** | <https://github.com/nodeca/js-yaml> | YAML 解析與生成 |
| **Zod** | <https://github.com/colinhacks/zod> | 執行時參數與工具 schema 校驗 |
| **Node.js** | <https://github.com/nodejs/node> | 本專案與隨包 `node.exe` 的 JavaScript 執行時 |

完整 npm 依賴版本與套件頁面見 [`docs/THIRD_PARTY_COMPONENTS.md`](docs/THIRD_PARTY_COMPONENTS.md)；SnowLuma 的隨包佈局見 [`vendor/README.md`](vendor/README.md)。

## 一、上游項目與本地副本說明

- **上游項目**：qq-bridge
- **本發佈副本對外名稱**：數字靈伴（Digital Lingban；npm 套件識別名 `shuzi-lingban`）
- **版權與維護**：Derpyu520 及 qq-bridge 貢獻者
- **上游倉庫**：<https://github.com/Derpyu520/qq-bridge>
- **本副本的基礎版本**：`v0.2.2-rc1` 標籤快照，另含下表的本地修訂
- **上游許可**：PolyForm Noncommercial License 1.0.0（僅限非商業用途；這是源碼可見許可，並非 OSI 認證的開源許可）

上游倉庫目前已經歸檔。本目錄是從上游 `v0.2.2-rc1` 代碼出發、包含本地補丁、品牌整理與繁體字形轉換的副本，**不是上游官方發行版，也不代表上游作者的認可或背書**。本副本不更改上游原有代碼的版權與著作權歸屬。

### 相對上游 `v0.2.2-rc1` 的改動

| 範圍 | 性質 | 摘要 |
| --- | --- | --- |
| `src/bridge.js` | 原有本地補丁 | 增加未處理 Promise 拒絕的日誌兜底；為 `reserved2` 回合增加可配置的超時取消與上下文清理；保留配置中固定的喚醒關鍵詞；增加管理員私信好友申請接口與事件記錄；私聊回合要求必須回覆；定時整理過期的輕量記憶 |
| `src/mcp-snowluma-safe.js` | 原有本地補丁 | 增加僅管理員私信可調用的 `qq_friend_request` 工具，用於查看、同意或拒絕收到的 QQ 好友申請 |
| `plugins/qq-agent-presets/package.json`、`plugins/qq-mode-console/package.json` | 原有本地補丁 | 增加 `engines.dsh` 聲明，面向 DSH `^0.3.0-rc.4` |
| `plugins/qq-agent-presets/qq-tool-restrict.mjs` | 原有本地補丁 | 按較新的 DSH 工具註冊名更新危險工具限制清單 |
| `scripts/audit-bridge-harness.mjs` | 發佈測試適配 | 為測試用 `process` 樁補充無操作的 `on()`，使其兼容橋接頂層的 `unhandledRejection` 監聽 |
| `scripts/test-issue-followup-bridge.mjs`、`scripts/test-role-card.mjs`、`scripts/test-preset-local-tools.mjs` | 發佈測試適配 | 喚醒配置用例顯式清空固定關鍵詞以單獨驗證輸入解析；缺少私有角色卡時跳過真實卡片用例；離線工具守衛清單與本地 DSH 0.3.0-rc.4 適配保持一致 |
| `scripts/privacy-scan.mjs` | 發佈掃描適配 | 逐條複核後僅放行 6 個第三方官方／許可文件與純佔位模板中的已知誤報（許可分隔線、弱口令字典、React 內部標識、證書佔位符、官方打包檔常數、空口令模板）；其餘檔案與自建腳本仍納入掃描 |
| `vendor/snowluma/**`、`vendor/licenses/**`、`vendor/SnowLuma-v2.4.2-SHA256SUMS.txt` | 隨包第三方運行時 | 收錄 SnowLuma `2.4.2` win32-x64 官方運行時文件及 Node.js `24.22.1`，隨附已脫敏、改為相對路徑的自建啟動／診斷腳本 |
| `package.json`、`package-lock.json`、`public/console.html`、`README*.md`、`INTRODUCTION.md` | 品牌與介紹 | 對外命名為「數字靈伴」，更新 npm 套件識別名、控制臺品牌文案與頁尾；新增專案介紹、較高擬人度設計說明及 Cinder 自我介紹 |
| 專案第一方文字文件、界面文案、註釋、提示詞與測試文字 | 繁體字形整理 | 將簡體中文轉為繁體中文（OpenCC `s2tw`，並人工校正「致謝／控制臺」等用字）；第三方官方運行時、上游及第三方許可原文不在轉換範圍 |
| `ACKNOWLEDGEMENTS.md`、`INTRODUCTION.md`、`docs/THIRD_PARTY_COMPONENTS.md`、`README*.md`、`.gitignore` | 本次整理新增或更新 | 專案介紹、出處說明、致謝、完整組件清單、運行數據忽略規則 |

本次整理沒有回寫或升級 qq-bridge 的業務依賴版本，也沒有改動隨包 SnowLuma 官方文件的字節。除上表列出的改動與全庫第一方文字的繁體字形轉換外，其他 qq-bridge 源碼、插件和隨附文檔的技術內容與基礎快照一致。

## 二、主要開源項目與第三方組件

下表列出本項目直接使用、依賴或對接的主要項目。版本與許可字段取自本機打包時的 `package-lock.json` 和各包 `package.json` 元數據（整理日期：2026-12-23）。完整依賴清單、版本、聲明許可和來源鏈接見 [`docs/THIRD_PARTY_COMPONENTS.md`](docs/THIRD_PARTY_COMPONENTS.md)。

| 項目或組件 | 版本 | 來源 | 許可聲明 | 在本項目中的作用 |
| --- | --- | --- | --- | --- |
| **DeepSeek Harness（DSH）** | 獨立運行的外部服務 | [deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness) | MIT（據上游 NOTICE 與包元數據） | 接收 QQ 消息轉化成的 Agent 提示詞，並向模型提供會話、工具與事件流；本包不包含 DSH 服務本體 |
| **`@deepseek-ai/*` 相關 npm 包**，含直接依賴 `@deepseek-ai/dsh-host-apiproxy`、`@deepseek-ai/schemastery` | `0.1.1-rc.2`、`3.18.1` 等 | [deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness) · [npm: dsh-host-apiproxy](https://www.npmjs.com/package/@deepseek-ai/dsh-host-apiproxy) · [npm: schemastery](https://www.npmjs.com/package/@deepseek-ai/schemastery) | MIT | DSH 主機 API 代理、協議類型、模式校驗及相應的傳遞依賴 |
| **SnowLuma 運行時（SL）** | `2.4.2` win32-x64 | [SnowLuma/SnowLuma](https://github.com/SnowLuma/SnowLuma)（原倉庫目前不可公開訪問）· 隨附於 [`vendor/snowluma`](vendor/snowluma) | SnowLuma 最終用戶許可協議 v1.1 與其源碼可見非商業許可；**非 OSI 開源許可**，以隨附 [`EULA.md`](vendor/snowluma/EULA.md) 為準 | 提供 QQ 登錄後的 OneBot v11 WebSocket / HTTP 接口。本發佈副本隨包收錄官方運行時、原生模塊及自建啟動腳本；不含任何本機賬號配置、令牌、日誌或數據 |
| **`@snowluma/sdk`、`@snowluma/mcp`** | `1.14.20` | [SnowLuma/SnowLuma](https://github.com/SnowLuma/SnowLuma) · [npm: sdk](https://www.npmjs.com/package/@snowluma/sdk) · [npm: mcp](https://www.npmjs.com/package/@snowluma/mcp) | 包內聲明 `SEE LICENSE IN LICENSE`；該文件未隨 npm 包發佈，詳見 [`NOTICE.md`](NOTICE.md) 第二節 | OneBot 客戶端與相關接入依賴；由 `npm install` 在本機安裝並做 ESM 兼容修補，源碼包不包含其代碼 |
| **Model Context Protocol TypeScript SDK**（`@modelcontextprotocol/sdk`） | `1.32.2` | [modelcontextprotocol/typescript-sdk](https://github.com/modelcontextprotocol/typescript-sdk) · [npm](https://www.npmjs.com/package/@modelcontextprotocol/sdk) | MIT（npm 元數據列明作者 Anthropic, PBC） | 實現 MCP 工具服務與宿主之間的協議交互 |
| **js-yaml** | `4.3.2` | [nodeca/js-yaml](https://github.com/nodeca/js-yaml) · [npm](https://www.npmjs.com/package/js-yaml) | MIT | 解析與生成 YAML 配置、Agent 預設補丁 |
| **Zod** | `4.6.7` | [colinhacks/zod](https://github.com/colinhacks/zod) · [npm](https://www.npmjs.com/package/zod) | MIT | 運行時參數校驗與工具輸入 schema |

此外，鎖文件中還有大量傳遞依賴，包括 Express、Hono、Ajv、EventSource、Zod JSON Schema、`@hono/node-server`、各 `@deepseek-ai/*` 子包等，共 **128 個安裝條目、126 個不同包名**。按包名統計的聲明許可為：MIT 113 個、ISC 7 個、BSD-3-Clause 2 個、BSD-2-Clause 1 個、Python-2.0 1 個，以及前述 2 個 `SEE LICENSE IN LICENSE`。這些組件同樣凝聚了各自作者與維護者的勞動，在此一併致謝。

### 特別致謝

- **感謝 Derpyu520 與 qq-bridge 的每一位貢獻者。** 感謝你們把消息橋接、會話路由、群聊仿真、工具治理、控制臺、測試與大量文檔整理成可學習、可複用的工程，也感謝上游在歸檔時保留了代碼、issue 與 release 供後來者閱讀。沒有上游打下的基礎，就沒有這份副本。
- **感謝 DeepSeek Harness 團隊及 `@deepseek-ai/*` 包的作者與貢獻者。** 感謝你們提供 Agent 運行時、會話協議、工具生態與開放的接口設計，讓本地消息真正能接入智能體。
- **感謝 SnowLuma 項目、SnowLumaDevs 與 `@snowluma/*` 的貢獻者。** 感謝你們實現 OneBot 網關與相關客戶端生態，使本橋接可以通過公開協議與 QQ 側互通。SnowLuma 的運行時名稱與許可見隨附 [`EULA.md`](vendor/snowluma/EULA.md)。
- **感謝 Model Context Protocol 規範、TypeScript SDK 及生態貢獻者，以及 Anthropic 對該 SDK 的投入。** 感謝你們把模型與工具之間原本零散的連接方式，變成可組合、可維護的開放協議。
- **感謝 js-yaml、Zod、Express、Hono、Ajv、EventSource、`@hono/node-server`、`zod-to-json-schema` 等所有直接與傳遞依賴的作者、維護者和測試者。** 即使很多名字不會出現在應用界面上，它們仍在配置解析、輸入校驗、HTTP 服務、流式通信、安全檢查和打包安裝的每一步默默工作。
- **感謝 OneBot 社區制定的 OneBot v11 公開協議**（[協議倉庫](https://github.com/botuniverse/onebot-11)），以及所有撰寫教程、提交問題、審查代碼、報告安全問題、分享部署經驗的社區成員。公開協議與公開討論讓互操作工具不必重複發明輪子。
- **感謝 Node.js 與 npm 的維護者及開源社區。** 本項目的運行時、安裝與測試，以及隨包收錄的官方 Node.js `24.22.1` Windows 運行時，都依賴你們長期、持續的基礎工作；Node.js 的許可全文見 [`vendor/licenses/Node.js-LICENSE.txt`](vendor/licenses/Node.js-LICENSE.txt)。

## 三、上游原有許可與第三方許可

- **qq-bridge 上游原有代碼**由 Derpyu520 及 qq-bridge 貢獻者依 [PolyForm Noncommercial License 1.0.0](LICENSE) 發布，僅限非商業用途；上游 `v0.2.1-r1` 及更早版本沿用其當時的 MIT 許可。原著作權、許可與 Required Notice 見隨附 [`LICENSE`](LICENSE) 與 [`NOTICE.md`](NOTICE.md)，權利歸原作者及貢獻者所有。
- **第三方組件**依各自原有許可授權：DeepSeek Harness 及 `@deepseek-ai/*` 為 MIT；MCP TypeScript SDK、js-yaml、Zod 等為 MIT／ISC；Node.js 依其 MIT 風格許可；SnowLuma 為 SnowLumaDevs 的源碼可見非商業許可（非 OSI 開源許可），以隨附 [`vendor/snowluma/EULA.md`](vendor/snowluma/EULA.md) 為準；其餘套件的版本、聲明許可與來源見 [`docs/THIRD_PARTY_COMPONENTS.md`](docs/THIRD_PARTY_COMPONENTS.md)。
- SnowLuma 運行時、上游代碼及第三方組件仍歸各自權利人所有，並受其原有 EULA 與許可約束。相關名稱與商標歸各自權利人所有。

再次向所有上游作者、開源維護者與社區參與者說一聲：**謝謝你們。**
