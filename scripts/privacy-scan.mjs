// 發佈前隱私與敏感信息掃描（**離線、只讀、不聯網**）。
//
// 為什麼需要它：這個項目在一臺真實機器上跑過，工作樹裡散落著真實 QQ 號、群號、本機絕對路徑、
// 令牌、以及個人化的人格卡內容。任何一次"忘了 gitignore 就直接推"都會把這些永久寫進公開倉庫歷史
// ——而 Git 歷史裡的東西刪提交是刪不掉的（還會被 fork 保留）。
//
// 工作方式：掃描**將要被提交的內容**（`git ls-files` 的文件 + 未跟蹤但沒被 ignore 的文件），
// 逐條匹配規則；命中即失敗（退出碼 1），並只打印**脫敏後的片段**（絕不回顯憑據本身）。
//
// 用法：
//   node scripts/privacy-scan.mjs                # 掃描當前工作樹（推薦：提交前/發佈前）
//   node scripts/privacy-scan.mjs --tracked-only # 只掃 git 已跟蹤文件
//   node scripts/privacy-scan.mjs --history      # 追加掃描**全部 git 歷史**（發佈前必跑）
//   node scripts/privacy-scan.mjs --json         # 機讀輸出
//
// 規則來源：`scripts/privacy-rules.json`（可自己加；裡面的值是**你機器上的真實標識**，不入庫）。

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const RULES_FILE = path.join(__dirname, 'privacy-rules.json');
const args = process.argv.slice(2);
const trackedOnly = args.includes('--tracked-only');
const withHistory = args.includes('--history');
const asJson = args.includes('--json');

// 默認規則：即使沒有 privacy-rules.json 也能擋住最常見的一類洩漏。
const DEFAULT_RULES = {
  comment: '默認規則。請把 privacy-rules.json 加進 .gitignore（它含你的真實 QQ 號/路徑），本文件是脫敏模板。',
  deny: [
    // 段內**允許空格**：真實工作目錄常見 `D:\Projects\my workspace\...`。
    // 早先排除 `\s` 的寫法會把這類路徑整體漏掉（實測：連已知洩漏都掃不出來）。
    { name: '本機絕對路徑（Windows 用戶目錄）', pattern: '[A-Za-z]:\\\\Users\\\\[^\\\\"\'`<>]{2,}', flags: 'i', reject: rejectUserDirPath },
    { name: '本機絕對路徑（非系統盤的頂層目錄）', pattern: '(?<![A-Za-z0-9])(?!C:)[A-Za-z]:\\\\[^\\\\"\'`|<>]{2,}\\\\', flags: 'i', reject: rejectWindowsPathShape },
    { name: 'QQ 號/群號（9-10 位連續數字）', pattern: '(?<![0-9])[1-9][0-9]{8,9}(?![0-9])', flags: '' },
    // 真實憑據是**高熵**的；`dea3ce8c408a...` 這種 40 位全 hex 是 git commit SHA，
    // 報它屬於純粹的噪音（會讓整個掃描被無視）。所以只報"含非 hex 字符的長串"。
    { name: '疑似令牌/密鑰（高熵串）', pattern: '(?<![0-9a-zA-Z])[0-9a-zA-Z_-]{32,}(?![0-9a-zA-Z])', flags: '', requireNonHex: true },
    // 憑據賦值：**空值/佔位符不算**（`accessToken: ''` 是模板常態，報它只會製造噪音）。
    { name: '疑似憑據賦值（有實際值）', pattern: '(?:access[_-]?token|api[_-]?key|password|passwd|secret)["\']?\\s*[:=]\\s*["\']?[A-Za-z0-9_\\-./+=]{12,}', flags: 'i' },
    { name: '私鑰頭', pattern: '-----BEGIN [A-Z ]*PRIVATE KEY-----', flags: '' },
    { name: '帶憑據的 URL', pattern: 'https?://[^/\\s:@]+:[^/\\s:@]+@', flags: 'i' },
  ],
  // 這些文件本來就不該進公開倉庫；出現即失敗（無論內容）。
  denyFiles: ['config.json', 'state/', 'audio/', '*.log', '*.bak', '*.bak-*', 'roles/*.md.bak*'],
  // 路徑/整行匹配到這些就跳過（脫敏模板、示例、測試夾具、已聲明含佔位符的文檔）。
  // 注意：這是**誤報白名單**，不是"這些文件不用檢查"——加入前先確認裡面確實只有佔位數據。
  allowPaths: [
    'scripts/privacy-', 'config.example.json', 'package-lock.json', 'src/sensitive.js',
    // 測試夾具/迴歸腳本：裡面是刻意構造的假 ID 與假憑據
    'scripts/test-', 'scripts/console-ui-', 'scripts/fixtures/', 'scripts/audit-bridge-harness.mjs',
    'scripts/check-onebot-status.mjs', 'scripts/send-test-group.mjs', 'scripts/send-voice.mjs',
    'scripts/setup-dsh.mjs', 'scripts/patch-', 'scripts/verify-', 'scripts/probe-',
    // ── 以下三項來自一次獨立複核：在**全新克隆**裡掃描會報 15 條命中，全部是誤報，
    //    但它們此前只寫在本地 privacy-rules.json（不入庫）裡，所以對外部驗證者而言
    //    這道閘門永遠是紅的。把誤報放進來，閘門才是可用的。
    //    逐條依據：docs/guides/PRIVACY.md 是**講解脫敏規則**的文檔，裡面的
    //    `C:\Users\<名字>\…` / `https://user:pass@host` / `-----BEGIN … PRIVATE KEY-----`
    //    就是它要舉例的佔位符；src/bridge.js:1706 是註釋裡的示例 `D:\...\audio\xxx.mp3`；
    //    src/bridge.js 的 `accessToken:` 與 src/dsh-client.js 的 `secret =` 命中的都是
    //    **運行時從配置/憑據文件讀取**的賦值，源碼裡沒有任何憑據字面量。
    //    ⚠️ 代價必須說清：allowPaths 是**按文件**粒度放行的，所以 bridge.js / dsh-client.js
    //    今後新增的真實洩漏不會被掃出來。要收緊，正確做法是給掃描器加
    //    「文件 + 規則名」粒度（或讓憑據規則只認高熵字面量），而不是繼續往這裡加文件。
    'docs/guides/PRIVACY.md', 'src/bridge.js', 'src/dsh-client.js',
    // ── 隨包第三方運行時的誤報白名單（本地發佈副本維護）────────────────────
    // 僅放行以下 6 個經逐條複核的第三方官方／許可文件與純佔位模板（SnowLuma
    // 客戶端文件的哈希在 vendor/SnowLuma-v2.4.2-SHA256SUMS.txt，Node.js 許可
    // 全文的哈希在 vendor/Node.js-v24.22.1-LICENSE.sha256）；vendor 下的自建腳本仍全部掃描。
    //   · Node.js-LICENSE.txt：libtabe/ipadic 許可正文中的 ----COPYING...---- 分隔線；
    //   · config-page-*.js：密碼強度校驗的常見弱口令字典與匹配器變量名；
    //   · index-*.js：React 內部標識 unstable_now / UNSAFE_componentWillReceiveProps /
    //     input type="password"；
    //   · settings-page-*.js：證書輸入框的佔位符 -----BEGIN CERTIFICATE-----（非 PRIVATE KEY）。
    //   · index.mjs：官方伺服器端打包檔中的 accessToken 變數名、高熵常數與大量數字片段，
    //     已核對為程式碼／套件資料，無本機憑據；
    //   · config/bootstrap.local.example.cmd：只含 replace-with-... 佔位字串，無真實口令。
    // 不對整個 vendor/ 放行，避免未來把真實令牌誤寫進自建腳本時漏報。
    'vendor/licenses/Node.js-LICENSE.txt',
    'vendor/snowluma/client/assets/config-page-B0emcOKR.js',
    'vendor/snowluma/client/assets/index-DolPqBYW.js',
    'vendor/snowluma/client/assets/settings-page-C7mrOgzU.js',
    'vendor/snowluma/index.mjs',
    'vendor/snowluma/config/bootstrap.local.example.cmd',
  ],
};

/**
 * Windows 路徑的「形狀級」噪音過濾，工作樹與歷史掃描共用。
 *
 * 只排除：文檔佔位符（`<名字>`、`...`）、Windows 文件名裡本來就非法的字符（`* ? |`）、
 * 以及源碼裡的轉義/正則片段（`d:\s*(...)`、`t:\n  ...`）。
 * **不排除括號/方括號/花括號**——它們是合法目錄名字符（如 `D:\Projects (2024)\...`），
 * 一刀切排除會造成真實路徑的漏報。
 */
function rejectWindowsPathShape(value) {
  return (/[<>…]|\.\.\./.test(value)
    || /[\\/](?:path|xxx|example)[\\/]/i.test(value)
    || /[*?|]/.test(value)
    || /\\[sSdDwWnNtT][([*+?\\]/.test(value)
    || /\\[nrt]\s/.test(value));
}

/** 用戶目錄規則額外排除「用戶名本身就是佔位符」的寫法。 */
function rejectUserDirPath(value) {
  return (rejectWindowsPathShape(value)
    || /[\\/](?:someone|x|user|username|example|名字|用戶名)(?:[\\/]|$)/i.test(value));
}

function loadRules() {
  if (!fs.existsSync(RULES_FILE)) return { ...DEFAULT_RULES, fromFile: false };
  try {
    const raw = JSON.parse(fs.readFileSync(RULES_FILE, 'utf8').replace(/^\uFEFF/, ''));
    return {
      ...DEFAULT_RULES,
      ...raw,
      deny: [...(raw.deny ?? []), ...DEFAULT_RULES.deny],
      denyFiles: [...(raw.denyFiles ?? []), ...DEFAULT_RULES.denyFiles],
      allowPaths: [...(raw.allowPaths ?? []), ...DEFAULT_RULES.allowPaths],
      fromFile: true,
    };
  } catch (error) {
    console.error(`[privacy-scan] 無法解析 ${RULES_FILE}：${error?.message ?? error}`);
    process.exit(2);
  }
}

/** 收集候選文件：git 已跟蹤 + 未跟蹤但未被 ignore 的。git 不可用時退化為目錄遍歷。 */
function listFiles() {
  const git = (a) => {
    const res = spawnSync('git', a, { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
    if (res.error || res.status !== 0) return null;
    return (res.stdout ?? '').split('\n').map((s) => s.trim()).filter(Boolean);
  };
  const tracked = git(['ls-files']);
  if (tracked) {
    if (trackedOnly) return { files: tracked, via: 'git ls-files' };
    const others = git(['ls-files', '--others', '--exclude-standard']) ?? [];
    return { files: [...new Set([...tracked, ...others])], via: 'git ls-files' };
  }
  // git 不可用（沙箱禁止 spawn / 沒裝 git / 不是倉庫）：退化為目錄遍歷 + 讀 .gitignore。
  // 這樣腳本在任何環境下都能給出**有意義的**結果，而不是一句"拿不到文件列表"。
  const ignores = readGitignorePatterns();
  const out = [];
  const seen = new Set();
  const MAX_DEPTH = 24;
  const MAX_FILE_BYTES = 8 * 1024 * 1024;
  const walk = (dir, rel, depth) => {
    if (depth > MAX_DEPTH) return;
    // 真實存在的坑：本倉庫裡 `state/setup-dsh-test-home/plugins/qq-mode-console` 是一個
    // **junction**，指回倉庫自身 ⇒ 樸素遍歷會無限遞歸。所以必須顯式跳過所有 reparse point
    // （junction / 符號鏈接）。Windows 上 Node 的 Dirent.isSymbolicLink() 對 junction 不可靠，
    // 因此這裡直接看 lstat 的 ReparsePoint 屬性，再用 realpath 去重兜底。
    let real;
    try { real = fs.realpathSync(dir); } catch { return; }
    if (seen.has(real)) return;
    seen.add(real);
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (SKIP_DIRS.has(e.name) || SKIP_DIRS.has(childRel)) continue;
      if (ignores.some((re) => re.test(childRel) || re.test(`${childRel}/`))) continue;
      const abs = path.join(dir, e.name);
      let st = null;
      try { st = fs.lstatSync(abs); } catch { continue; }
      if (st.isSymbolicLink() || (st.attributes !== undefined && (st.attributes & 0x400) !== 0)) {
        // 0x400 = FILE_ATTRIBUTE_REPARSE_POINT
        continue;
      }
      if (st.isDirectory()) walk(abs, childRel, depth + 1);
      else if (st.isFile()) {
        if (st.size > MAX_FILE_BYTES) continue;
        out.push(childRel);
      }
    }
  };
  walk(ROOT, '', 0);
  return { files: out, via: `目錄遍歷（git 不可用，已盡力套用 .gitignore；跳過 ${seen.size} 個真實目錄）` };
}

// 永遠跳過的目錄：依賴、緩存、git 元數據、以及**用戶數據**（後者的處理方式是"出現即報錯"，
// 見 denyFiles，不需要進去掃內容）。少跳一個目錄就可能讓掃描去讀幾十萬行依賴代碼。
const SKIP_DIRS = new Set([
  '.git', 'node_modules', '.npm-cache', '.cache', 'dist', 'build', 'coverage',
  'state', 'audio', 'assets/vendor',
]);

/** 把 .gitignore 裡"簡單形態"的規則轉成正則（夠用即可：目錄名、文件名、*.ext、/path）。 */
function readGitignorePatterns() {
  let text = '';
  try { text = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8'); } catch { return []; }
  const out = [];
  for (let line of text.split('\n')) {
    line = line.trim();
    if (!line || line.startsWith('#') || line.startsWith('!')) continue;
    const p = line.replace(/^\//, '').replace(/\/$/, '');
    if (!p) continue;
    // 關鍵點：`*.log` 這類"只有 basename 通配"的規則要匹配**任意目錄下**的同名文件，
    // 而不是拼成 `^*\.log`（那是個非法正則）。含 `/` 的規則按路徑前綴匹配。
    const hasSlash = p.includes('/');
    const base = hasSlash ? p : path.basename(p);
    const baseRe = globToRe(hasSlash ? p : base).source;
    try {
      out.push(hasSlash
        ? new RegExp(`(?:^|/)${baseRe}(?:/|$)`)
        : new RegExp(`(?:^|/)${baseRe}$`));
    } catch { /* 忽略無法解析的規則 */ }
  }
  return out;
}

const BINARY_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.mp4', '.webm', '.wav', '.mp3', '.ico', '.zip', '.tgz', '.exe', '.dll', '.node', '.woff', '.woff2', '.ttf', '.zstd']);

function looksBinary(buf) {
  const n = Math.min(buf.length, 4096);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

function mask(snippet) {
  // 只保留頭尾，中間打碼——報告本身不能成為洩漏源。
  const s = String(snippet).replace(/[\r\n]+/g, ' ').trim();
  if (s.length <= 12) return s.replace(/./g, '*');
  return `${s.slice(0, 6)}…${s.slice(-4)}`;
}

function globToRe(glob) {
  const esc = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\u0000/g, '.*');
  return new RegExp(`^${esc}$`);
}

const rules = loadRules();
if (process.env.QQ_BRIDGE_PRIVACY_DEBUG) console.error('[privacy-scan:debug] rules loaded');
const listed = listFiles();
if (process.env.QQ_BRIDGE_PRIVACY_DEBUG) console.error(`[privacy-scan:debug] listed ${listed.files.length} files via ${listed.via}`);
const files = listed.files;
if (!files.length) {
  console.error('[privacy-scan] 沒有拿到任何文件（目錄遍歷失敗或倉庫為空）');
  process.exit(2);
}

const allowRe = rules.allowPaths.map((p) => (p.includes('*') ? globToRe(p) : new RegExp(`^${p.replace(/[.+^${}()|[\]\\]/g, '\\$&')}`)));
const denyFileRes = rules.denyFiles.map((p) => ({ glob: p, re: globToRe(p) }));

const findings = [];
for (const rel of files) {
  const normalized = rel.split(path.sep).join('/');
  // ① 文件級：本來就不該出現的文件
  for (const { glob, re } of denyFileRes) {
    if (re.test(normalized)) findings.push({ kind: 'file', rule: `不應入庫的文件（${glob}）`, file: normalized, masked: '' });
  }
  if (allowRe.some((re) => re.test(normalized))) continue;
  if (BINARY_EXT.has(path.extname(normalized).toLowerCase())) continue;
  const abs = path.join(ROOT, rel);
  let buf;
  try { buf = fs.readFileSync(abs); } catch { continue; }
  if (looksBinary(buf)) continue;
  const text = buf.toString('utf8');
  // ② 內容級：一個文件裡同一規則最多報 3 處（帶行號），方便直接定位；不要把整文件刷屏。
  for (const rule of rules.deny) {
    let re;
    // 必須帶 `g`：默認規則裡有 `flags: ''` 的條目，而非全局正則的 `exec()` 不推進
    // `lastIndex` —— 同一個位置會被反覆命中，表現為「同一條命中報 3 次」以及
    // 「匹配過多/過慢」的假截斷（實測：src/media-normalize.js 的 3 條誤報、
    // public/console.html 的假截斷都是這個原因）。
    const flags = new Set((rule.flags ?? '').split(''));
    flags.add('g');
    try { re = new RegExp(rule.pattern, [...flags].join('')); }
    catch (error) { console.error(`[privacy-scan] 規則「${rule.name}」正則非法：${error.message}`); continue; }
    re.lastIndex = 0;
    let m;
    let hits = 0;       // 已上報的命中數（上限 3）
    let attempts = 0;   // 正則**總迭代次數**（含被過濾掉的）
    const started = Date.now();
    // 迭代上限必須獨立於 hits：被過濾掉的匹配也會讓 lastIndex 每次只前進 1 個字符，
    // 在一個"全是 hex 串"的文檔裡（本倉庫的 TOKEN_OPTIMIZATION.md 就是）會出現
    // 數十萬次迭代而 hits 始終為 0 —— 表現為整個掃描卡死。
    while ((m = re.exec(text)) !== null && hits < 3 && attempts < 5000 && Date.now() - started < 3000) {
      attempts += 1;
      const value = m[0];
      if (m.index === re.lastIndex) re.lastIndex += 1; // 空匹配保護
      if (rule.reject && rule.reject(value)) continue;
      if (isNoise(value, rule)) continue;
      hits += 1;
      const line = text.slice(0, m.index).split('\n').length;
      findings.push({ kind: 'content', rule: rule.name, file: normalized, line, masked: mask(value) });
    }
    if (attempts >= 5000 || Date.now() - started >= 3000) {
      // 覆蓋不完整必須**算失敗**，不能只打一行警告：靜默降級的掃描器會讓人誤以為
      // 「沒報問題 = 沒問題」。要恢復通過，請調高下面這兩個上限或縮小該規則。
      console.error(`[privacy-scan] ❌ ${normalized} 的「${rule.name}」匹配過多/過慢，已提前結束該規則（結果不完整）`);
      findings.push({ kind: 'scan', rule: `掃描未完成（${rule.name}）`, file: normalized, masked: '' });
    }
  }
}

/**
 * 噪音過濾：把**明顯不是秘密**的命中擋掉。
 *
 * 為什麼必須做：一個"什麼都報"的掃描器等於沒有掃描器——用戶看兩眼就不看了。
 * 這裡擋掉的三類是實測出來的主要噪音源：
 *   - 全 hex 的長串：git commit SHA（`dea3ce8c408a…`）而不是密鑰；
 *   - 全大寫下劃線的長串：環境變量名 / 常量名（`PLAYWRIGHT_MODULE`）；
 *   - 連字符/點號分隔的小寫長串：文件名/包名/路徑片段（`bridge.js.bak-20260821-1722-currentRoleHint`）。
 * 真憑據是**混合大小寫 + 數字**的高熵串，因此下面要求"同時含小寫與大寫與數字"。
 */
function isNoise(value, rule) {
  if (rule.requireNonHex && /^[0-9a-f]+$/i.test(value)) return true;
  // 全大寫的標識符/常量/文檔編號：`PLAYWRIGHT_MODULE`、`AUDIT_2026-10-18_MEDIA_AND_WATERMARK`
  // 都會被高熵規則命中，但它們不可能是憑據（憑據是大小寫+數字混合）。
  if (/^[A-Z0-9_-]+$/.test(value)) return true;
  if (/^[a-z0-9._-]+$/.test(value)) return true;                     // 文件名/包名/路徑片段
  if (/^[A-Za-z0-9]+$/.test(value) && !(/[a-z]/.test(value) && /[A-Z]/.test(value) && /[0-9]/.test(value))) return true;
  return false;
}

/**
 * 歷史掃描：工作樹掃描看不見「已經提交過、後來刪掉」的內容，而這正是最危險的一類
 * ——刪文件不會刪歷史，fork 還會永久保留。這裡用 `git grep` 遍歷所有可達提交，
 * 只跑**低誤報、ERE 可用**的規則（高熵規則誤報太多，不適合掃歷史）。
 *
 * 這是**發佈前**的檢查，不進 CI：CI 默認淺克隆，看不到歷史；全歷史掃描也明顯更慢。
 */
const HISTORY_RULES = [
  {
    name: '本機絕對路徑（Windows 用戶目錄）',
    check: /[A-Za-z]:\\Users\\[^\\"'`<>]{2,}/,
    // 佔位符：`C:\Users\<名字>\…`、`C:\Users\someone\config.json`、`C:\Users\x\Music`
    reject: rejectUserDirPath,
  },
  {
    name: '本機絕對路徑（非系統盤）',
    // 段內**允許空格**：真實工作目錄常見 `D:\Projects\my workspace\...`，
    // 早先排除 `\s` 的寫法會把這類路徑整體漏掉（實測漏掉了已知洩漏）。
    check: /[A-Za-z]:\\[^\\"<>]+\\[^\\"<>]+\\/,
    reject: (v) => (/^[Cc]:/.test(v) || rejectWindowsPathShape(v)),
  },
  { name: '私鑰頭', check: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  {
    name: '帶憑據的 URL',
    check: /https?:\/\/[^/\s:@]+:[^/\s:@]+@/,
    // 只排除「密碼本身就是佔位符」或「主機是佔位符」的寫法（`https://user:pass@host`）。
    // 真實但使用了 `user` 作為用戶名、密碼是實際值的 URL 仍然要報。
    reject: (v) => (/[<>…]/.test(v) || /:(?:pass|password|placeholder|test|demo)@/i.test(v)
      || /@(?:host|localhost|example)(?:[:/]|$)/i.test(v)),
  },
  {
    name: '已知密鑰前綴',
    check: /(?:sk-|ghp_|gho_|ghs_|xox[baprs]-|AKIA)[A-Za-z0-9_-]{16,}/,
    // 測試夾具裡的 `sk-test-only-for-unit-test` / `sk-from-dsh-credentials`：
    // 真 key 是大小寫+數字混合，這些是純小寫連字符。
    reject: (v) => (/(?:test|fake|dummy|example|fixture|sample)/i.test(v) || /^[a-z0-9_-]+$/.test(v)),
  },
  {
    name: 'QQ 號/群號（9-10 位連續數字）',
    check: /(?<![0-9])[1-9][0-9]{8,9}(?![0-9])/,
    noise: true,
  },
];

const HISTORY_MAX_BLOB_BYTES = 8 * 1024 * 1024;

/** 單個 blob 首次出現在歷史裡的提交（只給命中項查，避免對每個對象都跑 git log）。 */
function commitsForBlob(oid) {
  try {
    const res = spawnSync('git', ['log', '--all', '--find-object', oid, '--format=%h', '--max-count=3'],
      { cwd: ROOT, encoding: 'utf8', timeout: 30000 });
    if (res.error || res.status !== 0) return '';
    return (res.stdout ?? '').split('\n').map((s) => s.trim()).filter(Boolean).slice(0, 3).join(',');
  } catch {
    return '';
  }
}

/**
 * 遍歷**每一個歷史 blob**（而不是每一條 `git grep` 結果），用與工作樹掃描相同的 JS 正則。
 *
 * 為什麼不直接用 `git grep -E`：POSIX ERE 不支持 lookbehind，`\\` 的轉義在不同平臺/版本
 * 上行為不一致（實測 `git grep -E '[A-Za-z]:\\\\...'` 在本機掃不出已知的 `D:\Projects\...`）。
 * 逐 blob 讀一次內容，既避開這些坑，也不會因為「同一文件在幾十個提交裡沒變」而重複報告。
 */
function scanHistory() {
  const revs = spawnSync('git', ['-c', 'core.quotepath=false', 'rev-list', '--all', '--objects'],
    { cwd: ROOT, encoding: 'utf8', timeout: 120000, maxBuffer: 128 * 1024 * 1024 });
  if (revs.error || revs.status !== 0 || !(revs.stdout ?? '').trim()) {
    console.error('[privacy-scan] ❌ 歷史掃描失敗：拿不到 git 對象列表');
    findings.push({ kind: 'history', rule: '歷史掃描沒有執行', file: '(git rev-list)', masked: '' });
    return;
  }

  // 對象清單 → 只要 blob，並按 oid 去重（同一內容出現在多個提交裡只掃一次）。
  const typed = spawnSync('git', ['cat-file', '--batch-check=%(objectname) %(objecttype) %(rest)'],
    { cwd: ROOT, encoding: 'utf8', input: revs.stdout, timeout: 120000, maxBuffer: 128 * 1024 * 1024 });
  if (typed.error || typed.status !== 0) {
    console.error('[privacy-scan] ❌ 歷史掃描失敗：無法識別 git 對象類型');
    findings.push({ kind: 'history', rule: '歷史掃描沒有執行', file: '(git cat-file)', masked: '' });
    return;
  }
  const blobs = new Map(); // oid -> 第一次出現的路徑
  for (const line of (typed.stdout ?? '').split('\n')) {
    const i = line.indexOf(' ');
    if (i < 0) continue;
    const oid = line.slice(0, i);
    const rest = line.slice(i + 1);
    const j = rest.indexOf(' ');
    if (j < 0) continue;
    if (rest.slice(0, j) !== 'blob') continue;
    const p = rest.slice(j + 1);
    if (!p || BINARY_EXT.has(path.extname(p).toLowerCase())) continue;
    if (!blobs.has(oid)) blobs.set(oid, p);
  }
  if (!blobs.size) return;

  const batch = spawnSync('git', ['cat-file', '--batch'],
    { cwd: ROOT, input: `${[...blobs.keys()].join('\n')}\n`, timeout: 300000, maxBuffer: 256 * 1024 * 1024 });
  if (batch.error || batch.status !== 0 || !batch.stdout) {
    console.error('[privacy-scan] ❌ 歷史掃描失敗：無法讀取歷史文件內容');
    findings.push({ kind: 'history', rule: '歷史掃描沒有執行', file: '(git cat-file --batch)', masked: '' });
    return;
  }

  const seen = new Set();
  // 每個規則只編譯一次：歷史 blob 裡會有幾十萬行，逐行 new RegExp 會明顯拖慢。
  const compiled = new Map();
  const scanLine = (rule, fileKey, fileLabel, lineNo, text) => {
    if (!text) return;
    let re = compiled.get(rule);
    if (!re) {
      const flags = new Set(rule.check.flags.split(''));
      flags.add('g');
      re = new RegExp(rule.check.source, [...flags].join(''));
      compiled.set(rule, re);
    }
    let m;
    let hits = 0;
    while ((m = re.exec(text)) !== null && hits < 3) {
      if (m.index === re.lastIndex) re.lastIndex += 1;
      const value = m[0];
      if (rule.reject && rule.reject(value)) continue;
      if (rule.noise && isNoise(value, {})) continue;
      hits += 1;
      const masked = mask(value);
      // 同一處洩漏會橫跨很多提交（同一個文件甚至會有多個 blob 版本）；
      // 去重鍵只用「規則+路徑+片段」，顯示時才附帶提交號。
      const key = `${rule.name}|${fileKey}|${masked}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const file = typeof fileLabel === 'function' ? fileLabel() : fileLabel;
      findings.push({ kind: 'history', rule: rule.name, file, line: lineNo, masked });
    }
  };

  let pos = 0;
  while (pos < batch.stdout.length) {
    const nl = batch.stdout.indexOf(0x0a, pos);
    if (nl < 0) break;
    const header = batch.stdout.toString('utf8', pos, nl);
    pos = nl + 1;
    const [oid, type, sizeText] = header.split(' ');
    if (type === 'missing') break;
    const size = Number(sizeText);
    if (!Number.isFinite(size)) break;
    const content = batch.stdout.subarray(pos, pos + size);
    pos += size + 1; // 跳過 git 追加的換行
    if (type !== 'blob') continue;
    if (size > HISTORY_MAX_BLOB_BYTES || looksBinary(content)) continue;
    const file = blobs.get(oid) ?? '(unknown)';
    // 只有真的命中時才查提交號（`git log --find-object` 不便宜）。
    const label = () => {
      const commits = commitsForBlob(oid);
      return commits ? `${file} @ ${commits}` : file;
    };
    const lines = content.toString('utf8').split('\n');
    for (const rule of HISTORY_RULES) {
      for (let ln = 0; ln < lines.length; ln += 1) scanLine(rule, file, label, ln + 1, lines[ln]);
    }
  }

  // 提交信息同樣是公開內容（`git log` 直接可見），一併掃描。
  const log = spawnSync('git', ['--no-pager', 'log', '--all', '--format=%h%x09%B%x00'],
    { cwd: ROOT, encoding: 'utf8', timeout: 120000, maxBuffer: 64 * 1024 * 1024 });
  if (!log.error && log.status === 0) {
    for (const record of (log.stdout ?? '').split('\u0000')) {
      const tab = record.indexOf('\t');
      if (tab < 0) continue;
      const hash = record.slice(0, tab).trim();
      const body = record.slice(tab + 1).split('\n');
      for (const rule of HISTORY_RULES) {
        const label = `(commit message) @ ${hash}`;
        body.forEach((line, i) => scanLine(rule, label, label, i + 1, line));
      }
    }
  }
}

if (withHistory) scanHistory();

if (asJson) {
  console.log(JSON.stringify({ rulesFromFile: rules.fromFile, source: listed.via, scanned: files.length, historyScanned: withHistory, findings }, null, 2));
} else {
  console.log(`[privacy-scan] 規則來源：${rules.fromFile ? 'scripts/privacy-rules.json + 內置默認' : '僅內置默認（建議補 privacy-rules.json）'}`);
  console.log(`[privacy-scan] 掃描文件數：${files.length}（來源：${listed.via}${withHistory ? '；含 git 歷史' : ''}）`);
  if (!findings.length) {
    console.log('[privacy-scan] ✅ 未發現敏感信息。');
  } else {
    console.log(`[privacy-scan] ❌ 發現 ${findings.length} 處問題：`);
    for (const f of findings) {
      console.log(`   - [${f.kind}] ${f.rule} → ${f.file}${f.masked ? `  （命中片段：${f.masked}）` : ''}`);
    }
    console.log('[privacy-scan] 處理方式：① 真實數據刪掉/換佔位符；② 該文件本就該忽略 → 加進 .gitignore；');
    console.log('[privacy-scan] ③ 是脫敏模板/測試夾具的誤報 → 加進 privacy-rules.json 的 allowPaths。');
    console.log('[privacy-scan] ⚠️ 已經提交過的內容光刪文件沒用：還要清歷史（git filter-repo）或乾脆新建倉庫。');
  }
}
process.exitCode = findings.length ? 1 : 0;
