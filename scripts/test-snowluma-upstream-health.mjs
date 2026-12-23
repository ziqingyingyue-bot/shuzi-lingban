// SnowLuma 上游健康與客戶端庫版本的登記期迴歸。
//
// 為什麼需要這個文件
// ------------------
// 真實發生過的誤診：SnowLuma 的原生 `[Hook]` 收不到 QQ 數據時，它的進程與 OneBot
// WebSocket **都還活著**，於是橋接這邊一切正常（WebSocket 通、日誌打過「SnowLuma 已連接」），
// 但群裡一條消息都不來。**橋接當時對這個狀態沒有任何觀測**：沒有狀態字段、沒有看門狗、
// 沒有控制臺指示、文檔裡也沒有對應排查分支 —— 於是它被報成「qq-bridge 注入失敗」。
//
// 這個文件把「橋接必須觀測上游健康」這件事固定下來，並盯住幾處**容易靜默退化**的地方：
//   ① 客戶端庫版本：`bot_status` 是 SnowLuma 1.14.17 才有的，庫低於此就永遠收不到；
//   ② 訂閱面：`onEvent` / `onBotStatus` 一旦被刪掉，靜默檢測與賬號上下線判斷會無聲失效；
//   ③ 上報面：`/api/status` 的 `snowluma` 字段與控制臺的告警條/卡片；
//   ④ 端點自愈的開關：`followDiscoveredEndpoint` 默認必須仍是「跟隨」（保持既有行為），
//      但要真的能關掉（多實例/多賬號場景，實測踩過：指向死端口仍被自愈改回真實端點）。
//
// 同時校驗一條**依賴契約**：`@snowluma/*` 的 npm 發佈版有 ESM 擴展名 bug，必須靠
// postinstall 補丁才能被純 Node ESM 解析。上游若哪天修好了，這個測試會提醒我們補丁可以退休。
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const bridge = fs.readFileSync(path.join(ROOT, 'src', 'bridge.js'), 'utf8');
const consoleHtml = fs.readFileSync(path.join(ROOT, 'public', 'console.html'), 'utf8');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const example = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.example.json'), 'utf8'));

/** 只要可執行代碼：註釋裡會大段解釋這些名字（直接掃原文會把說明當成實現）。 */
const codeOf = (src) => src
  // 順序很重要：先剝行註釋，再剝塊註釋。行註釋裡出現的 `/*`（例如 `/api/send/*`）
  // 若先做塊註釋掃描，會被當成塊註釋開頭、一路吞到後面某個 `*/` —— 實測吞掉過
  // 二十多萬字符的代碼，讓本文件的斷言對著"不存在的源碼"誤報。
  .split(/\r?\n/).map((l) => l.replace(/\/\/.*$/, '')).join('\n')
  .replace(/\/\*[\s\S]*?\*\//g, '');
const bridgeCode = codeOf(bridge);

test('SnowLuma 客戶端庫不低於 bot_status 出現的版本（1.14.17）', () => {
  // 低於這個版本訂閱不到 bot_status：賬號掉線/被頂號將沒有任何信號。
  // 只比較 minor.patch 數值，夠用且不引入語義化版本庫依賴。
  const num = (v) => {
    const m = /^[\^~]?(\d+)\.(\d+)\.(\d+)/.exec(String(v ?? ''));
    return m ? Number(m[1]) * 1e6 + Number(m[2]) * 1e3 + Number(m[3]) : null;
  };
  const min = num('1.14.17');
  for (const name of ['@snowluma/sdk', '@snowluma/mcp']) {
    const declared = num(pkg.dependencies?.[name]);
    assert.ok(declared !== null, `${name} 必須在 dependencies 裡聲明`);
    assert.ok(
      declared >= min,
      `${name} 聲明為 ${pkg.dependencies[name]}，低於 1.14.17 —— 那樣訂閱不到 bot_status（賬號上下線事件），`
      + '上游健康會少一個信號。',
    );
  }
});

test('客戶端庫確實可被純 Node ESM 解析（postinstall 補丁的成果）', async () => {
  // 上游打包 bug：dist 內相對導入缺 .js 擴展名，純 Node ESM 解析不了。補丁是讓它可 import 的
  // **唯一**東西，所以「能 import」本身就是補丁生效的證據（與安裝順序無關）。
  const sdk = await import('@snowluma/sdk');
  assert.equal(typeof sdk.SnowLumaWebSocketClient, 'function', 'SnowLumaWebSocketClient 應可導入');
  assert.match(String(pkg.scripts?.postinstall ?? ''), /patch-snowluma-sdk/, 'postinstall 必須仍掛補丁腳本');

  // 順帶報告 dist 裡是否還有**未修**的相對導入。
  // ⚠️ 這裡刻意**只提示不斷言**：補丁是就地把擴展名補上的，跑過一次之後自然就"沒有需要修的了"，
  //    所以"命中 0 個"既可能是上游修好了、也可能只是本機已經補過 —— 斷言它會讓這條測試
  //    依賴安裝順序（第一版就是這麼寫錯的，裝完再跑必紅）。
  const dist = path.join(ROOT, 'node_modules', '@snowluma', 'sdk', 'dist');
  let unresolved = 0;
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { walk(full); continue; }
      if (!full.endsWith('.js')) continue;
      const src = fs.readFileSync(full, 'utf8');
      for (const m of src.matchAll(/from\s+'(\.\.?\/[^']+)'/g)) {
        const spec = m[1];
        if (spec.endsWith('.js') || spec.endsWith('.json')) continue;
        const t = path.resolve(path.dirname(full), spec);
        if (fs.existsSync(t + '.js') || fs.existsSync(t + '.json')) unresolved += 1;
      }
    }
  };
  if (fs.existsSync(dist)) {
    walk(dist);
    console.log(unresolved === 0
      ? '  ℹ️  dist 中沒有未修的相對導入（補丁已生效，或上游已修好 —— 兩種情況都不需要動作）'
      : `  ⚠️  dist 中仍有 ${unresolved} 處未修的相對導入：postinstall 可能沒跑到，請重跑 npm install`);
    assert.equal(unresolved, 0, 'dist 裡不應殘留未修的相對導入（否則 postinstall 沒生效）');
  } else {
    console.log('  ⏭  跳過 dist 掃描：@snowluma/sdk 未安裝');
  }
});

test('橋接訂閱了「上游還活著」的證據（onEvent）', () => {
  assert.match(bridgeCode, /bot\.onEvent\(/, '必須用 onEvent 旁路統計上游事件包（靜默檢測的依據）');
  assert.match(bridgeCode, /noteUpstreamPacket\(/, 'onEvent 回調必須記賬到 noteUpstreamPacket');
});

test('橋接訂閱了 bot_status（賬號上下線），且對老運行時優雅降級', () => {
  assert.match(bridgeCode, /bot\.onBotStatus\(/, '必須訂閱 bot_status');
  // 老運行時不會發這個事件；訂閱調用被 try 包住，失敗只提示不致命
  assert.match(bridgeCode, /bot_status 訂閱不可用/, '訂閱失敗必須明確提示（老運行時應優雅降級）');
});

test('good 取自心跳 status.good / get_status —— 絕不能取自 get_login_info', () => {
  // 這是本文件存在的最重要理由。SnowLuma 的字段分佈（實測核對過 1.14.9 運行時源碼）：
  //   get_login_info → 只有 { user_id, nickname }
  //   get_status     → { online, good }
  //   30 秒一次的心跳載荷 → status: { online, good: online && receiveHealthy }
  // 而 SDK **只校驗 status/retcode 信封、不校驗 data 載荷**，所以取錯字段不會報錯 ——
  // 它只會讓 good 永遠停在 null，把"權威信號"變成一條永不觸發的死分支。
  // 本文件第一版就是這麼寫錯的（health 代碼的第一次實現整條 dead code），故立此斷言。
  assert.match(bridgeCode, /\/get_status/, '必須輪詢 get_status 拿 online/good');
  assert.match(bridgeCode, /body\.data\?\.good/, 'get_status 的 good 必須被讀取');
  // 主信號：心跳裡的 status.good（免費、30 秒一次、老運行時也有）
  assert.match(bridgeCode, /meta_event_type === 'heartbeat'/, '必須識別 meta_event/heartbeat');
  assert.match(bridgeCode, /event\.status\?\.good/, '必須從心跳載荷讀 status.good（主信號）');
  assert.match(bridgeCode, /noteReceiveHealth\(/, '心跳/輪詢都必須經 noteReceiveHealth 歸一記錄');
  // 反面：不得再從 get_login_info 取 good
  const loginCall = bridgeCode.slice(
    Math.max(0, bridgeCode.indexOf('/get_login_info') - 400),
    bridgeCode.indexOf('/get_login_info') + 900,
  );
  assert.ok(loginCall.length > 0, '應能定位 get_login_info 調用點');
  assert.ok(
    !/good/.test(loginCall.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')),
    'get_login_info 的返回裡沒有 good —— 不要從它身上取（會靜默失效）。'
    + '若要暱稱就用它，要 online/good 就用 get_status 或心跳。',
  );
});

test('靜默檢測不得聲稱能判斷 hook 死活（心跳是本地生成的）', () => {
  // SnowLuma 的心跳由**它自己的定時器無條件**發出（HEARTBEAT_INTERVAL = 3e4），
  // 不經過 QQ 事件流水線。所以「沒有事件包」只能證明 SnowLuma 進程/WS 卡住了，
  // **不能**證明它的 [Hook] 收不到 QQ 數據 —— 那個只能靠 status.good。
  // 措辭若寫成"沉默=hook 死了"，運維會被引到錯誤的結論上。
  const silentHint = bridgeCode.slice(
    bridgeCode.indexOf('else if (silent)'),
    bridgeCode.indexOf('else if (silent)') + 420,
  );
  assert.ok(silentHint.length > 0, '應能定位靜默分支的提示文案');
  assert.ok(
    !/\[Hook\]/.test(silentHint),
    '靜默分支不得把結論指向 [Hook]（心跳會一直來，沉默說明的是進程/WS 層面）',
  );
  assert.match(silentHint, /心跳/, '靜默分支應點明"連心跳都沒有"，把結論落在進程/WS 上');
});

test('/api/status 暴露 snowluma 健康快照，且只給操作者', () => {
  assert.match(bridgeCode, /snowluma: snowlumaHealthSnapshot\(\)/, '/api/status 必須帶 snowluma 字段');
  // 智能體視圖（帶 x-agent-token 的那支）不得包含它
  const agentBranch = bridgeCode.slice(
    bridgeCode.indexOf("req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined"),
    bridgeCode.indexOf('snowluma: snowlumaHealthSnapshot()'),
  );
  assert.ok(agentBranch.length > 0, '應能定位智能體分支與操作者分支');
  assert.ok(
    !/snowluma\s*:/.test(agentBranch),
    '受限的智能體視圖不得帶 snowluma 診斷字段（那是管理側觀測）',
  );
});

test('控制臺有對應的告警條與卡片', () => {
  assert.match(consoleHtml, /id="snowlumaWarn"/, '控制臺應有 SnowLuma 告警條');
  assert.match(consoleHtml, /renderSnowlumaHealth\(/, '告警條必須被接線到 /api/status 的渲染路徑');
  assert.match(consoleHtml, /\[Hook\]/, '告警文案必須把排查方向指向 SnowLuma 的 [Hook] 日誌');
});

test('端點自愈可關，且默認保持「跟隨」（向後兼容）', () => {
  assert.match(
    bridgeCode,
    /cfg\.snowluma\?\.followDiscoveredEndpoint !== false/,
    '必須支持 snowluma.followDiscoveredEndpoint 關閉端點跟隨',
  );
  assert.equal(
    example.snowluma?.followDiscoveredEndpoint, true,
    '示例配置裡默認值必須是 true —— 關閉會改變既有自愈行為，不能悄悄改默認',
  );
  // 關掉時不得把發現的端點寫迴文件
  assert.match(
    bridgeCode,
    /\.\.\.\(followEndpoint \? \{ wsUrl, httpUrl: r\.baseUrl \} : \{\}\)/,
    '關閉跟隨時不得把 wsUrl 寫回 config.json（否則"我設了別處"會被持久化抹掉）',
  );
  assert.equal(typeof example.snowluma?.silenceWarnMs, 'number', '示例配置應記錄靜默告警閾值');
});
