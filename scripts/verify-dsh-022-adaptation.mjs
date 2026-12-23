// DSH 適配總驗證（0.2.2 版）。
//
// 沿革：0.1.5 建立（verify-dsh-015-adaptation.mjs）→ 0.2.0 改名
// （verify-dsh-020-adaptation.mjs）→ 0.2.1 改名（verify-dsh-021-adaptation.mjs）
// → 0.2.2 改名到本文件名。文件名裡的版本號是**它驗的 DSH 版本**，不是倉庫版本；
// 一個自稱 015 卻在驗 0.2.0 的腳本只會誤導人。
// `npm run verify:adaptation` 的入口名保持不變，所以既有調用不受影響。
//
// 0.2.1 實測結論（2026-10-22）：§5 的活 DSH 契約**逐項未漂移**——鑄造 Cookie 鑑權、
// settings/describe + settings/update、agentPresets/list、session/create+selectModel、
// session/projections、control baseline 的 projections 形狀、stopSessionWork、
// $events ready 幀、session/modelCatalog、斜槓式 endpoint 全部照舊。
// 唯一漂移在**工具面**：0.2.1 新增 `working_directory`（dsh-base 默認掛載，全局層繼承）
// 以及 terminal / session-query / plugin_market 一族，守衛名單已同輪補齊。
//
// 0.2.2 實測結論（2026-11-05，DSH 0.2.2-rc.1）：§5 契約**同樣逐項未漂移**；
// 補齊版本對賬後 **77 通過 / 0 失敗**（含 8 項語法檢查；workspace-write 沙箱下
// 按既有約定跳過語法檢查，計 69 通過）。工具面**定義/默認配置**漂移兩處
// （默認不在 QQ preset 暴露，守衛補作迴歸網）：
//   · dsh-tool-fs 提供 `apply_patch`（默認 `applyPatch: false`；QQ preset 不掛 tool-fs）；
//   · 調度面 `schedule_update` / `schedule_delete` 改名 `schedule_view` / `schedule_edit`
//     （QQ preset 不掛 dsh-tool-schedule）。
// 0.2.2 及相鄰版本聲明的破壞性變更（tools.mode 移除、sessionProjections 註冊改異步、
// agent/request 路由限制、實時 projection 幀改 changes[]、session/list summary
// 去掉 contextPressure 等）本倉庫一處都沒用到；`session/follow` 默認不再激活
// 冷會話（0.2.1-rc.3），橋接已顯式傳 `activate: true`（見 src/dsh-client.js）。
//
// 覆蓋：
//   §1 倉庫側 preset persona schema
//   §2 部署側 bundle patch / 守衛實現（preset 與 provider 行）
//   §3 版本身份一致性
//   §4 語法檢查
//   §5 **運行中的 DSH 0.2.2 實測**（本文件的核心）：
//        · 鑑權：本機簽名密鑰離線鑄造 Cookie
//        · settings/describe 可用，`qq-mode` 命名空間在列且可寫
//          （0.2.0 刪除了 ctx.settings.register()，命名空間改由 entry id + Config 推導）
//        · agentPresets/list 含 qq-chat / qq-chat-v2
//        · session/create 掛 preset + selectModel(deepseek-flash)
//        · session/projections 一元 RPC 可用（讀隊列的主路徑）
//        · session/control 開場 baseline 是 value.projections[<id>].values.inbox
//          （**不再是** 0.1.7 的 value.queues[<id>] —— 認錯形狀會讓每次退役會話都拋錯）
//        · stopSessionWork 在真實會話上成功返回（這條是本次適配的核心迴歸）
//        · $events ready 幀
//        · session/modelCatalog 形狀
//        · 點號 endpoint 仍不可用（協議確為斜槓式）
//
// 不依賴 SnowLuma。會創建探測會話、寫回 qq-mode，並用 selectModel 選擇
// deepseek-official/deepseek-flash/max；DSH 會把這個選擇持久化為全局默認模型。
// 清理時停止並歸檔探測會話、刪除獨佔的臨時目錄；不自動恢復全局默認模型，
// 以免覆蓋運行期間用戶或其他客戶端的併發更改。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { dshHome, dshModulesDir } from './dsh-modules.mjs';
import { discoverDshSessionCookie, NodeApiClient, unwrap } from '../src/dsh-client.js';
import { cleanupProbeSession, createProbeDirectory, probeMux, probeTurn } from './adaptation-probe-helpers.mjs';

const ROOT = process.cwd();
const DSH_MODULES = dshModulesDir();
const DSH_HOME = dshHome();
const BASE = process.env.DSH_BASE_URL || 'http://127.0.0.1:3080';

let pass = 0, fail = 0;
const results = [];
function check(label, cond, extra = '') {
  if (cond) { pass += 1; results.push(`✅ ${label}${extra ? ' — ' + extra : ''}`); }
  else { fail += 1; results.push(`❌ ${label}${extra ? ' — ' + extra : ''}`); }
  return cond;
}
/** 環境不允許斷言時顯式記為跳過，而不是假裝通過。 */
function skip(label, why) {
  results.push(`⏭ ${label} — ${why}`);
  return false;
}

// ── 1. 倉庫側：preset persona schema ────────────────────────────────────────
const persona = await import(pathToFileURL(path.join(DSH_MODULES, '@deepseek-ai/dsh-persona/lib/index.js')).href);
const YAML = await import(pathToFileURL(path.join(DSH_MODULES, 'js-yaml/index.js')).href);
const yaml = YAML.default ?? YAML;

let oldRejected = false;
try { persona.Config({ text: 'x' }); } catch { oldRejected = true; }
check('dsh-persona 仍拒絕舊字段 text（故障前提成立）', oldRejected);

/** DSH 0.2.1 的 agent loop 只註冊這兩個提示詞變量（0.2.0 還有 `cwd`）。 */
const DSH_PROMPT_VARIABLES = new Set(['provider', 'model']);

for (const p of ['qq-chat', 'qq-chat-v2']) {
  const f = path.join(ROOT, 'dsh/agent-presets', p, 'agent.cordis.yml');
  const row = yaml.load(fs.readFileSync(f, 'utf8')).find((r) => r.id === 'persona');
  let schemaOk = false;
  try { persona.Config(row.config); schemaOk = true; } catch {}
  check(`preset ${p}: persona.config 通過 DSH schema`, schemaOk);
  // 未知變量不是"渲染成空"而是 fail loud：回合直接 error、模型一次都不跑。
  // 所以這裡必須釘住「只用 DSH 真註冊過的變量」，而不只是「有 {{model}}」。
  const usedVars = [...new Set([...JSON.stringify(row.config).matchAll(/\{\{([a-z][a-z0-9_]*)\}\}/g)].map((m) => m[1]))];
  const unknownVars = usedVars.filter((v) => !DSH_PROMPT_VARIABLES.has(v));
  check(`preset ${p}: 只引用 DSH 已註冊的提示詞變量`,
    unknownVars.length === 0 && /\{\{model\}\}/.test(row.config.prefix),
    unknownVars.length ? `未知變量: ${unknownVars.join(', ')}` : usedVars.join(', '));
}

// ── 2. 部署側：DSH 0.1.7 的 preset 機制 ──────────────────────────────────────
// 0.1.5 時這一節比的是 ~/.dsh/.agent-presets/<p>/ 下的安裝副本；0.1.7 起該目錄
// **完全不再被讀取**（註冊表既不掃目錄也不接受 preset 路徑），preset 變成 bundle
// patch 插入的一條 @deepseek-ai/dsh-agent-preset 行。因此這裡改成核對：
//   ① bundle patch 與倉庫權威源一致（生成器 --check，防手改/忘重新生成）；
//   ② bundle 已註冊進 profile（link: 依賴 + bundles + node_modules junction，
//      守衛行的裸說明符就靠這個 junction 解析）；
//   ③ 守衛實現只有一份且 fail-closed。
const norm = (s) => s.replace(/\r\n/g, '\n');
const presetPatches = await import(pathToFileURL(path.join(ROOT, 'scripts/build-agent-preset-patches.mjs')).href);
for (const { file, changed } of presetPatches.buildPatches({ check: true, log: () => {} })) {
  check(`${path.relative(ROOT, file)} 與倉庫源一致（未漂移）`, !changed);
}
for (const p of ['qq-chat', 'qq-chat-v2']) {
  const doc = yaml.load(fs.readFileSync(presetPatches.patchFileFor(p), 'utf8'));
  const row = doc?.[0]?.insert?.[0];
  check(`patch ${p}: 是 @deepseek-ai/dsh-agent-preset 行`, row?.name === '@deepseek-ai/dsh-agent-preset');
  check(`patch ${p}: config.id = ${p}`, row?.config?.id === p);
  const source = yaml.load(fs.readFileSync(path.join(ROOT, 'dsh/agent-presets', p, 'agent.cordis.yml'), 'utf8'));
  const srcPersona = source.find((r) => r.id === 'persona');
  const patchPersona = (row?.config?.plugins ?? []).find((r) => r.id === 'persona');
  check(`patch ${p}: persona.prefix 與源逐字一致`, norm(srcPersona?.config?.prefix ?? '') === norm(patchPersona?.config?.prefix ?? ''));
  const guardRow = (row?.config?.plugins ?? []).find((r) => r.id === 'qq-tool-restrict');
  check(`patch ${p}: 守衛行用 Profile 目錄可解析的裸說明符`, guardRow?.name === presetPatches.GUARD_SPECIFIER);
}

// 守衛腳本必須是 fail-closed 的：非法工具名要被拒絕，而不是放行（權威實現只有一份）。
const canonicalGuardPath = path.join(ROOT, 'plugins', 'qq-agent-presets', 'qq-tool-restrict.mjs');
const guard = fs.readFileSync(canonicalGuardPath, 'utf8');
// 斷言只看**可執行代碼**：守衛的註釋裡會寫「cordis_define/… 在 0.1.7 已被刪除」做歷史說明，
// 直接掃原文會把這段說明誤判成「還在使用舊工具名」（實測誤報）。必須**先剝塊註釋**
// （/∗ … ∗/ 與 JSDoc 的 ` * ` 行）**再剝行註釋**，否則塊註釋裡的舊名仍會被掃到。
// 剝行註釋必須按 /\r?\n/ 切行：JS 的 `.` 不匹配 \r，CRLF 下 split('\n') 會讓行尾留 \r，
// /\/\/.*$/ 的 `$` 夠不到行尾。
const guardCode = guard
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .split(/\r?\n/).map((l) => l.replace(/\/\/.*$/, '')).join('\n');
check('守衛：非法工具名 fail-closed（不接受裸 return 放行）', !/typeof name !== 'string'[^\n]*\)\s*return\s*$/m.test(guardCode));
check('守衛：不額外放行 web_search/web_fetch', !/'(?:web_search|web_fetch)'/.test(guardCode));
check('守衛：拒絕 0.1.7 已刪除的 cordis 舊工具名（避免靜默失效）', !/cordis_(?:define|undefine|run|stop)/.test(guardCode));

// 0.2.0 工具面重新對賬的結果（掃描器與守衛必須一致）。
// 三類必須覆蓋，來源見 plugins/qq-agent-presets/qq-tool-restrict.mjs 的長註釋：
//   ① 全局層默認啟用、仿真會話真的會繼承的 MCP 資源工具
//   ② 派生 agent / 執行外部代碼
//   ③ 插件裝載權（= 任意代碼執行）與無人值守的自我調度
const GUARD_020_NAMES = [
  'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource',
  'subagent_codex', 'subagent_claude_code',
  'spawn_teammate', 'team_task_create', 'team_task_get', 'team_task_list', 'team_task_update',
  'plugin_manager',
  // 0.2.2 起 schedule_update / schedule_delete 改名（見 GUARD_022_NAMES），舊名已不註冊。
  'schedule_create', 'schedule_list',
];
/** 0.2.1 對賬新增的名字（見守衛長註釋裡 2026-10-22 那段）。 */
const GUARD_021_NAMES = [
  // dsh-base 0.2.1 默認掛載 ⇒ 全局層繼承
  'working_directory',
  // dsh-tool-terminal：終端 = shell
  'terminal_open', 'terminal_send', 'terminal_read', 'terminal_signal', 'terminal_close', 'terminal_list',
  // dsh-tool-session-query：跨會話讀事件正文
  'session_search', 'session_trace', 'session_event_read', 'session_event_search', 'session_event_trace',
  // 裝載權 / 寫盤起進程 / team 家族
  'plugin_market', 'create_worktree', 'wait_agent',
];
/**
 * 0.2.2 對賬新增的名字（見守衛長註釋裡 2026-11-05 那段）。
 * 同一輪刪掉了 `schedule_update` / `schedule_delete`：0.2.2 把它們改名為
 * `schedule_view` / `schedule_edit`，舊名不再註冊，留著只會被 restrict 拋錯吞掉。
 */
const GUARD_022_NAMES = [
  // dsh-tool-fs 新增：一次多文件新增/編輯/刪除/移動
  'apply_patch',
  // 調度面改名後的新名字
  'schedule_view', 'schedule_edit',
];
const guardMod = await import(pathToFileURL(canonicalGuardPath).href);
const guardNames = new Set(guardMod.RESTRICTED_TOOL_NAMES ?? []);
const optionalNames = new Set(guardMod.OPTIONAL_BUNDLE_TOOL_NAMES ?? []);
const missingFromGuard = GUARD_020_NAMES.filter((n) => !guardNames.has(n));
check('守衛已覆蓋 0.2.0 新增的危險工具名', missingFromGuard.length === 0, missingFromGuard.join(', ') || `${guardNames.size} 個名字`);
const missingFromGuard021 = GUARD_021_NAMES.filter((n) => !guardNames.has(n));
check('守衛已覆蓋 0.2.1 新增的危險工具名', missingFromGuard021.length === 0, missingFromGuard021.join(', ') || `${GUARD_021_NAMES.length} 個名字`);
const missingFromGuard022 = GUARD_022_NAMES.filter((n) => !guardNames.has(n));
check('守衛已覆蓋 0.2.2 新增的危險工具名', missingFromGuard022.length === 0, missingFromGuard022.join(', ') || `${GUARD_022_NAMES.length} 個名字`);

// 守衛名單裡的每個名字都必須是 DSH 真實註冊的工具：`tools.restrict()` 對未知名字會拋錯，
// 而守衛逐個 try/catch 只打日誌 ⇒ 拼錯的名字 = 靜默 no-op。
// 掃描器（scripts/scan-dsh-tool-names.mjs）與 test-preset-local-tools.mjs 共用
// scripts/dsh-tool-names.mjs 這一份抽取實現，所以這裡直接複用，不會出現兩套口徑。
const { collectDshToolNames } = await import(pathToFileURL(path.join(ROOT, 'scripts/dsh-tool-names.mjs')).href);
const scanned = collectDshToolNames();
if (scanned.names.size === 0) {
  skip('守衛名單與 DSH 真實工具名對賬', '未掃到任何 DSH 包（DSH 未安裝？）');
} else {
  const fabricated = [...guardNames]
    .filter((n) => !n.startsWith('dev_') && !optionalNames.has(n) && !scanned.names.has(n));
  check('守衛名單無拼錯的假名（restrict 不會靜默失效）', fabricated.length === 0, fabricated.join(', ') || `掃過 ${scanned.packages.length} 個包`);
}

const patch = fs.readFileSync(path.join(DSH_HOME, 'profiles/web/cordis.patch.yml'), 'utf8');
const patchDoc = yaml.load(patch);
const mcpIds = patchDoc.filter((e) => e?.insert).flatMap((e) => e.insert.map((x) => x.id));
check('profile patch 含 3 個 MCP 且無重複', mcpIds.length === 3 && new Set(mcpIds).size === 3, mcpIds.join(', '));
const snowlumaEntry = patchDoc.filter((e) => e?.insert).flatMap((e) => e.insert).find((x) => x.id === 'mcp-snowluma');
check('mcp-snowluma 帶 toolCallTimeoutMs=725000', snowlumaEntry?.config?.toolCallTimeoutMs === 725000);
check('mcp 路徑指向本倉庫', mcpIds.every((id) => {
  const e = patchDoc.filter((x) => x?.insert).flatMap((x) => x.insert).find((y) => y.id === id);
  return String(e.config.args[0]).includes('qq-bridge');
}));

const pkg = JSON.parse(fs.readFileSync(path.join(DSH_HOME, 'profiles/web/package.json'), 'utf8'));
check('profile bundles 含 qq-mode-console', pkg.dsh.profile.bundles.includes('qq-mode-console'));
check('qq-mode-console link 依賴已註冊', String(pkg.dependencies['qq-mode-console'] ?? '').startsWith('link:'));
check('qq-mode-console 已 link 進 node_modules', fs.existsSync(path.join(DSH_HOME, 'profiles/web/node_modules/qq-mode-console')));

// ── 3. 倉庫配置：模型 ───────────────────────────────────────────────────────
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
check('config.json dsh.model = deepseek-flash', cfg.dsh?.model === 'deepseek-flash', `當前 ${cfg.dsh?.model}`);
const bridgeSrc = fs.readFileSync(path.join(ROOT, 'src/bridge.js'), 'utf8');
// 只看可執行代碼，忽略註釋（註釋裡會提到舊名做歷史說明）。
// 注意必須按 /\r?\n/ 切行：JS 的 `.` 不匹配 \r，CRLF 文件直接 split('\n') 會讓行尾留 \r，
// 導致 /\/\/.*$/ 的 `$` 夠不到行尾、註釋根本剝不掉（曾因此誤報）。
const stripComments = (src) => src.split(/\r?\n/).map((l) => l.replace(/\/\/.*$/, '')).join('\n');
const bridgeCode = stripComments(bridgeSrc);
check('bridge.js 可執行代碼無 deepseek-v4-flash-vision-exp 殘留', !bridgeCode.includes('deepseek-v4-flash-vision-exp'));
check('bridge.js 可執行代碼無 router-standard 殘留', !bridgeCode.includes('router-standard'));
// setup-dsh.mjs 曾被漏改：0.1.5 適配只清了 bridge.js，腳本里仍在寫死已下線的 preset 名。
const setupCode = stripComments(fs.readFileSync(path.join(ROOT, 'scripts/setup-dsh.mjs'), 'utf8'));
check('setup-dsh.mjs 可執行代碼無 router-standard 殘留', !setupCode.includes('router-standard'));
check('setup-dsh.mjs 新裝默認 closedAgentPreset 留空（交給 DSH 默認 preset）', /closedAgentPreset:\s*''/.test(setupCode));
check('bridge.js 默認模型為 deepseek-flash', /model:\s*'deepseek-flash'/.test(bridgeCode));
check('bridge.js 不再有「無參創建會話」兜底', !/sessions\.create\(\{\}\)/.test(bridgeCode));
check('bridge.js 含 preset 清單/默認 preset 解析', bridgeSrc.includes('resolvePresetName') && bridgeSrc.includes('refreshPresetList'));

// 安全不變量回歸防線：群聊/仿真會話在 preset 缺失時必須 fail-closed。
// 舊實現會在 preset 不在 DSH 清單裡時靜默回退到 DSH 默認 preset（standard，含 bash/
// 文件讀寫），把本地工具暴露給 QQ 群 —— 與 RULES.md「無本地工具」的承諾直接矛盾。
check('preset 解析帶 strict 開關', /resolvePresetName\(name, \{ strict = false \} = \{\}\)/.test(bridgeCode));
check('非 closed-agent 模式以 strict 解析 preset', /resolvePresetName\(wanted, \{ strict: true \}\)/.test(bridgeCode));
check('群聊模式缺少 preset 時拒絕建會話（fail-closed）', /strictPreset && !preset/.test(bridgeCode));
check('群聊模式不再重試「無 preset」建會話', /strictPreset \? \[true\] : \[true, false\]/.test(bridgeCode));

// ── 3b. 版本身份一致性 ──────────────────────────────────────────────────────
// v0.1.5 曾帶著自稱 0.1.2-alpha.1 的 package-lock.json 發佈出去（package.json 卻是
// 0.1.5），三個 MCP server 的 serverInfo.version 也停在 0.1.0。版本漂移沒有防線就會
// 復發，這裡把「所有對外自稱的版本號必須等於 package.json」固定下來。
const pkgJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const lockJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'));
const pluginPkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugins/qq-mode-console/package.json'), 'utf8'));
const presetsPkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugins/qq-agent-presets/package.json'), 'utf8'));
check('package-lock.json 頂層 version 與 package.json 一致', lockJson.version === pkgJson.version, `lock=${lockJson.version} pkg=${pkgJson.version}`);
check('package-lock.json packages[""] version 與 package.json 一致', lockJson.packages?.['']?.version === pkgJson.version, `lock=${lockJson.packages?.['']?.version}`);
check('qq-mode-console 插件版本與主包一致', pluginPkg.version === pkgJson.version, `plugin=${pluginPkg.version}`);
check('qq-agent-presets 插件版本與主包一致', presetsPkg.version === pkgJson.version, `plugin=${presetsPkg.version}`);
for (const f of ['src/mcp-snowluma-safe.js', 'src/mcp-host-server.js', 'src/mcp-web-search-safe.js']) {
  const m = /new McpServer\(\{[^}]*version:\s*'([^']+)'/.exec(fs.readFileSync(path.join(ROOT, f), 'utf8'));
  check(`${f} 的 MCP serverInfo.version 與主包一致`, m?.[1] === pkgJson.version, `聲明=${m?.[1]} 主包=${pkgJson.version}`);
}

// ── 4. 語法檢查 ─────────────────────────────────────────────────────────────
// 注意 spawnSync 在受限環境（DSH 沙箱的 workspace-write）會以 EPERM 失敗——
// 那是**環境**不允許起子進程，不是文件有語法錯。這種情況顯式記為跳過，
// 否則會輸出一串假失敗，把真正的失敗淹掉（實測踩過）。
const SYNTAX_FILES = ['src/bridge.js', 'src/dsh-client.js', 'src/mcp-snowluma-safe.js', 'src/mcp-host-server.js', 'src/mcp-web-search-safe.js', 'src/slang-learner.js', 'src/self-test.js', 'scripts/setup-dsh.mjs'];
{
  const probe = spawnSync(process.execPath, ['--check', path.join(ROOT, 'src/dsh-client.js')], { encoding: 'utf8' });
  if (probe.error?.code === 'EPERM') {
    skip(`${SYNTAX_FILES.length} 個文件的語法檢查`, '本環境不允許 spawn 子進程（EPERM）；請在普通終端重跑');
  } else {
    for (const f of SYNTAX_FILES) {
      const r = spawnSync(process.execPath, ['--check', path.join(ROOT, f)], { encoding: 'utf8' });
      check(`${f} 語法正確`, r.status === 0, (r.stderr || '').split('\n')[0]);
    }
  }
}

// ── 5. 運行中的 DSH 0.2.2 ───────────────────────────────────────────────────
console.warn('活體驗證會創建並歸檔探測會話、寫回 qq-mode，消耗一次模型回合，'
  + '並將 DSH 全局默認模型改為 deepseek-official/deepseek-flash/max；不會自動恢復默認模型。');
// 鑑權走與橋接生產代碼同一條路：用 ~/.dsh 裡持久化的簽名密鑰離線鑄造會話 Cookie。
// 舊寫法（從 ~/.dsh/guard/logs/server-*.out.log 裡抓 `?token=`）在 0.1.7 已經死了：
//   · 進程啟動 token 是現生成的 32 字節隨機數，只存在內存 WeakMap 裡，不落盤；
//   · guard 插件退役後也沒有啟動器再把 `dsh web` 的 stdout 重定向到那個目錄，
//     日誌裡剩下的是**上一個進程**的陳舊 token，換 Cookie 只會得到 401。
const cookie = discoverDshSessionCookie(BASE);
check('本機簽名密鑰 → 鑄造會話 Cookie 成功', Boolean(cookie), cookie ? `${cookie.length} 字節` : '讀不到 browser-session 密鑰');
async function rpc(e, a) {
  const r = await fetch(`${BASE}/api/${e}`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ type: 'client-request', rpcId: 'v' + Math.random().toString(36).slice(2, 8), method: e, payload: { args: a } }) });
  return (await r.json()).result;
}
const st = await rpc('settings/describe', {});
check('settings/describe 可用', st.ok === true);
const dm = st.value?.namespaces?.find((n) => n.ns === 'agent-default-model');
check('DSH 全局默認模型 = deepseek-flash', dm?.value?.model === 'deepseek-flash', `當前 ${dm?.value?.model}`);
const ap = await rpc('agentPresets/list', {});
const presetIds = ap.value?.presets?.map((p) => p.id) ?? [];
check('agentPresets/list 含 qq-chat 與 qq-chat-v2', presetIds.includes('qq-chat') && presetIds.includes('qq-chat-v2'), presetIds.join(', '));
// 0.1.7 把設置命名空間從 `agent-presets` 改名為 `agent-preset-registry`，而且「用戶默認」
// 是易失字段 selectedDefault，不會出現在 describe 的 value 裡。部署默認由 registry 行的
// config.default 決定（dsh-web-app 的 patch 寫的是 standard）。橋接在 closedAgentPreset
// 留空時依賴的正是它，所以這裡斷言「註冊表已裝載」+「standard 預設存在」這兩件可觀測的事。
const registryNs = st.value?.namespaces?.find((n) => n.ns === 'agent-preset-registry');
check('preset 註冊表命名空間已裝載', registryNs !== undefined, st.value?.namespaces?.map((n) => n.ns).filter((n) => n.includes('preset')).join(', '));
check('closed-agent 兜底所需的 standard 預設可用', presetIds.includes('standard'), presetIds.join(', '));

// ── 5a. qq-mode 命名空間（0.2.0 刪除了 ctx.settings.register()）──────────────
// 0.2.0 裡命名空間**不再需要註冊**：它由 profile 裡 id 恰好等於命名空間名的 loader
// entry + 該插件導出的 Config（含 volatile 字段）推導出來。這條斷言把「模式能寫穿
// DSH 設置」的可觀測結果釘住 —— 它一旦壞掉，控制臺改模式只在本地生效，下一次
// DSH 輪詢就回滾，而且不會有任何提示。
const qqMode = st.value?.namespaces?.find((n) => n.ns === 'qq-mode');
check('settings/describe 列出 qq-mode 命名空間', qqMode !== undefined, st.value?.namespaces?.map((n) => n.ns).length + ' 個命名空間');
if (qqMode) {
  // settings 的 user 層可能已更新而運行時 value 尚未熱更新，不能把舊模式寫回。
  const currentMode = Object.hasOwn(qqMode.user ?? {}, 'mode') ? qqMode.user.mode : qqMode.value?.mode;
  check('qq-mode 帶 mode 字段', typeof currentMode === 'string', JSON.stringify({ mode: currentMode }));
  check('qq-mode 帶 revision（寫入所需）', Number.isInteger(qqMode.revision), String(qqMode.revision));
  // settings/update 是**多參數** RPC：args 是 { ns, patch, expectedRevision } 平鋪，
  // 不是 { request: {...} }（傳 request 會被網關拒為
  // `gateway/arguments-invalid: missing "ns", "patch"; unexpected "request"`）。
  const writeBack = await rpc('settings/update', {
    ns: 'qq-mode', patch: { mode: currentMode }, expectedRevision: qqMode.revision,
  });
  check(
    'settings/update 可寫 qq-mode（參數為平鋪多參數，非 request 包裝）',
    writeBack.ok === true,
    writeBack.ok ? `mode=${writeBack.value?.value?.mode}` : `${writeBack.error?.code}: ${writeBack.error?.message}`,
  );
}

// ── 5b. session/projections：讀會話隊列的主路徑 ──────────────────────────────
const probeDir = createProbeDirectory();
const api = new NodeApiClient(BASE, undefined, {});

let probeSessionId = null;
try {
  await api.ensureAuth();
  const created = unwrap(await api.sessions.create({ cwd: probeDir, agentPreset: 'qq-chat-v2' }), 'session.create');
  probeSessionId = created.sessionId;
  check('session/create 掛 qq-chat-v2 preset 成功', typeof probeSessionId === 'string' && probeSessionId.length > 0, probeSessionId);
  unwrap(await api.sessions.selectModel({
    sessionId: probeSessionId, provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'max'
  }), 'session.selectModel');
  check('session/selectModel(deepseek-flash) 被接受', true);

  const projections = await api.callUnary('session/projections', { sessionId: probeSessionId });
  check('session/projections 一元 RPC 可用', projections.result?.ok === true,
    projections.result?.ok ? '' : `${projections.result?.error?.code}: ${projections.result?.error?.message}`);
  const values = projections.result?.value?.values;
  check('session/projections 返回 values.inbox（next-turn / next-step）',
    values?.inbox !== undefined && Array.isArray(values.inbox['next-turn']) && Array.isArray(values.inbox['next-step']),
    Object.keys(values ?? {}).slice(0, 6).join(','));

  // ── 5c. control baseline 形狀（0.2.0 的核心斷裂點）────────────────────────
  const url = new URL('/api/remote.mux', BASE);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  const baseline = await probeMux({
    url, cookie: api.cookie, endpoint: 'session/control', args: {}, timeoutMs: 15_000,
    onItem: (value) => value?.type === 'baseline' ? value : undefined,
  }).catch((error) => { check('session/control 開場 baseline 形狀', false, error.message); return null; });
  if (baseline) {
    const bv = baseline.value;
    check('control baseline 是 value.projections（0.2.0 形狀）',
      bv !== null && typeof bv?.projections === 'object' && bv.projections !== null);
    check('control baseline 不再有 value.queues（0.1.7 形狀已廢棄）',
      bv !== null && !Object.hasOwn(bv ?? {}, 'queues'));
    const sample = bv?.projections?.[probeSessionId]?.values;
    check('baseline 裡探測會話的投影帶 inbox', sample?.inbox !== undefined,
      Object.keys(sample ?? {}).slice(0, 6).join(','));
  }

  // ── 5d. 核心迴歸：退役會話不再拋 baseline 結構錯 ─────────────────────────
  // 0.2.0 之前這段代碼讀 `value.queues[<id>]`，形狀一變就**每次**退役都拋
  // "invalid session/control baseline"，隊列清不掉、舊任務繼續在 DSH 裡跑，
  // 而橋接日誌裡只有一行警告。這條斷言就是那次斷裂的迴歸網。
  let retireError = null;
  let retired = null;
  try { retired = await api.stopSessionWork(probeSessionId); }
  catch (error) { retireError = error; }
  check('stopSessionWork 在真實會話上成功返回（不再拋 baseline 結構錯）',
    retireError === null, retireError?.message ?? `removed=${retired?.removed}`);

  // ── 5e. $events ready 幀 ─────────────────────────────────────────────────
  const readyFrame = await probeMux({
    url, cookie: api.cookie, endpoint: '$events', args: {}, timeoutMs: 10_000,
    onItem: (value) => value?.type === 'ready' ? value : undefined,
  }).catch(() => null);
  check('$events 下發 ready 幀並帶 clientId',
    typeof readyFrame?.clientId === 'string' && readyFrame.clientId.length > 0,
    readyFrame ? `${String(readyFrame.clientId).slice(0, 8)}…` : '未收到 ready 幀');

  // ── 5f. session/modelCatalog 形狀 ────────────────────────────────────────
  const catalog = await api.callUnary('session/modelCatalog', {});
  check('session/modelCatalog 可用且給出模型分組', catalog.result?.ok === true && Array.isArray(catalog.result?.value?.groups),
    catalog.result?.ok ? `${catalog.result.value.groups.length} 組` : `${catalog.result?.error?.code}`);

  // ── 5g. preset 真跑一個回合：提示詞變量可解析（0.2.1 斷裂點回歸網）──────────
  // 0.2.1 把 `cwd` 從 agent loop 的提示詞變量表裡刪掉了（只剩 provider / model）。
  // system prompt 對未知變量是 fail loud ⇒ 回合在 turn/start 後立刻 error，
  // 模型一次都不跑，QQ 上表現為「完全不回」。靜態斷言只能看出"寫了什麼變量"，
  // 只有真跑一回合才能證明它**可解析**。
  let turnSessionId = null;
  try {
    const turnSession = unwrap(await api.sessions.create({ cwd: probeDir, agentPreset: 'qq-chat-v2' }), 'session.create(turn)');
    turnSessionId = turnSession.sessionId;
    unwrap(await api.sessions.selectModel({ sessionId: turnSessionId, provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'max' }), 'session.selectModel(turn)');
    const turn = await probeTurn(api, turnSessionId, { url, cookie: api.cookie, timeoutMs: 90_000 });
    const kind = typeof turn.reason === 'string' ? turn.reason : turn.reason?.kind;
    const why = turn.reason?.error?.message;
    check('preset 真跑一回合：提示詞變量可解析且正常結束',
      kind === 'completed' && turn.text.length > 0,
      kind === 'completed' ? `text=${JSON.stringify(turn.text.slice(0, 24))}` : `${kind ?? 'no turn/end'}${why ? `: ${why}` : ''}`);
  } catch (error) {
    check('preset 真跑一回合：提示詞變量可解析且正常結束', false, error?.message ?? String(error));
  } finally {
    if (turnSessionId) {
      const errors = await cleanupProbeSession(api, turnSessionId);
      check('真實回合探測會話已停止並歸檔', errors.length === 0, errors.join('; '));
    }
  }
} catch (error) {
  check('DSH 實測段無未捕獲異常', false, error?.message ?? String(error));
} finally {
  if (probeSessionId) {
    const errors = await cleanupProbeSession(api, probeSessionId);
    check('協議探測會話已停止並歸檔', errors.length === 0, errors.join('; '));
  }
  try { fs.rmSync(probeDir, { recursive: true, force: true }); }
  catch (error) { check('臨時探測目錄已刪除', false, error?.message ?? String(error)); }
}

// 點號 endpoint（舊協議）應返回純文本 404（不是 JSON 信封）——證明協議確為斜槓式
const dotRes = await fetch(`${BASE}/api/session.list`, {
  method: 'POST', headers: { cookie, 'content-type': 'application/json' },
  body: JSON.stringify({ type: 'client-request', rpcId: 'v-dot', method: 'session.list', payload: { args: { _request: {} } } }),
});
const dotBody = await dotRes.text();
check('點號 endpoint /api/session.list 不可用（舊協議已廢棄）', dotRes.status === 404 && /not found/i.test(dotBody), `HTTP ${dotRes.status}`);

// ── 彙總 ────────────────────────────────────────────────────────────────────
console.log(results.join('\n'));
console.log(`\n總計: ${pass} 通過, ${fail} 失敗`);
// 用 process.exitCode 而不是 process.exit()：後者會在 undici 的 keep-alive socket
// 仍在關閉途中強行拆掉事件循環，在 Windows 上觸發 libuv 斷言
// （Assertion failed: !(handle->flags & UV_HANDLE_CLOSING), src\win\async.c）。
// 結果是「斷言全過但退出碼非 0」，CI 會誤判失敗。設 exitCode 讓循環自然排空即可。
process.exitCode = fail === 0 ? 0 : 1;
