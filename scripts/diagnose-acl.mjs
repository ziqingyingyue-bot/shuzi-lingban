// 診斷：倉庫裡哪些路徑的 ACL 被**切斷了繼承**，因而在 DSH 沙箱會話裡不可寫。
//
// 為什麼需要它
// ------------
// DSH 的 Windows 文件沙箱按**能力 SID**（形如 `S-1-4-…`）授權：工作區根目錄上掛一條
// 可繼承的 ACE，子路徑靠**繼承**拿到它。所以只要某個目錄/文件被 `/inheritance:r`
// 切斷了繼承鏈，沙箱進程就沒有寫權限 —— 表現為 EPERM / "Access to the path … is denied"，
// 而從 `danger-full-access` 會話（或無沙箱的普通終端）跑同樣的操作卻完全正常。
//
// 本項目**故意**對 `state/` 與 `config.json` 這麼做（見 src/state-acl.mjs：
// state/ 裡有控制臺令牌、SnowLuma OneBot 令牌與全部 QQ 聊天記錄）。這是有意的安全取捨，
// 不是 bug —— 但它有個必須知道的副作用：
//
//   ⚠️ **在 DSH 沙箱會話裡，任何寫 `state/` 的操作都會被系統拒絕。**
//      包括本項目自己的測試夾具、探針、self-test。
//      因此那些腳本的臨時產物一律落在系統臨時目錄（見 scripts/probe-auth.mjs 的說明），
//      而不是倉庫的 state/。
//
// 除 state/ 與 config.json 之外的路徑**不應該**被切斷繼承。若本腳本報出別的路徑，
// 說明有倉庫外的動作（手工 icacls、別的工具）動過它們 —— 它們會讓沙箱裡的
// 正常開發/調試工作無理由失敗。
//
// 用法：
//   node scripts/diagnose-acl.mjs            # 只報告
//   node scripts/diagnose-acl.mjs --strict   # 發現"非預期"的收緊路徑時以 1 退出（可進 CI）
//
// 本腳本**只讀**，不修改任何權限；修復命令只打印，由你自己決定要不要執行。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { icacls, hasInheritedPermissionAce } from '../src/state-acl.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STRICT = process.argv.includes('--strict');
const SKIP_DIRS = new Set(['node_modules', '.git', '.npm-cache']);

/** 項目**有意**收緊的路徑（前綴匹配，相對倉庫根的 posix 風格路徑）。 */
const INTENTIONAL = ['state', 'config.json'];

if (process.platform !== 'win32') {
  console.log('[diagnose-acl] 非 Windows：DSH 的 ACL 沙箱不適用，無需診斷。');
  process.exit(0);
}

/** 路徑是否被切斷了繼承（= 拿不到工作區根上那條可繼承的能力 SID ACE）。 */
function aclOf(target) {
  const res = icacls([target], 10000);
  if (res.error) return { error: res.error };
  if (res.status !== 0) return { error: new Error(`icacls 退出碼 ${res.status}`) };
  return { out: res.stdout ?? '' };
}

function isSevered(target) {
  const { out, error } = aclOf(target);
  if (error) return { unknown: error };
  // hasInheritedPermissionAce 會排除 Mandatory Label 行 —— DSH 沙箱把工作區標成
  // Low 完整性，那一行**永遠**帶 (I)，不排除就會把"已收緊"全判成"未收緊"。
  return { severed: !hasInheritedPermissionAce(out) };
}

/** 輸出裡是否出現能力 SID（形如 S-1-4-…），用於說明"這條路徑自己帶著寫權限"。 */
function hasCapabilitySid(target) {
  return /S-1-4-/.test(aclOf(target).out ?? '');
}

const severed = [];
const unreadable = [];
let spawnBlocked = false;
const walk = (dir, rel = '') => {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (SKIP_DIRS.has(e.name)) continue;
    const abs = path.join(dir, e.name);
    const r = rel ? `${rel}/${e.name}` : e.name;
    const st = isSevered(abs);
    if (st.unknown) {
      // 沙箱禁止以管道 stdio 拉起子進程 ⇒ icacls 直接 EPERM。
      // 這不是"路徑有問題"，而是**本腳本必須在無沙箱終端裡跑**。
      if (st.unknown.code === 'EPERM') spawnBlocked = true;
      unreadable.push(r);
      continue;
    }
    if (st.severed) severed.push({ rel: r, abs, isDir: e.isDirectory(), cap: hasCapabilitySid(abs) });
    if (e.isDirectory()) walk(abs, r);
  }
};

// 工作區根自己必須是"繼承正常"的，否則說明整個工作區都沒拿到能力 SID，
// 那是另一個問題（DSH 進入工作區時應當授予它）。
const rootState = isSevered(ROOT);
if (rootState.unknown?.code === 'EPERM') spawnBlocked = true;
console.log(`[diagnose-acl] 倉庫根：${ROOT}`);

if (spawnBlocked) {
  console.log('[diagnose-acl] ⛔ 本進程無法以管道 stdio 拉起 icacls（EPERM）——');
  console.log('   DSH 的文件沙箱禁止沙箱子進程捕獲其它程序的輸出管道。');
  console.log('   這個診斷必須**在無沙箱的普通終端**裡運行（或在 DSH 裡用 danger-full-access 會話）。');
  console.log('   注意這與 DSH 的 ACL 沙箱是兩件事：這裡失敗的是「讀 ACL」，不是「寫文件被拒」。');
  process.exit(2);
}

console.log(`[diagnose-acl] 倉庫根自身帶能力 SID：${hasCapabilitySid(ROOT) ? '是' : '否'}`);
if (rootState.severed) {
  console.log('[diagnose-acl] ⚠️ 倉庫根就被切斷了繼承：整棵樹的子路徑都拿不到沙箱寫權限。');
}

walk(ROOT);

const isIntentional = (rel) =>
  INTENTIONAL.some((p) => rel === p || rel.startsWith(`${p}/`));

const expected = severed.filter((s) => isIntentional(s.rel));
const unexpected = severed.filter((s) => !isIntentional(s.rel));

console.log(`\n=== 有意收緊（預期內） ===`);
console.log(`共 ${expected.length} 項。${expected.length ? '來源：src/state-acl.mjs 的 hardenDir/hardenFile（state/ 與 config.json）。' : ''}`);
for (const s of expected.slice(0, 6)) console.log(`  ${s.rel}${s.isDir ? '/' : ''}`);
if (expected.length > 6) console.log(`  … 其餘 ${expected.length - 6} 項`);
if (expected.length) {
  console.log('  ⇒ 在 DSH 沙箱會話裡寫這些路徑會被拒絕。這是有意的安全取捨；');
  console.log('     本項目的測試夾具/探針據此一律改用系統臨時目錄。');
  console.log('');
  console.log('  ⛔ **不要**對這些路徑執行 /inheritance:e 來"修好"沙箱寫入：');
  console.log('     恢復繼承會把父目錄的可繼承 ACE 一起帶回來，其中包含');
  console.log('       NT AUTHORITY\\Authenticated Users : Modify');
  console.log('       BUILTIN\\Users                    : ReadAndExecute');
  console.log('     那正是 harden-state-acl.mjs 專門去掉的兩條 —— 等於把控制臺令牌、');
  console.log('     SnowLuma OneBot 令牌與全部 QQ 聊天記錄重新開放給本機任何已登錄用戶。');
  console.log('     `state/` 與 `config.json` 的正確姿態就是「保持收緊 + 不要從沙箱裡寫它」。');
}

console.log(`\n=== 非預期收緊（應處理） ===`);
if (unexpected.length === 0) {
  console.log('  (無)');
} else {
  for (const s of unexpected) console.log(`  ${s.rel}${s.isDir ? '/' : ''}`);
  console.log('\n  這些路徑不是本倉庫任何腳本收緊的，會讓沙箱會話裡的正常開發/調試無理由失敗。');
  console.log('  修復（恢復繼承，不動任何數據；管理員或屬主終端均可）：');
  const dirs = new Set();
  for (const s of unexpected) dirs.add(s.isDir ? s.abs : path.dirname(s.abs));
  for (const d of dirs) console.log(`    icacls "${d}" /inheritance:e /C /Q`);
  console.log('  說明：/inheritance:e 會從父目錄重新繼承那條能力 SID ACE；');
  console.log('        它不會放寬對外部用戶的可見性到超出工作區原有的程度。');
}

if (unreadable.length) {
  console.log(`\n=== ACL 讀取失敗（${unreadable.length} 項，已跳過） ===`);
  for (const r of unreadable.slice(0, 8)) console.log(`  ${r}`);
  if (unreadable.length > 8) console.log(`  … 其餘 ${unreadable.length - 8} 項`);
}

console.log(`\n[diagnose-acl] 收緊路徑合計 ${severed.length} 項（有意 ${expected.length} / 非預期 ${unexpected.length}）。`);
process.exitCode = STRICT && unexpected.length > 0 ? 1 : 0;
