# 安全策略

qq-bridge 會接觸本機 OneBot 接入令牌、DSH 會話 Cookie 與控制臺令牌，
並把群聊內容交給大模型處理。**請按"能讀你賬號"的標準對待本程序的任何權限缺口。**

---

## 報告漏洞

**不要在本倉庫公開 issue 裡貼漏洞細節、可用 PoC、token 或真實 QQ 號/群號。**

請用 GitHub 的私密漏洞上報：

> <https://github.com/Derpyu520/qq-bridge/security/advisories/new>

在這個頁面裡寫清楚：影響版本、復現步驟、影響面（能讀到什麼/能做什麼）、以及你建議的修法（如果有）。
不要求你先寫好補丁。

如果你不確定某個問題算不算漏洞，**也走這個渠道問**，比開公開 issue 好。

## 響應方式（據實說明）

這是一個單人維護的項目。**沒有 SLA、沒有 72 小時承諾**。承諾只有一條：
只要報告有效，修完之後會在 release notes 裡寫明，並在 advisory 裡登記你的貢獻（除非你要求匿名）。

- 受支持版本：**最新一個 release 線**，具體版本以 [GitHub Releases](https://github.com/Derpyu520/qq-bridge/releases) 為準。更早的版本只做"是否受影響"的確認，不單獨發補丁。
- 已公開討論過、上游已有 CVE 的依賴問題：走 Dependabot，不必單獨上報。

---

## 明確在範圍內（In scope）

| 類別 | 例子 |
| --- | --- |
| **憑據洩漏** | token / Cookie / 簽名密鑰出現在日誌、錯誤信息、模型上下文、控制臺響應或返回值裡（CWE-532） |
| **權限提升** | 未帶 `x-agent-token` 的假智能體調用被當成管理端全權（confused deputy）；控制臺鑑權 fail-open |
| **SSRF / 內網探測** | `web_fetch`、`safe-fetch`、`web_search` 能訪問私網/迴環/雲元數據地址，或跟隨重定向繞過校驗 |
| **鐵律 L7 被突破** | QQ 會話的 agent 拿到了本地執行能力（shell / 文件讀寫 / 插件裝載 / 子進程），見 [RULES.md](RULES.md) |
| **越權訪問會話** | 一個群/私聊能讀到另一個會話的消息、記憶或狀態；`/api/status` 之類把 ownerQQ、白名單、其它群活動回給模型 |
| **路徑穿越 / 任意寫** | 語音庫、上傳、控制臺靜態資源、`state/` 寫入相關的路徑處理 |
| **提示注入導致的真實副作用** | 群友一句話就能讓 agent 改配置、繞過白名單、往外發消息或讀本機文件 |
| **依賴供應鏈** | 依賴本身被投毒，或 `postinstall` 補丁被利用（見 [NOTICE.md](NOTICE.md)） |

## 不在範圍內（Out of scope）

- **SnowLuma / QQ 客戶端本身的問題**（注入失敗、閃退、賬號風控）——那是上游項目，請報給 [SnowLuma](https://github.com/SnowLuma/SnowLuma)。
- **錯誤配置白名單，或顯式啟用 `allowAllWhenEmpty`** 導致的不安全開放——這是配置問題，見 [RULES.md](RULES.md)。
- 需要"攻擊者已經能改本機文件/已有管理員權限"才能觸發的場景。
- 缺少安全響應頭、缺少 HTTPS、沒有 `helmet` 之類的加固建議（本程序默認只監聽 `127.0.0.1`）。
- 已由 Dependabot 登記、且**未被本程序實際調用路徑觸達**的依賴告警——歡迎說明為什麼可達，那會升級為有效報告。

---

## 部署側的硬要求（這些不滿足就不是"漏洞"，是誤配）

1. 控制臺令牌、`config.json`、`state/` **不要**放到對 `BUILTIN\Users` 可讀的位置（本程序啟動時會嘗試收緊 ACL，見 `src/state-acl.mjs`）。
2. **白名單必配**。默認空白名單拒絕所有會話；只有顯式設置 `allowAllWhenEmpty: true` 才會在空白名單時開放，該配置應謹慎使用。
3. 不要把 DSH 的控制臺或橋接端口暴露到公網。

---

## English summary

This project handles local OneBot access tokens and DSH session cookies. Please
report security issues **privately** via
[GitHub Security Advisories](https://github.com/Derpyu520/qq-bridge/security/advisories/new) —
never in a public issue, and never with live tokens or real QQ numbers.

In scope: credential leakage, privilege escalation (confused deputy / auth bypass), SSRF, breaking the
"no local execution in QQ sessions" invariant (L7), cross-session data access, path traversal, and
prompt-injection with real side effects. Out of scope: upstream SnowLuma/QQ client bugs, and unsafe
operator configuration such as enabling `allowAllWhenEmpty` or exposing local services publicly.

This is a single-maintainer project: **no SLA**. Valid reports are fixed and credited in release notes.
