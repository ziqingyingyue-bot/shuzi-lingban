// 控制臺靜態校驗：在無法跑 Playwright 的環境裡，替代性地檢查 HTML/JS 結構契約。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// 獨立發語音工具在倉庫上一級（不在本倉庫裡）：位置解析與"不在時怎麼跳過"走共享口徑。
import { hasVoiceTool, skipVoiceTool, voiceToolPath } from './voice-tool-locator.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(ROOT, 'public', 'console.html'), 'utf8');

let bad = 0;
const ok = (cond, name, extra = '') => {
  if (cond) console.log(`  OK   ${name}${extra ? ' — ' + extra : ''}`);
  else { bad++; console.log(`  FAIL ${name}${extra ? ' — ' + extra : ''}`); }
};

console.log('## 元素 ID');
const ids = [...html.matchAll(/\sid="([A-Za-z0-9_-]+)"/g)].map((m) => m[1]);
const dups = [...new Set(ids.filter((v, i) => ids.indexOf(v) !== i))];
ok(dups.length === 0, 'ID 唯一', dups.length ? `重複：${dups.join(', ')}` : `共 ${ids.length} 個`);
for (const id of ['voiceList', 'voiceRefreshBtn', 'voiceSendBtn', 'voiceSendTarget', 'voiceSendDryRun', 'voiceMsg']) {
  const n = (html.match(new RegExp(`id="${id}"`, 'g')) ?? []).length;
  ok(n === 1, `語音面板元素 ${id}`, `${n} 處`);
}

console.log('## 視圖 / 頁面契約');
const views = [...new Set([...html.matchAll(/data-view="([a-z0-9-]+)"/g)].map((m) => m[1]))].sort();
const pages = [...new Set([...html.matchAll(/data-page="([a-z0-9-]+)"/g)].map((m) => m[1]))].sort();
ok(JSON.stringify(views) === JSON.stringify(pages), 'data-view 與 data-page 一一對應', `${views.length} 個：${views.join(', ')}`);

console.log('## 工具開關');
const tools = [...html.matchAll(/data-v2-tool="([A-Za-z]+)"/g)].map((m) => m[1]);
ok(tools.includes('sendVoice'), 'sendVoice 開關存在', `共 ${tools.length} 個開關`);
ok(new Set(tools).size === tools.length, '工具開關無重複');

console.log('## 語音面板接線');
ok(/id="voiceRefreshBtn"/.test(html) && /getElementById\('voiceRefreshBtn'\)\.addEventListener/.test(html), '刷新按鈕已綁定事件');
ok(/getElementById\('voiceSendBtn'\)\.addEventListener/.test(html), '試發按鈕已綁定事件');
ok(/api\('\/api\/voice\/list/.test(html), '面板調用 /api/voice/list（操作者通道，無需 key）');
ok(/api\('\/api\/voice\/send'/.test(html), '面板調用 /api/voice/send');
ok(/typeof loadVoiceLibrary === 'function'|async function loadVoiceLibrary/.test(html), 'loadVoiceLibrary 已定義');

console.log('## JS 語法');
const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
const big = scripts.sort((a, b) => b.length - a.length)[0];
try { new Function(big); ok(true, '主 script 語法可解析', `${big.length} 字符`); }
catch (e) { ok(false, '主 script 語法', e.message); }

console.log('## 語音圖形界面的音量控件');
if (!hasVoiceTool()) {
  // 這一整段查的是獨立工具自己的頁面（voice.html），倉庫裡沒有它。
  skipVoiceTool('voice.html 的音量控件斷言（volRange/volLabel/volReset/normBox/loudnessSel/previewBtn、滑塊範圍、事件綁定、前端 JS 可解析）');
} else {
  const voice = fs.readFileSync(voiceToolPath('public', 'voice.html'), 'utf8');
  const ids = [...voice.matchAll(/\sid="([A-Za-z0-9_-]+)"/g)].map((m) => m[1]);
  const dups = [...new Set(ids.filter((v, i) => ids.indexOf(v) !== i))];
  ok(dups.length === 0, 'voice.html ID 唯一', dups.length ? `重複：${dups.join(', ')}` : `共 ${ids.length} 個`);
  for (const id of ['volRange', 'volLabel', 'volReset', 'normBox', 'loudnessSel', 'previewBtn']) {
    ok(ids.includes(id), `音量控件 ${id}`);
  }
  ok(/id="volRange"[^>]*min="10"[^>]*max="400"/.test(voice), '滑塊範圍 10%~400%');
  ok(/volRange'\)\.addEventListener\('input'/.test(voice), '滑塊 input 事件已綁定');
  ok(/previewBtn'\)\.addEventListener/.test(voice), '試聽按鈕已綁定');
  ok(/api\/preview/.test(voice), '試聽調 /api/preview（聽處理後的效果）');
  ok(/body\.normalize = true/.test(voice) && /body\.volume = volValue\(\)/.test(voice), '發送時帶上音量設置');
  const scripts = [...voice.matchAll(/<script>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
  try { new Function(scripts[0]); ok(true, 'voice.html 前端 JS 可解析'); }
  catch (e) { ok(false, 'voice.html 前端 JS 可解析', e.message); }
}

console.log('## fixture mock 覆蓋');
const fixture = fs.readFileSync(path.join(ROOT, 'scripts', 'console-ui-fixture.mjs'), 'utf8');
ok(fixture.includes("case '/api/socialV2/voices'"), 'fixture mock 了 /api/socialV2/voices');
ok(fixture.includes("case '/api/voice/send'"), 'fixture mock 了 /api/voice/send');

console.log(bad === 0 ? '\n全部通過' : `\n${bad} 項失敗`);
if (bad > 0) process.exit(1);
