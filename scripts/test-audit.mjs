// Safe audit suite: fixtures and mocks only, never production QQ/DSH.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = fileURLToPath(new URL('..', import.meta.url));
const tests = [
  'test-audit-bridge.mjs', 'test-audit-protocol.mjs', 'test-audit-protocol-helpers.mjs',
  'test-audit-security.mjs', 'test-audit-security-mcp.mjs',
  // 網絡、DSH 探測、跨會話資料與發送隊列的邊界迴歸。
  'test-audit-network-boundaries.mjs', 'test-audit-dsh-endpoints.mjs',
  'test-audit-runtime-boundaries.mjs', 'test-audit-session-boundaries.mjs',
  'test-code-scanning-boundaries.mjs',
  // 未關閉 GitHub issues 的確認修復與既有修復證明。
  'test-issue-followup-bridge.mjs', 'test-issue-followup-mcp.mjs', 'test-issue-followup-runtime.mjs',
  'test-audit-setup.mjs', 'test-audit-setup-guards.mjs',
  // DSH 會話隊列（inbox 投影）解析：0.2.0 把隊列從 control baseline 的
  // `value.queues[<id>]` 挪進了 `value.projections[<id>].values.inbox`。
  // 認錯形狀的後果不是"少清幾條"，而是**每一次退役會話都拋錯**、舊任務繼續跑，
  // 且只留下一行日誌 —— 必須有登記期斷言釘住（活 DSH 側的實測見
  // scripts/test-dsh-session-retire.mjs）。
  'test-dsh-inbox-projection.mjs',
  // 活體適配驗證自身的離線協議迴歸：必要端點不能假通過，超時後必須停止並歸檔。
  'test-adaptation-probes.mjs',
  'test-md-to-plain.mjs', 'test-slang-learn.mjs', 'test-mux-reconnect.mjs',
  // restart.bat 只能停止經鎖/PID 驗證的本實例，不能按全機進程名誤殺其他項目。
  'test-restart-instance.mjs',
  'test-token-economy.mjs', 'test-qq-model-view.mjs', 'test-qq-preset-contract.mjs',
  'test-reply-wait.mjs', 'test-preset-prompt.mjs', 'test-installed-preset-sync.mjs', 'test-role-card.mjs',
  // 角色卡注入節奏：首次/換卡/新會話必須全量，其餘只給一行提醒（#118）。
  'test-role-injection-cadence.mjs',
  // 體檢修復回歸：無令牌智能體調用面、send-burst 失敗回滾、喚醒限頻重試、
  // 定時器類暫存喚醒補發、collector 生命週期、ownerQQ 覆蓋語義、預設名校驗、
  // wake triggers 白名單、memory-update 邊界、wait 租約歸一化、md/黑話/表情/賬本；
  // 本輪新增：/api/send/* 失敗路徑的作用域錯誤（R15）、reserved2 落庫丟表情識別字段（R16）。
  'test-audit-regressions.mjs',
  // 交付鏈路：普通聊天圖片/文本按會話 FIFO；斷線期間完成的回覆按 seq 遊標補發並去重。
  'test-delivery-regressions.mjs',
  // 圖片/表情鏈路（動圖/表情包字段、CDN 優先與 emoji_id 兜底）+ 聯網搜索
  // （DSH 同一路 DeepSeek 搜索、Bing RSS 兜底、憑據優先級與端點安全；
  //  本輪新增：空結果 note 必須在寫緩存之前生成，否則緩存命中丟掉提示）。
  'test-media-search.mjs',
  // GitHub issue 迴歸：#22 模式 user 層優先 / #11/#19 回合判忙租約 / #29 機器人身份注入。
  'test-issue-regressions.mjs',
  // 二代「會話初始提示詞」：只在首次喚醒注入、管理面隔離、損壞文件只讀降級、
  // 以及控制臺「立即喚醒」不得頂掉首次 bootstrap（否則初始提示詞永遠發不出去）。
  'test-v2-initial-prompt.mjs',
  // 令牌賬本 / 價目表 與 體檢修復回歸（純函數，無外部依賴）
  'test-token-usage.mjs', 'test-hardening.mjs',
  // 語音發送（純函數 + 端點存在性；真發語音只在 --live 或 CLI 裡做）
  'test-voice.mjs',
  // 音量：參數校驗 + 真的調用 ffmpeg 調音量 + 自算 RMS 驗證增益
  'test-voice-volume.mjs',
  // 邊界：併發/異常輸入/上傳限額/越權（純函數段 + 可選的 live 段）
  'test-voice-edge.mjs',
  // 語音圖形界面（參數解析/鑑權/路徑穿越/文件名淨化；live 段需普通終端）
  'test-voice-gui.mjs',
  // 控制臺靜態契約（跑不了 Playwright 的環境下的替代迴歸）
  'test-console-static.mjs',
  // 語音系統整體結構檢查（入口/依賴/端點/開關/文檔一致性）
  'test-voice-system.mjs',
  // SnowLuma 賬號/token 自發現（換 QQ 賬號後 token 會變，寫死的工具會 401）
  'test-snowluma-conn.mjs',
  // 啟動器與編碼（亂碼根因：.cmd 裡的非 ASCII 會被 cmd 按 ANSI 解碼）
  'test-encoding.mjs',
  // 控制臺亂碼機制（UTF-8 字節被按 GBK 解碼）+ chcp 修復
  'test-console-encoding.mjs',
  // 🔴 鐵律 L7（仿真會話不得擁有本地執行能力）：註冊期斷言——
  //    preset 掛了守衛、守衛的 restrict 名單覆蓋全部已知本地工具、且執行期一律拒絕。
  //    這是唯一擋住"繞過橋接直連 OneBot HTTP"的東西（見 RULES.md 與 docs/guides/SECURITY_BASELINE.md），
  //    所以必須在每次迴歸裡跑，而不是一次性驗收。
  'test-preset-local-tools.mjs',
  // qq-mode-console 的 settings 契約：0.2.0 刪除了 ctx.settings.register()，
  // 命名空間改為由 loader entry id + 導出的 Config 推導。斷言三點前提都在，
  // 並且那條已刪除的 API 不會被照舊註釋加回來。
  'test-qq-mode-plugin.mjs',
  // SnowLuma 上游健康（被誤診成「qq-bridge 注入失敗」的那個失敗形態）：
  //   · good 必須取自心跳 status.good / get_status —— 取自 get_login_info 會**靜默失效**
  //     （SDK 不校驗 data 載荷，good 會永遠停在 null，整條權威信號變成死分支）；
  //   · 靜默檢測不得冒充 hook 檢測（心跳是 SnowLuma 本地定時器無條件發的）；
  //   · 客戶端庫版本不得低於 bot_status 出現的版本。
  'test-snowluma-upstream-health.mjs',
  // 已有離線安全/協議測試也納入持續迴歸，避免僅在手工運行時發現退化。
  'test-agent-preset-patches.mjs', 'test-tool-restrict-guard.mjs', 'test-tool-surface.mjs',
  'test-media-normalize.mjs', 'test-stickers.mjs', 'test-forward.mjs',
  'test-v2-wait.mjs', 'test-time-awareness.mjs', 'test-wait-backlog.mjs',
  '../src/core/session-router.test.mjs',
];
let failed = 0;
for (const test of tests) {
  console.log(`\nRunning ${test}`);
  const result = spawnSync(process.execPath, [path.join(root, 'scripts', test)], {
    cwd: root, stdio: 'inherit', timeout: 60000,
    env: { ...process.env, QQ_BRIDGE_TEST_LIVE: '0' },
  });
  if (result.status !== 0 || result.error) {
    failed++;
    console.error(`FAILED ${test}: ${result.error?.message || `exit ${result.status}`}`);
  }
}
console.log(`\nAudit suite: ${tests.length - failed}/${tests.length} scripts passed.`);
process.exitCode = failed ? 1 : 0;
