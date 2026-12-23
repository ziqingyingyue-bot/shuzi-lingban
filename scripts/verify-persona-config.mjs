// 用 DSH 自身的 dsh-persona 配置 schema 校驗修復後的 preset persona 配置。
// 說明：直接加載 DSH 安裝目錄裡的模塊做 schema 校驗，不依賴 YAML 解析器版本，
// 也不需要 DSH 進程在跑。DSH 安裝位置可用 DSH_INSTALL_MODULES 覆蓋，未設置時自動探測。
import path from 'node:path';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { dshModulesDir } from './dsh-modules.mjs';

const DSH_MODULES = dshModulesDir();

const persona = await import(pathToFileURL(path.join(DSH_MODULES, '@deepseek-ai/dsh-persona/lib/index.js')).href);

let failed = 0;
function check(label, fn) {
  try { fn(); console.log(`  ✅ ${label}`); }
  catch (e) { console.log(`  ❌ ${label}: ${e?.message ?? e}`); failed += 1; }
}

console.log('persona Config schema 校驗：\n');

// 舊寫法（DSH 0.1.2 時代的 text 字段）—— 期望被拒絕
check('舊配置 {text} 被拒絕（復現原故障）', () => {
  let threw = false;
  try { persona.Config({ text: 'hello' }); } catch { threw = true; }
  if (!threw) throw new Error('舊配置竟然通過了校驗，說明本次改動前提不成立');
});

// 新寫法 —— 期望通過
check('新配置 {prefix} 通過（個人前綴）', () => {
  const v = persona.Config({ prefix: 'You are a coding agent powered by the {{model}} model.' });
  if (v.prefix.length === 0) throw new Error('prefix 為空');
});

check('新配置 {prefix, suffix} 通過（schema 仍接受 suffix）', () => {
  const v = persona.Config({
    prefix: 'You are a coding agent powered by the {{model}} model.',
    suffix: 'Your working directory is shown in the runtime context.',
  });
  if (!v.suffix.includes('runtime context')) throw new Error('suffix 未保留');
  if (v.complete !== false) throw new Error('complete 默認值異常');
  if (v.includeRuntimeContext !== true) throw new Error('includeRuntimeContext 默認值異常');
});

// DSH 0.2.1 起 agent loop 只註冊 provider / model 兩個提示詞變量（0.2.0 還有 cwd）。
// 未知變量是 fail loud：system prompt 裝配直接拋錯，回合在 turn/start 後立刻 error。
const DSH_PROMPT_VARIABLES = new Set(['provider', 'model']);

// 校驗倉庫裡兩個 preset 的 persona 配置塊
const YAML = await import(pathToFileURL(path.join(DSH_MODULES, 'js-yaml/index.js')).href);
const yaml = YAML.default ?? YAML;

for (const preset of ['qq-chat', 'qq-chat-v2']) {
  const file = path.resolve(process.cwd(), 'dsh/agent-presets', preset, 'agent.cordis.yml');
  console.log(`\n${preset} (${path.relative(process.cwd(), file)}):`);
  const doc = yaml.load(fs.readFileSync(file, 'utf8'));
  const row = doc.find((r) => r.id === 'persona');
  check('存在 persona 行', () => { if (!row) throw new Error('缺少 persona 行'); });
  check('persona 行名正確', () => {
    if (row.name !== '@deepseek-ai/dsh-persona') throw new Error(`name=${row.name}`);
  });
  check('persona.config 通過 DSH schema', () => { persona.Config(row.config); });
  check('保留了 {{model}} 變量', () => {
    if (!/\{\{model\}\}/.test(row.config.prefix)) throw new Error('prefix 缺少 {{model}}');
  });
  check('只引用 DSH 已註冊的提示詞變量（{{cwd}} 在 0.2.1 已不存在）', () => {
    const used = [...new Set([...JSON.stringify(row.config).matchAll(/\{\{([a-z][a-z0-9_]*)\}\}/g)].map((m) => m[1]))];
    const unknown = used.filter((v) => !DSH_PROMPT_VARIABLES.has(v));
    if (unknown.length > 0) throw new Error(`未知變量會讓回合直接 error：${unknown.join(', ')}`);
    if (!used.includes('model')) throw new Error('prefix 缺少 {{model}}');
  });
  check('不再包含已廢棄的 text 字段', () => {
    if (Object.hasOwn(row.config, 'text')) throw new Error('仍有 text 字段');
  });
  check('persona 正文（除頭句）完整保留', () => {
    const body = row.config.prefix.split('\n').slice(1).join('\n');
    if (body.length < 500) throw new Error(`正文疑似丟失，僅 ${body.length} 字符`);
  });
}

console.log(failed === 0 ? '\n✅ 全部通過' : `\n❌ ${failed} 項失敗`);
process.exit(failed === 0 ? 0 : 1);
