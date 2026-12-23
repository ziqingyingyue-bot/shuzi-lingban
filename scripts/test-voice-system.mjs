// 語音系統整體自檢（結構層）：把「獨立工具 + qq-bridge 語音系統」的所有入口、依賴、
// 端點、開關、文檔一次列全並逐項驗證存在性與一致性。
// 這是"完整檢查"的機器可讀版本，避免只靠人工翻文件漏項。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
// 獨立發語音工具在倉庫上一級（不在本倉庫裡）：位置解析與"不在時怎麼跳過"走共享口徑。
import { hasVoiceTool, skipVoiceTool, voiceToolDir, voiceToolPath } from './voice-tool-locator.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// 獨立發語音工具的入口文件在倉庫上一級的 voice-tool/，共享內核仍是本倉庫 src/。
let pass = 0;
let fail = 0;
const ok = (cond, name, extra = '') => {
  if (cond) { pass += 1; console.log(`  ✅ ${name}${extra ? ' — ' + extra : ''}`); }
  else { fail += 1; console.error(`  ❌ ${name}${extra ? ' — ' + extra : ''}`); }
};
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const exists = (rel) => fs.existsSync(path.join(ROOT, rel));
// 工具不在本倉庫裡時這兩個返回 null —— 調用方必須先 hasVoiceTool() 守一道，
// 免得"文件不存在"被誤當成斷言失敗（那是跳過，不是失敗）。
const readTool = (rel) => (hasVoiceTool() ? fs.readFileSync(voiceToolPath(rel), 'utf8') : null);
const existsTool = (rel) => (hasVoiceTool() ? fs.existsSync(voiceToolPath(rel)) : null);

console.log('## 文件清單（獨立工具 = 上一級 voice-tool/，共享內核 = 本倉庫 src/）');
if (!hasVoiceTool()) {
  skipVoiceTool('voice-tool/ 的文件清單（voice-gui.mjs / voice-cli.mjs / public/voice.html / 發語音.cmd / config.example.json / config.json / README.md）');
} else {
  for (const rel of ['voice-gui.mjs', 'voice-cli.mjs', 'public/voice.html', '發語音.cmd',
    'config.example.json', 'config.json', 'README.md']) {
    ok(existsTool(rel), `voice-tool/${rel}`);
  }
}
// 這個啟動器在倉庫**上一級**（和 voice-tool/ 並排），同樣不在本倉庫裡
{
  const rel = path.join('..', '發語音-圖形界面.cmd');
  if (fs.existsSync(path.join(ROOT, rel))) ok(true, rel);
  else skipVoiceTool(`上級啟動器 ${rel}`);
}
// 這兩條與上面「voice-tool/ 文件清單」重複，但保留（由上一級視角再確認一次）
for (const [rel, toolRel] of [['..\\voice-tool\\voice-gui.mjs', 'voice-gui.mjs'],
  ['..\\voice-tool\\voice-cli.mjs', 'voice-cli.mjs']]) {
  if (hasVoiceTool()) ok(fs.existsSync(voiceToolPath(toolRel)), rel);
  else skipVoiceTool(`入口 ${rel}`);
}
for (const rel of ['src/voice-core.js', 'src/send-voice-lib.js',
  'scripts/send-voice.mjs', 'scripts/test-voice.mjs', 'scripts/test-voice-gui.mjs',
  'scripts/test-encoding.mjs', 'scripts/test-console-static.mjs']) {
  ok(exists(rel), rel);
}

console.log('## 模塊依賴解析');
{
  // 每個 entry 都能獨立 import（語法 + 相對路徑 + 符號都存在）
  const checks = [
    ['src/voice-core.js', 'voice-core'],
    ['src/send-voice-lib.js', 'send-voice-lib（薄轉發）'],
  ];
  for (const [rel, label] of checks) {
    try {
      const m = await import(pathToFileURL(path.join(ROOT, rel)).href);
      ok(Object.keys(m).length > 5, `${label} 可 import`, `${Object.keys(m).length} 個導出`);
    } catch (e) { ok(false, `${label} 可 import`, e.message); }
  }
  const core = await import(pathToFileURL(path.join(ROOT, 'src/voice-core.js')).href);
  const shim = await import(pathToFileURL(path.join(ROOT, 'src/send-voice-lib.js')).href);
  const coreKeys = Object.keys(core).sort();
  const shimKeys = Object.keys(shim).sort();
  ok(coreKeys.every((k) => shimKeys.includes(k)), 'shim 覆蓋 voice-core 全部導出',
    shimKeys.length >= coreKeys.length ? `${shimKeys.length} 個` : `core=${coreKeys.length} shim=${shimKeys.length}`);
  // shim 必須是轉發而不是實現（防止兩份實現again 漂移）
  const shimSrc = read('src/send-voice-lib.js');
  ok(/export\s*\{[\s\S]*\}\s*from\s*'\.\/voice-core\.js'/.test(shimSrc), 'send-voice-lib.js 是純轉發（無獨立實現）');
  ok(!/function\s+\w+\s*\(/.test(shimSrc), 'send-voice-lib.js 裡沒有函數實現');
}

console.log('## 獨立工具：交互菜單不許自我遞歸（P1，曾讓工具完全不可用）');
if (!hasVoiceTool()) {
  skipVoiceTool('voice-cli.mjs 的交互菜單斷言（q() 是否自我遞歸、ask() 形參名）');
} else {
  // 由來：一次批量替換把 `await ask(rl, prompt)` 改成了 `await q(prompt)`，
  // 而 q 就是那個包裝函數本身 → 雙擊發語音.cmd 的第一個提示就 RangeError。
  // 這類"函數調用自己"的筆誤靜態查最省事，而且不依賴交互終端。
  const cli = readTool('voice-cli.mjs');
  ok(/const a = await ask\(rl, prompt\)/.test(cli), 'q() 內部調用 ask(rl, …) 而不是自己');
  ok(!/await q\(prompt\)/.test(cli.replace(/^.*早先.*$/m, '')), '沒有殘留的 await q(prompt) 自我調用');
  // ask 的形參名也不能叫 q（否則內部 rl.question(q) 語義混亂，且容易再次誤替換）
  ok(/function ask\(rl, question\)/.test(cli), 'ask() 的形參不叫 q');
}

console.log('## 各入口 import 的符號都真實存在');
{
  const core = await import(pathToFileURL(path.join(ROOT, 'src/voice-core.js')).href);
  // 橋接側入口用 ROOT 相對路徑；獨立工具入口在 voice-tool/（經 ../qq-bridge/src/ 引共享內核）
  const entries = [
    { base: voiceToolDir(), rel: 'voice-gui.mjs', tool: true },
    { base: voiceToolDir(), rel: 'voice-cli.mjs', tool: true },
    { base: ROOT, rel: 'scripts/send-voice.mjs', tool: false },
    { base: ROOT, rel: 'src/bridge.js', tool: false }
  ];
  for (const { base, rel, tool } of entries) {
    const file = path.join(base, rel);
    // 工具不在本倉庫裡時這兩個入口文件本來就不存在 —— 跳過（不是失敗）。
    if (!fs.existsSync(file)) { skipVoiceTool(`入口 ${rel}（在倉庫上一級的 voice-tool/ 裡）`); continue; }
    const src = fs.readFileSync(file, 'utf8');
    const blocks = [...src.matchAll(/import\s*\{([^}]*)\}\s*from\s*'([^']*(?:voice-core|send-voice-lib)[^']*)'/g)];
    if (!blocks.length) { ok(true, `${rel} 不直接依賴語音共享庫`); continue; }
    // 獨立工具必須指向 qq-bridge 的共享內核，而不是自己複製一份
    if (tool) {
      ok(blocks.every((m) => m[2].includes('qq-bridge/src/')), `${rel} 從 qq-bridge/src/ 引共享內核（不復制實現）`);
    }
    const names = blocks.flatMap((m) => m[1].split(',').map((s) => s.trim()).filter(Boolean));
    const missing = names.filter((n) => !(n in core));
    ok(missing.length === 0, `${rel} 的共享庫符號都存在`, missing.length ? `缺：${missing.join(', ')}` : `${names.length} 個`);
  }
}

console.log('## qq-bridge 語音系統：路由與開關');
{
  const bridge = read('src/bridge.js');
  for (const route of ["'/api/voice/send'", "'/api/send/voice'", "'/api/socialV2/send-voice'", "'/api/voice/list'", "'/api/socialV2/voices'"]) {
    ok(bridge.includes(route), `路由 ${route}`);
  }
  ok(/v2ToolEnabled\('sendVoice'\)/.test(bridge), 'AI 路由受 tools.sendVoice 開關控制');
  ok(/voiceBudgetCheck/.test(bridge) && /voiceBudgetCommit/.test(bridge), '語音額度：檢查與記賬分離');
  ok(/assertOutboundAuditOk/.test(bridge), '語音文件名審計存在');
  ok(/verifyVoiceMessageSent/.test(bridge), '發送後回讀校驗存在');
  ok(/shouldBlockSilentReply\(key\)/.test(bridge), 'AI 語音尊重靜默模式');
  ok(/allowAbsolutePath/.test(bridge), 'AI 絕對路徑受配置約束');
  // 操作者通道不應被 AI 開關擋住（否則默認關閉時你自己也發不了）
  const opSection = bridge.slice(bridge.indexOf("url.pathname === '/api/voice/send' || url.pathname === '/api/send/voice'"), bridge.indexOf("'/api/socialV2/send-voice'"));
  ok(!/if \(!voice\.enabled\)/.test(opSection), '操作者通道不被 voice.enabled 擋住（默認關閉時仍可手動試發）');
  const agentStart = bridge.indexOf("url.pathname === '/api/socialV2/send-voice'");
  // 搜索後續路由，避免更早出現的媒體路徑白名單讓切片變成空字符串。
  const agentSection = bridge.slice(agentStart, bridge.indexOf("url.pathname === '/api/socialV2/send-sticker'", agentStart));
  ok(/if \(!voice\.enabled\)/.test(agentSection), 'AI 通道受 voice.enabled 擋住');
}

console.log('## qq-bridge 語音系統：MCP 工具與開關映射');
{
  const mcp = read('src/mcp-snowluma-safe.js');
  ok(mcp.includes("'qq_send_voice'"), '註冊 qq_send_voice');
  ok(mcp.includes("'qq_list_voices'"), '註冊 qq_list_voices');
  ok(/qq_send_voice: 'sendVoice'/.test(mcp) && /qq_list_voices: 'sendVoice'/.test(mcp), '兩個工具都受 sendVoice 開關控制');
  ok(/voice\?\.enabled !== false/.test(mcp), '註冊期也檢查 voice.enabled（關閉時不註冊，省 token）');
  const bridge = read('src/bridge.js');
  ok(/sendVoice: 'qq_send_voice \/ qq_list_voices'/.test(bridge), 'qq_get_prompt 的 toolMap 含語音工具');
  ok(/'sendVoice'\]/.test(bridge), 'config API 的 toolFlags 含 sendVoice');
  const ex = JSON.parse(read('config.example.json'));
  // 這一段查的是**「出廠默認就該是關的」**這類契約 —— 權威聲明是隨倉庫發佈的
  // config.example.json。**刻意不查用戶的 config.json**（早期版本查的是它，兩個毛病）：
  //   ① 它是 .gitignore 的本機配置，全新 clone 裡不存在 ⇒ 讀取直接崩；
  //   ② AI 發語音是受支持的功能，用戶按文檔打開後，斷言**用戶當前狀態**的測試會變紅
  //      —— 測試不該因為用戶用了功能而失敗；
  //   ③ 用戶編輯器給 config.json 寫個 UTF-8 BOM 也會讓裸 JSON.parse 崩
  //      （橋接自己的 readJsonSafe 有去 BOM，所以生產路徑不受影響，但腳本讀法粗糙）。
  // 用戶當前值只提示、不判定（見下）。
  ok(ex.socialV2?.tools?.sendVoice === false, 'config.example.json: tools.sendVoice=false（出廠默認關）');
  ok(ex.socialV2?.voice?.enabled === false, 'config.example.json: voice.enabled=false（出廠默認關）');
  try {
    const local = JSON.parse(read('config.json').replace(/^\uFEFF/, ''));
    console.log(`  ℹ  你本機的值（僅供參考，不參與判定）：tools.sendVoice=${local.socialV2?.tools?.sendVoice} / voice.enabled=${local.socialV2?.voice?.enabled}`);
  } catch {
    console.log('  ℹ  本機沒有 config.json（不入庫）—— 本段只查隨倉庫發佈的出廠默認');
  }
}

console.log('## qq-bridge 語音系統：控制臺與 preset');
{
  const html = read('public/console.html');
  ok(html.includes('data-v2-tool="sendVoice"'), '控制臺有 sendVoice 工具開關');
  ok(html.includes('id="voiceList"') && html.includes('id="voiceSendBtn"'), '控制臺有語音庫調試面板');
  ok(/api\/voice\/list/.test(html) && /api\/voice\/send/.test(html), '面板調用操作者端點');
  const preset = read(path.join('dsh', 'agent-presets', 'qq-chat-v2', 'agent.cordis.yml'));
  ok(preset.includes('qq_send_voice') && preset.includes('qq_list_voices'), 'qq-chat-v2 人設描述語音能力');
  ok(/語音\*\*默認是關閉的\*\*/.test(preset), '人設說明默認關閉');
  // DSH 0.1.7 起守衛的權威實現只有一份，在 qq-agent-presets bundle 裡
  // （dsh/agent-presets/<preset>/qq-tool-restrict.mjs 只是 re-export 殼）。
  ok(read(path.join('plugins', 'qq-agent-presets', 'qq-tool-restrict.mjs')).includes("'mcp__snowluma__'"),
    'preset 白名單前綴放行語音工具');
}

console.log('## 文檔');
{
  // docs/guides/VOICE.md 在 .gitignore 裡（含本機真實路徑的本地專屬文檔，不入庫），
  // 所以乾淨 clone 上必然不存在。缺文件時跳過而不是 ENOENT 崩掉整條迴歸。
  const voiceDoc = path.join('docs', 'guides', 'VOICE.md');
  if (exists(voiceDoc)) {
    const voice = read(voiceDoc);
    for (const needle of ['圖形界面', 'voice-gui.mjs', 'voice-cli.mjs', '默認是關的', '發語音-圖形界面.cmd']) {
      ok(voice.includes(needle), 'docs/guides/VOICE.md 提到「' + needle + '」');
    }
  } else {
    console.log('  ⏭  docs/guides/VOICE.md 未入庫（本地專屬文檔），跳過該文件的斷言');
  }
  ok(read('docs/README.md').includes('FOLDER_MAP.md'), 'docs/README.md 索引鏈接到 FOLDER_MAP.md');
  ok(exists(path.join('docs', 'FOLDER_MAP.md')), 'docs/FOLDER_MAP.md 存在');
}

console.log('## 獨立工具的配置解析（env → voice-tool/config.json → ../qq-bridge/config.json → 默認值）');
if (!hasVoiceTool()) {
  skipVoiceTool('voice-cli.mjs / voice-gui.mjs 的配置解析斷言（5 個環境變量、兩個 config.json 的讀取順序、SnowLuma 默認路徑、共享內核指向）及其 config.json/config.example.json 一致性');
} else {
  const cli = readTool('voice-cli.mjs');
  const gui = readTool('voice-gui.mjs');
  for (const [label, src] of [['voice-cli.mjs', cli], ['voice-gui.mjs', gui]]) {
    ok(/SNOWLUMA_HTTP_URL/.test(src) && /SNOWLUMA_TOKEN/.test(src) && /SNOWLUMA_HOME/.test(src)
      && /VOICE_DIR/.test(src) && /FFMPEG_PATH/.test(src), `${label} 認全部 5 個環境變量`);
    ok(/voice-tool|__dirname, 'config\.json'/.test(src) || /LOCAL_CONFIG_PATH/.test(src), `${label} 讀自己的 config.json`);
    ok(/LEGACY_CONFIG_PATH|'\.\.', 'qq-bridge'/.test(src), `${label} 兼容讀 ../qq-bridge/config.json`);
    ok(/DEFAULT_SNOWLUMA_HOME/.test(src), `${label} 帶內置 SnowLuma 默認路徑`);
    ok(/qq-bridge\/src\/voice-core\.js/.test(src), `${label} 共享內核指向 qq-bridge（單一實現）`);
  }
  const cfg = JSON.parse(readTool('config.json'));
  const ex = JSON.parse(readTool('config.example.json'));
  // config.example.json 裡的 "_comment*" 只是給人看的說明鍵，不參與比較
  const keys = (o) => Object.keys(o).filter((k) => !k.startsWith('_')).sort();
  ok(JSON.stringify(keys(cfg)) === JSON.stringify(keys(ex)),
    'config.json 與 config.example.json 頂層鍵一致', keys(cfg).join(', '));
  ok(String(cfg.voice?.voiceDir ?? '').includes('qq-bridge/audio'),
    'config.json 默認仍用 qq-bridge/audio（用戶已有音頻繼續可見）', String(cfg.voice?.voiceDir));
  ok(!/^(?:[A-Za-z]:[\\/]|\\\\)/.test(String(cfg.voice?.voiceDir)),
    'voiceDir 是相對路徑（不寫死本機絕對路徑，便於拷貝）');
}

console.log(`\n結果：${pass} 通過，${fail} 失敗`);
if (fail > 0) process.exit(1);
