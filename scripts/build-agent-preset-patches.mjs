#!/usr/bin/env node
// build-agent-preset-patches.mjs — 把 dsh/agent-presets/<preset>/ 的 preset 源文件
// 渲染成 DSH 0.1.7 的 bundle patch 文件（plugins/qq-agent-presets/presets/<preset>.patch.yml）。
//
// 背景（為什麼需要「生成」這一步）：
//   0.1.5：preset = ~/.dsh/.agent-presets/<preset>/{preset.yml,agent.cordis.yml} 目錄，DSH 掃目錄。
//   0.1.7：註冊表既不掃目錄也不接受 preset 路徑，preset 變成一條普通 loader 行
//          （@deepseek-ai/dsh-agent-preset），它的 config.plugins 必須是**內聯的行列表**，
//          只能由 bundle 的 patch 文件插入。於是同一份行列表必然存在兩種表示：
//            源（人寫/控制臺改）：dsh/agent-presets/<preset>/{preset.yml,agent.cordis.yml}
//            裝（DSH 讀）：      plugins/qq-agent-presets/presets/<preset>.patch.yml
//          本腳本是兩者之間**唯一**的轉換器：源是唯一權威，產物是純生成物（文件頭寫明「請勿手工編輯」）。
//          setup-dsh.mjs 在安裝時會重新生成；test-agent-preset-patches.mjs 用 --check 釘住不漂移。
//
// 用法：
//   node scripts/build-agent-preset-patches.mjs           # 生成/刷新 patch 文件
//   node scripts/build-agent-preset-patches.mjs --check    # 只校驗產物與源一致（不一致 exit 1）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, '..');

/** 由橋接託管的兩個 preset（順序即 patch 層順序）。 */
export const PRESETS = ['qq-chat', 'qq-chat-v2'];

/** preset 行 id：與 config.id（橋接解析的 preset 名）區分開，方便在 profile patch 裡按行定位。 */
export function presetRowId(name) {
  return `preset-${name}`;
}

/**
 * 守衛行的引用方式：從 profile 目錄可解析的裸說明符。
 *
 * 子行 name 按聲明它的 loader 上下文解析（profile 目錄），不是按 patch 文件或 preset 目錄；
 * bundle patch 的「相對路徑錨定」只作用於 insert 行自身（見 dsh-app-boot 的
 * anchorInsertedPluginNames），走不進 preset 行的 config.plugins。因此這裡用
 * `<bundle 包名>/<子路徑>`：profile package.json 以 link: 依賴聲明該包，
 * node_modules junction 由 setup-dsh.mjs 或 dev_heal_links 維護。
 */
export const GUARD_SPECIFIER = 'qq-agent-presets/qq-tool-restrict.mjs';

/** 源裡允許出現的相對行名 → 新機制下的等價引用。其它相對名一律報錯（避免靜默裝不上）。 */
const RELATIVE_ROW_REWRITES = new Map([
  ['./qq-tool-restrict.mjs', GUARD_SPECIFIER],
]);

export const BUNDLE_DIR = path.join(REPO_ROOT, 'plugins', 'qq-agent-presets');
export function patchFileFor(name) {
  return path.join(BUNDLE_DIR, 'presets', `${name}.patch.yml`);
}
function sourceDirFor(name) {
  return path.join(REPO_ROOT, 'dsh', 'agent-presets', name);
}

function readYaml(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    throw new Error(`讀取失敗 ${file}：${error?.message ?? error}`);
  }
  try {
    return yaml.load(text);
  } catch (error) {
    throw new Error(`${file} 不是合法 YAML：${error?.message ?? error}`);
  }
}

/**
 * 校驗並改寫行列表：只允許已知的相對行名（守衛），其餘相對名視為錯誤。
 * @param {unknown} rows agent.cordis.yml 解析出的行列表
 * @param {string} preset preset 名（診斷用）
 * @returns {object[]} 可寫進 patch 的行列表（深拷貝後的新對象）
 */
function normalizeRows(rows, preset) {
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new Error(`${preset}: agent.cordis.yml 必須是「非空的插件行列表」（頂層數組）`);
  }
  const seen = new Set();
  const walk = (list, at) => list.map((row, index) => {
    const label = `${preset}: ${at} 第 ${index + 1} 行`;
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error(`${label} 不是插件行（應為帶 name 的映射）`);
    if (typeof row.name !== 'string' || row.name === '') throw new Error(`${label} 缺少 name`);
    if (typeof row.id !== 'string' || row.id === '') throw new Error(`${label} 缺少 id`);
    if (seen.has(row.id)) throw new Error(`${preset}: 行 id 重複：${row.id}`);
    seen.add(row.id);
    const next = { ...row };
    if (next.name.startsWith('.') || path.isAbsolute(next.name)) {
      const rewrite = RELATIVE_ROW_REWRITES.get(next.name);
      if (rewrite === undefined) {
        throw new Error(`${label}: 相對/絕對插件名 ${JSON.stringify(next.name)} 在 0.1.7 下會按 profile 目錄解析，`
          + '必須改寫為「bundle 包名/子路徑」或去掉；請在 build-agent-preset-patches.mjs 裡顯式登記改寫規則');
      }
      next.name = rewrite;
    }
    if (row.group === true) {
      if (!Array.isArray(row.config)) throw new Error(`${label} 是 group 行但 config 不是行列表`);
      next.config = walk(row.config, `${at}/${row.id}`);
    }
    return next;
  });
  const normalized = walk(rows, 'plugins');
  for (const required of ['persona', 'qq-tool-restrict']) {
    if (!seen.has(required)) throw new Error(`${preset}: 行列表缺少 ${required} 行（安全/人格邊界不允許缺失）`);
  }
  return normalized;
}

/** 渲染一個 preset 的 patch 文件內容。 */
export function renderPatch(name) {
  const dir = sourceDirFor(name);
  const meta = readYaml(path.join(dir, 'preset.yml'));
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) throw new Error(`${name}: preset.yml 必須是映射`);
  for (const field of ['name', 'description', 'order']) {
    if (meta[field] === undefined) throw new Error(`${name}: preset.yml 缺少 ${field}`);
  }
  const plugins = normalizeRows(readYaml(path.join(dir, 'agent.cordis.yml')), name);
  const row = {
    id: presetRowId(name),
    name: '@deepseek-ai/dsh-agent-preset',
    config: {
      id: name,
      name: meta.name,
      description: meta.description,
      order: meta.order,
      plugins,
    },
  };
  const header = [
    `# 本文件由 scripts/build-agent-preset-patches.mjs 生成，請勿手工編輯。`,
    `# 源：dsh/agent-presets/${name}/preset.yml + agent.cordis.yml（人格正文與工具面都在那裡改）。`,
    `# 作用：把 ${name} 作為一條 @deepseek-ai/dsh-agent-preset 行插入 profile（DSH 0.1.7+ 的 preset 機制）。`,
    `# 守衛行 qq-tool-restrict 用裸說明符 ${GUARD_SPECIFIER}：子行 name 按 profile 目錄解析，`,
    `# 該包以 link: 依賴註冊在 profile package.json（node_modules junction 由 setup-dsh.mjs 維護）。`,
    '',
  ].join('\n');
  // lineWidth: -1 —— 長行不折行，產物與源逐字對應，diff 只反映真實改動。
  return `${header}${yaml.dump([{ insert: [row] }], { lineWidth: -1, noRefs: true })}`;
}

/** 生成（或校驗）全部 patch 文件。@returns {{file:string,changed:boolean}[]} */
export function buildPatches({ check = false, log = () => {} } = {}) {
  const results = [];
  for (const name of PRESETS) {
    const file = patchFileFor(name);
    const content = renderPatch(name);
    const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
    // Git may check text files out as CRLF on Windows; line endings are not
    // preset drift. YAML string escapes remain intact in this comparison.
    const changed = current?.replace(/\r\n/g, '\n') !== content;
    if (changed && !check) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content, 'utf8');
    }
    log(`${changed ? (check ? '✗ 需重新生成' : '✓ 已生成') : '· 已是最新'} ${path.relative(REPO_ROOT, file)}`);
    results.push({ file, changed });
  }
  return results;
}

// 直接執行時：默認生成，--check 只校驗。
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const check = process.argv.includes('--check');
  const results = buildPatches({ check, log: (line) => console.log(`[preset-patches] ${line}`) });
  const stale = results.filter((r) => r.changed);
  if (check && stale.length > 0) {
    console.error(`[preset-patches] ERROR: ${stale.length} 個 patch 文件與源不一致；請運行 node scripts/build-agent-preset-patches.mjs`);
    process.exit(1);
  }
  console.log('[preset-patches] Done');
}
