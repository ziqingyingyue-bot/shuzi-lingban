// 啟動器與編碼自檢：
//   1) 所有 .cmd 必須是**純 ASCII**（cmd.exe 用本地 ANSI 代碼頁解碼批處理，
//      任何 UTF-8 中文都會變成亂碼）+ **CRLF** 換行（LF 會讓 `if (` 塊解析出錯）
//   2) 面向用戶的中文一律由 node 在運行時打印，而 node 側要顯式把 stdout 設成 UTF-8
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// 獨立發語音工具在倉庫上一級（不在本倉庫裡）：位置解析與"不在時怎麼跳過"走共享口徑。
import { hasVoiceTool, skipVoiceTool, voiceToolPath } from './voice-tool-locator.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0;
let fail = 0;
const ok = (cond, name, extra = '') => {
  if (cond) { pass += 1; console.log(`  ✅ ${name}${extra ? ' — ' + extra : ''}`); }
  else { fail += 1; console.error(`  ❌ ${name}${extra ? ' — ' + extra : ''}`); }
};

// 這批 .cmd 裡有三個不在本倉庫裡（兩個在倉庫上一級、一個在上一級 voice-tool/），
// 全新 clone 上它們本就不存在 —— 那時應"跳過"而不是判失敗；倉內的 .cmd 缺了才是真失敗。
const OUTSIDE_REPO_LAUNCHERS = new Set(['發語音-圖形界面.cmd', '重啟DSH-加載語音工具.cmd']);
const launcherKind = (f) => {
  const abs = path.resolve(f);
  const inRepo = abs === ROOT || abs.startsWith(ROOT + path.sep);
  if (inRepo) return 'repo';
  return OUTSIDE_REPO_LAUNCHERS.has(path.basename(abs)) ? 'parent' : 'tool';
};

const launchers = [
  path.join(ROOT, '..', '發語音-圖形界面.cmd'),
  path.join(ROOT, '..', '重啟DSH-加載語音工具.cmd'),
  voiceToolPath('發語音.cmd'),
];

console.log('## 啟動器文件編碼（亂碼根因）');
for (const f of launchers) {
  const label = path.basename(f);
  if (!fs.existsSync(f)) {
    const kind = launcherKind(f);
    if (kind === 'parent') skipVoiceTool(`上級啟動器 ${label}（和 voice-tool/ 並排，不在本倉庫裡）`);
    else if (kind === 'tool') skipVoiceTool(`voice-tool/${label}（獨立發語音工具不在本倉庫裡）`);
    else ok(false, `${label} 存在`);
    continue;
  }
  const buf = fs.readFileSync(f);
  const nonAscii = [];
  for (let i = 0; i < buf.length; i++) if (buf[i] > 0x7f) nonAscii.push(i);
  ok(nonAscii.length === 0, `${label} 純 ASCII`, nonAscii.length ? `${nonAscii.length} 個非 ASCII 字節（cmd 會按 GBK 解碼 → 亂碼）` : '');
  const text = buf.toString('latin1');
  ok(!/(?<!\r)\n/.test(text), `${label} 使用 CRLF 換行`, /(?<!\r)\n/.test(text) ? '存在裸 LF（多行 if 塊可能解析失敗）' : '');
  ok(!buf.slice(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), `${label} 無 UTF-8 BOM`, '');
}

console.log('## Node 側 UTF-8 輸出');
if (!hasVoiceTool()) {
  skipVoiceTool('voice-gui.mjs / voice-cli.mjs 的 chcp 65001 與中文文案斷言（兩個入口都在倉庫上一級的 voice-tool/ 裡）');
} else {
  // 界面服務：中文提示由 node 打印。Windows 控制臺按本地代碼頁（936/GBK）解碼，
  // 而 Node 寫 UTF-8 —— 必須顯式把控制臺切到 UTF-8，否則啟動橫幅就是亂碼。
  const gui = fs.readFileSync(voiceToolPath('voice-gui.mjs'), 'utf8');
  ok(/chcp/.test(gui) && /65001/.test(gui), 'voice-gui.mjs 把控制臺切到 UTF-8（chcp 65001）');
  ok(/process\.stdout\.isTTY/.test(gui), 'voice-gui.mjs 只在真控制臺時切編碼（不干擾管道）');
  const cli = fs.readFileSync(voiceToolPath('voice-cli.mjs'), 'utf8');
  ok(/chcp/.test(cli) && /65001/.test(cli), 'voice-cli.mjs 把控制臺切到 UTF-8（chcp 65001）');
  ok(/process\.stdout\.isTTY/.test(cli), 'voice-cli.mjs 只在真控制臺時切編碼（不干擾管道）');
  // 中文文案仍然齊全（沒被"改成 ASCII"誤傷到產品文案）
  ok(/語音發送工具/.test(gui), 'voice-gui.mjs 中文文案保留');
  ok(/語音發送工具/.test(cli), 'voice-cli.mjs 中文文案保留');
}

console.log(`\n結果：${pass} 通過，${fail} 失敗`);
if (fail > 0) process.exit(1);
