<!-- 一個 PR 只做一件事。標題建議用 Conventional Commits：fix: / feat: / docs: / chore: / refactor: -->

## 改了什麼

<!-- 一兩句話說清這個 PR 解決什麼。關聯 issue：#123 -->

## 為什麼

<!-- 現象 / 根因。如果是對某個上游行為變化的適配，寫清是哪個版本、哪條契約變了 -->

## 怎麼驗證的

<!--
必填。至少貼出：
  npm run test:audit
  → Audit suite: N/N scripts passed.

涉及活 DSH / SnowLuma 的改動，額外說明你怎麼實測的（哪個群、哪一步、看到了什麼）。
-->

```
Audit suite: / scripts passed.
```

## 自查

- [ ] 跑過 `npm run test:audit`，結果寫在上面
- [ ] 跑過 `npm run privacy-scan`（沒有新增命中；歷史命中和誤報已逐項說明）
- [ ] 新增行為帶了迴歸腳本，**並已加進 `scripts/test-audit.mjs` 的清單**
- [ ] 沒有提交 token / Cookie / 真實 QQ 號 / 群號 / 本機絕對路徑 / `state/`
- [ ] 行為變更（配置項、工具名、端點、默認值）已同步更新 README 或 `docs/`
- [ ] 沒有繞過 [RULES.md](https://github.com/Derpyu520/qq-bridge/blob/main/RULES.md) 的設計不變量（尤其 L6 / L7）

## 破壞性變更 / 需要使用者做什麼

<!-- 沒有就寫「無」。有的話：要不要重啟 DSH、要不要改 config.json、舊配置還能不能直接用 -->
