// 驗證「Windows 控制臺亂碼 + chcp 修復」的機制是否成立。
//
// Node 寫 stdout 用的是 UTF-8 字節；控制臺按自己的**輸出代碼頁**解碼這些字節。
// 中文系統默認 936(GBK)：UTF-8 的「語音」被當 GBK 解碼 → 亂碼。
// 本腳本用字節級往返證明這一點，並證明 chcp 65001 能把它救回來。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
// 獨立發語音工具在倉庫上一級（不在本倉庫裡）：位置解析與"不在時怎麼跳過"走共享口徑。
import { hasVoiceTool, skipVoiceTool, voiceToolPath } from './voice-tool-locator.mjs';

const sample = '語音發送工具 簡體中文 ✅';
const utf8 = Buffer.from(sample, 'utf8');

const decode = (buf, cp) => {
  // 控制臺解碼等價於：把字節按該代碼頁解釋。Node 側用 TextDecoder 模擬。
  const label = cp === 936 ? 'gbk' : 'utf-8';
  try {
    return new TextDecoder(label, { fatal: false }).decode(buf);
  } catch {
    return '(本機 Node 不支持該解碼器)';
  }
};

let pass = 0;
let fail = 0;
const ok = (cond, name, extra = '') => {
  if (cond) { pass += 1; console.log(`  ✅ ${name}${extra ? ' — ' + extra : ''}`); }
  else { fail += 1; console.error(`  ❌ ${name}${extra ? ' — ' + extra : ''}`); }
};

console.log('## 亂碼機制（字節級）');
{
  const asGbk = decode(utf8, 936);
  ok(asGbk !== sample, 'UTF-8 字節按 GBK 解碼 ≠ 原文（這就是亂碼的來源）');
  ok(decode(utf8, 65001) === sample, 'UTF-8 字節按 UTF-8 解碼 = 原文（chcp 65001 後正確）');
  console.log(`     原文 : ${sample}`);
  console.log(`     亂碼 : ${asGbk.replace(/\uFFFD/g, '?')}   ← 你在 GBK 控制臺看到的就是這種`);
}

console.log('## chcp 可用性');
{
  const r = spawnSync('chcp', ['65001'], { encoding: 'latin1', windowsHide: true });
  if (r.error?.code === 'EPERM' || r.error?.code === 'EACCES') {
    // 受限沙箱（DSH workspace-write / 只讀）不允許 spawn 捕獲輸出的子進程。
    // 這是環境限制，不是被測代碼的問題 —— 跳過而不是判失敗。
    console.log(`  ⏭  跳過：本環境不允許 spawn 子進程（${r.error.code}）；在普通終端裡重跑即可驗證`);
  } else {
    ok(!r.error, 'chcp 命令可執行', r.error ? r.error.message : '');
    const before = spawnSync('chcp', [], { encoding: 'latin1', windowsHide: true });
    const cpText = String(before.stdout ?? '');
    ok(/\d{3,5}/.test(cpText), 'chcp 能讀出當前代碼頁', (cpText.match(/\d{3,5}/) ?? ['?'])[0]);
  }
}

console.log('## 工具裡確實調了 chcp 且只在真控制臺時調');
if (!hasVoiceTool()) {
  skipVoiceTool('voice-gui.mjs / voice-cli.mjs 的 chcp 65001 斷言（兩個入口都在倉庫上一級的 voice-tool/ 裡）');
} else {
  for (const rel of ['voice-gui.mjs', 'voice-cli.mjs']) {
    const src = fs.readFileSync(voiceToolPath(rel), 'utf8');
    ok(/spawn\('chcp', \['65001'\]/.test(src), `${rel} 調用 chcp 65001`);
    ok(/isTTY/.test(src), `${rel} 用 isTTY 守衛（不干擾管道/重定向）`);
    ok(/platform !== 'win32'|platform === 'win32'/.test(src), `${rel} 限定 Windows`);
  }
}

console.log(`\n結果：${pass} 通過，${fail} 失敗`);
if (fail > 0) process.exit(1);
