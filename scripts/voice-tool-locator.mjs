// 「發語音」獨立工具的位置解析 + 「它不在本倉庫」時的統一跳過口徑。
//
// 背景（這是一個真實踩過的坑）
// ----------------------------
// `voice-tool/`（`voice-cli.mjs` / `voice-gui.mjs` / `public/voice.html` / 啟動器 .cmd）
// 是**倉庫上一級**的獨立工具，不在本倉庫裡。但倉庫裡有一批測試腳本直接按
// `<repo>/../voice-tool/...` 去讀文件：
//
//   const f = new URL('../../voice-tool/voice-gui.mjs', import.meta.url)
//   fs.readFileSync(f)          // ← 全新 clone 上這裡直接 ENOENT 崩潰
//
// 在作者機器上它一直是綠的（上一級確實有那個目錄），於是**沒人發現**：
// 任何照 README 克隆倉庫的人跑 `npm run test:audit`，都會看到 6 個腳本紅著崩潰，
// 看起來像"這個項目裝出來就是壞的"。
//
// 本模塊提供兩件事：
//   1. {@link voiceToolDir} —— 統一的位置解析，支持用 `QQ_BRIDGE_VOICE_TOOL_DIR`
//      覆蓋（工具放在別處、或想在 CI 裡顯式模擬"沒有這個目錄"時用）。
//   2. {@link skipVoiceTool} —— 「不在本倉庫」時的統一輸出，**明確說這是跳過而不是通過**，
//      並給出怎麼真正跑這些斷言。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** 本倉庫根目錄。 */
export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * 獨立發語音工具所在目錄。
 *
 * 解析順序：`QQ_BRIDGE_VOICE_TOOL_DIR` → `<倉庫上一級>/voice-tool`。
 * 不保證存在——調用方應當先問 {@link hasVoiceTool}。
 */
export function voiceToolDir() {
  const override = process.env.QQ_BRIDGE_VOICE_TOOL_DIR;
  if (override) return path.resolve(override);
  return path.resolve(REPO_ROOT, '..', 'voice-tool');
}

/** 該目錄是否存在且看起來像那個工具（有 voice-cli.mjs 或 voice-gui.mjs）。 */
export function hasVoiceTool() {
  const dir = voiceToolDir();
  return fs.existsSync(path.join(dir, 'voice-cli.mjs'))
    || fs.existsSync(path.join(dir, 'voice-gui.mjs'));
}

/** 取工具目錄下的一個路徑（不檢查存在性；調用方自己判斷）。 */
export function voiceToolPath(...segments) {
  return path.join(voiceToolDir(), ...segments);
}

/**
 * 打印統一的「已跳過」說明。
 *
 * ⚠️ 措辭刻意區分「跳過」與「通過」：這些斷言在**這臺機器上確實沒有被覆蓋**，
 * 不能讓輸出看起來像全綠。
 *
 * @param what - 被跳過的檢查是什麼（如「voice-tool 的三個入口文件」）。
 * @returns 恆為 false，方便寫成 `if (!hasVoiceTool()) return skipVoiceTool(...)`。
 */
export function skipVoiceTool(what) {
  console.log(`  ⏭  跳過：${what}`);
  console.log(`     原因：獨立發語音工具不在本倉庫裡（它是倉庫上一級的 ../voice-tool/），當前解析到 ${voiceToolDir()}`);
  console.log('     想跑這些斷言：把倉庫與 voice-tool/ 放在同一級目錄下，或設 QQ_BRIDGE_VOICE_TOOL_DIR=<voice-tool 目錄>。');
  console.log('     注意：這是**跳過，不是通過** —— 這臺機器上沒有覆蓋到這部分。');
  return false;
}
