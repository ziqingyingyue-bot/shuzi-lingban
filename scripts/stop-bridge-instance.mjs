#!/usr/bin/env node
// 只停止**本倉庫**這一個 qq-bridge 實例，供 restart.bat 使用。
//
// 背景（真實缺陷）：舊 restart.bat 在全機匹配 `*start.bat*` / `*bridge.js*` 後強制結束進程。
// 這會把其他倉庫同名的啟動器、橋接實例，甚至無關的 `bridge.js` 應用一起殺掉；鎖文件裡的
// PID 也沒有驗證是不是本項目的 node 進程。
//
// 本腳本的所有權證據只有兩種：
//   ① `state/bridge.lock` 裡的 PID —— 該進程必須是 node，且入口解析到本倉庫 src/bridge.js；
//   ② 控制臺端口（config.json 的 consolePort）的監聽者 —— 必須與 ① 是同一個 PID。
// 任何一條對不上就**拒絕結束**並返回非零，而不是“猜一個最像的進程殺掉”。
//
// 純決策函數 `planStop()` 不碰真實進程，迴歸見 scripts/test-restart-instance.mjs。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DEFAULT_CONSOLE_PORT = 3100;
const THIS_FILE = fileURLToPath(import.meta.url);
const DEFAULT_ROOT = path.dirname(path.dirname(THIS_FILE));

/** 粗粒度拆分 Windows 命令行（只用於判斷 node 的腳本入口，不追求完整 CRT 語義）。 */
function commandTokens(commandLine) {
  return (String(commandLine ?? '').match(/"[^"]*"|\S+/g) ?? [])
    .map((token) => token.replace(/^"|"$/g, ''));
}

function nodeScript(commandLine) {
  const tokens = commandTokens(commandLine);
  // tokens[0] 是 node 可執行文件；選項（--inspect 等）之後第一個非選項參數才是腳本。
  return tokens.slice(1).find((token) => !token.startsWith('-')) ?? '';
}

function samePath(left, right) {
  return path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase();
}

/** 命令行裡是否真的以 bridge.js 作為 node 的腳本入口（排除把 bridge.js 當參數/數據的情況）。 */
export function isBridgeCommandLine(commandLine) {
  return /(^|[\\/])bridge\.js$/i.test(nodeScript(commandLine));
}

export function isBridgeProcess(proc, root = DEFAULT_ROOT) {
  if (!proc) return false;
  const name = String(proc.name ?? '').toLowerCase();
  if (name !== 'node.exe' && name !== 'node') return false;
  const script = nodeScript(proc.commandLine);
  if (!/(^|[\\/])bridge\.js$/i.test(script) || !path.isAbsolute(script)) return false;
  return samePath(script, path.join(root, 'src', 'bridge.js'));
}

/** 守護窗口：cmd.exe 跑著 start.bat；傳入 root 時還必須是本項目的絕對路徑啟動器。 */
export function isGuardProcess(proc, root) {
  if (!proc) return false;
  const name = String(proc.name ?? '').toLowerCase();
  if (name !== 'cmd.exe' && name !== 'cmd') return false;
  const cmd = String(proc.commandLine ?? '');
  if (/restart\.bat/i.test(cmd)) return false;
  const script = commandTokens(cmd).find((token) => /(^|[\\/])start\.bat$/i.test(token));
  if (!script || (root && !path.isAbsolute(script))) return false;
  return !root || samePath(script, path.join(root, 'start.bat'));
}

/**
 * 純決策：給出要執行的動作，不執行任何系統調用。
 *
 * @param {object} input
 * @param {number} input.port 控制臺端口
 * @param {string} input.root 當前倉庫根目錄
 * @param {number|null} input.lockPid state/bridge.lock 裡的 PID（空/非法為 null）
 * @param {Array<{pid:number,parentPid:number,name:string,commandLine:string}>} input.processes
 * @param {number|null} input.listenerPid 控制臺端口的 LISTENING PID
 * @returns {{action:'none'|'cleanup'|'stop'|'abort', reason:string, ...}}
 */
export function planStop({ port, root = DEFAULT_ROOT, lockPid = null, processes = [], listenerPid = null }) {
  const lockProcess = lockPid == null ? null : processes.find((p) => p && p.pid === lockPid) ?? null;
  const verified = isBridgeProcess(lockProcess, root);

  // 端口是最強的“這裡確實有一個實例”的證據。只要它不是鎖裡那個已驗證的 PID，
  // 就說明要麼是本項目實例但鎖已丟失（無法證明歸屬），要麼端口被別的程序佔了 —— 兩種都不該殺。
  if (listenerPid != null && (!verified || listenerPid !== lockPid)) {
    return {
      action: 'abort',
      reason: `控制臺端口 ${port} 被 PID ${listenerPid} 監聽，但它不是鎖文件裡已驗證的 qq-bridge 進程`,
      port, lockPid, listenerPid
    };
  }

  if (verified) {
    const parent = processes.find((p) => p && p.pid === lockProcess.parentPid) ?? null;
    const guard = isGuardProcess(parent, root) ? parent : null;
    return {
      action: 'stop',
      reason: guard
        ? `已驗證 PID ${lockPid} 是本項目 bridge.js；連同其守護窗口 PID ${guard.pid} 的進程樹一起停止`
        : `已驗證 PID ${lockPid} 是本項目 bridge.js；只停止該進程`,
      port, lockPid, listenerPid,
      bridgePid: lockPid,
      guardPid: guard ? guard.pid : null,
      killPid: guard ? guard.pid : lockPid
    };
  }

  if (lockPid != null) {
    const detail = !lockProcess
      ? `PID ${lockPid} 已不存在`
      : `PID ${lockPid} 是 ${lockProcess.name || '未知進程'}，不是本項目的 bridge.js`;
    // 鎖失效但全機還有 start.bat 守護窗口：無法證明它是不是本倉庫的。
    // 這時刪鎖併發起新守護，可能和舊守護同時拉起 node（雙實例搶消息/覆蓋 state）。
    // 寧可中止並讓用戶重試，也不按名字猜一個窗口去殺 —— 那正是本腳本要修的誤殺。
    const guard = processes.find((p) => isGuardProcess(p));
    if (guard) {
      return {
        action: 'abort',
        reason: `鎖文件已過期（${detail}），但仍檢測到 start.bat 守護窗口 PID ${guard.pid}，無法證明歸屬；請等它把實例拉起來後重試，或手動關閉舊窗口`,
        port, lockPid, listenerPid
      };
    }
    return {
      action: 'cleanup',
      reason: `鎖文件已過期（${detail}）；不能也不會按這個 PID 殺進程，只清理失效鎖`,
      port, lockPid, listenerPid
    };
  }

  return { action: 'none', reason: '未發現本項目的運行實例與鎖文件', port, lockPid, listenerPid };
}

export function parseNetstatListenerPid(stdout, port) {
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    if (!/\bLISTENING\b/i.test(line)) continue;
    const cols = line.trim().split(/\s+/);
    const local = cols[1] ?? '';
    if (!local.endsWith(`:${port}`)) continue;
    const pid = Number(cols[cols.length - 1]);
    if (Number.isInteger(pid) && pid > 0) return pid;
  }
  return null;
}

/** Windows PowerShell 5.1 兼容：逐行輸出 pid|ppid|name|base64(CommandLine)，避免 ConvertTo-Json 單元素退化。 */
const PROCESS_QUERY = [
  "$ErrorActionPreference = 'Stop'",
  "Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'node.exe' -or $_.Name -eq 'node' -or $_.Name -eq 'cmd.exe' -or $_.Name -eq 'cmd' } | ForEach-Object {",
  "  $cmd = [string]$_.CommandLine",
  "  $b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($cmd))",
  "  '{0}|{1}|{2}|{3}' -f $_.ProcessId, $_.ParentProcessId, $_.Name, $b64",
  '}'
].join('\n');

function run(cmd, args) {
  return execFileSync(cmd, args, {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000,
    maxBuffer: 8 * 1024 * 1024
  });
}

export function listProcesses() {
  const out = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', PROCESS_QUERY]);
  const processes = [];
  for (const line of out.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [pidRaw, ppidRaw, name, b64] = line.split('|');
    const pid = Number(pidRaw);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const commandLine = b64 ? Buffer.from(b64, 'base64').toString('utf8') : '';
    processes.push({ pid, parentPid: Number(ppidRaw) || 0, name: String(name ?? ''), commandLine });
  }
  return processes;
}

export function getListenerPid(port) {
  const out = run('netstat', ['-ano', '-p', 'TCP']);
  return parseNetstatListenerPid(out, port);
}

export function readConsolePort(root) {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
    const port = Number(cfg?.consolePort);
    if (Number.isInteger(port) && port > 0 && port < 65536) return port;
  } catch {}
  return DEFAULT_CONSOLE_PORT;
}

export function readLockPid(lockFile) {
  try {
    const raw = fs.readFileSync(lockFile, 'utf8').trim();
    const pid = Number(raw);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
}

function killTree(pid) {
  try {
    run('taskkill', ['/PID', String(pid), '/T', '/F']);
  } catch (error) {
    // 進程已經退出時 taskkill 會返回非零；是否成功由後面的存活探測判定。
    if (pidAlive(pid)) throw error;
  }
}

/** 只有鎖文件仍是 **這個** PID 時才刪除，避免誤刪新實例剛寫入的鎖。 */
function removeLockIfOwner(lockFile, pid) {
  if (readLockPid(lockFile) !== pid) return false;
  try { fs.unlinkSync(lockFile); return true; } catch { return false; }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntilStopped(pid, port, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let alive = false;
    try { alive = pidAlive(pid); } catch {}
    let busy = null;
    try { busy = getListenerPid(port); } catch { busy = 'unknown'; }
    if (!alive && busy === null) return { ok: true };
    if (Date.now() >= deadline) return { ok: false, alive, busy };
    await sleep(250);
  }
}

function printPlan(plan) {
  console.log(`[stop-bridge] ${plan.reason}`);
  console.log(JSON.stringify(plan, null, 2));
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log('用法: node scripts/stop-bridge-instance.mjs [--dry-run] [--root <倉庫目錄>]');
    return 0;
  }
  const dryRun = argv.includes('--dry-run');
  const rootIndex = argv.indexOf('--root');
  const root = path.resolve(
    rootIndex >= 0 && argv[rootIndex + 1]
      ? argv[rootIndex + 1].replace(/[\\/]+$/, '')
      : path.dirname(path.dirname(THIS_FILE))
  );
  const lockFile = path.join(root, 'state', 'bridge.lock');
  const port = readConsolePort(root);
  const lockPid = readLockPid(lockFile);

  let processes;
  let listenerPid;
  try {
    processes = listProcesses();
    listenerPid = getListenerPid(port);
  } catch (error) {
    console.error(`[stop-bridge] 無法枚舉進程/端口，拒絕在信息不完整時結束任何進程：${error?.message ?? error}`);
    console.error('[stop-bridge] 請在普通終端（非受限沙箱）重跑 restart.bat。');
    return 1;
  }

  const plan = planStop({ port, root, lockPid, processes, listenerPid });
  printPlan(plan);

  if (dryRun) {
    console.log('[stop-bridge] --dry-run：未執行任何停止/刪除操作。');
    return 0;
  }

  if (plan.action === 'abort') {
    console.error('[stop-bridge] 已中止：不結束未經驗證的進程。');
    return 1;
  }

  if (plan.action === 'stop') {
    killTree(plan.killPid);
    const stopped = await waitUntilStopped(plan.bridgePid, port);
    if (!stopped.ok) {
      console.error(`[stop-bridge] 停止失敗：PID ${plan.bridgePid} 仍然存活或端口 ${port} 仍被監聽（alive=${stopped.alive}, listener=${stopped.busy}）。`);
      return 1;
    }
    // 停掉舊實例的瞬間，別的守護可能已經拉起新實例並改寫鎖；此時不能再啟動第二個守護。
    const replacementPid = readLockPid(lockFile);
    if (replacementPid != null && replacementPid !== plan.bridgePid) {
      console.error(`[stop-bridge] 舊實例已停止，但鎖文件已被新實例 PID ${replacementPid} 接管；為避免雙實例，已中止本次重啟。`);
      return 1;
    }
    removeLockIfOwner(lockFile, plan.bridgePid);
    console.log(`[stop-bridge] 已停止本項目的 bridge（PID ${plan.bridgePid}${plan.guardPid ? `，守護窗口 PID ${plan.guardPid}` : ''}）。`);
    return 0;
  }

  // cleanup / none：沒有可驗證的活實例。端口已在 planStop 裡確認空閒，清理失效鎖是安全的。
  if (lockPid != null && removeLockIfOwner(lockFile, lockPid)) {
    console.log(`[stop-bridge] 已清理失效鎖（PID ${lockPid}）。`);
  }
  return 0;
}

if (path.resolve(process.argv[1] ?? '') === path.resolve(THIS_FILE)) {
  main().then((code) => { process.exitCode = code; }, (error) => {
    console.error(`[stop-bridge] 未預期錯誤：${error?.stack ?? error}`);
    process.exitCode = 1;
  });
}
