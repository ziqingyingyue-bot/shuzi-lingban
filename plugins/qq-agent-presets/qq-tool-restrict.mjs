// QQ 橋接安全硬邊界：只允許 QQ MCP 工具與少量無害模型側工具。
//
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
// 本文件是 qq-agent-presets bundle 裡的**唯一權威實現**，由 qq-chat / qq-chat-v2 兩個
// agent preset 的 qq-tool-restrict 行共同引用（dsh/agent-presets/<preset>/qq-tool-restrict.mjs
// 只是個 re-export 殼，避免出現兩份會漂移的實現）。
//
// 為什麼引用方式是「包名/子路徑」而不是 `./qq-tool-restrict.mjs`（DSH 0.1.7 的機制變化）：
//   0.1.5 的 preset 是 ~/.dsh/.agent-presets/<preset>/ 目錄，相對名按 preset 目錄解析；
//   0.1.7 的 preset 變成一條 loader 行，子行 name 按**聲明它的 loader 上下文**
//   （= profile 目錄 file:///…/.dsh/profiles/<profile>/）解析，因此 `./x.mjs` 會去找
//   profile 根目錄下的文件（不存在）。bundle patch 文件只對 insert 行自己的 name 做
//   「相對 patch 文件錨定」（dsh-app-boot 的 anchorInsertedPluginNames），不會走進
//   preset 行的 config.plugins —— 所以守衛只能用**從 profile 目錄可解析的裸說明符**。
//   該包以 link: 依賴註冊在 profile package.json，node_modules junction 由
//   scripts/setup-dsh.mjs（或 dsh-super-injector 的 dev_heal_links）維護：
//   不寫死任何絕對路徑，倉庫搬家後重建鏈接即可。
// 作用：
//  1) 用 tools.restrict 把本地執行/文件類工具與開發工具從**工具清單**裡隱藏（註冊期）；
//  2) 用 tools.guard 白名單兜底：任何不在允許範圍內的工具，執行時一律拒絕。
//
// ⚠️ 第 1 條是鐵律 L7 的落點，不是"附註"：仿真會話的 preset 永不包含本地工具。
//    `tools.guard` 只能拒絕**執行**，工具名仍會出現在模型的 schema 裡——
//    那既不滿足"仿真會話不得擁有本地執行能力"的註冊期要求，也會誘導模型去調它。
//    所以本地工具必須同時出現在下面的 restrict 名單裡。
import { sessionBindingDenial } from './qq-self-key.mjs'

export const name = 'qq-tool-restrict'

export const inject = ['tools']

/**
 * 本地執行 / 文件訪問 / 進程控制類工具：仿真會話**不得**擁有。
 *
 * 名字**逐個核對過** DSH 0.1.7-rc.2 實際註冊的工具名（來源包見每條註釋），
 * 不是憑印象列舉。教訓：本名單初版把 `pwsh_persistent`/`bash_persistent`/
 * `cordis`/`goal_write`/`goal_read` 當成工具名，這五個**根本不存在**——
 * 而 `tools.restrict()` 對未知名字會拋錯、被下面的 try/catch 逐個吞掉，
 * 於是壞名字**靜默失效**。`test-preset-local-tools.mjs` 現在會把本數組與
 * DSH 真實工具名集合求差，專門防這類拼寫假名。
 *
 * 2026-09-27 針對 0.1.7-rc.2 重新對賬（不是逐個打補丁）：`dsh-tool-cordis` 仍在，
 * 但 `cordis_define`/`cordis_undefine`/`cordis_run`/`cordis_stop` 四個名字**已被刪除**，
 * 現在只註冊 `cordis_inspect_list`/`cordis_inspect_query`——舊名字留在名單裡
 * 只會換來四條靜默失效的 restrict（正是本名單最怕的失敗模式），
 * 而新名字能讀宿主運行期狀態，屬於必須隱藏的那一類，所以是**替換**不是刪除。
 * 同一輪對賬還補上了 0.1.7 新增的兩個能力：
 *   - `load_workspace_dependencies`（自帶 Python/Node/pnpm 的絕對路徑 ⇒ 等於遞上執行能力）
 *   - `list_subagent_models`（派生 agent 家族，暴露宿主模型路由配置）
 *
 * 來源包（0.1.7-rc.2）：
 *   dsh-tool-pwsh / -pwsh-persistent   → pwsh（persistent 變體註冊的就是 "pwsh"）
 *   dsh-tool-bash / -bash-persistent   → bash（同上）
 *   dsh-tool-fs                        → read / read_image / write / edit
 *   dsh-tool-fs-search                 → glob / grep
 *   dsh-tool-str-replace-editor        → str_replace_editor
 *   dsh-tool-workspace-dependencies    → load_workspace_dependencies
 *                                        （返回內置 Python/Node/pnpm 的絕對路徑）
 *   dsh-tool-subagent                  → subagent / subagent_fork / list_subagent_models
 *   dsh-tool-subagent-control          → send_message / interrupt_agent / list_agents
 *   dsh-tool-workflow / -ralph         → workflow / ralph
 *   dsh-tool-jobs                      → job_list / job_output / job_kill
 *   dsh-tool-todo / -skill / -present  → todo_write / skill / present
 *   dsh-tool-goal                      → get_goal / create_goal / update_goal
 *   dsh-tool-cordis                    → cordis_inspect_list / cordis_inspect_query
 *                                        （讀宿主運行期狀態；0.1.7 已無裝載類工具名）
 *   dsh-plugin-guard（web profile bundle）→ dsh_snapshot / dsh_rollback / incident_resolved
 *                                        （讀寫 package.json/lockfile/patch 並 **spawn pnpm**）
 *   dsh-mode-boost（已裝插件，當前未進 bundles）→ dev_mode_set / _status / _subagent
 *                                        （dev_mode_subagent 會派生 agent）
 *
 * ⚠️ 硬證據：2026-08-29 的一次 **qq-chat-v2 仿真會話**記錄下來的工具清單裡，
 * 除了 MCP 工具就只有 `ask_user_question`、`todo_write`、`dev_mode_*`、
 * `dsh_rollback`、`dsh_snapshot`、`incident_resolved`。也就是說
 * **`dsh_snapshot`/`dsh_rollback` 真的進過仿真會話的 schema**——本名單初版漏了它們。
 *
 * 2026-09-29 針對 DSH 0.2.0-rc.2 重新對賬（同樣不是逐個打補丁，而是拿安裝包重掃）。
 * 對賬工具：`node scripts/scan-dsh-tool-names.mjs`（可重複運行；它從已安裝的
 * `@deepseek-ai/dsh-*` 裡抽真實工具名，與本名單求雙向差）。
 * 該輪結論：**舊名字全部還在**（0 個假名，0.1.7 那次替換後沒有再次改名），
 * 但 0.2.0 的包裡多出 13 個「危險語義」名字是名單沒覆蓋的，逐條判定如下：
 *
 *   ① 真的會進仿真會話、必須隱藏的（它們在**全局層**，所有 preset 都繼承）：
 *      · `list_mcp_resources` / `list_mcp_resource_templates` / `read_mcp_resource`
 *        —— `dsh-base` 的 `mcp-resources` 行**默認啟用**（cordis.patch.yml 裡沒有
 *        disabled），所以每個 QQ 會話都會繼承這三個工具。`read_mcp_resource` 的
 *        `server` 參數可以指向**任意已配置的 MCP server**：用戶一旦掛了
 *        filesystem 之類的能力型 MCP，QQ 群就通過它拿到了文件讀取權。
 *        這正是 L7 要擋的那類越權路徑，因此必須從 schema 裡隱藏。
 *   ② 會派生 agent / 執行外部代碼（當前只在 DSH 自帶 preset 裡掛載，QQ preset 不掛；
 *      列進來是**迴歸網**：別的 composition 一旦把它們推進全局層就被擋住）：
 *      · `subagent_codex` / `subagent_claude_code`（Codex / Claude Code 子智能體）
 *      · `spawn_teammate` / `team_task_create|get|list|update`（實驗性 Team 模式）
 *   ③ 等於把插件裝載權交出去 ⇒ 任意代碼執行：
 *      · `plugin_manager`（安裝/卸載/啟停插件，內部會 spawn pnpm）
 *   ④ 無人值守的自我調度（`dsh-schedule`，0.2.0 起是可選 bundle）：
 *      · `schedule_create` / `schedule_list` / `schedule_update` / `schedule_delete`
 *
 * 2026-10-22 針對 DSH 0.2.1-rc.2 重新對賬（`node scripts/scan-dsh-tool-names.mjs`）。
 * DSH 這輪把不少能力從「實驗組合包」轉正，工具面因此變了三處：
 *   ① **新增一個真的會進仿真會話的全局工具**：`dsh-base` 現在默認掛
 *      `working-directory` + `tool-working-directory` 兩行，於是 `working_directory`
 *      和 `list_mcp_resources` 一樣屬於**全局層繼承**——QQ 會話一定拿得到，
 *      必須從 schema 隱藏（`state/tool-restrict.log` 的 known global tools 實測可見）。
 *   ② 新增終端能力 `dsh-tool-terminal`（`terminal_open|send|read|signal|close|list`）：
 *      終端 = 直接 shell，是本名單第一優先級要擋的東西；當前 composition 沒啟用，
 *      列進來是**迴歸網**（一旦被插件市場/組合包裝上就自動擋）。
 *   ③ 新增會話歷史檢索 `dsh-tool-session-query`
 *      （`session_search|trace`、`session_event_read|search|trace`）：
 *      能跨會話讀事件正文 ⇒ 等於把別的聊天記錄遞給 QQ 群，列進來。
 *   另有兩個「裝載權」入口同輪補上：`plugin_market`（插件市場，等價 plugin_manager）
 *   與 `create_worktree`（寫盤 + 起 git 進程）、`wait_agent`（team 家族同族）。
 *
 * ⚠️ 0.2.1 把 Codex / Claude Code 從內置 preset 改成**按需安裝的可選插件**，
 *    因此 `subagent_codex` / `subagent_claude_code` 在默認安裝裡**不存在**——
 *    restrict 對它們必然拋錯。但用戶一旦裝上那兩個組合包，名字就會回到全局層，
 *    所以仍然保留為**可選項名單**（{@link OPTIONAL_BUNDLE_TOOL_NAMES}）而不是刪掉；
 *    掃描器/測試把這一組排除在「拼錯假名」判定之外，其餘名字照舊逐個對賬。
 */
const LOCAL_EXECUTION_TOOLS = [
  // shell / 進程
  'pwsh', 'bash',
  // 文件讀寫（0.2.2 起 dsh-tool-fs 提供 apply_patch；默認 applyPatch=false，
  // QQ preset 也不掛 tool-fs。列進守衛是迴歸網：一旦某個 composition 打開它，立刻被擋。）
  'read', 'read_image', 'write', 'edit', 'apply_patch', 'str_replace_editor',
  // 文件檢索
  'glob', 'grep',
  // 自帶運行時（Python/Node/pnpm 的絕對路徑）⇒ 等於把"跑代碼"遞給模型
  'load_workspace_dependencies',
  // 派生 agent 與編排（都能間接拿到 shell）
  'subagent', 'subagent_fork', 'list_subagent_models',
  'send_message', 'interrupt_agent', 'list_agents',
  'workflow', 'ralph',
  // 插件/cordis 運行期檢查：能讀宿主狀態（DSH 0.3.0-rc.4 的實際註冊名）
  'cordis_inspect',
  // 0.3.0-rc.4 新增/轉正的危險面（按 rc4 實際註冊名對賬）
  'session_send_message', 'list_host',
  'timeline_pull', 'timeline_read', 'timeline_reply', 'timeline_tasks', 'timeline_tree',
  'enter_worktree', 'exit_worktree',
  'document_render', 'document_convert', 'document_recalculate',
  // CUA 在非 ptc preset 落到 Agent 自身作用域；deny 只遮繼承工具，
  // 這一項不能靠 deny 隱藏，保留在此供迴歸對賬（執行期白名單仍拒絕它）。
  'cua_run_code',
  // 本機文件 + 進程：plugin-guard 會改寫配置並 spawn pnpm
  'dsh_snapshot', 'dsh_rollback', 'incident_resolved',
  // 會話/交付/任務面
  // 注意：`todo_write` 與 `ask_user_question` **故意不在**此名單——它們是下面
  // SAFE_EXACT 允許的無害模型側工具，兩邊不能自相矛盾。
  'job_list', 'job_output', 'job_kill', 'skill', 'present',
  'get_goal', 'create_goal', 'update_goal',
  // 0.2.0 新增對賬（見上方長註釋的 4 類判定）：
  //   ① 全局層默認啟用 ⇒ 真的會進仿真會話
  'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource',
  //   ② 派生 agent / 執行外部代碼
  'spawn_teammate', 'team_task_create', 'team_task_get', 'team_task_list', 'team_task_update',
  //   ③ 插件裝載權（= 任意代碼執行）
  'plugin_manager',
  //   ④ 無人值守的自我調度
  //   0.2.2 對賬（2026-11-05）：調度面改名為 create/list/view/edit。QQ preset 默認不掛
  //   調度工具，所以這不是當前暴露；舊名已不存在，新名補進名單作迴歸網，防止未來
  //   全局層 / composition 掛載時漏藏。
  'schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit',
  // 0.2.1 新增對賬（2026-10-22，見上方長註釋）：
  //   ① dsh-base 默認啟用 ⇒ 全局層繼承
  'working_directory',
  //   ② 終端（= shell）
  'terminal_open', 'terminal_send', 'terminal_read', 'terminal_signal', 'terminal_close', 'terminal_list',
  //   ③ 會話歷史檢索（能讀別的會話的事件正文）
  'session_search', 'session_trace', 'session_event_read', 'session_event_search', 'session_event_trace',
  //   ④ 裝載權 / 寫盤起進程
  'plugin_market', 'create_worktree',
  //   ⑤ team 家族同族補齊
  'wait_agent',
  // 已裝但當前未進 bundles 的插件（一旦加回就是新口子）
  'dev_mode_set', 'dev_mode_status', 'dev_mode_subagent',
]

/**
 * 0.2.1 起改為「按需安裝」的可選能力包裡才會註冊的全局工具名。
 *
 * 它們默認**不存在**於安裝樹裡（0.2.0 時寫在 `dsh-web-app/presets/*.patch.yml`），
 * `tools.restrict()` 對它們必然拋錯——守衛逐個 try/catch 正是為這種名字設計的。
 * 保留的收益：用戶裝上 Codex / Claude Code 組合包後，名字回到全局層時**立刻**被擋，
 * 不必等下一次對賬。
 *
 * 掃描器與測試用這一組把「可選項」和「拼錯的假名」區分開：只有不在本組、又掃不到的
 * 名字才判成假名。
 */
export const OPTIONAL_BUNDLE_TOOL_NAMES = Object.freeze([
  'subagent_codex',
  'subagent_claude_code',
])

const KNOWN_DANGEROUS_GLOBAL_TOOLS = [
  // 本地執行面（見上）
  ...LOCAL_EXECUTION_TOOLS,
  // 按需安裝的可選能力包（0.2.1 起默認不存在；裝上就要擋）
  ...OPTIONAL_BUNDLE_TOOL_NAMES,
  // dsh-super-injector / 開發注入器（0.1.7-rc.2 實測註冊的全局工具）
  // 說明：這些名字是**運行時**才出現的（注入即註冊、卸載即消失），所以只能盡力 restrict；
  // 真正的邊界是下面的執行期白名單。
  'dev_build_plugin',
  'dev_clear_routes',
  'dev_fix_patch',
  'dev_heal_links',
  'dev_inject_plugin',
  'dev_injected_list',
  'dev_install_package',
  'dev_plugin_status',
  'dev_release_plugin',
  'dev_reload_package',
  'dev_scaffold_plugin',
  'dev_self_test',
  'dev_stage_add',
  'dev_stage_call',
  'dev_stage_demote',
  'dev_stage_list',
  'dev_stage_promote',
  'dev_uninject_plugin',
]

// 供 test-preset-local-tools.mjs 導入並與 DSH 真實工具名對賬，避免兩份名單漂移。
export const RESTRICTED_TOOL_NAMES = Object.freeze([...KNOWN_DANGEROUS_GLOBAL_TOOLS])

// 執行期白名單：不在這些範圍內的工具一律拒絕。
// 前綴覆蓋 DSH MCP client 暴露的命名空間工具。
const SAFE_PREFIXES = [
  'mcp__snowluma__',
  'mcp__snowluma-host__',
  'mcp__web-search-safe__',
]

// 無害模型側工具：ask_user_question 用於把問題轉給管理員/用戶，
// todo_write 僅維護任務列表。若後續 preset 不再掛載這些工具，保留無害。
const SAFE_EXACT = new Set([
  'ask_user_question',
  'todo_write',
])

// ── 診斷落盤：restrict 失敗時到底為什麼 ────────────────────────────────────
//
// 為什麼必須落盤（2026-10-18 實測）：重啟之後新建的 QQ 會話 schema 裡，
// `dev_*` **仍然是 18 個**——說明 `ctx.tools.restrict({deny})` 根本沒生效，
// 而失敗被下面的 per-name try/catch 吞掉了。DSH 的 stderr 不落日誌文件（只有啟動失敗
// 才會寫 ~/.dsh/logs），所以「為什麼失敗」在現網完全不可觀測。
//
// 這裡把失敗原因寫到 <repo>/state/tool-restrict.log（有界、只寫最近 20 行），
// 並把失敗的名字在 3 秒後重試一次：如果只是「注入器比 preset 晚註冊」的時序問題，
// 重試就能把工具真正藏掉；如果重試也失敗，日誌裡會留下 DSH 的原始報錯，
// 下次排查不用再猜。
const DIAG_FILE = (() => {
  // 測試可用 QQ_TOOL_RESTRICT_LOG 改到臨時文件，避免汙染真實 state/
  if (process.env.QQ_TOOL_RESTRICT_LOG) return path.resolve(process.env.QQ_TOOL_RESTRICT_LOG)
  try {
    // 本文件位於 <repo>/plugins/qq-agent-presets/，往上兩層就是倉庫根
    return fileURLToPath(new URL('../../state/tool-restrict.log', import.meta.url))
  } catch { return '' }
})()

function writeDiagnostics(lines) {
  if (!DIAG_FILE || !lines.length) return
  // 單行截斷：DSH 的報錯裡會把**整份** known global tools 清單拼進去（實測單行 2KB+），
  // 不截就等於把日誌變成噪聲。保留開頭足夠定位的信息即可。
  const trim = (line) => (line.length > 240 ? `${line.slice(0, 240)}…` : line)
  try {
    const previous = (() => {
      try { return fs.readFileSync(DIAG_FILE, 'utf8').split('\n').filter(Boolean) } catch { return [] }
    })()
    // 有界：只保留最近 20 條（每次 agent 創建都會寫一輪，別讓文件無限長）
    const next = [...previous, ...lines.map(trim)].slice(-20)
    fs.mkdirSync(path.dirname(DIAG_FILE), { recursive: true })
    fs.writeFileSync(DIAG_FILE, next.join('\n') + '\n', 'utf8')
  } catch {}
}

// 拒絕診斷：每個會話只記一次，避免模型反覆試錯刷屏。日誌裡只出現 sessionId 與工具名
// （sessionId 形如 qqb-g-<群號>-<hex>，本來就是本機會話文件的名字）。這條日誌是「升級後
// QQ 工具突然全被拒」時唯一能快速定位的東西 —— 否則只能看到模型說「該會話不可用」。
const loggedBindingDenials = new Set()

function noteBindingDenial(exec, name) {
  try {
    const id = String(exec?.agent?.id ?? '') || '(無 agent)'
    if (loggedBindingDenials.has(id)) return
    if (loggedBindingDenials.size > 200) loggedBindingDenials.clear()
    loggedBindingDenials.add(id)
    console.error(`[qq-tool-restrict] 拒絕 ${name}：會話綁定校驗未通過（agent.id=${id}；` +
      '這通常意味著該會話不是橋接創建的，或 exec 上沒有 agent 字段）')
  } catch {}
}

export function apply(ctx) {
  // 1) 把已知危險全局工具從 schema 隱藏（restrict 只影響繼承的全局層，
  //    不會誤刪 preset 自己註冊的 scoped 工具）。
  // 逐個 restrict：當前 DSH 版本不存在的工具名會單獨拋錯並跳過，
  // 不會導致整批限制失敗（restrict 的 unknown 校驗是整批原子性的）。
  //
  // 口徑（2026-09-27 實測 web profile 的全局層）：實際存在的全局工具只有
  // `dev_*`（注入器）與三個 MCP 命名空間的工具；`read`/`pwsh`/`subagent` 這類
  // 是**各 preset 行自己註冊的 scoped 工具**，在 QQ preset 里根本沒掛載，
  // 因此本名單主要防的是"別的 composition 把它們註冊進全局層"這種迴歸，
  // 以及 MCP 之外的宿主工具（plugin-guard / cordis 檢查工具等）。
  const stamp = new Date().toISOString()
  const failed = []
  const attempt = (names) => {
    let ok = 0
    for (const name of names) {
      try {
        ctx.tools.restrict({ deny: [name] })
        ok += 1
      } catch (error) {
        failed.push({ name, message: String(error?.message ?? error) })
      }
    }
    return ok
  }

  const firstOk = attempt(KNOWN_DANGEROUS_GLOBAL_TOOLS)
  const firstFailed = failed.slice()
  failed.length = 0

  if (firstFailed.length > 0) {
    // 逐個名字的報錯收成一類，避免 18 行重複
    const reasons = [...new Set(firstFailed.map((f) => f.message))]
    console.error(
      `[qq-tool-restrict] restrict 失敗 ${firstFailed.length}/${KNOWN_DANGEROUS_GLOBAL_TOOLS.length}：${reasons.join(' | ')}`
    )
    writeDiagnostics([
      `${stamp} restrict ok=${firstOk} failed=${firstFailed.length} 原因: ${reasons.join(' | ')}`,
      `${stamp} 失敗樣例: ${firstFailed.slice(0, 3).map((f) => f.name).join(', ')}`,
    ])
    // 時序兜底：注入器的工具可能在 preset apply 之後才註冊進全局層。
    // 3 秒後重試失敗項；成功則記一行，失敗保留原因。
    const timer = setTimeout(() => {
      let ok = 0
      const still = []
      for (const { name } of firstFailed) {
        try { ctx.tools.restrict({ deny: [name] }); ok += 1 } catch (error) { still.push(`${name}: ${error?.message ?? error}`) }
      }
      if (ok > 0) console.error(`[qq-tool-restrict] 延遲重試補藏成功 ${ok} 個`)
      writeDiagnostics([
        `${new Date().toISOString()} 延遲重試 ok=${ok} 仍失敗=${still.length}${still.length ? ` 原因: ${still[0]}` : ''}`,
      ])
    }, 3000)
    timer?.unref?.()
  }

  // 2) 執行期白名單：任何不在允許範圍內的工具調用都會被拒絕。
  //
  // 同時做**會話綁定**校驗：QQ MCP 工具裡凡帶 `key` 參數的，都必須指向當前會話。
  // 判據是「參數表**聲明**了 key」而不是「運行時 arguments 裡有 key」—— 聲明才是工具的
  // 身份，運行時 arguments 是模型可控的；用它來判斷「該不該校驗」等於讓攻擊者自己選考卷。
  //
  // 可信身份取自 exec.agent.id（DSH 裡 Agent.id 就是 SessionId，由橋接在 session/create
  // 時預分配、把 QQ 會話 key 編碼進去），模型既看不到也改不了。
  ctx.tools.guard((exec) => {
    const name = exec?.name
    if (typeof name !== 'string' || name.length === 0) return '工具名無效，已拒絕'
    if (SAFE_EXACT.has(name)) return
    if (SAFE_PREFIXES.some((prefix) => name.startsWith(prefix))) {
      // 會話綁定：凡帶 key 的 QQ MCP 工具都必須是**當前會話**。未綁定會話（解不出身份）
      // 同樣拒絕 —— 放行它等於給出跨會話讀取的後門（見 qq-self-key.mjs 的註釋）。
      const denial = sessionBindingDenial(exec, exec?.arguments)
      if (denial) {
        noteBindingDenial(exec, name)
        return denial
      }
      return
    }
    return `工具 "${name}" 不在 QQ 橋接白名單內，已拒絕（僅允許 QQ MCP 工具與無害模型側工具）`
  })
}
