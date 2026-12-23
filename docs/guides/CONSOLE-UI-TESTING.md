# 控制臺離線預覽與迴歸測試

這些腳本只讀取控制臺 HTML，使用內存中的演示數據模擬 API。不會加載項目入口、配置文件、真實 state，也不會連接 QQ 或 DSH。重啟、清空、發送消息等按鈕只改變內存或返回模擬結果。

## 啟動預覽

在項目根目錄執行：

```sh
npm run preview:console          # 等價於 node scripts/console-ui-fixture.mjs
```

瀏覽器訪問 `http://127.0.0.1:4173`。寫請求會打印到終端，也可以訪問 `/__fixture/requests` 查看記錄。服務只監聽 loopback 地址。按 `Ctrl+C` 退出，演示數據隨之丟棄。

可用選項：

```sh
node scripts/console-ui-fixture.mjs --port=4174
node scripts/console-ui-fixture.mjs --original --port=4174
node scripts/console-ui-fixture.mjs --html=path/to/console.html
```

`--original` 讀取 `scripts/fixtures/console.before.html`（改造前的原版，隨倉庫保留），僅用於對照預覽；正常預覽讀取 `public/console.html`。

## 瀏覽器迴歸

```sh
npm run test:console-ui          # 等價於 node scripts/test-console-ui.mjs
node scripts/test-console-ui.mjs --artifacts=docs/ui-verification
```

腳本需要 Playwright 模塊，優先使用項目內安裝的 `playwright`。Windows 上會優先使用已安裝的 Chrome / Edge，省去額外下載瀏覽器；未找到本機瀏覽器時使用 Playwright 的 Chromium。可安裝 Playwright 及其瀏覽器，或通過以下環境變量指定：

- `PLAYWRIGHT_MODULE`：Playwright 模塊目錄（例如 `npm install --no-save playwright` 後指向 `node_modules/playwright`）。
- `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`：Chromium / Chrome 可執行文件。

測試自行啟動隨機端口的 fixture，並在退出時關閉瀏覽器和服務。瀏覽器請求被限制到該 fixture 的 origin，外部請求會被阻止並使檢查失敗。

覆蓋範圍：

- 改造前 225 個元素 ID 保留，DOM ID 唯一。
- 十個導航視圖及切換後草稿保留，跨越實際的 3 秒狀態輪詢。
- 模式及預設、角色創建與切換、靜默模式、白名單、安全設置。
- 二代配置上下兩個保存按鈕的完整 payload，時間單位、零值、工具開關、暫停及恢復。
- 一代社交參數與會話階段。
- 黑話添加、搜索、標籤切換、確認對話框與學習參數。
- 測試消息、AI 提醒僅發送到 mock API。
- 原有 24 次寫請求與改造前的 API payload 基線逐項比較；二代配置僅剝離新增的 `sendVoice` 字段，並先獨立斷言其默認值。
- ACL「重新檢測」請求與語音開關雙向保存獨立驗證，不寫入歷史基線。
- 手機 390px 與平板 768px 下十個視圖沒有頁面級橫向溢出。
- 深色模式：切換生效、寫入 `localStorage`、刷新後保持、`aria-pressed` 與 `color-scheme` 同步、正文對比度 ≥ 7:1、深色下 390 / 768px 無橫向溢出。
- 未做選擇時跟隨系統 `prefers-color-scheme`。
- `prefers-reduced-motion: reduce` 下關閉背景動效、頁面切換動畫與過渡。
- 人格管理全流程：新建 → 點列表載入編輯（內容回填、按鈕切到「保存修改」）→ 保存修改 → 改名保存（先重命名再保存）→ 刪除（確認框自動接受），每步都斷言列表隨之更新。
- 仿真提示詞：默認可查看且只讀、解鎖後可編輯、保存後回到只讀並提示「需重啟 DSH」。
- 思考強度：檔位來自 DSH 公佈的能力（含適配器自定義檔位）、默認 max，可切換保存；另有「不指定（跟隨模型）」，並斷言頁面明示會連帶修改 DSH 全局默認。
- 無 JavaScript 錯誤、未知 API 或外部網絡請求。

新增的控制臺 API 都已在 `console-ui-fixture.mjs` 裡 mock；**改動控制臺時若加了新接口，必須同步補 mock**，否則本套件會在「未知 API」這一項失敗。

`--artifacts` 會保存檢查結果 JSON、模擬寫請求記錄和桌面 / 手機截圖（淺色與深色各一組），截圖時會靜止動畫以保證可復現。默認不生成額外文件。

## 基線說明

`console-ui-legacy-ids.json` 保存改造前的 225 個元素 ID。`console-ui-contracts.json` 來自原控制臺在相同 fixture 中執行相同操作後的 24 次寫請求，包含二代配置的完整嵌套參數。

新增的 `sendVoice` 在歷史基線比較前斷言為默認 `true`，比較時僅移除這一字段；
隨後另測 `false → true` 兩次保存，並嚴格比較其餘完整配置。ACL「重新檢測」也在基線比較後獨立驗證。

只有後端契約經過明確調整時才更新基線。`scripts/fixtures/console.before.html` 是改造前的原版控制臺（通常無需改動），重錄時運行：

```sh
node scripts/test-console-ui.mjs --original --record-baseline
```

普通迴歸不依賴 `console.before.html`。不要用真實的 `test-console.mjs` 替代本腳本：那個腳本可能向真實 QQ 發送消息。

此迴歸驗證前端行為和提交契約，不能替代真實 QQ / DSH 集成測試。
