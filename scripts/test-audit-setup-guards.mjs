// Execute both real preset plugins against a captured tools service, without DSH/QQ.
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let failures = 0;
for (const preset of ['qq-chat', 'qq-chat-v2']) {
  const { apply } = await import(pathToFileURL(path.join(root, 'dsh/agent-presets', preset, 'qq-tool-restrict.mjs')).href);
  let guard;
  const restricted = [];
  apply({ tools: {
    restrict: ({ deny }) => restricted.push(...deny),
    guard: (callback) => { guard = callback; },
  } });
  assert.equal(typeof guard, 'function');
  assert.ok(restricted.includes('dev_install_package'));
  for (const name of ['ask_user_question', 'todo_write', 'mcp__snowluma__qq_send_message',
    'mcp__snowluma-host__snowluma_status', 'mcp__web-search-safe__web_fetch']) {
    assert.equal(guard({ name, agent: { id: 'qqb-g-1' }, arguments: { key: 'group:1' } }), undefined, `${preset}: expected allowed ${name}`);
  }
  for (const name of ['web_fetch', 'web_search', 'bash', 'read_file', 'dev_future_tool',
    'mcp__untrusted__web_fetch', '', null, undefined]) {
    try { assert.equal(typeof guard({ name }), 'string', `${preset}: must reject ${String(name)}`); }
    catch (error) { failures++; console.error(`FAIL ${error.message}`); }
  }
  console.log(`${preset}: checked allowed tools and denied inherited/local/invalid tools`);
}
// ── state/ 權限收緊（Windows 上 mode 0o600 是空操作，必須動 ACL）的離線守衛 ──────────
// 這裡只做"結構 + 編碼"級斷言：真正的 icacls/UAC 行為在這個環境裡跑不了（沙箱禁止改 ACL），
// 而**假裝測過**比不測更危險，所以明確只釘住下面這些不會騙人的事實。
import fs from 'node:fs';
{
  const helperPath = path.join(root, 'scripts/harden-state-acl.mjs');
  assert.ok(fs.existsSync(helperPath), 'ACL 收緊助手必須存在（start.bat 依賴它）');
  const helper = fs.readFileSync(helperPath, 'utf8');
  for (const needle of ['icacls', '/inheritance:r', '--elevated', 'isHardened', 'process.exit(0)']) {
    assert.ok(helper.includes(needle), `ACL 助手應包含 ${needle}`);
  }
  // 失敗必須降級為非阻斷：任何一條 sayAlways/console.log 之後都不得以非 0 退出。
  assert.ok(!/process\.exit\([1-9]/.test(helper), 'ACL 助手不得以非 0 退出碼結束（否則會阻斷啟動）');
  // 提權遞歸防護：被自己拉起的那一次必須跳過提權重試。
  assert.ok(/!isElevatedRun/.test(helper), '提權重試必須被 --elevated 標記短路，防止遞歸');

  const bat = fs.readFileSync(path.join(root, 'start.bat'));
  const batText = bat.toString('latin1');
  const nonAscii = [...bat].filter((b) => b > 127).length;
  assert.equal(nonAscii, 0, 'start.bat 必須保持純 ASCII（否則非 UTF-8 控制臺會亂碼）');
  assert.equal(batText.match(/(?<!\r)\n/g)?.length ?? 0, 0, 'start.bat 必須使用 CRLF');
  assert.ok(batText.includes('harden-state-acl.mjs'), 'start.bat 必須在啟動橋接前調用 ACL 助手');
  // 橋接與守護窗口都用絕對路徑，重啟腳本才能證明它們屬於當前倉庫。
  assert.ok(batText.includes('node "%~dp0src\\bridge.js"'), 'start.bat 必須用絕對路徑啟動 bridge');
  assert.ok(batText.indexOf('harden-state-acl.mjs') < batText.indexOf('node "%~dp0src\\bridge.js"'), 'ACL 助手必須先於橋接啟動');
  const restartText = fs.readFileSync(path.join(root, 'restart.bat'), 'latin1');
  assert.ok(restartText.includes('start "" cmd /c "%~dp0start.bat"'), 'restart.bat 必須用絕對路徑啟動守護窗口');
  console.log('state ACL hardening: helper is non-blocking, recursion-guarded, and wired into start.bat');
}

// ── 合規不變量 L6：本程序**只探測、不部署** SnowLuma ────────────────────────────────
// 依據：SnowLuma EULA §5.4（中文為準）
//   「除事先取得著作權人的書面授權外……不得複製、修改、單獨再分發或再許可該組件。
//     將其併入第三方安裝包或 Docker 鏡像、**通過自動化腳本部署**，或者將其用於任何商業用途，
//     均須事先取得書面授權。」
// 2026-09-20：`start_snowluma` / `stop_snowluma` 與 `snowluma.allowProcessControl` 已整體移除。
// 這條測試**防止它們（或同類能力）被無意加回來**——本項目唯一一條"刪掉的功能不許復活"的約束。
{
  const host = fs.readFileSync(path.join(root, 'src/mcp-host-server.js'), 'utf8');
  // ① 代碼裡不得再出現進程啟停原語（註釋中為記錄原因可以提，故先剔掉純註釋行）
  const code = host.split('\n')
    .filter((l) => !l.trim().startsWith('//') && !l.trim().startsWith('*'))
    .join('\n');
  for (const bad of ['spawn(', 'taskkill', 'execFileSync', 'child_process']) {
    assert.ok(!code.includes(bad), `mcp-host-server.js 不得再出現「${bad}」（違反 EULA §5.4 的 L6 不變量）`);
  }
  // ② 不得再註冊這兩個工具
  for (const tool of ['start_snowluma', 'stop_snowluma']) {
    assert.ok(!host.includes(`'${tool}'`), `不得再註冊 ${tool}（EULA §5.4）`);
  }
  // ③ 配置項不得復活（代碼與模板兩側都查）
  assert.ok(!code.includes('allowProcessControl'), 'mcp-host-server.js 不得再讀取 allowProcessControl');
  const example = fs.readFileSync(path.join(root, 'config.example.json'), 'utf8');
  assert.ok(!example.includes('allowProcessControl'), 'config.example.json 不得再提供 allowProcessControl');
  // ④ 只讀工具必須還在（別把整個 server 刪空）
  assert.ok(host.includes("'snowluma_status'"), 'snowluma_status（只讀探活）必須保留');
  // ⑤ 包元數據必須聲明許可證（獨立複核發現此前缺失）
  // 斷言具體值而不是"非空"：許可從 MIT 改成 PolyForm Noncommercial 是刻意的決定，
  // 寫死值才能在有人誤改回去時立刻發現。
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.license, 'PolyForm-Noncommercial-1.0.0',
    'package.json 的 license 必須是本倉庫實際使用的許可（PolyForm Noncommercial 1.0.0，見 NOTICE.md）');
  // 隨倉庫分發的子包也不能各自聲明 MIT（曾與根清單衝突，見 NOTICE.md §1.3）。
  for (const rel of ['plugins/qq-agent-presets/package.json', 'plugins/qq-mode-console/package.json']) {
    const sub = JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8'));
    assert.equal(sub.license, 'PolyForm-Noncommercial-1.0.0',
      `${rel} 的 license 必須與根清單一致（PolyForm Noncommercial 1.0.0）`);
  }
  console.log('L6 compliance: no SnowLuma process control, no allowProcessControl, license declared');
}

process.exitCode = failures ? 1 : 0;
