// 圖形界面（voice-gui.mjs + public/voice.html）自檢：
//   1) 參數解析（--port 必須真的生效，裸 --port 不能退化成 1）
//   2) 靜態資源與結構（HTML 裡引用的接口、關鍵控件、內聯 JS 可解析）
//   3) 純函數安全邊界：路徑穿越、上傳文件名淨化、庫內唯一命名
//   4) live 模式（QQ_BRIDGE_TEST_LIVE=1）：真的起一個隨機端口的服務，驗證 401 / bootstrap / dry-run
//
// 默認**不真發語音**（live 模式也只用 dryRun）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { safeJoinLibrary, sanitizeUploadName, uniqueLibraryPath } from '../src/voice-core.js';
// 獨立發語音工具在倉庫上一級（不在本倉庫裡）：位置解析與"不在時怎麼跳過"走共享口徑。
import { hasVoiceTool, skipVoiceTool, voiceToolDir, voiceToolPath } from './voice-tool-locator.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
// 獨立發語音工具的入口（voice-gui.mjs / voice-cli.mjs / public/voice.html）都在倉庫上一級的
// voice-tool/；共享內核仍由本倉庫 src/voice-core.js 提供。

let pass = 0;
let fail = 0;
const ok = (cond, name, extra = '') => {
  if (cond) { pass += 1; console.log(`  ✅ ${name}${extra ? ' — ' + extra : ''}`); }
  else { fail += 1; console.error(`  ❌ ${name}${extra ? ' — ' + extra : ''}`); }
};

console.log('## 參數解析（曾經把 --port 解析成 1 的坑）');
{
  // 復刻 voice-gui.mjs 的解析邏輯並驗證
  const parse = (argv) => {
    const flags = new Map();
    for (let i = 0; i < argv.length; i++) {
      const a = argv[i];
      if (!a.startsWith('--')) continue;
      const eq = a.indexOf('=');
      if (eq >= 0) { flags.set(a.slice(2, eq), a.slice(eq + 1)); continue; }
      const name = a.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) { flags.set(name, next); i++; }
      else flags.set(name, true);
    }
    return flags;
  };
  const f1 = parse(['--no-open', '--port', '3210']);
  ok(Number(f1.get('port')) === 3210, '`--port 3210` 得到 3210（不是 true/1）');
  ok(f1.get('no-open') === true, '`--no-open` 是布爾而非吞掉下一個參數');
  const f2 = parse(['--port=3215', '--allow-delete']);
  ok(Number(f2.get('port')) === 3215, '`--port=3215` 生效');
  ok(f2.get('allow-delete') === true, '`--allow-delete` 生效');
  // 這條要讀工具自己的源碼；上面 4 條是復刻的解析邏輯，不依賴工具目錄，照跑。
  if (!hasVoiceTool()) {
    skipVoiceTool('voice-gui.mjs 源碼裡的非法端口守衛 Number.isInteger(PORT)');
  } else {
    const src = fs.readFileSync(voiceToolPath('voice-gui.mjs'), 'utf8');
    ok(src.includes('Number.isInteger(PORT)'), '非法端口會被攔下（不會靜默綁到奇怪端口）');
  }
}

console.log('## 安全：路徑穿越與文件名淨化');
{
  const lib = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-lib-'));
  fs.writeFileSync(path.join(lib, 'ok.mp3'), Buffer.alloc(8, 1));
  fs.writeFileSync(path.join(path.dirname(lib), 'outside.mp3'), Buffer.alloc(8, 1));

  ok(safeJoinLibrary(lib, 'ok.mp3')?.endsWith('ok.mp3'), '庫內正常文件放行');
  ok(safeJoinLibrary(lib, '../outside.mp3') === null, '拒絕 ../ 逃逸');
  ok(safeJoinLibrary(lib, '..\\outside.mp3') === null, '拒絕 ..\\ 逃逸（Windows 反斜槓）');
  ok(safeJoinLibrary(lib, '../../config.json') === null, '拒絕 ../../config.json');
  ok(safeJoinLibrary(lib, 'sub/../../x.mp3') === null, '拒絕多級混合穿越');
  ok(safeJoinLibrary(lib, '') === null, '拒絕空路徑');
  ok(safeJoinLibrary(lib, 'a\0b.mp3') === null, '拒絕含 NUL 的路徑');

  ok(sanitizeUploadName('../../evil.mp3') === 'evil.mp3', '上傳名去掉目錄部分');
  ok(sanitizeUploadName('C:\\Windows\\x.mp3') === 'x.mp3', '上傳名去掉 Windows 路徑');
  ok(sanitizeUploadName('a<b>c?.mp3') === 'a_b_c_.mp3', '上傳名淨化非法字符');
  ok(sanitizeUploadName('語音.wav') === '語音.wav', '保留中文名');
  ok(sanitizeUploadName('noext') === 'noext.mp3', '沒有音頻擴展名時補 .mp3');
  ok(sanitizeUploadName('...').endsWith('.mp3'), '純點名不會變成隱藏文件');

  const p1 = uniqueLibraryPath(lib, 'ok.mp3');
  ok(p1.endsWith('ok-2.mp3'), '同名文件自動改名 ok-2.mp3', path.basename(p1));

  fs.rmSync(lib, { recursive: true, force: true });
  try { fs.rmSync(path.join(path.dirname(lib), 'outside.mp3'), { force: true }); } catch {}
}

console.log('## 前端頁面結構');
if (!hasVoiceTool()) {
  skipVoiceTool('voice-tool/public/voice.html 的界面結構與前端接口斷言');
} else {
  const htmlPath = voiceToolPath('public', 'voice.html');
  ok(fs.existsSync(htmlPath), 'voice-tool/public/voice.html 存在');
  const html = fs.readFileSync(htmlPath, 'utf8');
  for (const id of ['libList', 'tgtList', 'sendBtn', 'drop', 'dryRun', 'history', 'gwDot', 'toast']) {
    ok(html.includes(`id="${id}"`), `界面元素 ${id}`);
  }
  for (const ep of ['/api/bootstrap', '/api/library', '/api/send', '/api/upload', '/api/audio']) {
    ok(html.includes(ep), `前端調用 ${ep}`);
  }
  ok(/x-voice-token/.test(html), '前端帶令牌請求頭');
  ok(/sessionStorage/.test(html), '令牌存 sessionStorage（刷新不丟、關頁即清）');
  ok(!/https?:\/\/(?!127\.0\.0\.1)/.test(html.replace(/127\.0\.0\.1:\d+/g, '')), '前端無外部網絡依賴');
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
  try { new Function(scripts[0]); ok(true, '前端 JS 可解析'); }
  catch (e) { ok(false, '前端 JS 可解析', e.message); }
}

console.log('## 服務端接線');
if (!hasVoiceTool()) {
  skipVoiceTool('voice-gui.mjs 的服務端接線斷言（host/令牌比較/上傳淨化/刪除接口校驗）');
} else {
  const src = fs.readFileSync(voiceToolPath('voice-gui.mjs'), 'utf8');
  ok(/server\.listen\(PORT, HOST/.test(src), '只監聽指定 host');
  ok(/const HOST = '127\.0\.0\.1'/.test(src), 'HOST 固定為 127.0.0.1（不暴露到局域網）');
  ok(/timingSafeEqual/.test(src), '令牌比較用 timingSafeEqual');
  ok(/safeJoinLibrary/.test(src) && /sanitizeUploadName/.test(src), '上傳/讀取都過安全解析');
  ok(/const ALLOW_DELETE = !hasFlag\('no-delete'\)/.test(src), '刪除默認開啟（--no-delete 才鎖）');
  // 刪除接口必須過路徑校驗，否則就是任意文件刪除漏洞
  const delAt = src.indexOf("p === '/api/delete'");
  const delSection = delAt >= 0 ? src.slice(delAt, delAt + 900) : '';
  ok(delAt >= 0, '有刪除接口');
  ok(/safeJoinLibrary/.test(delSection), '刪除接口做路徑穿越校驗');
  ok(/unlinkSync/.test(delSection), '刪除走 unlinkSync');
  ok(/crypto\.randomBytes/.test(src), '每次啟動生成隨機令牌');
}

console.log('## 獨立命令行的刪除能力');
if (!hasVoiceTool()) {
  skipVoiceTool('voice-cli.mjs 的刪除能力斷言（cmdRemove 的穿越校驗/--yes/非 TTY 不卡死）');
} else {
  const cli = fs.readFileSync(voiceToolPath('voice-cli.mjs'), 'utf8');
  ok(/async function cmdRemove/.test(cli), '有 cmdRemove');
  ok(/remove.*rm.*delete|cmd === 'remove'/.test(cli), '註冊了 remove 命令');
  const fn = cli.slice(cli.indexOf('async function cmdRemove'), cli.indexOf('async function cmdCheck'));
  ok(/safeJoinLibrary/.test(fn), 'CLI 刪除也做路徑穿越校驗');
  ok(/只刪|只刪除|不在語音庫/.test(fn), '庫外文件被明確拒絕');
  ok(/--yes|opts\.yes/.test(fn), '支持 --yes 跳過確認');
  // 交互確認：非 TTY 時不能卡死
  ok(/isTTY/.test(cli), '非交互終端下不會卡在確認提示');
}

console.log('## 共享庫符號完整性（防"用了但沒 import"）');
{
  // 由來：send-voice.mjs 曾經調用 formatDuration 卻沒 import（重構成 shim 後暴露），
  // 只有真的走 dry-run 才會炸。這裡靜態檢查所有入口文件：凡是用了 voice-core 提供的
  // 符號，就必須在 import 列表裡（或在本文件內有定義）。
  const core = await import('../src/voice-core.js');
  const symbols = Object.keys(core).filter((k) => typeof core[k] === 'function' || /^[A-Z_]+$/.test(k));
  // 入口清單：橋接側用 ROOT 相對路徑，獨立工具側用 voice-tool 相對路徑（base 決定去哪找）。
  const entrypoints = [
    { file: path.join(ROOT, 'scripts/send-voice.mjs') },
    { file: voiceToolPath('voice-cli.mjs') },
    { file: voiceToolPath('voice-gui.mjs') },
    { file: path.join(ROOT, 'src/bridge.js') }
  ];
  for (const { file: entryFile } of entrypoints) {
    const rel = path.relative(ROOT, entryFile).replace(/\\/g, '/');
    if (!fs.existsSync(entryFile)) continue;
    const src = fs.readFileSync(entryFile, 'utf8');
    // 獨立工具經 ../qq-bridge/src/ 引用共享庫，橋接側經 ./ 或 ../src/，兩種都要認
    const importedBlock = [...src.matchAll(/import\s*\{([^}]*)\}\s*from\s*'[^']*(?:send-voice-lib|voice-core)\.js'/g)]
      .map((m) => m[1]).join(',');
    const missing = symbols.filter((sym) => {
      const used = new RegExp(`(?<![\\w.$])${sym}\\s*[(,)\\[]`).test(src);
      if (!used) return false;
      if (new RegExp(`(?<![\\w$])${sym}(?![\\w$])`).test(importedBlock)) return false;
      // 本文件自己定義的也算（例如 bridge.js 裡的同名內部實現不該存在，但保留容錯）
      if (new RegExp(`(?:function|const|let|var)\\s+${sym}\\b`).test(src)) return false;
      return true;
    });
    ok(missing.length === 0, `${rel} 用到的共享符號都已 import`, missing.length ? `缺：${missing.join(', ')}` : '');
  }
}

if (process.env.QQ_BRIDGE_TEST_LIVE === '1') {
  console.log('## live：起真服務驗證鑑權與 dry-run');
  if (!hasVoiceTool()) {
    // 起真服務需要工具入口文件本身；沒有它就無從談起（不是被測代碼失敗）。
    skipVoiceTool('live 段要真的 spawn voice-tool/voice-gui.mjs 起一個隨機端口服務，而工具目錄不在本倉庫裡');
  } else {
  const port = 3300 + Math.floor(Math.random() * 200);
  let child;
  let spawnError = null;
  try {
    child = spawn(process.execPath, [voiceToolPath('voice-gui.mjs'), '--no-open', '--port', String(port)], {
      cwd: voiceToolDir(), stdio: ['ignore', 'pipe', 'pipe']
    });
    child.on('error', (e) => { spawnError = e; });
  } catch (error) {
    spawnError = error;
  }
  if (spawnError || !child) {
    // 受限沙箱（DSH workspace-write / 只讀）下 stdio:pipe 的 spawn 會被拒（EPERM）。
    // 這不是被測代碼的問題，跳過 live 段而不是讓整個套件崩掉。
    console.log(`  ⏭  跳過：本環境不允許 spawn 捕獲輸出的子進程（${spawnError?.code ?? spawnError?.message ?? '未知'}）`);
    console.log('     在普通終端裡重跑即可驗證 live 段。');
  } else {
  let output = '';
  child.stdout.on('data', (d) => { output += d.toString(); });
  child.stderr.on('data', (d) => { output += d.toString(); });
  const waitFor = async (pred, ms = 12000) => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (pred()) return true;
      await new Promise((r) => setTimeout(r, 150));
    }
    return false;
  };
  try {
    const up = await waitFor(() => /界面地址/.test(output));
    ok(up, '服務啟動並打印界面地址');
    const token = /[?&]t=([A-Za-z0-9_-]+)/.exec(output)?.[1] ?? '';
    ok(token.length > 10, '拿到一次性令牌');

    const noAuth = await fetch(`http://127.0.0.1:${port}/api/library`).then((r) => r.status).catch(() => 0);
    ok(noAuth === 401, '無令牌訪問接口 → 401');

    const boot = await fetch(`http://127.0.0.1:${port}/api/bootstrap`, { headers: { 'x-voice-token': token } })
      .then((r) => r.json()).catch((e) => ({ error: e.message }));
    ok(boot.ok === true, 'bootstrap 成功');
    ok(Array.isArray(boot.library?.items), `語音庫返回 ${boot.library?.items?.length ?? 0} 個音頻`);
    ok(Array.isArray(boot.targets?.groups) && Array.isArray(boot.targets?.friends),
      `目標返回 ${boot.targets?.groups?.length ?? 0} 群 / ${boot.targets?.friends?.length ?? 0} 好友`);

    const bad = await fetch(`http://127.0.0.1:${port}/api/send`, {
      method: 'POST',
      headers: { 'x-voice-token': token, 'content-type': 'application/json' },
      body: JSON.stringify({ name: '../../config.json', target: 'group:1', dryRun: true })
    }).then((r) => r.json());
    ok(bad.ok === false, '穿越路徑被拒（不會讀到庫外文件）', bad.error ?? '');

    const first = boot.library?.items?.find((v) => v.ok !== false);
    const group = boot.targets?.groups?.[0];
    if (first && group) {
      const dry = await fetch(`http://127.0.0.1:${port}/api/send`, {
        method: 'POST',
        headers: { 'x-voice-token': token, 'content-type': 'application/json' },
        body: JSON.stringify({ name: first.name, target: group.key, dryRun: true })
      }).then((r) => r.json());
      ok(dry.ok === true && dry.dryRun === true, `dry-run 通過（${dry.detail ?? dry.error ?? ''}）`);
    } else {
      ok(false, 'dry-run 前置條件不足（缺語音或目標）');
    }
  } catch (e) {
    ok(false, `live 服務檢查異常: ${e.message}`);
  } finally {
    try { child.kill(); } catch {}
  }
  }
  }
}

console.log(`\n結果：${pass} 通過，${fail} 失敗`);
if (fail > 0) process.exit(1);
