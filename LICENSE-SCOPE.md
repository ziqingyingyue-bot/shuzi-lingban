<!-- SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 -->

# 數字靈伴 · 授權範圍（禁止商用）

**數字靈伴禁止商業使用。** 本專案的可獨立分割原創內容、上游衍生代碼與隨包 SnowLuma 運行時，均只允許非商業用途。

## 一、原創獨立內容：PolyForm Noncommercial 1.0.0

下列檔案由本專案原創、未複製或改寫自上游 qq-bridge 或 SnowLuma 官方代碼，且可與衍生代碼清楚分割。其原創內容著作權歸本專案原創作者所有，與上游 qq-bridge 及隨附插件同樣以 **PolyForm Noncommercial License 1.0.0** 提供，**僅限非商業用途**。完整條款見根目錄 [`LICENSE`](LICENSE)；各檔開頭或結尾附有 SPDX 識別 `PolyForm-Noncommercial-1.0.0`。

| 原創內容 | 說明 |
| --- | --- |
| [`LICENSE-SCOPE.md`](LICENSE-SCOPE.md) | 本授權範圍與非商業邊界說明 |
| [`INTRODUCTION.md`](INTRODUCTION.md) | 專案介紹、較高擬人度設計說明與 Cinder 自我介紹 |
| [`INSTALL.md`](INSTALL.md) | 公開安裝渠道、下載驗證、設定、啟動與隱私注意事項 |
| [`ACKNOWLEDGEMENTS.md`](ACKNOWLEDGEMENTS.md) | 原創撰寫的感謝詞、出處整理與原倉庫地址速覽；其中第三方名稱、商標與事實仍歸原權利人 |
| [`vendor/README.md`](vendor/README.md) | 隨包運行時佈局與自建啟動腳本的原創說明 |
| [`docs/THIRD_PARTY_COMPONENTS.md`](docs/THIRD_PARTY_COMPONENTS.md) | 由打包者原創編排的第三方組件清單；各套件名稱、版本與許可資料仍屬各自權利人 |
| [`vendor/snowluma/boot.cmd`](vendor/snowluma/boot.cmd)、[`run-hidden.vbs`](vendor/snowluma/run-hidden.vbs)、[`start-clean.cmd`](vendor/snowluma/start-clean.cmd)、[`start-system-node.cmd`](vendor/snowluma/start-system-node.cmd)、[`startup-snowluma.cmd`](vendor/snowluma/startup-snowluma.cmd)、[`probe-integrity.cmd`](vendor/snowluma/probe-integrity.cmd) | 發布者自建、於本包整理並脫敏的六個便攜啟動／診斷腳本，不屬於 SnowLuma 官方發行檔案 |
| [`vendor/snowluma/config/bootstrap.local.example.cmd`](vendor/snowluma/config/bootstrap.local.example.cmd) | 原創撰寫的空白本機口令模板 |

PolyForm Noncommercial 1.0.0 允許個人研究、實驗、業餘項目、非商業自託管，以及符合條款定義的非商業組織使用；**不允許任何商業用途**。如需商業使用或商業授權，必須事先分別取得相應權利人的書面授權；本專案目前不授予任何商業權利。

## 二、上游原有內容與第三方組件

| 內容 | 原有權利與適用許可 |
| --- | --- |
| [`LICENSE`](LICENSE)、[`NOTICE.md`](NOTICE.md) 及其記載的 qq-bridge 上游代碼、插件、原始文件 | 歸 Derpyu520 及 qq-bridge 貢獻者；依上游原有 PolyForm Noncommercial License 1.0.0，僅限非商業用途。`v0.2.1-r1` 及更早版本沿用其當時的 MIT 許可 |
| `src/**`、`plugins/**`、`dsh/**`、`scripts/**`、`public/**`、`config.example.json`、`package.json`、`package-lock.json`、`README*.md`、`RULES.md` 等上游檔案及本地修改版 | 含上游原代碼或其衍生部分；仍按上游原有許可與聲明處理，不另行改授權 |
| [`roles/README.md`](roles/README.md) 與其他上游示例文檔 | 歸上游權利人，依其原許可；不含任何私有角色卡 |
| [`vendor/snowluma/`](vendor/snowluma) 的官方運行時、`index.mjs`、`package.json`、`release.json`、`client/**`、`native/**`、`EULA.md`、`PRIVACY.md`、`launcher.bat`、`node.exe` 等 | 官方檔案維持原字節；SnowLuma 歸 SnowLumaDevs，依隨附 EULA 與原許可，僅限非商業用途；Node.js 與第三方元件依其各自許可 |
| `vendor/licenses/**`、`vendor/*SHA256SUMS.txt` 等第三方許可與校驗檔 | 依其原有許可或事實資料 |
| 第三方 npm 套件（由 `npm ci` 自公共登錄檔還原） | 各套件依其自身 MIT／ISC／BSD 等原許可；不得因個別依賴較寬鬆而將整體專案用於商業用途 |

## 三、使用邊界

- **禁止商用**：不得將本專案或其原創、上游衍生部分用於收費產品、付費託管、代搭、代營運、商業內部部署或其他商業用途。具體範圍以根目錄 [`LICENSE`](LICENSE) 與 SnowLuma [`EULA.md`](vendor/snowluma/EULA.md) 為準。
- **允許非商業使用與研究**：可在許可範圍內學習、修改與非商業分享；再散佈時須保留原有著作權、許可條款與 Required Notice，不得移除或改寫授權聲明。
- **第三方原有權利不變**：第三方組件仍依其原許可；本專案不對其重新授權，也不以其較寬鬆的原許可取代本專案的非商業限制。
- 本文件是授權範圍整理，不構成法律意見；完整條款以 [`LICENSE`](LICENSE) 原文為準。
