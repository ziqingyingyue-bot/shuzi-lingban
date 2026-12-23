<!-- SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 -->

# vendor 目錄說明

本目錄隨「數字靈伴」（基於 qq-bridge 的本地改版）發佈副本提供第三方運行時及其許可文件，不由 qq-bridge 上游項目或 SnowLumaDevs 背書。

- `snowluma/`：SnowLuma 運行時 `2.4.2`（win32-x64）。官方文件按原發行清單逐字節保留；`boot.cmd`、`run-hidden.vbs`、`start-clean.cmd`、`start-system-node.cmd`、`startup-snowluma.cmd`、`probe-integrity.cmd` 為發佈者自建配套腳本的脫敏便攜版；`config/bootstrap.local.example.cmd` 為本地口令模板。
- `licenses/Node.js-LICENSE.txt`：隨附 `snowluma/node.exe`（Node.js `24.22.1`）的許可與第三方聲明。
- `SnowLuma-v2.4.2-SHA256SUMS.txt`：`snowluma/` 下隨包文件的 SHA-256 清單。
- `Node.js-v24.22.1-LICENSE.sha256`：Node.js 許可全文的 SHA-256。

首次運行前請閱讀 [`snowluma/EULA.md`](snowluma/EULA.md)，不要把真實配置、賬號數據、日誌或口令提交或上傳。

## 啟動腳本怎麼選

- `snowluma/start-clean.cmd`：使用隨包 `node.exe`（Node.js `24.22.1`），將臨時目錄指向 `snowluma/.tmp/` 並啟動 `index.mjs`；適合先驗證隨包運行時。
- `snowluma/start-system-node.cmd`：使用系統 `PATH` 中的 Node.js，啟動前檢查版本與重複監聽；WebUI 初始口令通過環境變量 `SNOWLUMA_WEBUI_BOOTSTRAP_PASSWORD` 或本機未入庫的 `snowluma/config/bootstrap.local.cmd` 提供，模板為 `bootstrap.local.example.cmd`。
- `snowluma/boot.cmd` → `run-hidden.vbs` → `start-system-node.cmd`：通過 Windows Script Host 隱藏窗口啟動，便於無人值守運行。
- `snowluma/startup-snowluma.cmd`：登錄後等待約 30 秒再調用 `start-system-node.cmd`，給 QQ 客戶端留出啟動時間。
- `snowluma/probe-integrity.cmd`：只在本機排障時使用，生成的 `integrity-probe.txt` 包含系統身份信息，已被忽略規則排除。

以上腳本未在打包過程中實際啟動（以免連接真實賬號或寫入數據）；首次運行後生成的 `config/`、`data/`、`logs/`、`.tmp/` 與日誌均由使用者本機持有，不屬於發佈包。
