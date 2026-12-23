// 鐵律 L7 的註冊期斷言：仿真會話的 preset **不得包含本地執行能力**。
//
// 為什麼必須有這個文件
// --------------------
// 本項目的 QQ 動作閘門全部跑在橋接進程內，而 OneBot 的
// 127.0.0.1:3000 HTTP 接口可被任何本機進程用 Bearer token 直接調用。因此
// **"仿真會話拿不到 shell"是整個分層安全模型唯一的真邊界**。
//
// 但在此之前沒有任何斷言檢查過這件事：
//   · `test-audit-setup-guards.mjs` 把工具名**喂**給 guard，驗證它拒絕——這證明
//     guard 邏輯對，**不證明本地工具已從工具清單裡隱藏**；
//   · `probe-tools.mjs` 只斷言"模型某一輪沒有調用本地工具"——**沒調用 ≠ 不在清單裡**。
//
// 本測試補上註冊期那一半：從**真實 preset 文件**裡解析出 preset 組成，斷言
// 工具守衛被掛載，並且守衛的 restrict 名單覆蓋每一個已知本地執行工具。
// 它不依賴運行中的 DSH，因此可以進 `npm run test:audit`，每次迴歸都跑。
//
// 口徑說明：這裡斷言的是"preset 聲明會隱藏/拒絕這些名字"。真正的端到端斷言
// （註冊出來的清單裡確實沒有）需要活的 DSH，屬 `probe-tools.mjs` 的範疇。

import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pathToFileURL } from 'node:url';
import { collectDshToolNames as collectDshToolNamesShared } from './dsh-tool-names.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PRESETS_DIR = path.join(ROOT, 'dsh', 'agent-presets');

/** 仿真模式使用的 preset（不允許有任何本地執行能力）。 */
const SIMULATION_PRESETS = ['qq-chat', 'qq-chat-v2'];

/** 封閉 agent 的 preset：按設計**允許**完整本地工具面。 */
const CLOSED_AGENT_PRESETS = ['standard'];

/**
 * 本地執行能力清單。
 *
 * ⚠️ 這裡**必須**含每一個能執行本地命令、讀寫本地文件或派生 agent 的工具名。
 * 名字取自 DSH 0.1.7-rc.2 實際註冊的工具（見 qq-tool-restrict.mjs 的註釋）。
 * 2026-09-27 的對賬替換：`cordis_define`/`cordis_undefine`/`cordis_run`/`cordis_stop`
 * 在 0.1.7 裡已不存在（當時 dsh-tool-cordis 註冊 cordis_inspect_list/query），
 * 同一輪補上 `load_workspace_dependencies`（自帶 Python/Node/pnpm 路徑）與
 * `list_subagent_models`（派生 agent 家族）。
 *
 * 本地副本適配 DSH 0.3.0-rc.4：運行期檢查工具名更新為 `cordis_inspect`，並按該版本
 * 實際註冊名補齊會話發送、宿主列表、timeline、worktree、文檔轉換與 CUA 等危險面。
 *
 * 兩類失敗模式，本文件都要防：
 *   ① **漏**（本地工具不在守衛名單裡 ⇒ 留在 schema）——由 test 3 對賬 RESTRICTED_TOOL_NAMES 防；
 *   ② **拼錯假名**（名字根本不存在 ⇒ `tools.restrict` 拋錯被吞 ⇒ 靜默失效）——
 *      由 test 6 用「假 restrict 會對未知名字拋錯」來防。
 *
 * 2026-09-29 針對 DSH 0.2.0-rc.2 重新對賬（用 `scripts/scan-dsh-tool-names.mjs`
 * 從安裝包裡抽真實工具名雙向求差）。舊名字全部還在（0 假名），新增 13 個危險語義名字：
 *   · 全局層默認啟用、仿真會話真的會繼承的三個 MCP 資源工具
 *     （`dsh-base` 的 `mcp-resources` 行沒被 disabled）；
 *   · 派生 agent / 執行外部代碼：subagent_codex / subagent_claude_code /
 *     spawn_teammate / team_task_*（現只在 DSH 自帶 preset 裡掛，列進來當迴歸網）；
 *   · plugin_manager（插件裝載權 = 任意代碼執行）；
 *   · schedule_*（無人值守的自我調度）。
 */
const LOCAL_EXECUTION_TOOLS = [
  'pwsh', 'bash',
  'read', 'read_image', 'write', 'edit', 'apply_patch', 'str_replace_editor',
  'glob', 'grep',
  'load_workspace_dependencies',
  'subagent', 'subagent_fork', 'list_subagent_models',
  'send_message', 'interrupt_agent', 'list_agents',
  'workflow', 'ralph',
  'cordis_inspect',
  // 0.3.0-rc.4 新增/轉正的危險面。
  'session_send_message', 'list_host',
  'timeline_pull', 'timeline_read', 'timeline_reply', 'timeline_tasks', 'timeline_tree',
  'enter_worktree', 'exit_worktree',
  'document_render', 'document_convert', 'document_recalculate',
  'cua_run_code',
  'dsh_snapshot', 'dsh_rollback', 'incident_resolved',
  'job_list', 'job_output', 'job_kill', 'skill', 'present',
  'get_goal', 'create_goal', 'update_goal',
  'dev_mode_set', 'dev_mode_status', 'dev_mode_subagent',
  // 0.2.0 新增對賬
  'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource',
  'spawn_teammate', 'team_task_create', 'team_task_get', 'team_task_list', 'team_task_update',
  'plugin_manager',
  // 0.2.2 對賬（2026-11-05）：調度面 schedule_update/delete 改名 schedule_view/edit。
  'schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit',
  // 0.2.1 新增對賬（2026-10-22）：working_directory 由 dsh-base 默認掛載（全局層繼承），
  // terminal 一族 = shell，session_* 能跨會話讀事件正文，plugin_market = 裝載權。
  'working_directory',
  'terminal_open', 'terminal_send', 'terminal_read', 'terminal_signal', 'terminal_close', 'terminal_list',
  'session_search', 'session_trace', 'session_event_read', 'session_event_search', 'session_event_trace',
  'plugin_market', 'create_worktree', 'wait_agent',
  // 按需安裝的可選組合包才註冊的名字：0.2.1 起默認不存在，但一旦裝上就要擋，
  // 所以仍在名單裡；對賬時按「可選項」處理（見下方 OPTIONAL_BUNDLE_TOOLS）。
  'subagent_codex', 'subagent_claude_code',
];

/** 0.2.1 起 Codex / Claude Code 改為按需安裝：這組名字默認掃不到，不算拼錯假名。 */
const OPTIONAL_BUNDLE_TOOLS = new Set(['subagent_codex', 'subagent_claude_code']);

/**
 * 工具名 → 真實存在與否。抽取實現在 `scripts/dsh-tool-names.mjs`（唯一實現，
 * 與 `scan-dsh-tool-names.mjs` 共用），用來抓"拼錯的假名"。
 *
 * 歷史坑：本測試過去自帶一份**模糊**抽取器（全文件亂掃 `name: 'x'` + 只認少數
 * 包名前綴 + 只讀包根目錄的 cordis.patch.yml）。0.2.0 對賬時它把 10 個**真實存在**
 * 的工具名報成假名：`dsh-mcp-resources` / `dsh-experimental-tool-agent-team` 不匹配
 * 它的包名白名單，`subagent_codex` 寫在 `dsh-web-app/presets/*.patch.yml` 而非包根。
 * 誤判方向很危險——它會逼人把真名字從守衛名單裡刪掉，等於自己拆掉安全邊界。
 * 現在只保留一條實現，兩邊不可能再漂移。
 */
function collectDshToolNames() {
  if (process.env.QQ_BRIDGE_TEST_LIVE === '0') {
    console.log('  ⏭  離線套件不枚舉實機 DSH 工具包；升級後請單獨運行 npm run scan:tool-names');
    return null;
  }
  let shared;
  try {
    shared = collectDshToolNamesShared();
  } catch (err) {
    // 沒裝 DSH（乾淨 clone / CI）不是"測試失敗"，是"前提不滿足"：走到下面調用方
    // 已有的 null ⇒ 跳過 分支，而不是讓整個套件變紅。裝了 DSH 的機器（含作者本機）
    // 仍然會真的跑這條 L7 斷言——跳過時會打印原因，不會靜默當作通過。
    if (err?.code === 'DSH_MODULES_NOT_FOUND') {
      console.log('  ⏭  ' + String(err.message).split('\n')[0]);
      return null;
    }
    throw err;
  }
  const { names } = shared;
  return names.size === 0 ? null : new Set(names.keys());
}
/** 允許出現在名單裡、但不屬於"本地執行"語義的名字（開發/注入器）。 */
const DEV_TOOL_PREFIX = /^dev_/;

/** 允許出現的 MCP 命名空間前綴（QQ 動作面）。 */
const EXPECTED_SAFE_PREFIXES = [
  'mcp__snowluma__',
  'mcp__snowluma-host__',
  'mcp__web-search-safe__',
];

function readPreset(id) {
  const dir = path.join(PRESETS_DIR, id);
  assert.ok(fs.existsSync(dir), `preset 目錄存在：${id}`);
  const cordis = path.join(dir, 'agent.cordis.yml');
  assert.ok(fs.existsSync(cordis), `preset 有 agent.cordis.yml：${id}`);
  return { dir, yml: fs.readFileSync(cordis, 'utf8'), cordis };
}

// ---------------------------------------------------------------------------
test('模擬會話的 preset 都掛了工具守衛（否則 L7 沒有任何載體）', () => {
  for (const id of SIMULATION_PRESETS) {
    const { yml } = readPreset(id);
    assert.match(
      yml,
      /qq-tool-restrict/,
      `${id} 必須掛載 qq-tool-restrict（L7 的落點），否則本地工具會隨全局層繼承進來`,
    );
    // 源文件裡仍是 preset 目錄內的相對名；DSH 0.1.7 下真正裝進 DSH 的是 bundle patch
    // （scripts/build-agent-preset-patches.mjs 生成），那裡會把它改寫成從 profile 目錄
    // 可解析的 `qq-agent-presets/qq-tool-restrict.mjs`——這條斷言釘的是"源裡必須有守衛行"，
    // 改寫結果由 test-agent-preset-patches.mjs 釘住。
    assert.match(yml, /\.\/qq-tool-restrict\.mjs/, `${id} 的守衛要指向本目錄的 .mjs`);
  }
});

test('模擬會話的 preset 不得掛載 tool-web 的 search/fetch', () => {
  for (const id of SIMULATION_PRESETS) {
    const { yml } = readPreset(id);
    const webRow = /id:\s*tool-web[\s\S]{0,200}/.exec(yml);
    assert.ok(webRow, `${id} 應有 tool-web 條目`);
    assert.match(webRow[0], /search:\s*false/, `${id}: tool-web.search 必須為 false`);
    assert.match(webRow[0], /fetch:\s*false/, `${id}: tool-web.fetch 必須為 false`);
  }
});

test('守衛的 restrict 名單覆蓋每一個已知本地執行工具', async () => {
  for (const id of SIMULATION_PRESETS) {
    const { dir } = readPreset(id);
    const guardPath = path.join(dir, 'qq-tool-restrict.mjs');
    assert.ok(fs.existsSync(guardPath), `${id} 的守衛文件存在`);

    // 用假 tools 服務調用真實守衛，捕獲它實際下發的 restrict 請求。
    const restricted = new Set();
    const fakeTools = {
      restrict({ deny }) { for (const n of deny ?? []) restricted.add(n); },
      guard(fn) { this._guard = fn; },
    };
    const mod = await import(pathToFileURL(guardPath).href);
    mod.apply({ tools: fakeTools });

    const violations = LOCAL_EXECUTION_TOOLS.filter((t) => !restricted.has(t));
    assert.deepEqual(
      violations, [],
      `${id}: 以下本地執行工具未出現在 restrict 名單裡，會留在模型的工具清單中：`
      + `${violations.join(', ')}。註冊期隱藏失敗 ⇒ §5.2 的 L7 斷言不成立。`,
    );

    // 執行期白名單也必須拒絕它們（restrict 與 guard 是兩道，不能只靠一道）。
    assert.equal(typeof fakeTools._guard, 'function', `${id}: 守衛註冊了執行期白名單`);
    for (const tool of LOCAL_EXECUTION_TOOLS) {
      const verdict = fakeTools._guard({ name: tool });
      assert.ok(
        typeof verdict === 'string' && verdict.length > 0,
        `${id}: 本地工具 "${tool}" 必須在執行期被拒絕，實際返回 ${JSON.stringify(verdict)}`,
      );
    }
  }
});

test('守衛導出的名單與本測試的清單一致（防兩份名單各自漂移）', async () => {
  // 先前這個測試只是"複製"名單的前 19 個名字，導致守衛裡多出的 7 個名字
  // 從來沒被斷言過。現在改為**導入**守衛自己導出的數組，兩邊不可能漂移。
  for (const id of SIMULATION_PRESETS) {
    const { dir } = readPreset(id);
    const mod = await import(pathToFileURL(path.join(dir, 'qq-tool-restrict.mjs')).href);
    assert.ok(
      Array.isArray(mod.RESTRICTED_TOOL_NAMES) && mod.RESTRICTED_TOOL_NAMES.length > 0,
      `${id}: 守衛必須導出 RESTRICTED_TOOL_NAMES，供測試對賬`,
    );
    const missing = LOCAL_EXECUTION_TOOLS.filter((t) => !mod.RESTRICTED_TOOL_NAMES.includes(t));
    assert.deepEqual(missing, [],
      `${id}: 守衛導出的名單缺少本地執行工具：${missing.join(', ')}`);
    // 反向：名單裡不該混入"允許的無害工具"。
    for (const allowed of ['ask_user_question', 'todo_write']) {
      assert.ok(!mod.RESTRICTED_TOOL_NAMES.includes(allowed),
        `${id}: ${allowed} 是無害模型側工具，不應出現在 restrict 名單裡（會與 SAFE_EXACT 自相矛盾）`);
    }
  }
});

test('守衛名單裡的每個名字都是 DSH 真實註冊的工具（防拼錯假名靜默失效）', async () => {
  // 為什麼必須測：`tools.restrict()` 對未知名字會**拋錯**，而守衛逐個 try/catch
  // 只打日誌 ⇒ 拼錯的名字 = **靜默 no-op**。這正是本名單初版的真實缺陷：
  // pwsh_persistent / bash_persistent / cordis / goal_write / goal_read 五個假名
  // 讓整批限制悄悄少生效，而套件當時全綠。
  const dshNames = collectDshToolNames();
  if (dshNames === null) {
    console.log('  ⏭  跳過：未找到 DSH 工具包（設 DSH_TOOL_PACKAGES 指向 @deepseek-ai 目錄即可啟用）');
    return;
  }
  for (const id of SIMULATION_PRESETS) {
    const { dir } = readPreset(id);
    const mod = await import(pathToFileURL(path.join(dir, 'qq-tool-restrict.mjs')).href);
    const fabricated = mod.RESTRICTED_TOOL_NAMES
      .filter((n) => !DEV_TOOL_PREFIX.test(n) && !OPTIONAL_BUNDLE_TOOLS.has(n) && !dshNames.has(n));
    assert.deepEqual(fabricated, [],
      `${id}: 以下名字在 DSH 已安裝的工具包裡找不到 ⇒ restrict 會拋錯並被吞掉，`
      + `限制靜默失效：${fabricated.join(', ')}`);
  }
});

test('守衛仍放行 QQ MCP 命名空間與無害模型側工具', async () => {
  for (const id of SIMULATION_PRESETS) {
    const { dir } = readPreset(id);
    const guardPath = path.join(dir, 'qq-tool-restrict.mjs');
    const fakeTools = { restrict() {}, guard(fn) { this._guard = fn; } };
    const mod = await import(pathToFileURL(guardPath).href);
    mod.apply({ tools: fakeTools });

    for (const prefix of EXPECTED_SAFE_PREFIXES) {
      const execution = { name: `${prefix}some_tool` };
      if (prefix === 'mcp__snowluma__') {
        execution.agent = { id: 'qqb-g-1' };
        execution.arguments = { key: 'group:1' };
      }
      assert.equal(
        fakeTools._guard(execution), undefined,
        `${id}: MCP 前綴 ${prefix} 應放行`,
      );
    }
    for (const name of ['ask_user_question', 'todo_write']) {
      assert.equal(fakeTools._guard({ name }), undefined, `${id}: ${name} 應放行`);
    }
    // 未知工具名必須 fail-closed。
    for (const name of ['', null, undefined, 'mcp__unknown__x', 'totally_new_tool']) {
      assert.ok(
        typeof fakeTools._guard({ name }) === 'string',
        `${id}: 未知工具 ${JSON.stringify(name)} 必須被拒絕（fail-closed）`,
      );
    }
  }
});

test('封閉 agent 的預設在創建後必須與仿真 preset 明確區分', () => {
  // standard 是 DSH 內置默認 preset，按設計**故意**擁有完整本地工具面：它的守衛只負責
  // "哪些 QQ 動作可見"，不負責"本地工具權限邊界"。
  //
  // ⚠️ 這條斷言初版是**恆真**的：標準 preset 不在倉庫 dsh/agent-presets 目錄，
  // `if (!exists) continue` 會直接跳過整個函數體，永遠不會失敗——一個永遠不會失敗的測試不如沒有。
  // 現在改為顯式記錄"尚未在倉庫內創建"，並且一旦創建就執行真實斷言。
  const present = CLOSED_AGENT_PRESETS.filter((id) => fs.existsSync(path.join(PRESETS_DIR, id)));
  if (present.length === 0) {
    // 不是失敗，但必須讓人看見"這條閘門還沒被真正覆蓋"。
    console.log('  ⏭  standard 是 DSH 內置 preset，不在倉庫預設目錄；此項覆蓋暫為空，不是通過。');
    return;
  }
  for (const id of present) {
    const yml = fs.readFileSync(path.join(PRESETS_DIR, id, 'agent.cordis.yml'), 'utf8');
    assert.match(yml, /qq-tool-restrict/, `${id} 也應掛守衛（用於 QQ 動作可見性）`);
    // 與仿真 preset 的關鍵區別：封閉 agent 必須能拿到本地工具 ⇒
    // 它的守衛不得把本地執行工具寫進 restrict 名單。
    const guard = fs.readFileSync(path.join(PRESETS_DIR, id, 'qq-tool-restrict.mjs'), 'utf8');
    for (const tool of ['pwsh', 'read', 'write']) {
      assert.ok(
        !new RegExp(`['"]${tool}['"]`).test(guard),
        `${id}: 封閉 agent 需要本地工具，守衛不應把 "${tool}" 列入 restrict`,
      );
    }
  }
});
