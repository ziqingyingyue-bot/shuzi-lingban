// state/ 目錄 ACL 收緊的**唯一實現**。
//
// 為什麼單獨成模塊：這套邏輯原本在橋接進程（`src/bridge.js` 的 hardenStateDirAcl）和
// 安裝腳本（`scripts/harden-state-acl.mjs`）裡各寫了一份，兩份帶著**同一個** bug：
//
//   icacls DIR /inheritance:r /grant:r "u:(OI)(CI)F" /grant:r ... /T /C
//
// `(OI)(CI)` 是**目錄專用**的繼承標誌。icacls 把它套到 `/T` 展開出來的**文件**上會失敗，
// 而同一句裡的 `/inheritance:r` 已經把文件原有的繼承 ACE 摘掉了 —— 淨結果是**子文件
// DACL 被清空，連屬主自己都讀不了**。實測後果：state/ 下 50 個子文件變成空 DACL，
// 橋接讀不到自己的控制臺令牌（"Access to the path ... is denied"），而啟動日誌只報
// 「未能收緊權限」，完全看不出已經造成了破壞。
//
// 第二個 bug 讓第一個 bug 反覆發生：回讀自檢用 `/\(I\)/.test(整段輸出)` 判斷「繼承鏈是否
// 斷乾淨」。但 DSH 的 ACL 沙箱會把工作區（含 state/）標記為 Low 完整性，而
// `Mandatory Label\Low Mandatory Level:(I)(OI)(CI)(NW)` 這一行**永遠**帶 (I) ——
// 於是「已收緊」被誤判成「未收緊」，**每次啟動都重跑一遍那個破壞性命令**。
//
// 合併成一份實現，從結構上杜絕兩份邏輯再次漂移。
//
// 正確順序：先為每個條目補顯式授權，再斷繼承並補目錄的可繼承授權，
// 最後按 SID 刪除寬鬆主體。任何時候都不能先清空僅靠繼承得到的 DACL。
// 最後自檢由調用方按需做（{@link isHardened}）。

import fs from 'node:fs';
import { spawnSync } from 'node:child_process';

// Authenticated Users=S-1-5-11, BUILTIN\Users=S-1-5-32-545, Everyone=S-1-1-0
const PERMISSIVE_SIDS = ['*S-1-5-11', '*S-1-5-32-545', '*S-1-1-0'];

/** icacls 的可執行封裝（統一超時與隱藏窗口）。 */
export function icacls(args, timeout = 30000) {
  return spawnSync('icacls', args, { encoding: 'utf8', timeout, windowsHide: true });
}

/**
 * icacls 輸出裡是否還有**繼承來的權限** ACE。
 *
 * 必須排除 Mandatory Label 行：那不是權限，而且 DSH 沙箱打過 Low 標籤後它永遠帶 (I)。
 * 用全文 `/\(I\)/` 掃描會把「已收緊」判成「未收緊」，進而讓調用方反覆重跑破壞性命令。
 */
export function hasInheritedPermissionAce(icaclsOutput) {
  return String(icaclsOutput ?? '')
    .split(/\r?\n/)
    .filter((line) => !/Mandatory Label/i.test(line))
    .some((line) => /\(I\)/.test(line));
}

/** 是否還有本機任意用戶可讀的寬鬆主體授權。 */
export function hasPermissiveTrustee(icaclsOutput) {
  return /Authenticated Users|BUILTIN\\Users|\bEveryone\b|\bS-1-5-11\b|\bS-1-5-32-545\b|\bS-1-1-0\b/i.test(String(icaclsOutput ?? ''));
}

/** 空 DACL/僅完整性標籤不屬於「已收緊」：至少要存在一條實際 allow 權限。 */
export function hasPermissionGrant(icaclsOutput) {
  return String(icaclsOutput ?? '').split(/\r?\n/).some((line) => {
    if (/Mandatory Label|\(DENY\)/i.test(line)) return false;
    // 必須是 trustee 冒號後的 ACE，路徑名裡的「(F)」不是授權。
    const ace = /:((?:\((?:I|OI|CI|IO|NP)\))*)\((?:F|M|RX|R|W|D|RC|WDAC|WO|RD|WD|AD|REA|WEA|X|DC|RA|WA)(?:,[A-Z]+)*\)/.exec(line);
    // (IO) 只對子項生效，不能證明當前目錄/文件自己仍有可用權限。
    return ace !== null && !ace[1].includes('(IO)');
  });
}

function icaclsFailure(res) {
  const out = `${res.stdout ?? ''}${res.stderr ?? ''}`;
  if (res.error) return res.error.message;
  if (res.status !== 0) return `icacls 退出碼 ${res.status}：${out.trim()}`;
  // 修改命令不使用 /C：遇錯立即停止，主要依靠與系統語言無關的退出碼判定。
  // 失敗彙總和常見本地化錯誤僅作為額外兜底。
  if (/access is denied|拒絕訪問|拒絕存取|Failed processing\s+[1-9]\d*\s+files|處理\s*[1-9]\d*\s*個文件(?:時)?失敗/i.test(out)) {
    return out.split('\n').filter(Boolean).slice(-3).join(' / ');
  }
  return '';
}

function verifyAcl(target, { hardened = false } = {}) {
  const res = icacls([target], 10000);
  const failure = icaclsFailure(res);
  if (failure) return { ok: false, detail: failure };
  const out = res.stdout ?? '';
  if (!hasPermissionGrant(out)) return { ok: false, detail: 'ACL 中沒有可用的顯式或繼承授權，拒絕繼續修改' };
  if (hardened && (hasInheritedPermissionAce(out) || hasPermissiveTrustee(out))) {
    return { ok: false, detail: 'ACL 回讀仍有繼承權限或寬鬆主體，未確認收緊成功' };
  }
  return { ok: true, detail: 'icacls' };
}

/**
 * 目標路徑的權限是否已收緊：既沒有繼承來的權限 ACE，也沒有寬鬆主體。
 * @param {string} target - 目錄或文件路徑。
 */
export function isHardened(target) {
  if (process.platform !== 'win32') {
    try { return (fs.statSync(target).mode & 0o077) === 0; } catch { return false; }
  }
  return verifyAcl(target, { hardened: true }).ok;
}

/**
 * 收緊一個**目錄**及其整棵子樹的權限。
 * @param {string} dir - 目標目錄。
 * @returns {{ok: boolean, detail: string}}
 */
export function hardenDir(dir) {
  if (process.platform !== 'win32') {
    try { fs.chmodSync(dir, 0o700); return { ok: true, detail: 'chmod 700' }; }
    catch (error) { return { ok: false, detail: error?.message ?? String(error) }; }
  }
  const user = process.env.USERNAME;
  if (!user) return { ok: false, detail: '無法確定當前用戶名（%USERNAME% 為空）' };
  const steps = [
    [dir, '/T', '/Q', '/grant', `${user}:F`, '/grant', '*S-1-5-18:F', '/grant', '*S-1-5-32-544:F'],
    [dir, '/inheritance:r', '/Q', '/grant', `${user}:(OI)(CI)F`, '/grant', '*S-1-5-18:(OI)(CI)F', '/grant', '*S-1-5-32-544:(OI)(CI)F'],
    [dir, '/remove:g', ...PERMISSIVE_SIDS, '/T', '/Q']
  ];
  for (const [index, args] of steps.entries()) {
    const res = icacls(args);
    const failure = icaclsFailure(res);
    if (failure) return { ok: false, detail: failure };
    const verified = verifyAcl(dir, { hardened: index === steps.length - 1 });
    if (!verified.ok) return verified;
  }
  // 自檢：屬主必須仍能讀到目錄內容（防止把 DACL 清空這種"成功"的破壞）。
  try { fs.readdirSync(dir); }
  catch (error) { return { ok: false, detail: `收緊後目錄已不可讀，請檢查 ACL（${error?.message ?? error}）` }; }
  return { ok: true, detail: 'icacls' };
}

/**
 * 收緊一個**文件**的權限（憑據文件用；文件不能帶 (OI)(CI)）。
 * @param {string} file - 目標文件。
 * @returns {{ok: boolean, detail: string}}
 */
export function hardenFile(file) {
  if (process.platform !== 'win32') {
    try { fs.chmodSync(file, 0o600); return { ok: true, detail: 'chmod 600' }; }
    catch (error) { return { ok: false, detail: error?.message ?? String(error) }; }
  }
  const user = process.env.USERNAME;
  if (!user) return { ok: false, detail: '無法確定當前用戶名（%USERNAME% 為空）' };
  const grants = ['/grant:r', `${user}:F`, '/grant:r', '*S-1-5-18:F', '/grant:r', '*S-1-5-32-544:F'];
  const steps = [
    [file, ...grants, '/Q'],
    [file, '/inheritance:r', ...grants, '/Q'],
    [file, '/remove:g', ...PERMISSIVE_SIDS, '/Q']
  ];
  for (const [index, args] of steps.entries()) {
    const failure = icaclsFailure(icacls(args));
    if (failure) return { ok: false, detail: failure };
    const verified = verifyAcl(file, { hardened: index === steps.length - 1 });
    if (!verified.ok) return verified;
  }
  return { ok: true, detail: 'icacls' };
}

/**
 * 給人看的手動收緊命令（失敗降級時打印）。
 *
 * 必須是**安全**的那一版：把 (OI)(CI) 授權和 /T 混在同一句裡會把子文件 DACL 清空。
 */
export function manualDirCommand(dir) {
  if (process.platform !== 'win32') return `chmod -R go-rwx "${dir}"`;
  const d = `"${dir}"`;
  return [
    `icacls ${d} /T /Q /grant "%USERNAME%:F" /grant "*S-1-5-18:F" /grant "*S-1-5-32-544:F"`,
    `icacls ${d} /inheritance:r /Q /grant "%USERNAME%:(OI)(CI)F" /grant "*S-1-5-18:(OI)(CI)F" /grant "*S-1-5-32-544:(OI)(CI)F"`,
    `icacls ${d} /remove:g "*S-1-5-11" "*S-1-5-32-545" "*S-1-1-0" /T /Q`
  ].join('\n             ');
}
