// 釘住 DSH 0.1.7 preset 裝配的「防漂移」契約（純離線，不需要 DSH 在跑）：
//   1. bundle patch（plugins/qq-agent-presets/presets/*.patch.yml）與倉庫權威源
//      （dsh/agent-presets/<preset>/{preset.yml,agent.cordis.yml}）逐字一致；
//   2. patch 的形狀符合新機制：insert 一條 @deepseek-ai/dsh-agent-preset 行，
//      config 裡帶 id/name/description/order/plugins；
//   3. 守衛行只能用「從 profile 目錄可解析」的引用方式（裸說明符），
//      不允許任何相對/絕對路徑子行名 —— 那正是 0.1.7 下靜默裝不上的坑；
//   4. 安全邊界（qq-tool-restrict 的 fail-closed 白名單）一份實現、兩個 preset 共用。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import yaml from 'js-yaml';
import {
  BUNDLE_DIR, GUARD_SPECIFIER, PRESETS, REPO_ROOT,
  buildPatches, patchFileFor, presetRowId,
} from './build-agent-preset-patches.mjs';

let failures = 0;
function ok(cond, label) {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label}`); }
}

const read = (p) => fs.readFileSync(p, 'utf8');
const load = (p) => yaml.load(read(p));

console.log('## 1. 產物與源不漂移（--check 語義）');
{
  const results = buildPatches({ check: true, log: () => {} });
  for (const { file, changed } of results) {
    ok(!changed, `${path.relative(REPO_ROOT, file)} 與源一致（不一致請跑 node scripts/build-agent-preset-patches.mjs）`);
  }
}

console.log('## 2. patch 形狀符合 DSH 0.1.7 的 preset 機制');
for (const name of PRESETS) {
  const file = patchFileFor(name);
  ok(fs.existsSync(file), `${path.relative(REPO_ROOT, file)} 存在`);
  const doc = load(file);
  ok(Array.isArray(doc) && doc.length === 1 && Array.isArray(doc[0]?.insert), `${name}: 頂層是 [ { insert: [...] } ]`);
  const row = doc[0].insert[0];
  ok(row.id === presetRowId(name), `${name}: 行 id = ${presetRowId(name)}（非 preset 名，便於按行定位）`);
  ok(row.name === '@deepseek-ai/dsh-agent-preset', `${name}: 行 name = @deepseek-ai/dsh-agent-preset`);
  ok(row.config?.id === name, `${name}: config.id = ${name}（橋接按這個 id 解析 preset）`);
  const meta = load(path.join(REPO_ROOT, 'dsh', 'agent-presets', name, 'preset.yml'));
  ok(row.config.name === meta.name && row.config.description === meta.description && row.config.order === meta.order,
    `${name}: preset.yml 的 name/description/order 原樣帶進 config`);
  ok(Array.isArray(row.config.plugins) && row.config.plugins.length > 0, `${name}: config.plugins 非空（新機制裡必填）`);

  // 與源行列表逐字對比：只允許守衛行的 name 被改寫。
  const source = load(path.join(REPO_ROOT, 'dsh', 'agent-presets', name, 'agent.cordis.yml'));
  const expected = structuredClone(source);
  for (const r of expected) if (r.name === './qq-tool-restrict.mjs') r.name = GUARD_SPECIFIER;
  assert.deepEqual(row.config.plugins, expected, `${name}: config.plugins 必須與 agent.cordis.yml 完全一致（守衛名除外）`);
  ok(true, `${name}: config.plugins 與 agent.cordis.yml 逐字一致（${expected.length} 行）`);

  // 人格正文是產品本體：單獨再釘一次，防止「順手改寫/截斷」。
  const srcPersona = source.find((r) => r.id === 'persona');
  const patchPersona = row.config.plugins.find((r) => r.id === 'persona');
  ok(typeof srcPersona?.config?.prefix === 'string' && srcPersona.config.prefix === patchPersona?.config?.prefix,
    `${name}: persona.prefix 逐字一致（${srcPersona?.config?.prefix?.length ?? 0} 字符）`);
}

console.log('## 3. 守衛行引用方式：只用「profile 目錄可解析」的裸說明符');
for (const name of PRESETS) {
  const row = load(patchFileFor(name))[0].insert[0];
  const guard = row.config.plugins.find((r) => r.id === 'qq-tool-restrict');
  ok(guard !== undefined, `${name}: 有 qq-tool-restrict 守衛行`);
  ok(guard?.name === GUARD_SPECIFIER, `${name}: 守衛行 name = ${GUARD_SPECIFIER}`);
  const bad = row.config.plugins.filter((r) => typeof r.name === 'string' && (r.name.startsWith('.') || path.isAbsolute(r.name)));
  ok(bad.length === 0, `${name}: 沒有任何相對/絕對路徑子行名（0.1.7 下會按 profile 目錄解析而裝不上）${bad.length ? `：${bad.map((r) => r.name).join(', ')}` : ''}`);
  const guardFile = path.join(BUNDLE_DIR, GUARD_SPECIFIER.slice('qq-agent-presets/'.length));
  ok(fs.existsSync(guardFile), `${name}: 守衛實現存在（${path.relative(REPO_ROOT, guardFile)}）`);
}

console.log('## 4. bundle 聲明與安全邊界');
{
  const pkg = JSON.parse(read(path.join(BUNDLE_DIR, 'package.json')));
  const patches = pkg.dsh?.bundle?.patch;
  ok(Array.isArray(patches), 'qq-agent-presets 的 dsh.bundle.patch 是數組（一個 bundle 可帶多層 patch）');
  for (const name of PRESETS) {
    const declared = `./presets/${name}.patch.yml`;
    ok(patches?.includes(declared), `bundle 列出了 ${declared}`);
    ok(fs.existsSync(path.join(BUNDLE_DIR, declared)), `${declared} 存在`);
  }

  const canonical = path.join(BUNDLE_DIR, 'qq-tool-restrict.mjs');
  const canonicalText = read(canonical);
  for (const needle of ["const SAFE_PREFIXES", "'mcp__snowluma__'", "'mcp__web-search-safe__'", 'SAFE_EXACT', 'return `工具 "']) {
    ok(canonicalText.includes(needle), `權威守衛包含 ${needle}`);
  }
  // 一份實現：兩個 preset 目錄下的同名文件必須是 re-export 殼，且導出同名成員。
  const canonicalMod = await import(pathToFileURL(canonical).href);
  for (const name of PRESETS) {
    const shim = path.join(REPO_ROOT, 'dsh', 'agent-presets', name, 'qq-tool-restrict.mjs');
    ok(/^export \* from '\.\.\/\.\.\/\.\.\/plugins\/qq-agent-presets\/qq-tool-restrict\.mjs'$/m.test(read(shim).trim()),
      `${name}/qq-tool-restrict.mjs 是指向唯一實現的 re-export 殼`);
    const shimMod = await import(pathToFileURL(shim).href);
    assert.equal(shimMod.apply, canonicalMod.apply, `${name}: 殼與實現在同一模塊實例上`);
    assert.equal(shimMod.name, 'qq-tool-restrict');
    assert.deepEqual(shimMod.inject, ['tools']);
  }
  ok(true, 're-export 殼與權威實現導出同一份 apply/inject');

  // fail-closed 複檢（獨立於 test-audit-setup-guards.mjs 的那份假 ctx 測試）。
  let guardFn;
  const restricted = [];
  canonicalMod.apply({ tools: { restrict: ({ deny }) => restricted.push(...deny), guard: (fn) => { guardFn = fn; } } });
  ok(restricted.includes('pwsh') && restricted.includes('dev_install_package'), 'restrict 名單含本地執行面與開發注入器工具');
  for (const name of ['ask_user_question', 'todo_write', 'mcp__snowluma__qq_send_message', 'mcp__web-search-safe__web_fetch']) {
    assert.equal(guardFn({ name, agent: { id: 'qqb-g-1' }, arguments: { key: 'group:1' } }), undefined, `白名單應放行 ${name}`);
  }
  ok(true, '白名單放行 QQ MCP 與無害模型側工具');
  let deniedAll = true;
  for (const name of ['bash', 'read', 'write', 'dev_future_unknown_tool', 'mcp__other__x', '', null, undefined, 123]) {
    if (typeof guardFn({ name }) !== 'string') deniedAll = false;
  }
  ok(deniedAll, '非法/未知/空工具名一律拒絕（fail-closed）');
}

console.log(failures === 0 ? '\n✅ agent preset patch 契約通過' : `\n❌ ${failures} 項失敗`);
process.exit(failures === 0 ? 0 : 1);
