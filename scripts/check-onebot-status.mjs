// 查詢 SnowLuma 網關與 QQ 會話狀態：HTTP API + WebSocket
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SnowLumaWebSocketClient } from '@snowluma/sdk';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cfg = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'config.json'), 'utf8'));
const { wsUrl, httpUrl, accessToken } = cfg.snowluma;
const baseHttp = String(httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');

console.log('配置:');
console.log(`  wsUrl   = ${wsUrl}`);
console.log(`  httpUrl = ${baseHttp}`);
console.log(`  token   = ${accessToken ? '已配置' : '未配置'}`);

// 1) HTTP API 檢查（MCP 工具走這裡，426 是最常見問題）
try {
  const res = await fetch(`${baseHttp}/get_login_info`, {
    headers: accessToken ? { Authorization: `Bearer ${accessToken}` } : {},
    signal: AbortSignal.timeout(5000)
  });
  if (res.status === 426) {
    console.error('\n❌ HTTP 426: httpUrl 指向了 WebSocket 端口。');
    console.error(`   當前 httpUrl = ${baseHttp}`);
    console.error('   請改為 OneBot HTTP API 端口（默認 http://127.0.0.1:3000），不要填 WebSocket 端口（默認 3001）。');
    process.exit(1);
  }
  if (!res.ok) {
    console.error(`\n❌ HTTP ${res.status}: 無法訪問 ${baseHttp}/get_login_info`);
    console.error('   請確認 SnowLuma 已啟動、HTTP API 已開啟，且端口正確。');
    process.exit(1);
  }
  const body = await res.json();
  if (body?.status === 'ok' && body?.retcode === 0) {
    console.log('\n✅ OneBot HTTP API 正常');
    if (body.data?.user_id) console.log(`   當前 QQ: ${body.data.user_id} (${body.data.nickname || ''})`);
  } else {
    console.error(`\n❌ 網關返回異常: ${JSON.stringify(body)}`);
    process.exit(1);
  }
} catch (error) {
  console.error(`\n❌ 無法連接 ${baseHttp}/get_login_info: ${error?.message ?? error}`);
  console.error('   請確認 SnowLuma 已啟動、HTTP API 端口正確。');
  process.exit(1);
}

// 2) WebSocket 連接檢查
console.log('\n--- WebSocket ---');
const bot = new SnowLumaWebSocketClient({ url: wsUrl, accessToken: accessToken || undefined, reconnect: false });
const timeout = new Promise((_, rej) => setTimeout(() => rej(new Error('超時')), 10_000));
try {
  await Promise.race([bot.connect(), timeout]);
  console.log('✅ 已連接網關');
  const login = await bot.getLoginInfo();
  console.log('✅ get_login_info:', JSON.stringify(login));
  try {
    const status = await bot.getStatus();
    console.log('✅ get_status:', JSON.stringify(status));
  } catch (error) {
    console.log('⚠️  get_status 失敗:', error?.message ?? error);
  }
} catch (error) {
  console.error('❌ WebSocket 連接失敗:', error?.message ?? error);
  process.exit(1);
} finally {
  try { bot.close(); } catch {}
}
