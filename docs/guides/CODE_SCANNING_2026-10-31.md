# Code scanning 核查（2026-10-31）

核查對象：GitHub CodeQL 在 `main`、提交 `17c5313` 上報告的 **14 條 open 告警**。以下風險判斷來自實際代碼與調用邊界，不直接以掃描等級代替可利用性判斷。

## 處理結論

| 告警 | 掃描等級 | 實際情況 | 本地處理 |
| --- | --- | --- | --- |
| [#3](https://github.com/Derpyu520/qq-bridge/security/code-scanning/3)～[#7](https://github.com/Derpyu520/qq-bridge/security/code-scanning/7)：定時器資源耗盡 | High，共 5 條 | 值得修復。部分配置只有下限，沒有有限數與上限校驗；超出 Node 定時器範圍時會退化為約 1ms，週期任務可能反覆觸發。主要來源是本地配置及管理員接口，不是任意群聊直接指定延遲。 | 在實際調度點限幅；普通延遲上限 24 小時，批量喚醒上限 1 小時；週期任務保留最小間隔。 |
| [#9](https://github.com/Derpyu520/qq-bridge/security/code-scanning/9)、[#10](https://github.com/Derpyu520/qq-bridge/security/code-scanning/10)：命令行注入 | Critical，共 2 條 | 應收緊配置邊界。管理員 HTTP 接口可以修改 `voice.ffmpegPath`，但該接口已有控制臺鑑權，AI 令牌不可訪問；底層使用 `spawn(program, args)`，沒有 shell 拼接。現有證據不足以認定為群聊可觸發的遠程命令注入。 | HTTP 提交 `voice.ffmpegPath` 返回 400，整次修改不落盤；程序路徑只接受本地配置或環境變量，其他語音設置仍可保存。 |
| [#11](https://github.com/Derpyu520/qq-bridge/security/code-scanning/11)：錯誤信息洩露 | Medium，1 條 | 值得加固。多條異常消息直接進入 HTTP 響應，可能包含本機路徑或上游詳情；未發現群聊直接讀取原始堆棧或本機日誌的接口。 | 動態 5xx 錯誤改為固定提示，詳情保留在本機日誌；保留 4xx 校驗提示、受控的 503 狀態說明。 |
| [#1](https://github.com/Derpyu520/qq-bridge/security/code-scanning/1)、[#2](https://github.com/Derpyu520/qq-bridge/security/code-scanning/2)：敏感日誌 | High，共 2 條 | 測試語境誤報。實際打印的是無令牌請求的數字 HTTP 狀態碼，沒有打印令牌或響應正文。 | 去掉斷言的動態狀態碼附加日誌，保留原斷言。 |
| [#12](https://github.com/Derpyu520/qq-bridge/security/code-scanning/12)～[#14](https://github.com/Derpyu520/qq-bridge/security/code-scanning/14)：HTML 過濾正則 | High，共 3 條 | 測試語境誤報。正則用於提取本地 HTML 中的腳本做語法檢查，不承擔不可信 HTML 的安全過濾。 | 提取正則增加大小寫兼容，支持大寫 `SCRIPT` 標籤。 |
| [#8](https://github.com/Derpyu520/qq-bridge/security/code-scanning/8)：URL 子串校驗 | High，1 條 | 僅存在於媒體測試的模擬抓取器，生產請求另經 SSRF 防護；不是生產域名校驗漏洞。 | 模擬抓取器改為解析 URL 並精確比較 `hostname`，消除含糊匹配。 |

## 驗證與行為變化

新增離線迴歸 [`test-code-scanning-boundaries.mjs`](../../scripts/test-code-scanning-boundaries.mjs)，已加入 `npm run test:audit`，覆蓋：

- 正常配置默認值，以及超大數、非有限數、非法字符串和遞歸定時調度。
- 臨時 HTTP 服務拒絕修改可執行路徑，且保留本地設置與其他可編輯的語音選項。
- 動態 5xx 與嵌套轉發預覽中的異常不向客戶端返回路徑或堆棧，診斷詳情仍可從本機脫敏日誌查看。
- 校驗提示、DSH 離線提示、語音限流的 429 重試說明，以及發送失敗後的額度回滾仍然有效。

驗證結果（當輪）：`npm run test:audit` **55/55 個腳本通過**；語法檢查、`git diff --check` 與工作樹隱私掃描（含新增文件）通過。

本輪會改變四項行為：超範圍延遲被收斂（零值仍沿用原默認間隔）；HTTP 不再接受 `ffmpegPath` 字段；動態 5xx 與嵌套預覽異常詳情需查 `state/bridge.log`；語音超頻明確返回 429。未連接真實 QQ / DSH，也未向任何會話發送消息。

## 掃描狀態

本記錄覆蓋本輪 `dev` 修復，未手動 dismiss GitHub 告警。離線迴歸不能替代 CodeQL 復掃；需在 `dev` 上驗證掃描結果，正式發佈到 `main` 後再確認其告警狀態。

若掃描仍報告測試腳本或受控管理員配置，需繼續核對新結果的數據流，再決定修正或按實際原因標記，不能僅為了清零告警批量忽略。

## 後續複核（2026-11-01）

發佈 PR 復掃新增 #15，仍指向 `sleep()` 的自定義限幅輔助函數。確認所有延遲均經
`boundedTimerDelay()` 限制為有限範圍，且異常值迴歸覆蓋後，已按證據單獨標記為誤報；
未做批量 dismiss。`v0.2.1-r2` 發佈前離線迴歸為 57/57，PR 與 `main` 的 CI、CodeQL 均通過。
