// 只讀探針：連 SnowLuma 的 OneBot WebSocket，等一個 heartbeat，打印載荷裡的
// `status.online` / `status.good`。
//
// 為什麼需要它：橋接的「上游健康」主信號就是心跳裡的 `status.good`（SnowLuma 對
// 「QQ → 原生 hook → 我」這條接收鏈路的自評）。這條信號是否存在、字段名對不對，
// 只能拿**真實運行時**驗證 —— 代碼裡寫錯字段名是不會報錯的（SDK 只校驗信封）。
//
// 本探針：只連接、只讀取、打印後立刻退出；**不發送任何消息、不創建任何會話**。
// 用法：node scripts/probe-snowluma-heartbeat.mjs [超時秒數]
import { SnowLumaWebSocketClient } from '@snowluma/sdk';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { discoverSnowLumaConnection } from '../src/snowluma-conn.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
const timeoutMs = (Number(process.argv[2]) || 45) * 1000;

// 用項目自己的自發現拿「當前真正可用」的 token 與端點。
// 不能直接用 config.json 裡的值：換過賬號後它是舊的（連上去只會 1006 關閉），
// 橋接生產代碼走的也是這條路（healTokenIfStale → discoverSnowLumaConnection）。
const disc = await discoverSnowLumaConnection({ cfg, timeoutMs: 5000 });
if (!disc.ok) {
  console.log(`❌ 無法發現可用的 SnowLuma 連接：${disc.error}`);
  process.exit(2);
}
console.log(`已發現端點 ${disc.wsUrl}（令牌${disc.wsToken || disc.token ? '已配置' : '未配置'}，來源 ${disc.source}）`);

const bot = new SnowLumaWebSocketClient({
  url: disc.wsUrl,
  accessToken: disc.wsToken || disc.token || undefined,
  reconnect: false,
});

const seen = new Map();
let done = false;
const finish = (why) => {
  if (done) return;
  done = true;
  console.log(`\n=== 結果（${why}）===`);
  console.log('收到的事件類型：');
  for (const [k, n] of [...seen].sort()) console.log(`  ${k} x${n}`);
  try { bot.close(); } catch {}
  process.exit(0);
};

bot.onEvent((event) => {
  const post = String(event?.post_type ?? '?');
  const sub = event?.meta_event_type ? `${post}/${event.meta_event_type}` : (event?.notice_type ? `${post}/${event.notice_type}` : post);
  seen.set(sub, (seen.get(sub) ?? 0) + 1);

  if (post === 'meta_event' && event?.meta_event_type === 'heartbeat') {
    console.log('✅ 收到 heartbeat —— 心跳是**本地定時器**發的，與 QQ 是否有消息無關');
    console.log('   status =', JSON.stringify(event.status));
    console.log('   interval =', event.interval);
    console.log(`   → status.good = ${JSON.stringify(event.status?.good)}` +
      (typeof event.status?.good === 'boolean'
        ? '  ✅ 字段存在（橋接的上游健康主信號可用）'
        : '  ❌ 字段缺失/非布爾 —— 橋接的 good 會一直停在 null！'));
    console.log(`   → status.online = ${JSON.stringify(event.status?.online)}`);
    finish('拿到心跳');
  }
});

bot.on('error', (e) => console.log('  ws error:', e?.message ?? e));
bot.connect().then(() => console.log(`已連接 ${cfg.snowluma.wsUrl}（只讀，不發消息），等心跳…`))
  .catch((e) => { console.log('連接失敗:', e?.message ?? e); finish('連接失敗'); });

setTimeout(() => finish('超時'), timeoutMs);
