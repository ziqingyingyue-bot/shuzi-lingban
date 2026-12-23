# 參與貢獻

先把兩件事說在前面：**這個項目只在 Windows 上跑**，**維護者通常會直接把改動提交到 `dev`**。
後者會影響你怎麼提 PR，所以第 4 節請讀完。

## 1. 環境

| 需要 | 版本 | 說明 |
| --- | --- | --- |
| Windows | 10 / 11 | 大量依賴 Windows 的 ACL、控制臺編碼與進程行為；Linux / macOS 不在支持範圍 |
| Node.js | **>= 22.13** | 見 `package.json` 的 `engines`；與 DSH 0.2.2 同機部署需 >= 24.9 |
| npm | 隨 Node | 倉庫帶 `package-lock.json`，請用它鎖定版本 |

## 2. 本地跑起來

```bat
git clone https://github.com/Derpyu520/qq-bridge.git
cd qq-bridge
npm install
npm run test:audit
```

⚠️ **不要用 `npm ci --ignore-scripts`**。`postinstall` 會跑 `scripts/patch-snowluma-sdk.mjs`，
給 `@snowluma/sdk` 的相對導入補 `.js` 擴展名（這兩個上游包自己的 ESM 打包有問題）。
跳過它，`test-snowluma-upstream-health.mjs` 會穩定失敗——那是預期行為，不是你的改動壞了。

## 3. 測試

| 命令 | 環境要求 | 說明 |
| --- | --- | --- |
| `npm run test:audit` | 離線，無需 QQ / DSH | **提 PR 前必須跑**。fixtures + mock，不碰真實賬號 |
| `npm run privacy-scan` | 無需額外環境 | 掃入庫文件裡的 token、本機路徑、真實 QQ 號/群號（CI 會跑） |
| `npm run privacy-scan:history` | 需要完整 clone | 追加掃描全部 git 歷史（發佈前必跑，歷史未清理時會報出已知洩漏） |
| `npm run verify:adaptation` | **需要活的 DSH** | DSH 協議適配對賬（含活體回合），CI 裡跑不了 |
| `npm run test:mcp-servers` | 離線 | 三個 MCP server 的工具清單 |
| `node src/self-test.js` | 僅需 DSH 在線 | DSH 會話、prompt 與事件流；不驗證 QQ / SnowLuma 收發 |

`privacy-scan` 的規則文件 `scripts/privacy-rules.json` **不進倉庫**（它本身會記錄敏感判斷依據）。
沒有它時掃描只走內置默認規則；乾淨 clone 上應當**直接通過**（內置規則已把測試夾具與文檔佔位符排除）。
如果本機補了 `privacy-rules.json`（含你自己的真實 QQ 號/路徑），掃描會在內置默認規則之上追加你的本地規則。

## 4. 提交 PR

**一個 PR 只做一件事。** 把 12 個不相關的修復塞進一個 PR，評審成本會高到沒人看得完。
**PR 的目標分支是 `dev`**（見第 5 節的分支模型）；`main` 只在發佈時從 `dev` 合併。

PR 裡請寫清楚：

1. **改了什麼、為什麼**（貼 issue 號更好）；
2. **怎麼驗證的**——貼 `npm run test:audit` 最後那行 `Audit suite: N/N scripts passed.`；
3. 有沒有**行為變更**（配置項、工具名、端點、默認值）；有的話同步改 README / `docs/`。

新增行為請帶回歸腳本，並把它加進 `scripts/test-audit.mjs` 的清單——**不加進去的測試等於不存在**，
因為沒人會記得手動跑它。

**不要提交**：真實 QQ 號 / 群號 / 暱稱、任何 token 或密鑰、本機絕對路徑、`state/`、`node_modules/`。
`privacy-scan` 會攔一部分，但它不是萬能網。

## 5. 維護者的合併方式（據實說明）

本倉庫分兩條線：`main` 是**正式發佈線**，只收經過驗證的版本；`dev` 是**測試 / 開發線**，
持續更新、隨時提交，正常狀態下**領先** `main`。發佈時才把 `dev` 合入 `main`，所以兩條線可能
短暫同步，但 `dev` 不應落後於 `main`。由此：

- 維護者的日常改動**直接提交到 `dev`**；
- **外部貢獻者的 PR 一律以 `dev` 為目標分支**（提向 `main` 的 PR 會被改指向 `dev`）；
- 你的 PR **可能直接合並**，也可能被**參考後重新實現**，還可能在 `dev` 裡已經修好了；
- 以上三種情況都會在 PR 裡回覆說明，不會讓你乾等；
- 如果 `dev` 裡已包含等價修復，維護者會指出對應的提交併關閉 PR——**這不代表你的工作沒價值**，
  通常只是兩條線同時撞上了同一個問題。

想用正式發佈版就待在 `main`（`git clone` 默認拿到的就是它）；想跟最新改動就切到 `dev`
（測試線，**不保證穩定**）。

## 6. 許可

提交 PR 即表示你同意你的貢獻按本倉庫的
[PolyForm Noncommercial 1.0.0](LICENSE) 發佈（許可範圍與第三方組件聲明見 [NOTICE.md](NOTICE.md)）。

如果你不能接受這一點（例如你的僱主對該代碼有 CLA 或再許可要求），**請先開 issue 討論**，
不要直接提 PR。

## 7. 安全

**不要用公開 issue 報漏洞。** 走 [SECURITY.md](SECURITY.md) 裡的私密上報渠道。
