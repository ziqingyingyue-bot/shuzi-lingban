// DSH 工具名清單掃描器：從**已安裝的 DSH 包/插件**裡抽取真實註冊的工具名，
// 與 QQ 守衛的 restrict 名單對賬。
//
// 為什麼要有這個腳本（而不是把清單抄死在註釋裡）
// ----------------------------------------------
// `tools.restrict({ deny: [name] })` 對**不存在的工具名會拋錯**，而守衛是逐個
// try/catch 的 ⇒ 拼錯/過期的名字 = 靜默 no-op，安全邊界無聲地少一層。
// 反過來，DSH 每個版本都會新增工具，守衛漏掉新名字 = 該隱藏的能力留在
// 仿真會話的 schema 裡。兩類漂移都只能靠「拿安裝包重新對賬」發現。
//
// 抽取邏輯在 scripts/dsh-tool-names.mjs（唯一實現，測試與掃描器共用）；
// 本文件只是 CLI：打印、分類、給退出碼。
//
// 本腳本是**只讀**的：不改任何文件。
//
// 用法：
//   node scripts/scan-dsh-tool-names.mjs            # 對賬並打印全部候選
//   node scripts/scan-dsh-tool-names.mjs --missing  # 只打印值得補進守衛的名字
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  collectDshToolNames, dshPackagesDir, DANGER_TOOL_RE, SAFE_MODEL_TOOLS, TOOL_NAME_RE,
} from './dsh-tool-names.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const { names, packages } = collectDshToolNames();
const guardPath = path.join(ROOT, 'plugins', 'qq-agent-presets', 'qq-tool-restrict.mjs');
const guard = await import(pathToFileURL(guardPath).href);
const guarded = new Set(guard.RESTRICTED_TOOL_NAMES);
// 0.2.1 起 Codex / Claude Code 改為按需安裝的可選插件：這組名字默認掃不到，
// 不能算「拼錯假名」（裝上組合包後它們就回來了）。
const optional = new Set(guard.OPTIONAL_BUNDLE_TOOL_NAMES ?? []);

const sorted = [...names.keys()].sort();
const onlyFlag = process.argv.includes('--missing');

console.log(`DSH 包目錄：${dshPackagesDir()}`);
console.log(`掃描包數：${packages.length}；抽到工具名候選：${sorted.length}\n`);

/** ① 守衛名單裡的名字必須真實存在，否則 restrict 拋錯被吞、限制靜默失效。 */
const fabricated = [...guarded]
  .filter((n) => TOOL_NAME_RE.test(n) && !n.startsWith('dev_') && !optional.has(n) && !names.has(n));
console.log('=== ① 守衛名單裡、但安裝包中找不到的名字（restrict 會拋錯並靜默失效） ===');
console.log(fabricated.length ? fabricated.map((n) => `  ${n}`).join('\n') : '  (無)');
if (optional.size) {
  console.log(`  （另：${[...optional].join(', ')} 屬於按需安裝的可選組合包，默認掃不到但仍在名單裡）`);
}

/** ② 安裝包裡有、守衛沒覆蓋的危險語義名字（可能是新版本新增的能力）。 */
const missing = sorted.filter((n) => DANGER_TOOL_RE.test(n) && !guarded.has(n) && !SAFE_MODEL_TOOLS.has(n));
console.log('\n=== ② 安裝包裡有、守衛名單裡沒有的「危險語義」名字（可能漏隱藏） ===');
console.log(missing.length ? missing.map((n) => `  ${n}  ← ${[...names.get(n)].join(', ')}`).join('\n') : '  (無)');

if (!onlyFlag) {
  console.log('\n=== ③ 全部候選名字（含來源包） ===');
  for (const n of sorted) {
    console.log(`  ${guarded.has(n) ? '[在名單]' : '[      ]'} ${n}  ← ${[...names.get(n)].join(', ')}`);
  }
}

console.log(`\n守衛名單 ${guarded.size} 個名字；其中懸空（假名）${fabricated.length} 個；候選裡未覆蓋的危險名 ${missing.length} 個。`);
process.exitCode = (fabricated.length === 0 && missing.length === 0) ? 0 : 1;
