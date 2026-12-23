# 2026-10-31 未關閉 issues 核查

核查起點為 `dev` 的 `4c9f0b6`，覆蓋當時全部 62 個未關閉 issues 的正文、討論及相關 PR 狀態。
本輪最終交付分支為 `fix-a/dev`，以下狀態指該分支的代碼與迴歸結論，不代表這些改動已發佈到 `main`。
按維護者確認的分組處理 A、B、C1；C2 已關閉，C3 僅關閉 #96/#21、#81 擱置，C4 保持不變。
功能建議、環境報告和無法復現的上游問題保留各自結論。

## 逐項結果

| Issue | 狀態 | 核查結論與依據 |
| --- | --- | --- |
| [#129](https://github.com/Derpyu520/qq-bridge/issues/129) | 討論 | 人格提示詞分享；角色卡和注入節奏已有功能，社區內容討論仍開放 |
| [#117](https://github.com/Derpyu520/qq-bridge/issues/117) | 已有修復 | 喚醒已注入完整角色卡，PR #100/#118 已合併；`test-role-injection-cadence.mjs` 覆蓋首次、換卡、重建會話與節奏 |
| [#116](https://github.com/Derpyu520/qq-bridge/issues/116) | 保持設計 | 研究結果只補解釋，轉正需管理員審核；符合 `RULES.md`，不能把模型的 confirmed 當成人工授權 |
| [#115](https://github.com/Derpyu520/qq-bridge/issues/115) | 本輪修復 | 移除控制臺、自愈、發現診斷和默認語音 CLI 輸出中的令牌片段 |
| [#114](https://github.com/Derpyu520/qq-bridge/issues/114) | 本輪修復 | 成功喚醒後清除限頻補發計時器，避免重複開回合 |
| [#113](https://github.com/Derpyu520/qq-bridge/issues/113) | 本輪修復 | 機器人發送記錄不再標為管理員，管理員身份仍由真實發送者判定 |
| [#112](https://github.com/Derpyu520/qq-bridge/issues/112) | 已有修復 | 可選的本地 `VOICE.md` 已有存在性檢查；前輪乾淨 CI 已通過完整套件 |
| [#111](https://github.com/Derpyu520/qq-bridge/issues/111) | 環境排障 | 保留 fake-ip 地址拒絕，新增明確診斷與真實 DNS 配置指引，見安裝指南；與 #40 相同 |
| [#110](https://github.com/Derpyu520/qq-bridge/issues/110) | 本輪修復 | 憑據讀取失敗不再永久緩存 null；缺失、損壞後修復文件即可重新探測 |
| [#109](https://github.com/Derpyu520/qq-bridge/issues/109) | 本輪修復 | 已讀狀態不再吞掉忙碌期間積壓的私聊、@、點名與拍一拍喚醒；普通概率喚醒仍可按水位跳過 |
| [#107](https://github.com/Derpyu520/qq-bridge/issues/107) | 本輪修復 | 非管理員斜槓命令靜默忽略；可用 `ignore.sendQQ` 按發送者過濾，管理員不受忽略名單影響 |
| [#106](https://github.com/Derpyu520/qq-bridge/issues/106) | 功能建議 | 第三方 MCP 授權尚未實現；當前三個命名空間的白名單是明確安全邊界 |
| [#105](https://github.com/Derpyu520/qq-bridge/issues/105) | 需復現 | 騰訊官方 bot 的工具掛載問題涉及額外適配；現有 OneBot 夾具不足以證明該部署可用，需對應預設與註冊清單 |
| [#104](https://github.com/Derpyu520/qq-bridge/issues/104) | 本輪修復 | 回合錯誤保留本地診斷；二代不自動把上游錯誤發往群聊，其他模式使用通用提示並節流 |
| [#102](https://github.com/Derpyu520/qq-bridge/issues/102) | 項目分享 | 第三方啟動器；不屬於本倉庫故障，本輪未引入自動啟停外部程序 |
| [#101](https://github.com/Derpyu520/qq-bridge/issues/101) | 使用諮詢 | 無故障復現內容；賬號風險不能通過橋接代碼保證消除 |
| [#97](https://github.com/Derpyu520/qq-bridge/issues/97) | 需上游復現 | 插件註冊表與 RPC 作用域不一致的報告尚無本倉庫隔離復現；補安裝上下文核對指引，保留預設 fail-closed |
| [#96](https://github.com/Derpyu520/qq-bridge/issues/96) | 按維護者要求關閉 | 沒有正文、版本與日誌，不將關閉視作已復現或代碼修復 |
| [#94](https://github.com/Derpyu520/qq-bridge/issues/94) | 兼容性諮詢 | TIM 沒有可驗證復現，當前依賴 QQ/SnowLuma 的支持範圍，未宣稱 TIM 可用 |
| [#92](https://github.com/Derpyu520/qq-bridge/issues/92) | 功能建議 | 管理員與群聊並行使用不同模式需要路由設計，尚未接入生產鏈路 |
| [#91](https://github.com/Derpyu520/qq-bridge/issues/91) | 環境排障 | `js-yaml` 已在依賴與鎖文件聲明；補充源碼包需要先運行 `npm install` 的排障說明 |
| [#90](https://github.com/Derpyu520/qq-bridge/issues/90) | 本輪修復 | 為帶有效令牌的 owner 私聊開放有限媒體路由，仍檢查目標白名單；其他會話、模式和管理端點均不放行 |
| [#81](https://github.com/Derpyu520/qq-bridge/issues/81) | 按維護者要求擱置 | 不繼續復現或改動該部署問題，保留 issue 開放 |
| [#80](https://github.com/Derpyu520/qq-bridge/issues/80) | 補充修復 | PR #78 已覆蓋二代結構淨化，本輪補齊一代/普通聊天的文本與暱稱拼裝；不把淨化視為提示注入的完整防線 |
| [#77](https://github.com/Derpyu520/qq-bridge/issues/77) | 環境已定位 | 原帖最終討論確認安裝與服務運行用戶不同，導致 `DSH_HOME` 不同；已補指南，不再按 npm 全面不兼容定性 |
| [#75](https://github.com/Derpyu520/qq-bridge/issues/75) | 項目分享 | lite 後端 fork 的體驗與功能分享；未整體合入 |
| [#72](https://github.com/Derpyu520/qq-bridge/issues/72) | 功能建議 | provider 格式錯誤後改變上下文補跑尚未實現；自動重試會增加成本和重複副作用，需要單獨設計 |
| [#71](https://github.com/Derpyu520/qq-bridge/issues/71) | 本輪修復 | 關閉端點跟隨時，僅接受與所配置 HTTP/WS 地址分別匹配的令牌，避免跨實例串憑據 |
| [#70](https://github.com/Derpyu520/qq-bridge/issues/70) | 本輪修復 | 喚醒常見別名顯式規範化；未知鍵、衝突鍵和無意義的 keyword 布爾值明確失敗 |
| [#69](https://github.com/Derpyu520/qq-bridge/issues/69) | 功能清單 | 衍生模塊提案；其中參數容錯見 #66，其餘未整體合入 |
| [#68](https://github.com/Derpyu520/qq-bridge/issues/68) | 功能建議 | QQ 文件收發未實現；保持當前不暴露文件上傳下載的工具邊界 |
| [#67](https://github.com/Derpyu520/qq-bridge/issues/67) | 功能建議 | 輸入狀態寬限窗口未實現，現有等待邏輯不等同正在打字檢測 |
| [#66](https://github.com/Derpyu520/qq-bridge/issues/66) | 本輪修復 | 工具 schema 改為嚴格校驗，未知參數不再靜默丟棄；受支持別名顯式聲明並納入會話邊界檢查 |
| [#64](https://github.com/Derpyu520/qq-bridge/issues/64) | 擴展分享 | 控制臺、ComfyUI 與語音擴展候選，未整體合入 |
| [#61](https://github.com/Derpyu520/qq-bridge/issues/61) | 已有修復 | 活躍預設中已移除失效 cwd 變量；`DSH_021_ADAPTATION.md` 與預設迴歸覆蓋 |
| [#59](https://github.com/Derpyu520/qq-bridge/issues/59) | 功能建議 | 實時 TTS/音色克隆未實現；現有語音發送只使用語音庫 |
| [#58](https://github.com/Derpyu520/qq-bridge/issues/58) | 功能建議 | macOS/NapCat PR #65 已關閉且未合併，當前仍以 Windows 為支持範圍 |
| [#56](https://github.com/Derpyu520/qq-bridge/issues/56) | 已有修復並補充 | PR #63 已實現端點發現和 rebind；本輪補自動發現關閉開關及離線驗證 |
| [#55](https://github.com/Derpyu520/qq-bridge/issues/55) | 已有修復 | 不支持的思考強度已可去字段重試，保持配置 provider/model；本輪新增可執行迴歸證明 |
| [#54](https://github.com/Derpyu520/qq-bridge/issues/54) | 本輪修復 | ACL 改為先授權、再斷繼承、最後移除寬鬆授權；失敗與空 DACL 不再判成功，手動命令同步順序 |
| [#53](https://github.com/Derpyu520/qq-bridge/issues/53) | 項目分享 | 衍生版貢獻徵詢，現有部分能力有獨立實現，未整體合入該 fork |
| [#52](https://github.com/Derpyu520/qq-bridge/issues/52) | 主要適配已覆蓋 | 桌面版隨機端口與失效 cwd 變量已有對應修復；不據此宣稱所有安裝形態已實測 |
| [#42](https://github.com/Derpyu520/qq-bridge/issues/42) | 已有修復 | `isSilentMarker()` 已在各模式的轉發分流前統一處理，closed-agent 純靜默標記也不會自動外發 |
| [#40](https://github.com/Derpyu520/qq-bridge/issues/40) | 環境排障 | 與 #111 同類 fake-ip/DNS 衝突；補診斷與配置指引，保留 SSRF 防護 |
| [#39](https://github.com/Derpyu520/qq-bridge/issues/39) | 已有修復 | 失效 cwd 變量已移除，與 #61 相同 |
| [#38](https://github.com/Derpyu520/qq-bridge/issues/38) | 功能分享 | 喚醒、跨會話摘要、ASR 等組合提案，未整體合入 |
| [#35](https://github.com/Derpyu520/qq-bridge/issues/35) | 功能建議 | 可選 Pi 後端尚未實現，不屬於當前 DSH 橋接回歸 |
| [#34](https://github.com/Derpyu520/qq-bridge/issues/34) | 主要原因已有修復 | 討論後段定位桌面版端口變化，對應 #56；其他截圖中的異常仍需具體日誌區分 |
| [#32](https://github.com/Derpyu520/qq-bridge/issues/32) | 已有修復 | 會話退役有有界超時，控制流關閉與失敗取消均有 `test-audit-protocol.mjs` 覆蓋 |
| [#31](https://github.com/Derpyu520/qq-bridge/issues/31) | 討論 | 實時 TTS 與自主交流體驗，未作為本輪故障修復擴展後端 |
| [#29](https://github.com/Derpyu520/qq-bridge/issues/29) | 已有修復 | 喚醒提示明確機器人暱稱和身份，`test-issue-regressions.mjs` 覆蓋 |
| [#27](https://github.com/Derpyu520/qq-bridge/issues/27) | 功能建議 | 多 QQ 通道共享一個 DSH 上下文尚未實現，當前繼續逐會話隔離 |
| [#26](https://github.com/Derpyu520/qq-bridge/issues/26) | 已有修復 | 回合外事件不再永久建忙 collector，租約和結束幀迴歸已覆蓋 |
| [#23](https://github.com/Derpyu520/qq-bridge/issues/23) | 已有修復 | 與 #11/#26 同類，已有 collector 生命週期和判忙迴歸 |
| [#21](https://github.com/Derpyu520/qq-bridge/issues/21) | 按維護者要求關閉 | 無正文，不將關閉視作已復現或代碼修復 |
| [#20](https://github.com/Derpyu520/qq-bridge/issues/20) | 項目分享 | 忙態故障已有獨立修復；共享記憶、快照等額外能力未整體合入 |
| [#19](https://github.com/Derpyu520/qq-bridge/issues/19) | 已有修復並補充 | HTTP/WS 獨立令牌、重連與忙態已有實現；本輪補 #71 地址綁定和離線令牌配對迴歸 |
| [#17](https://github.com/Derpyu520/qq-bridge/issues/17) | 已有修復 | 搜索已優先 DeepSeek，RSS 作為兜底；空結果診斷和緩存已有迴歸，服務端真實可用性仍依賴外部網絡 |
| [#15](https://github.com/Derpyu520/qq-bridge/issues/15) | 功能建議 | 騰訊官方 QQ bot 協議適配未實現，不能把現有 OneBot v11 接口視為直接支持 |
| [#11](https://github.com/Derpyu520/qq-bridge/issues/11) | 已有修復 | 回合起始時間、租約與 collector 生命週期修復已由 `test-issue-regressions.mjs` 等覆蓋 |
| [#9](https://github.com/Derpyu520/qq-bridge/issues/9) | 本輪文檔修復 | 補齊 DSH 0.1.2～0.1.4 的 persona schema 不兼容說明和歷史版本範圍 |
| [#3](https://github.com/Derpyu520/qq-bridge/issues/3) | 已有修復 | 當前客戶端已使用 Cookie、斜槓 RPC 和 remote.mux；舊協議與歷史標籤範圍已有明確說明 |

## 驗證與限制

本輪新增橋接、MCP 與運行時三組隔離迴歸，並納入 `npm run test:audit`。
離線套件不枚舉本機 DSH 安裝包，避免宿主機包規模影響測試時限；工具權限和預設的離線斷言繼續執行，
升級 DSH 後仍應單獨運行 `npm run scan:tool-names` 對賬實際工具名。
憑據、服務端、令牌與 ACL 都由測試夾具模擬；未對用戶機器執行真實 ACL 收緊、DSH 升降級或 QQ 發送。
完整離線套件結果為 `Audit suite: 54/54 scripts passed.`；橋接跟進 16 組、MCP 跟進 14 組、
運行時跟進 11 組全部通過。129 個 JS/MJS/CJS 文件語法、9 個 JSON 解析和默認規則隱私掃描通過。
遠端 CI 以 `fix-a/dev` 對應提交的運行結果為準。

維護者指定的關閉範圍共 35 條：A 組 15 條、B 組 6 條、C1 組 12 條，以及 #96/#21。
在修復提交併完成驗證後執行關閉；C2 保持已關閉，其他條目不在本輪關閉範圍。

本輪保留 #97/#105 等待對應部署資料；#81 擱置。#96/#21 僅按維護者要求關閉，
沒有因其他測試通過而標記為已修復。C4 功能建議保持各自範圍，未以放開私有地址、
跨群令牌或本地工具權限來繞過當前邊界。
