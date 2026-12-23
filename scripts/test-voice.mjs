// 語音發送自檢：
// 1) send-voice-lib 純函數（來源解析、音頻庫列舉、時長/體積校驗、目標 key 解析）
// 2) 配置項 + MCP 工具 + bridge 路由存在性
// 3) 安全邊界：AI 通道不許絕對路徑（默認）、不許 base64/http 來源
// 4) live 模式（QQ_BRIDGE_TEST_LIVE=1）：對橋接 /api/voice/send 做 dry-run，驗證真實鏈路可解析
//
// 注意：**默認不真發語音**（真發會產生不可撤回的 QQ 消息）。要真發請用 CLI：
//   node scripts/send-voice.mjs send "<音頻>" group:<群號>
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AUDIO_EXTS, describeAudio, formatBytes, formatDuration,
  inspectAudio, isAudioFile, listAudioFiles, parseTargetKey, resolveAudioSource
} from '../src/send-voice-lib.js';
// 獨立發語音工具在倉庫上一級（不在本倉庫裡）：位置解析與"不在時怎麼跳過"走共享口徑。
import { hasVoiceTool, skipVoiceTool, voiceToolPath } from './voice-tool-locator.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

let pass = 0;
let fail = 0;
function ok(cond, name) {
  if (cond) { pass += 1; console.log(`  ✅ ${name}`); }
  else { fail += 1; console.error(`  ❌ ${name}`); }
}

// ── 臨時音頻庫 fixture ─────────────────────────────────────────────────────
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-voice-test-'));
const voiceDir = path.join(tmp, 'audio');
fs.mkdirSync(path.join(voiceDir, 'sub'), { recursive: true });
const emptyAudio = path.join(voiceDir, 'empty.mp3');
const fakeAudio = path.join(voiceDir, 'hello.mp3');
const nestedAudio = path.join(voiceDir, 'sub', 'nested.wav');
const notAudio = path.join(voiceDir, 'notes.txt');
fs.writeFileSync(fakeAudio, Buffer.alloc(2048, 7));
fs.writeFileSync(emptyAudio, Buffer.alloc(0));
fs.writeFileSync(nestedAudio, Buffer.alloc(4096, 3));
fs.writeFileSync(notAudio, 'hello');

console.log('## send-voice-lib 純函數');
{
  ok(isAudioFile('a.mp3') && isAudioFile('A.WAV') && isAudioFile('x.silk'), 'isAudioFile 識別音頻擴展名');
  ok(!isAudioFile('a.txt') && !isAudioFile('a'), 'isAudioFile 拒絕非音頻');
  ok(AUDIO_EXTS.includes('.amr') && AUDIO_EXTS.includes('.m4a'), 'AUDIO_EXTS 覆蓋 QQ 常見格式');
  ok(formatBytes(512) === '512 B' && formatBytes(2048).includes('KB') && formatBytes(3 * 1024 * 1024).includes('MB'), 'formatBytes 分級');
  ok(formatDuration(45) === '45秒' && formatDuration(95) === '1分35秒', 'formatDuration 中文格式');
  ok(parseTargetKey('group:123')?.kind === 'group', 'parseTargetKey 群');
  ok(parseTargetKey('private:456')?.kind === 'private', 'parseTargetKey 私聊');
  ok(parseTargetKey('123') === null && parseTargetKey('group:abc') === null, 'parseTargetKey 拒絕非法 key');
}

console.log('## 語音庫列舉');
{
  const files = listAudioFiles(voiceDir);
  ok(files.length === 3, `列出 3 個音頻（實際 ${files.length}），忽略 txt`);
  ok(files.some((f) => f.endsWith('nested.wav')), '遞歸列出子目錄音頻');
  ok(listAudioFiles(path.join(tmp, 'nope')).length === 0, '目錄不存在時返回空數組');
}

console.log('## 音頻來源解析');
{
  const abs = resolveAudioSource(fakeAudio, { voiceDir });
  ok(abs.path === path.resolve(fakeAudio) && abs.via === 'absolute', '絕對路徑解析');

  const rel = resolveAudioSource('hello.mp3', { voiceDir, cwd: tmp });
  ok(rel.path === path.resolve(fakeAudio), '語音庫文件名解析');

  // 省略擴展名：'hello' 不在 cwd 裡，但語音庫裡有 hello.mp3 → 補擴展名命中
  const bare = resolveAudioSource('hello', { voiceDir, cwd: tmp });
  ok(bare.path === path.resolve(fakeAudio) && bare.via === 'voice-dir+ext', '省略擴展名解析（補擴展名）');

  // 完全靠 basename 匹配（連補擴展名都不成立時才會走到 fuzzy）
  fs.mkdirSync(path.join(tmp, 'elsewhere'), { recursive: true });
  const fuzzy = resolveAudioSource('hello', { voiceDir, cwd: path.join(tmp, 'elsewhere') });
  ok(fuzzy.path === path.resolve(fakeAudio), '換個 cwd 仍能命中語音庫同名文件');

  const nested = resolveAudioSource('sub/nested.wav', { voiceDir, cwd: tmp });
  ok(nested?.path === path.resolve(nestedAudio), '子目錄相對路徑解析');

  const fileUrl = resolveAudioSource(`file:///${fakeAudio.replace(/\\/g, '/')}`, { voiceDir });
  ok(fileUrl.path === path.resolve(fakeAudio), 'file:// URL 解析');

  const missing = resolveAudioSource('nope.mp3', { voiceDir, cwd: tmp });
  ok(missing.path === null && missing.via === 'not-found', '找不到時返回 not-found');
}

console.log('## 音頻校驗（體積/空文件）');
{
  const empty = await inspectAudio(emptyAudio);
  ok(!empty.ok && /空/.test(empty.error), '空文件被拒絕');

  const tooBig = await inspectAudio(fakeAudio, { maxBytes: 100 });
  ok(!tooBig.ok && /過大/.test(tooBig.error), '超過體積上限被拒絕');

  const missing = await inspectAudio(path.join(tmp, 'nope.mp3'));
  ok(!missing.ok && /不存在/.test(missing.error), '不存在文件被拒絕');

  const good = await inspectAudio(fakeAudio, { maxBytes: 10 * 1024 * 1024 });
  ok(good.ok && good.size === 2048, '正常文件通過（大小正確）');
  ok(Array.isArray(good.warnings), '返回 warnings 數組');

  const txt = await inspectAudio(notAudio, { maxBytes: 10 * 1024 * 1024 });
  ok(txt.ok && txt.warnings.some((w) => /擴展名/.test(w)), '非音頻擴展名給出告警但仍放行（交給網關識別）');

  ok(describeAudio({ duration: 95, size: 2048, codec: 'mp3', sampleRate: 24000, channels: 1 }).includes('1分35秒'), 'describeAudio 含時長與編碼');
}

console.log('## 配置項（AI 發語音默認關閉，等語音庫準備好再開）');
{
  // 這一段查的是**「出廠默認就應該是關的」**這類契約。該契約的權威聲明是
  // `config.example.json` —— 它隨倉庫發佈、代表本項目承諾的默認值。
  //
  // ⚠️ 刻意**只查 example，不查用戶的 config.json**（早期版本查的是後者，兩個毛病）：
  //   ① 全新 clone 里根本沒有 config.json（它是 .gitignore 的本機配置）⇒ 直接 ENOENT 崩潰，
  //      於是"照 README 克隆完跑自檢"會看到假紅；
  //   ② 更要緊的是語義錯了：AI 發語音是**受支持的功能**，用戶按文檔打開它之後，
  //      這條斷言會去斷言**用戶的當前狀態**並失敗 —— 測試不該因為用戶用了功能而變紅。
  // 用戶當前值只做提示，不參與判定。
  const exCfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.example.json'), 'utf8'));
  ok(exCfg.socialV2?.tools?.sendVoice === false, 'config.example.json tools.sendVoice=false（出廠默認不給 AI 發語音）');
  ok(exCfg.socialV2?.voice?.enabled === false, 'config.example.json voice.enabled=false（出廠默認總閘關閉）');
  ok(exCfg.socialV2?.voice?.allowAbsolutePath === false, '出廠默認禁止絕對路徑（安全默認）');
  ok(Number(exCfg.socialV2?.voice?.maxPerHour) > 0, '出廠默認帶每小時限流');
  try {
    const localCfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
    console.log(`  ℹ  你本機的值（僅供參考，不參與判定）：tools.sendVoice=${localCfg.socialV2?.tools?.sendVoice} / voice.enabled=${localCfg.socialV2?.voice?.enabled}`);
  } catch {
    console.log('  ℹ  本機沒有 config.json（不入庫）——本段只查隨倉庫發佈的出廠默認');
  }
  const cfg = exCfg;
  const ex = exCfg;
  ok(ex.socialV2?.voice?.dir === 'audio', 'config.example.json 含 voice 段');
  // 代碼裡的默認值也必須一致，否則刪掉 config.json 裡那兩行就會變回"默認開"
  const bridgeSrc = fs.readFileSync(path.join(ROOT, 'src', 'bridge.js'), 'utf8');
  ok(/sendVoice: false,/.test(bridgeSrc), 'bridge.js 裡 tools 默認 sendVoice: false');
  ok(/cfg\.socialV2\.voice = \{\s*\n\s*enabled: false,/.test(bridgeSrc), 'bridge.js 裡 voice 默認 enabled: false');
}

console.log('## MCP 工具與 bridge 路由');
{
  const mcp = fs.readFileSync(path.join(ROOT, 'src', 'mcp-snowluma-safe.js'), 'utf8');
  ok(mcp.includes("'qq_send_voice'"), 'MCP 註冊 qq_send_voice');
  ok(mcp.includes("'qq_list_voices'"), 'MCP 註冊 qq_list_voices');
  ok(mcp.includes("qq_send_voice: 'sendVoice'"), 'qq_send_voice 受 sendVoice 開關控制');
  ok(mcp.includes("qq_list_voices: 'sendVoice'"), 'qq_list_voices 受 sendVoice 開關控制');
  const voiceBlock = mcp.slice(mcp.indexOf("'qq_send_voice'"), mcp.indexOf("'qq_list_voices'"));
  ok(voiceBlock.includes('/api/socialV2/send-voice'), 'qq_send_voice 調 /api/socialV2/send-voice');
  ok(!voiceBlock.includes("絕對路徑的音頻"), 'qq_send_voice 不暴露絕對路徑參數');

  const bridge = fs.readFileSync(path.join(ROOT, 'src', 'bridge.js'), 'utf8');
  for (const s of [
    '/api/voice/send', '/api/socialV2/send-voice', '/api/socialV2/voices',
    'sendVoiceV2', 'sendVoiceForV2', 'resolveVoicePathForV2', 'resolveVoicePathForOperator',
    'voiceBudgetCheck', 'assertOutboundAuditOk', 'type: \'record\''
  ]) {
    ok(bridge.includes(s), `bridge 包含 ${s}`);
  }
  ok(bridge.includes("v2ToolEnabled('sendVoice')"), 'send-voice 路由受 sendVoice 開關控制');
  ok(/resolveVoicePathForV2[\s\S]{0,1200}allowAbsolutePath/.test(bridge), 'AI 通道絕對路徑受 allowAbsolutePath 約束');
}

console.log('## 安全邊界（AI 通道來源限制）');
{
  const bridge = fs.readFileSync(path.join(ROOT, 'src', 'bridge.js'), 'utf8');
  const fn = bridge.slice(bridge.indexOf('function resolveVoicePathForV2'), bridge.indexOf('function resolveVoicePathForOperator'));
  ok(/base64:|data:|https\?:/.test(fn), 'AI 通道拒絕 base64/data/http 來源');
  ok(/allowAbsolutePath/.test(fn), 'AI 通道檢查 allowAbsolutePath');
  const sendRoute = bridge.slice(bridge.indexOf("url.pathname === '/api/socialV2/send-voice'"), bridge.indexOf("url.pathname === '/api/socialV2/send-sticker'"));
  ok(sendRoute.includes('v2SessionAllowed(key)'), '語音發送校驗會話白名單');
  ok(sendRoute.includes('agentTokenOk(key, token)'), '語音發送校驗 agent token');
  ok(sendRoute.includes('shouldBlockSilentReply(key)'), '語音發送尊重靜默模式');
  ok(sendRoute.includes('voiceBudgetCheck'), '語音發送走語音限流');
}

console.log('## 獨立工具（不依賴橋接；已拆到倉庫上一級 voice-tool/）');
if (!hasVoiceTool()) {
  skipVoiceTool('獨立工具的結構斷言（voice-cli.mjs 存在性、零依賴、OneBot 動作、共享內核指向、兩個啟動器）');
} else {
  const standalone = voiceToolPath('voice-cli.mjs');
  ok(fs.existsSync(standalone), 'voice-tool/voice-cli.mjs 存在（獨立直連 SnowLuma）');
  const src = fs.readFileSync(standalone, 'utf8');
  ok(!/send-voice-lib/.test(src), '獨立工具不 import 橋接模塊（真正零依賴）');
  ok(/send_private_msg|send_group_msg/.test(src), '獨立工具直接調 OneBot 發送動作');
  ok(/type: 'record'/.test(src), '獨立工具構造 record 段');
  ok(/get_msg/.test(src), '獨立工具做發送後回讀校驗');
  ok(/'close'/.test(src) && /readFileSync\(out/.test(src), '獨立工具 ffprobe 結果經文件回傳（兼容受限沙箱）');
  ok(/readline/.test(src), '獨立工具帶交互菜單');
  // 共享內核只有一份實現：工具必須引 qq-bridge 的，而不是自帶副本
  ok(/from '\.\.\/qq-bridge\/src\/voice-core\.js'/.test(src), '獨立工具的語音內核指向 qq-bridge（單一實現）');
  ok(fs.existsSync(voiceToolPath('發語音.cmd')), 'voice-tool/發語音.cmd 雙擊啟動器存在');
  ok(fs.existsSync(voiceToolPath('config.example.json')), 'voice-tool/config.example.json 存在');
  ok(fs.existsSync(path.join(ROOT, '..', '發語音-圖形界面.cmd')), '上級 發語音-圖形界面.cmd 啟動器存在');
}

console.log('## preset 人設已描述語音能力（否則 AI 不知道自己會說話）');
{
  const preset = fs.readFileSync(path.join(ROOT, 'dsh', 'agent-presets', 'qq-chat-v2', 'agent.cordis.yml'), 'utf8');
  ok(preset.includes('qq_send_voice'), 'qq-chat-v2 人設提到 qq_send_voice');
  ok(preset.includes('qq_list_voices'), 'qq-chat-v2 人設提到 qq_list_voices');
  ok(preset.includes('verified=true'), '人設說明 verified=true 的語義');
  ok(/不要假裝發了語音/.test(preset), '人設禁止假裝發語音');
  // DSH 0.1.7 起守衛的權威實現只有一份，在 qq-agent-presets bundle 裡
  // （dsh/agent-presets/<preset>/qq-tool-restrict.mjs 只是 re-export 殼）。
  const restrict = fs.readFileSync(path.join(ROOT, 'plugins', 'qq-agent-presets', 'qq-tool-restrict.mjs'), 'utf8');
  ok(restrict.includes("'mcp__snowluma__'"), 'preset 白名單以前綴放行 mcp__snowluma__*（覆蓋語音工具）');
}

console.log('## 控制臺契約');
{
  const html = fs.readFileSync(path.join(ROOT, 'public', 'console.html'), 'utf8');
  const bridgeSrc = fs.readFileSync(path.join(ROOT, 'src', 'bridge.js'), 'utf8');
  ok(html.includes('data-v2-tool="sendVoice"'), '控制臺有 sendVoice 工具開關');
  ok(bridgeSrc.includes("'sendVoice']"), 'config API 的 toolFlags 含 sendVoice');
  const uniq = (a) => [...new Set(a)].sort();
  const views = uniq([...html.matchAll(/data-view="([a-z0-9-]+)"/g)].map((m) => m[1]));
  const pages = uniq([...html.matchAll(/data-page="([a-z0-9-]+)"/g)].map((m) => m[1]));
  ok(JSON.stringify(views) === JSON.stringify(pages), `data-view 與 data-page 一一對應（${views.length} 個視圖）`);
}

console.log('## 迴歸：AI 語音通道不許穿出語音庫（P1，曾可復現）');
{
  // 由來：resolveVoicePathForV2 只攔絕對路徑，而 resolveAudioSource 會**先用 process.cwd()
  // 解析相對路徑**，於是 AI 傳 `..\..\某本機文件.mp3` 就能讀庫外文件（allowAbsolutePath
  // 那道閘門形同虛設）。修法是相對路徑一律走 safeJoinLibrary。這裡用真實 bridge 閉包驗證。
  const { bridgeHarness } = await import('./audit-bridge-harness.mjs');
  const h = await bridgeHarness({ config: { socialV2: { voice: { enabled: true } } } });
  try {
    const dir = path.join(h.temp, 'audio');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'ok.mp3'), Buffer.alloc(1024, 1));
    const outside = path.join(h.temp, 'secret-outside.mp3');
    fs.writeFileSync(outside, Buffer.alloc(512, 1));

    // 正常用法必須仍然可用（別把功能一起修死）
    ok(h.resolveVoicePathForV2('ok.mp3').path === path.join(dir, 'ok.mp3'), '合法文件名可用');
    ok(h.resolveVoicePathForV2('ok').path === path.join(dir, 'ok.mp3'), '省略擴展名仍可用');

    for (const [label, payload] of [
      ['..\\..\\ 相對穿越', '..\\..\\secret-outside.mp3'],
      ['../../ 相對穿越', '../../secret-outside.mp3'],
      ['sub/../../ 混合穿越', 'sub/../../secret-outside.mp3'],
    ]) {
      let threw = null;
      try { h.resolveVoicePathForV2(payload); } catch (e) { threw = e; }
      ok(Boolean(threw), `${label} 被拒`, threw ? threw.message.slice(0, 30) : '竟然放行了！');
    }
    let abs = null;
    try { h.resolveVoicePathForV2(outside); } catch (e) { abs = e; }
    ok(Boolean(abs), '庫外絕對路徑被拒');
    let sys = null;
    try { h.resolveVoicePathForV2('C:\\Windows\\Media\\Alarm01.wav'); } catch (e) { sys = e; }
    ok(Boolean(sys), '系統絕對路徑被拒');
    for (const p of ['base64://AAAA', 'data:audio/mp3;base64,AAAA', 'https://x/a.mp3']) {
      let t = null;
      try { h.resolveVoicePathForV2(p); } catch (e) { t = e; }
      ok(Boolean(t), `${p.split(':')[0]} 來源被拒`);
    }
    // 關鍵不變量：任何"被接受"的路徑都必須在語音庫目錄內
    const accepted = [];
    for (const p of ['ok.mp3', 'ok', '..\\..\\secret-outside.mp3', outside, 'sub/../../x.mp3']) {
      try { accepted.push(h.resolveVoicePathForV2(p).path); } catch {}
    }
    ok(accepted.every((p) => p.startsWith(dir + path.sep)), '被接受的路徑全部落在語音庫內', `${accepted.length} 個被接受`);
  } finally { await h.close(); }
}

console.log('## 迴歸：長消息裡的 URL 不許被切碎（P1，曾靜默丟 URL）');
{
  // 由來：splitLongSegment 用 \u0000URL<n>\u0000 佔位符保護 URL，但對超長片段直接按
  // max 硬切，會攔腰切斷佔位符 → 還原正則失配 → URL 整條消失 + 裸 NUL + 字面量 "URL0"
  // 被髮進 QQ 消息。這裡把函數從 bridge.js 抽出來，對 1..max+20 所有長度做校驗。
  const src = fs.readFileSync(path.join(ROOT, 'src', 'bridge.js'), 'utf8');
  const at = src.indexOf('function splitLongSegment');
  ok(at > 0, '在 bridge.js 裡找到 splitLongSegment');
  if (at > 0) {
    const endMarker = src.indexOf('\n  }', src.indexOf('return out', at));
    const fnSrc = src.slice(at, endMarker + 4);
    const splitLongSegment = eval(`(${fnSrc})`);   // eslint-disable-line no-eval
    const url = 'https://example.com/very/long/path?q=1&x=2';
    const max = 500;
    let broken = 0;
    const samples = [];
    for (let n = 1; n <= max + 20; n++) {
      const parts = splitLongSegment('啊'.repeat(n) + url, max);
      const joined = parts.join('');
      const bad = !joined.includes(url) || joined.includes('\u0000') || joined.includes('URL0') || joined.includes('URL1');
      if (bad) { broken += 1; if (samples.length < 3) samples.push(`${n}:${JSON.stringify(parts.slice(-2))}`); }
    }
    ok(broken === 0, `1~${max + 20} 所有長度下 URL 都完整、無 NUL 洩漏`, broken ? `${broken} 個損壞，例：${samples.join(' ')}` : `共檢查 ${max + 20} 個長度`);
    const worst = Math.max(...splitLongSegment('啊'.repeat(2000) + url, max).map((s) => s.length));
    ok(worst <= max + 40, '分段長度仍在合理範圍（佔位符不可切的讓步）', `最長 ${worst}`);
    const two = splitLongSegment('啊'.repeat(600) + url + '中間' + url, max).join('');
    ok(two.includes(url) && two.split(url).length - 1 === 2, '兩個 URL 都保留');
  }
}

console.log('## 迴歸：AI 通道的語音庫響應不許帶出絕對路徑（P1）');
{
  // 由來：/api/socialV2/voices 的 dir 字段做了 agentCall ? undefined 抑制，
  // 但緊鄰的 hint 模板字符串仍然無條件插值 ${voice.dir} —— 絕對路徑又從旁邊漏給模型了。
  // 這類"字段堵了、文案沒堵"的漏法靜態查最有效：AI 通道的所有響應字段與文案都不該含盤符/家目錄。
  const src = fs.readFileSync(path.join(ROOT, 'src', 'bridge.js'), 'utf8');
  const at = src.indexOf("url.pathname === '/api/socialV2/voices'");
  ok(at > 0, '找到 voices 路由');
  const section = src.slice(at, at + 3200);
  ok(/dir: agentCall \? undefined : voice\.dir/.test(section), 'dir 字段對 AI 通道抑制');
  // hint 裡對 voice.dir 的插值必須被 agentCall 條件保護
  const hintLine = section.split('\n').find((l) => l.includes('hint:')) ?? '';
  const guarded = /agentCall \?/.test(section.slice(section.indexOf('hint:'), section.indexOf('hint:') + 400));
  ok(guarded, 'hint 裡的路徑插值同樣受 agentCall 保護', hintLine.trim().slice(0, 60));
  // 整個 AI 可見響應體裡不得出現盤符路徑（粗略但有效的守門）
  const aiVisible = section.slice(0, section.indexOf('} catch'));
  const pathLeaks = [...aiVisible.matchAll(/\$\{[^}]*\.dir[^}]*\}/g)].map((m) => m[0]);
  ok(pathLeaks.every((p) => aiVisible.includes('agentCall ?')), '響應裡沒有無保護的路徑插值');
}

if (process.env.QQ_BRIDGE_TEST_LIVE === '1') {
  console.log('## live：橋接 voice 端點 dry-run');
  if (!fs.existsSync(path.join(ROOT, 'config.json'))) {
    // live 段要打**真的**橋接：端口、consoleToken、白名單群號、語音庫目錄全部來自
    // 用戶本機 config.json。config.example.json 給不出這些（groups 是空的），
    // 硬跑只會得到"前置條件不足"這種假失敗 —— 如實跳過（措辭與 skipVoiceTool 同款）。
    console.log('  ⏭  跳過：live 段需要本機 config.json（端口/consoleToken/白名單群號/語音庫目錄）');
    console.log('     原因：config.json 被 .gitignore（含真實 QQ 號/token），config.example.json 給不出這些值');
    console.log('     想跑這段：先照 config.example.json 建好自己的 config.json，再設 QQ_BRIDGE_TEST_LIVE=1。');
    console.log('     注意：這是**跳過，不是通過** —— 這臺機器上沒有覆蓋到 live 鏈路。');
  } else {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
    const port = Number(cfg.consolePort) || 3100;
    let token = String(cfg.consoleToken ?? '').trim();
    if (!token) {
      try { token = fs.readFileSync(path.join(ROOT, 'state', 'console-token'), 'utf8').trim(); } catch {}
    }
    const target = (cfg.allow?.groups ?? [])[0];
    const dir = path.resolve(ROOT, String(cfg.socialV2?.voice?.dir ?? 'audio'));
    const first = listAudioFiles(dir)[0];
    if (!target || !first) {
      ok(false, `live 前置條件不足（目標群 ${target ?? '無'}，語音庫文件 ${first ?? '無'}）`);
    } else {
      const res = await fetch(`http://127.0.0.1:${port}/api/voice/send`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(token ? { 'x-console-token': token } : {}) },
        body: JSON.stringify({ target: `group:${target}`, file: first, dryRun: true }),
        signal: AbortSignal.timeout(30000)
      });
      const body = await res.json();
      ok(res.ok && body.ok === true && body.dryRun === true, `dry-run 通過（${body.detail ?? body.error ?? ''}）`);
      ok(body.limits?.maxSeconds > 0, '返回 limits 上限');
      // 白名單外目標必須被拒
      const denied = await fetch(`http://127.0.0.1:${port}/api/voice/send`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(token ? { 'x-console-token': token } : {}) },
        body: JSON.stringify({ target: 'group:100004', file: first, dryRun: true }),
        signal: AbortSignal.timeout(30000)
      });
      ok(denied.status === 403, `白名單外目標被拒（HTTP ${denied.status}）`);
    }
  } catch (e) {
    ok(false, `live 端點檢查異常: ${e.message}`);
  }
  }
}

try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}

console.log(`\n結果：${pass} 通過，${fail} 失敗`);
if (fail > 0) process.exit(1);
