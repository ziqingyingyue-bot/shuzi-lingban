// DSH 工具名抽取：**唯一實現**，供
//   · `scripts/scan-dsh-tool-names.mjs`（人工/升級時對賬，打印清單）
//   · `scripts/test-preset-local-tools.mjs`（登記期斷言，防拼錯假名）
// 共同使用。
//
// 為什麼要抽成模塊：這兩處過去各有一份實現，而測試那份是**模糊**的
// （`\bname:\s*['"]x['"]` 全文件亂掃 + 只認少數包名前綴 + 只讀包根目錄的
// cordis.patch.yml）。結果 0.2.0 對賬時把 10 個**真實存在**的工具名誤判成
// 「假名」——`dsh-mcp-resources` 與 `dsh-experimental-tool-agent-team` 不匹配它
// 的包名白名單，`subagent_codex` 寫在 `dsh-web-app/presets/*.patch.yml` 而不是
// 包根。誤判方向是危險的：它會逼人把真名字從守衛名單裡刪掉。
//
// 抽取規則（都要求**就近錨定**，不把 `systemPrompt.section({ name: 'tool:read' })`
// 這類非工具名當工具）：
//   ① `.register(defineTool({ … name: "X" … }))` —— DSH 所有工具包的註冊形狀
//   ② `toolName: "X"` / `toolName: z.string().default("X")` —— 配置化工具名
//      （dsh-tool-subagent 的 subagent / subagent_fork 就是這樣聲明的）
//   ③ YAML patch 裡的 `toolName: X` 行（任意層級 *.patch.yml，含 presets/ 子目錄）
import fs from 'node:fs';
import path from 'node:path';
import { dshModulesDir } from './dsh-modules.mjs';

/** 名字形態：小寫字母開頭，允許下劃線與連字符，長度合理。 */
export const TOOL_NAME_RE = /^[a-z][a-z0-9_-]{1,40}$/;

/** DSH 自帶包所在目錄（`<node_modules>/@deepseek-ai`）。 */
export function dshPackagesDir() {
  return process.env.DSH_TOOL_PACKAGES || path.join(dshModulesDir(), '@deepseek-ai');
}

/** 用戶安裝的第三方插件目錄（也會註冊工具：plugin-guard / 超級注入器等）。 */
export function dshPluginDirs() {
  const home = process.env.DSH_HOME
    || (process.env.USERPROFILE ? path.join(process.env.USERPROFILE, '.dsh') : null);
  return [home ? path.join(home, 'plugins') : null].filter((p) => p && fs.existsSync(p));
}

function walkFiles(dir, out = [], depth = 0, maxDepth = 5) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (e.name === 'node_modules' || e.name === '.git') continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) { if (depth < maxDepth) walkFiles(full, out, depth + 1, maxDepth); }
    else out.push(full);
  }
  return out;
}

/** 從一個 JS/TS 源文件裡抽取工具名。 */
function extractFromSource(text, source, add) {
  for (const m of text.matchAll(/\.register\(\s*defineTool\(\{[\s\S]{0,400}?\bname:\s*["']([^"']+)["']/g)) {
    add(m[1], source);
  }
  for (const m of text.matchAll(/\btoolName:\s*["']([^"']+)["']/g)) add(m[1], source);
  for (const m of text.matchAll(/\btoolName:\s*[^;\n]*?\.default\(\s*["']([^"']+)["']/g)) add(m[1], source);
  // 獨立的一次性工具文件（defineTool 不掛在 .register( 上時的兜底）
  for (const m of text.matchAll(/defineTool\(\{[\s\S]{0,200}?\bname:\s*["']([^"']+)["']/g)) {
    add(m[1], source);
  }
}

/** 從 YAML patch 裡抽取配置化的工具名。 */
function extractFromPatch(text, source, add) {
  for (const m of text.matchAll(/^\s*(?:-\s*)?toolName:\s*([^\s#]+)\s*$/gm)) {
    add(m[1].replace(/^['"]|['"]$/g, ''), source);
  }
}

/**
 * 抽取已安裝 DSH（及其插件）裡出現的全部工具名。
 *
 * @param options.packagesDir - `@deepseek-ai` 目錄；缺省按 {@link dshPackagesDir} 解析。
 * @param options.pluginDirs - 第三方插件目錄列表；缺省按 {@link dshPluginDirs} 解析。
 * @returns `{ names: Map<name, Set<source>>, packages: string[] }`。
 *          `packages` 是實際掃過的包/插件名，便於診斷「一個都沒掃到」。
 */
export function collectDshToolNames({ packagesDir, pluginDirs } = {}) {
  const names = new Map();
  const packages = [];
  const add = (name, source) => {
    if (!TOOL_NAME_RE.test(name)) return;
    if (!names.has(name)) names.set(name, new Set());
    names.get(name).add(source);
  };

  const roots = [];
  const pkgRoot = packagesDir ?? dshPackagesDir();
  if (fs.existsSync(pkgRoot)) roots.push({ dir: pkgRoot, filter: /^dsh-/ });
  for (const dir of pluginDirs ?? dshPluginDirs()) {
    // 用戶的插件目錄裡全是插件包（含 .bak-* 備份，也一起掃：備份裡的舊名字
    // 仍然說明這個名字曾經真實存在）。
    roots.push({ dir, filter: null });
  }

  for (const { dir, filter } of roots) {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      if (filter && !filter.test(e.name)) continue;
      const pkgDir = path.join(dir, e.name);
      packages.push(e.name);
      for (const f of walkFiles(pkgDir)) {
        let text = '';
        try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
        if (/\.(js|mjs|cjs)$/.test(f) || f.endsWith('.d.ts')) extractFromSource(text, e.name, add);
        else if (/\.patch\.ya?ml$/.test(f)) extractFromPatch(text, e.name, add);
      }
    }
  }
  return { names, packages };
}

/** 便利包裝：只要名字集合。 */
export function dshToolNameSet(options) {
  return new Set(collectDshToolNames(options).names.keys());
}

/**
 * 「危險語義」判定：與本地執行 / 文件 / 進程 / 派生 agent / 宿主運行期相關的名字。
 * 守衛**必須**覆蓋它們。純模型側無害工具由 {@link SAFE_MODEL_TOOLS} 顯式排除。
 *
 * 這是**發現用**的啟發式（寧可多報，人工再判），不是安全邊界本身；
 * 邊界是守衛的 restrict 名單 + 執行期白名單。
 */
export const DANGER_TOOL_RE = /(pwsh|bash|shell|exec|spawn|process|terminal|pty|read|write|edit|file|fs_|glob|grep|patch|str_replace|subagent|agent_|teammate|workflow|ralph|job|skill|present|goal|plan|todo|memory|snapshot|rollback|incident|plugin|cordis|dsh_|dev_|import|install|reload|inject|stage|config|workspace|session|export|office|slash|command|schedule|voice|speech|team|mcp_resource)/;

/** 明確無害、允許出現在仿真會話 schema 裡的模型側工具。 */
export const SAFE_MODEL_TOOLS = new Set(['ask_user_question', 'todo_write']);
