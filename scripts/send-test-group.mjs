// 向指定名稱的 QQ 群發送一條測試消息（從橋接側主動發送，驗證 群聊 方向）。
// 用法：node scripts/send-test-group.mjs <群名關鍵詞> [消息內容]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SnowLumaWebSocketClient, text } from '@snowluma/sdk';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cfg = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'config.json'), 'utf8'));
const { wsUrl, accessToken } = cfg.snowluma;

const keyword = process.argv[2] ?? '機器人測試';
const message = process.argv[3] ?? '【橋接測試】我是 DSH agent，通過 SnowLuma 橋接接入本群。收到請回復～';

const bot = new SnowLumaWebSocketClient({ url: wsUrl, accessToken: accessToken || undefined, reconnect: false });
const timeout = new Promise((_, rej) => setTimeout(() => rej(new Error('超時')), 10_000));

try {
  await Promise.race([bot.connect(), timeout]);
  console.log('✅ 已連接網關');

  const groups = await bot.raw('get_group_list', {});
  const list = Array.isArray(groups) ? groups : (groups?.data ?? []);
  console.log(`共 ${list.length} 個群：`, list.map((g) => `${g.group_id}(${g.group_name})`).join('、'));

  const target = list.find((g) => String(g.group_name ?? '').includes(keyword));
  if (!target) {
    console.error(`❌ 未找到名稱包含「${keyword}」的群`);
    process.exit(1);
  }

  const result = await bot.sendGroupMessage(target.group_id, text(message));
  console.log(`✅ 已發送到群 ${target.group_id}（${target.group_name}）: ${message}`);
  console.log('  響應:', JSON.stringify(result));
} catch (error) {
  console.error('❌ 發送失敗:', error?.message ?? error);
  process.exit(1);
} finally {
  try { bot.close(); } catch {}
}
