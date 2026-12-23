// state/ 目錄權限收緊的「可提權」入口。
//
// 為什麼需要單獨一個文件：
//   Windows 上收緊 ACL 需要對該目錄有 WRITE_DAC。**正常情況下目錄屬主本來就有**，
//   所以這個腳本只是"設一次就走"，不會每次啟動都彈 UAC；只有當系統策略把屬主權限也收走、
//   或目錄屬於別的賬戶時，才會用 Start-Process -Verb RunAs 提權重試一次。
//
// 設計原則（必須是"零 bug 風險"的那種實用主義）：
//   1) 失敗即降級：拿不到權限就打印一條可複製的命令然後**以 0 退出**，絕不阻斷橋接啟動。
//   2) 不消費參數：橋接進程是 `node src/bridge.js`，這裡絕不能碰 process.argv 的語義。
//   3) 輸出給人看：中文、直白、給出下一步。
//
// ⚠️ 具體的 icacls 邏輯**不在本文件**，而是與橋接進程共用 `src/state-acl.mjs`。
// 這套邏輯曾經在這裡和 src/bridge.js 裡各寫一份，兩份帶著同一個 bug：
// `icacls DIR /inheritance:r /grant:r "u:(OI)(CI)F" /T` 會把子文件 DACL 清空
// （(OI)(CI) 是目錄專用標誌，套到文件上失敗，而 /inheritance:r 已經摘掉了繼承 ACE），
// 加上回讀自檢被 Low 完整性標籤行的 (I) 誤判，導致**每次啟動都重跑一次這個破壞性命令**。
// 合併成一份，從結構上杜絕再次漂移。
//
// 用法：node scripts/harden-state-acl.mjs [--quiet]
//   --quiet 時只在真正做了事情/失敗時輸出（start.bat 用這個模式）。

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { hardenDir, hardenFile, isHardened, manualDirCommand } from '../src/state-acl.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const STATE_DIR = path.join(ROOT, 'state');
const quiet = process.argv.includes('--quiet');
// 被自己提權拉起時不帶 --quiet（子進程用的是 --elevated --quiet），帶上這個標記可以
// 讓提權後的這一次**不再嘗試提權**，從結構上杜絕遞歸。
const isElevatedRun = process.argv.includes('--elevated');

function say(msg) { if (!quiet) console.log(msg); }
function sayAlways(msg) { console.log(msg); }

// state/ 之外的憑據文件：config.json 裡是真實的 SnowLuma OneBot accessToken ——
// 拿到它等於拿到 QQ 賬號的收發控制權。它跟 state/ 一樣在倉庫樹裡，繼承來的 ACE 同樣
// 對 BUILTIN\Users 可讀，所以一併收緊。
const SECRET_FILES = ['config.json']
  .map((name) => path.join(ROOT, name))
  .filter((file) => fs.existsSync(file));

/** 用 UAC 提權跑一次自己，然後回讀確認。返回 { ok, detail }。 */
function elevateAndRetry() {
  if (process.platform !== 'win32') return { ok: false, detail: '非 Windows 平臺不需要提權' };
  const script = fileURLToPath(import.meta.url);
  // -Wait 讓父進程等到子進程結束；用戶點"否"時 Start-Process 會拋錯，這裡要吞掉。
  //
  // 路徑經**環境變量**傳入，不拼進 -Command 字符串：Node 安裝路徑或腳本路徑裡只要
  // 有一個雙引號，字符串拼接就會被寫出引號邊界；反引號或 $(...) 更會直接在
  // **提權後**的 PowerShell 裡執行。環境變量由 PowerShell 當普通字符串讀取，
  // 從構造上消除了轉義/注入面。
  const ps = [
    '$ErrorActionPreference = "Stop";',
    'try {',
    '  Start-Process -FilePath $env:DSH_HARDEN_NODE -ArgumentList @($env:DSH_HARDEN_SCRIPT,"--elevated","--quiet") -Verb RunAs -Wait -WindowStyle Hidden;',
    '  exit 0',
    '} catch { exit 2 }'
  ].join(' ');
  const res = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], {
    encoding: 'utf8',
    timeout: 120000,
    windowsHide: true,
    env: { ...process.env, DSH_HARDEN_NODE: process.execPath, DSH_HARDEN_SCRIPT: script }
  });
  if (res.error) return { ok: false, detail: `無法啟動提權進程：${res.error.message}` };
  if (res.status === 2) return { ok: false, detail: '用戶取消了 UAC 提權' };
  if (isHardened(STATE_DIR)) return { ok: true, detail: '提權後已收緊' };
  return { ok: false, detail: res.status === 0 ? '提權進程結束但權限仍未收緊' : `提權進程退出碼 ${res.status}` };
}

/** 收緊憑據文件；返回仍未收緊的個數。 */
function hardenSecretFiles() {
  let stillOpen = 0;
  for (const file of SECRET_FILES) {
    const label = path.relative(ROOT, file);
    if (isHardened(file)) { say(`[harden-acl] ${label} 權限已收緊，無需處理`); continue; }
    const result = hardenFile(file);
    if (result.ok) sayAlways(`[harden-acl] ✅ 已收緊 ${label} 權限（只保留當前用戶 / SYSTEM / Administrators）。`);
    else { stillOpen += 1; sayAlways(`[harden-acl] ⚠️ 未能收緊 ${label}（${result.detail}）。`); }
  }
  return stillOpen;
}

// 憑據文件放在所有 state/ 分支之前：這樣即使 state/ 已經收緊、腳本原本會提前 exit，
// 它們也一定會被收一遍。
hardenSecretFiles();

if (!fs.existsSync(STATE_DIR)) {
  say(`[harden-acl] state/ 還不存在（首次啟動時橋接會創建並自行收緊）：${STATE_DIR}`);
  process.exit(0);
}

if (isHardened(STATE_DIR)) {
  say(`[harden-acl] state/ 權限已收緊，無需處理：${STATE_DIR}`);
  process.exit(0);
}

sayAlways('[harden-acl] state/ 權限未收緊：其中的控制臺令牌、SnowLuma 令牌、各會話令牌與 QQ 聊天記錄，本機任何已登錄用戶都可能讀到。');
sayAlways(`[harden-acl] 正在嘗試收緊：${STATE_DIR}`);

let result = hardenDir(STATE_DIR);
if (!result.ok && !isElevatedRun) {
  sayAlways(`[harden-acl] 直接收緊失敗（${result.detail}），改用管理員權限重試（會彈出 UAC 確認框）…`);
  result = elevateAndRetry();
}

if (result.ok) {
  sayAlways('[harden-acl] ✅ 已收緊 state/ 權限（只保留當前用戶 / SYSTEM / Administrators）。');
  process.exit(0);
}

// 失敗是**可接受**的：橋接照常啟動，只是在控制臺「訪問與安全」頁會顯示告警。
sayAlways(`[harden-acl] ⚠️ 未能收緊（${result.detail}）。橋接仍會正常啟動，但這臺機器上的其他登錄用戶可能讀到 state/ 裡的令牌與聊天記錄。`);
sayAlways('[harden-acl] 你可以手動執行下面這幾條命令（管理員終端，一次即可）：');
sayAlways(`             ${manualDirCommand(STATE_DIR)}`);
process.exit(0);
