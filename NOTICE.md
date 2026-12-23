# NOTICE

> **本地發佈副本說明（非上游原文，僅為本發佈包的收錄事實註釋）**：本發佈副本對外名稱「數字靈伴」，是基於 qq-bridge 的本地改版。以下為上游 `NOTICE.md` 正文的繁體字形轉換版，語義、段落與許可判斷不變，供追溯上游立場；原始簡體文本見上游倉庫。原文中「本軟件不包含、不分發 SnowLuma 本體、源碼或二進制」等描述適用於上游 qq-bridge 倉庫；本發佈副本在 [`vendor/snowluma/`](vendor/snowluma) 隨附官方 SnowLuma `2.4.2` 運行時及脫敏自建腳本。隨包佈局及排除項見 [`vendor/README.md`](vendor/README.md)。本條註釋不修改 `LICENSE`，也不改變 SnowLuma 的許可與權利歸屬。

本文件載明 qq-bridge（下稱「本軟件」）的著作權歸屬、許可範圍、第三方組件與合規邊界。

本文件不是許可條款，亦不構成對許可條款的補充、限制或解釋。本軟件的許可條款以 `LICENSE` 為準；
本文件與 `LICENSE` 不一致時，以 `LICENSE` 為準。

---

## 一、著作權與許可

### 1.1 著作權歸屬

本軟件著作權由 Derpyu520 及 qq-bridge 貢獻者共同享有，依
**PolyForm Noncommercial License 1.0.0**（SPDX 標識符：`PolyForm-Noncommercial-1.0.0`）授權。
許可全文見 [`LICENSE`](LICENSE)，官方文本見
<https://polyformproject.org/licenses/noncommercial/1.0.0>。

### 1.2 許可範圍

以下為條款索引，僅供查閱；權利義務以 `LICENSE` 正文為準。

| 事項 | 規定 |
| --- | --- |
| 使用目的 | 限於非商業目的 |
| 修改 | 允許 |
| 分發 | 允許，包括分發含修改的版本 |
| 商業使用 | 不允許 |
| 再許可、轉讓 | 不允許 |
| 分發時的義務 | 須隨附本許可條款或其 URL，以及 `LICENSE` 中 `Required Notice:` 行 |

依許可「Noncommercial Purposes」「Personal Uses」「Noncommercial Organizations」三條，個人學習、
研究、實驗、業餘項目，以及慈善組織、教育機構、公共研究機構、公共安全與衛生機構、環境保護組織、
政府機構的使用，均屬許可用途，不受經費來源影響。

### 1.3 版本適用

`v0.2.1-r1` 及更早發佈版本仍可按其發佈時的 MIT 條款使用；`v0.2.1-r1` 之後的發佈版本及
基於這些新版本形成的修改，適用其發佈時的許可。僅取得舊版本或創建過 fork，不會改變後續版本的許可。

倉庫內隨附的子包（`plugins/qq-agent-presets`、`plugins/qq-mode-console`）與根目錄適用同一
許可；它們的 `package.json` `license` 字段與根清單保持一致，不構成單獨的 MIT 例外。

### 1.4 託管平臺的許可標識

GitHub 的許可識別清單不包含 PolyForm 系列（2026-10-30 核驗：`GET /licenses` 共返回 13 項，
均為開源許可；`GET /licenses/polyform-noncommercial-1.0.0` 返回 404），其倉庫頁面因此顯示
`Other / NOASSERTION`。該顯示不影響許可效力。許可類型以 `LICENSE` 正文及 `package.json`
的 `license` 字段為準。

---

## 二、第三方組件

### 2.1 組件與許可

本軟件包含或依賴下列第三方組件。各組件依其自身許可授權，不適用本軟件的許可。

| 組件 | 許可 | 說明 |
| --- | --- | --- |
| [`@deepseek-ai/dsh`](https://github.com/deepseek-ai/deepseek-harness) 及 `@deepseek-ai/*` 各包 | MIT | DeepSeek Harness 本體與官方 API 客戶端 |
| [`@snowluma/sdk`](https://www.npmjs.com/package/@snowluma/sdk)、[`@snowluma/mcp`](https://www.npmjs.com/package/@snowluma/mcp) | 聲明為 `SEE LICENSE IN LICENSE`，發佈包內未附許可文件（見 2.2） | 經 npm 依賴使用 |
| [SnowLuma](https://github.com/SnowLuma/SnowLuma) 本體 | 源碼可見的非商業許可（非 OSI 開源許可） | 本軟件不在倉庫內包含或分發其源碼與二進制，僅經 OneBot v11 協議通信；並在本機讀取安裝目錄下 `config/onebot_*.json` 中的接入令牌，令牌僅用於連接相應的 OneBot 地址 |
| `@modelcontextprotocol/sdk`、`js-yaml`、`zod` 等 | MIT / ISC | 見各自包內 LICENSE |

### 2.2 `@snowluma/sdk` 與 `@snowluma/mcp` 的許可狀態

**核驗事實**（2026-09-20，可自行復核）：

1. 兩個包的 `package.json` 均聲明 `"license": "SEE LICENSE IN LICENSE"`；
2. 發佈的 npm 包內不含 LICENSE 文件：`npm pack @snowluma/sdk --dry-run` 的文件清單僅有
   `dist/`、`README.md`、`CHANGELOG.md`、`VERSIONING.md`；
3. 成因在源倉庫：`packages/sdk/package.json` 與 `packages/mcp/package.json` 的 `files` 字段
   未包含 `LICENSE`，且 `packages/sdk/LICENSE`、`packages/mcp/LICENSE` 均不存在。

**認定**：上述兩個包的許可狀態在包內不可判定，`SEE LICENSE IN LICENSE` 指向的文件並不存在。
但 SnowLuma LICENSE §1 對 "Software" 的定義為「the SnowLuma source code and assets **in this
repository**」，而 `packages/sdk`、`packages/mcp` 位於該倉庫之內，故二者受同一非商業許可約束。
此為 §1 定義的直接結論。

**本軟件的處理**：

1. 倉庫內不含、不分發上述兩個包的代碼。`node_modules/` 已在 `.gitignore` 中；已跟蹤文件內不包含
   任何原生二進制（`.node` / `.dll` / `.so`），亦不包含 `@snowluma` 路徑下的文件。
2. `npm install` 的 `postinstall` 會運行 `scripts/patch-snowluma-sdk.mjs`，對
   `node_modules/@snowluma/{sdk,mcp}` 的 `dist/**/*.js` 執行一次機械修補（為相對導入補充 `.js`
   擴展名，規避該兩包自身的 ESM 打包缺陷）。該修補僅作用於本機安裝副本，不進入本倉庫；
   SnowLuma 許可 §2(c) 允許為自身非商業使用而修改。**本軟件不修改 SnowLuma 應用本體，
   上述說明僅指對本機 npm 安裝副本進行兼容性修補。**
3. 後續如替換這些依賴，需同步調整客戶端實現與 `postinstall` 修補，避免留下失效的構建步驟。
   `@snowluma/mcp` 的 `catalog.js` 快照屬於再分發其內容，不得提交至本倉庫；
   倉庫根目錄曾跟蹤的 `_snowluma-catalog.json` 已刪除並加入 `.gitignore`。
4. 如需消除上述不確定性，應向 SnowLumaDevs 書面確認 `packages/sdk` 與 `packages/mcp` 所適用的許可。

---

## 三、與 SnowLuma 的關係

### 3.1 獨立關係聲明

qq-bridge 是獨立維護的第三方工具，不是 SnowLuma 的子項目；qq-bridge 與 SnowLuma、DeepSeek、
騰訊 / QQ 之間不存在隸屬、官方合作或背書關係。

### 3.2 互操作性質

本軟件不在倉庫內包含或分發 SnowLuma 的源碼與二進制，僅通過 OneBot v11 協議與其通信。
它會在本機讀取安裝目錄下的 `config/onebot_*.json`，從已有賬號配置中尋找當前可用的接入令牌，
並只將令牌用於連接相應的 OneBot 地址。本軟件不是 SnowLuma 的修改版或衍生版本。

### 3.3 條款對照

SnowLuma 採用源碼可見的非商業許可（[LICENSE](https://github.com/SnowLuma/SnowLuma/blob/main/LICENSE)，
以中文文本為準）。本軟件與其為協議互操作關係，對照如下。**以下為工程層面的判斷，不構成法律意見。**

| 條款 | SnowLuma 的要求 | 本軟件的判斷 |
| --- | --- | --- |
| §2 授權 | 允許為非商業目的使用、運行，以及為自身非商業使用而修改 | 在授權範圍內 |
| §3(d) | 公開發布修改版或衍生版須事先取得書面許可 | 不適用：本軟件不含、不分發其源碼與二進制，非其修改版或衍生版 |
| §4(a) | 禁止商業使用 | 兩項許可分別適用：qq-bridge 自身許可與 SnowLuma 許可均禁止商業使用，不構成相互豁免 |
| §4(b) | 不得基於本軟件開發、發佈或分發另一個項目 | 見 3.4 |

### 3.4 關於 §4(b) 的解釋與不確定性

本軟件注意到該條存在兩種解釋：

- 一種解釋認為，§4(b) 緊接商業限制，且 §1 已將基於本軟件的付費託管、部署、代搭列為商業用途，
  故其意旨在於禁止將商業使用包裝為周邊項目以規避 §4(a)，而非禁止一切互操作工具。
- 另一種解釋更為嚴格，且更具文本依據：§4(a) 已表述為「Commercial Use of the Software **in any
  form** is PROHIBITED」，若採用前一種解釋，§4(b) 將不具獨立適用範圍，與同一許可內部應作一致
  解釋的原則相悖。賦予 §4(b) 獨立含義的正是字面解釋：它是一項不含商業限定語的獨立禁止。

此外，§2 授予的權利為可撤銷（revocable），EULA §8 允許著作權人單方面更新條款。

**本軟件的立場**：不因協議互操作而假定獲得額外授權。使用者在評估公開分發、託管或相關服務時，
應自行核對 SnowLuma 條款，並在需要時聯繫 SnowLumaDevs 確認；本軟件不聲稱已取得額外許可。

### 3.5 EULA §5.4：必須遵守的邊界

> EULA §5.4（以中文文本為準）：「除事先取得著作權人的書面授權外，您僅可為 `LICENSE` 允許的
> 非商業用途，以專有組件隨本軟件提供的形式運行該組件；不得複製、修改、單獨再分發或再許可該組件。
> **將其併入第三方安裝包或 Docker 鏡像、通過自動化腳本部署**，或者將其用於任何商業用途，
> 均須事先取得書面授權。」

據此，本軟件不安裝、不復制、不打包、不自動部署 SnowLuma 及其原生組件，亦不以程序化方式啟動或
結束其進程；僅進行端口探測與狀態查詢，缺失時提示使用者自行經官方渠道獲取並啟動。

該約束已作為設計不變量 L6 記錄於本項目的[安全基線](docs/guides/SECURITY_BASELINE.md)。
原 `start_snowluma` / `stop_snowluma` 工具與 `snowluma.allowProcessControl` 配置項已於 v0.1.5 移除，
並有迴歸斷言（`scripts/test-audit-setup-guards.mjs`）防止回退。

### 3.6 構成本軟件明示排除的使用形態

下列形態將直接落入 SnowLuma §4(a) 的禁止範圍，不因本軟件採用何種許可而改變：

1. 提供付費的託管、部署、代搭或代運營服務，包括以成本價收費；
2. 將本軟件併入任何付費產品或服務；
3. 以收費方式運行本軟件對外提供服務；
4. 將贊助或捐贈與可獲得的服務相綁定。

### 3.7 結論

本軟件的版權許可僅覆蓋本軟件自身的代碼，不對 SnowLuma 授予任何權利，亦不替代使用者依其許可
應承擔的義務。使用者應自行取得 SnowLuma 並遵守其許可。

---

## 四、數據傳輸

本軟件運行時主要有下列網絡出口。部署方應在部署前知悉，並按適用法律與所在平臺規則履行告知義務。

| 目的地 | 傳輸的數據 | 默認 | 關閉方式 |
| --- | --- | --- | --- |
| 本機 DSH（默認 `127.0.0.1:3080`） | 群聊與私聊消息文本、圖片、暱稱、會話上下文 | 啟用 | 不運行 DSH |
| LLM 提供方（經 DSH 調用，默認 `deepseek-official`） | 同上，包含群內其他成員的消息 | 啟用 | 在 DSH 中更換 provider 或 model |
| OneBot 網關（默認 `127.0.0.1:3000/3001`） | 發出的消息與動作參數 | 啟用 | 不接入 QQ |
| `web_search` → DeepSeek 搜索接口（默認）／Bing（回退）；也支持自定義 `webSearch.baseURL` | 搜索關鍵詞，以及 DeepSeek / 自定義搜索端點所需的 API key 請求頭。黑話自學習默認啟用（`slang.autoResearch: true`），會將自群聊提取的詞條作為關鍵詞發出；自定義 `baseURL` 時 API key 也發往該端點 | 啟用 | 不掛載 `mcp-web-search-safe`，或關閉黑話自動研究 |
| `web_fetch` → 公網 URL | 被抓取的頁面地址（由模型決定，可能來自聊天內容中的線索） | 啟用 | 不掛載 `mcp-web-search-safe`；`safe-fetch.js` 攔截內網、私有及保留地址 |
| 圖片與表情等媒體 URL → QQ CDN 或其他公網地址 | 媒體地址及下載請求；地址可來自聊天消息或 OneBot 返回數據 | 啟用 | 不發送含媒體的會話，或不接入 QQ |

搜索、網頁與媒體請求的目標和內容可能由模型、聊天消息或自定義配置決定，可能包含群聊中出現的
詞條或線索。部署方可通過搜索服務配置、關閉黑話自動研究及限制媒體輸入控制這些出口。

本軟件不包含遙測、統計或 phone-home 機制。上表描述本軟件運行時的主要網絡出口，
不包括安裝依賴、操作系統或用戶自行啟動的其他服務產生的網絡流量。

---

## 五、使用風險與免責

1. 使用非官方協議工具接入第三方平臺，可能違反該平臺的服務條款並導致賬號受限，風險由使用者承擔。
2. 本軟件將聊天內容交由第三方大語言模型處理，並可能代賬號發言。部署方應僅在
   [RULES.md](RULES.md) 所述白名單與審計機制下運行，不應在未配置白名單的情況下向任意群聊或
   陌生人開放。
3. 部署方應保護控制臺令牌、`config.json` 與 `state/` 的訪問權限，不應將 DSH 或本軟件的端口
   暴露於公網。
4. 本軟件按「現狀」提供，不附帶任何明示或默示擔保。在適用法律允許的最大範圍內，著作權人
   不對使用本軟件所產生的任何後果承擔責任。此條與 `LICENSE` 的 No Liability 條款一致。

---

## 六、聯繫

- 安全漏洞：依 [SECURITY.md](SECURITY.md) 通過 GitHub 私密漏洞上報渠道提交，不得以公開 issue 披露。
- 許可與合規問題：於本倉庫提交 issue。
