// setup-dsh.mjs 冪等性測試：在一個臨時 DSH_HOME 裡連跑兩次，
// 斷言不會產生重複的 MCP 條目 id（DSH 遇到重複 loader entry id 會啟動崩潰）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dshModulesDir } from './dsh-modules.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// 夾具放系統臨時目錄，**不要**放倉庫的 state/：harden-state-acl.mjs 會把 state/ 的
// 繼承 ACE 去掉（只留當前用戶 / SYSTEM / Administrators），於是 DSH 沙箱的能力 SID
// 不在 ACL 裡，在沙箱內跑這個測試會直接 EPERM 建目錄。
const tmpHome = path.join(os.tmpdir(), 'qq-bridge-setup-test-home');
fs.rmSync(tmpHome, { recursive: true, force: true });
fs.mkdirSync(path.join(tmpHome, 'profiles', 'web'), { recursive: true });
fs.mkdirSync(path.join(tmpHome, 'plugins'), { recursive: true });

// 預置一個「歷史版本」patch：無 BEGIN/END 標記、含空的 [] 根節點、只掛了 2 個 MCP
const legacyPatch = `# legacy profile patch
[]
- insert:
    - id: mcp-snowluma
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: snowluma
        transport: stdio
        command: node
        args:
          - 'old/path/mcp-snowluma-safe.js'

- insert:
    - id: mcp-snowluma-host
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: snowluma-host
        transport: stdio
        command: node
        args:
          - 'old/path/mcp-host-server.js'
`;
fs.writeFileSync(path.join(tmpHome, 'profiles', 'web', 'cordis.patch.yml'), legacyPatch, 'utf8');
fs.writeFileSync(path.join(tmpHome, 'profiles', 'web', 'package.json'), JSON.stringify({
  name: 'dsh-profile-web', private: true,
  dependencies: { 'dsh-approval-toast': 'file:C:/x/dsh-approval-toast' },
  dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-approval-toast'] } },
}, null, 2), 'utf8');

// 用指向本倉庫插件的 junction 冒充上一輪已安裝的插件鏈接（與真實安裝形態一致），
// 這樣腳本會走「已存在且指向本倉庫 → 跳過」的正常分支。
fs.symlinkSync(path.join(ROOT, 'plugins', 'qq-mode-console'), path.join(tmpHome, 'plugins', 'qq-mode-console'), 'junction');

function runSetup(label) {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'setup-dsh.mjs'), 'web'], {
    // 保留最小 PATH（進程啟動需要），但把 dsh CLI 排除在外 → 跳過自動 pnpm 安裝那一步
    env: { ...process.env, DSH_HOME: tmpHome, PATH: path.dirname(process.execPath) },
    encoding: 'utf8',
    cwd: ROOT,
  });
  console.log(`\n--- ${label} (exit=${r.status}${r.error ? ' err=' + r.error.message : ''}) ---`);
  console.log((r.stdout || '').trim() || '(no stdout)');
  if (r.stderr?.trim()) console.log('STDERR:', r.stderr.trim());
  return r;
}

runSetup('第 1 次運行');
runSetup('第 2 次運行');

const finalPatch = fs.readFileSync(path.join(tmpHome, 'profiles', 'web', 'cordis.patch.yml'), 'utf8');

// 斷言 1：每個託管 id 恰好出現一次
let failed = 0;
for (const id of ['mcp-snowluma', 'mcp-snowluma-host', 'mcp-web-search-safe']) {
  const n = finalPatch.split('\n').filter((l) => new RegExp(`^\\s*-\\s*id:\\s*${id}\\s*$`).test(l)).length;
  const ok = n === 1;
  if (!ok) failed += 1;
  console.log(`${ok ? '✅' : '❌'} id ${id} 出現 ${n} 次（期望 1）`);
}

// 斷言 2：舊路徑已被替換為本倉庫路徑
const hasOldPath = finalPatch.includes('old/path/');
console.log(`${hasOldPath ? '❌' : '✅'} 舊腳本路徑已清除（old/path 出現=${hasOldPath}）`);
if (hasOldPath) failed += 1;

// 斷言 3：獨立成行的 [] 已被剝離
const hasBareArray = /^[ \t]*\[\][ \t]*$/m.test(finalPatch);
console.log(`${hasBareArray ? '❌' : '✅'} 無獨立成行的空數組 []`);
if (hasBareArray) failed += 1;

// 斷言 4：YAML 可解析且頂層是數組
const YAML = await import(pathToFileURL(path.join(dshModulesDir(), 'js-yaml/index.js')).href);
const yaml = YAML.default ?? YAML;
let doc;
try { doc = yaml.load(finalPatch); } catch (e) {
  console.log(`❌ YAML 解析失敗: ${e.message}`); failed += 1;
}
if (doc) {
  const ok = Array.isArray(doc);
  console.log(`${ok ? '✅' : '❌'} YAML 頂層為數組（${Array.isArray(doc) ? doc.length + ' 項' : typeof doc}）`);
  if (!ok) failed += 1;
  const ids = doc.filter((e) => e?.insert).flatMap((e) => e.insert.map((x) => x.id));
  console.log(`   解析出的 MCP id: ${ids.join(', ')}`);
}

// 斷言 5：profile package.json 含兩個 bundle（qq-mode-console + qq-agent-presets），且未破壞其他 bundle
const pkg = JSON.parse(fs.readFileSync(path.join(tmpHome, 'profiles', 'web', 'package.json'), 'utf8'));
const bundles = pkg.dsh.profile.bundles;
const okBundle = bundles.includes('qq-mode-console') && bundles.includes('qq-agent-presets') && bundles.includes('dsh-approval-toast');
console.log(`${okBundle ? '✅' : '❌'} profile bundles 正確: ${bundles.join(', ')}`);
if (!okBundle) failed += 1;
const depOk = String(pkg.dependencies['qq-agent-presets'] ?? '').startsWith('link:')
  && String(pkg.dependencies['qq-mode-console'] ?? '').startsWith('link:');
console.log(`${depOk ? '✅' : '❌'} link: 依賴已登記（preset 子行的裸說明符靠它解析）`);
if (!depOk) failed += 1;

// 斷言 6：DSH 0.1.7 機制 —— preset 由 qq-agent-presets bundle 的 patch 層裝配，
// 舊目錄 ~/.dsh/.agent-presets 不再寫入（也不刪除用戶數據）。
for (const p of ['qq-chat', 'qq-chat-v2']) {
  const patchFile = path.join(ROOT, 'plugins', 'qq-agent-presets', 'presets', `${p}.patch.yml`);
  const text = fs.existsSync(patchFile) ? fs.readFileSync(patchFile, 'utf8') : '';
  const ok = text.includes('@deepseek-ai/dsh-agent-preset') && new RegExp(`^\\s+id: ${p}$`, 'm').test(text);
  console.log(`${ok ? '✅' : '❌'} preset ${p} 的 patch 層就緒（含 @deepseek-ai/dsh-agent-preset 行 + config.id）`);
  if (!ok) failed += 1;
}
const legacyDir = path.join(tmpHome, '.agent-presets');
console.log(`${legacyDir && !fs.existsSync(legacyDir) ? '✅' : '❌'} 未創建 0.1.7 已廢棄的 ~/.dsh/.agent-presets`);
if (fs.existsSync(legacyDir)) failed += 1;

console.log(failed === 0 ? '\n✅ setup-dsh.mjs 冪等性測試通過' : `\n❌ ${failed} 項失敗`);
process.exit(failed === 0 ? 0 : 1);
