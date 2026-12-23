// 測試安全版 QQ MCP server：工具清單 + 白名單發送校驗
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
function currentMode() {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, 'state', 'mode.json'), 'utf8')).mode;
  } catch {
    return 'chat';
  }
}
const MODE = currentMode();
const RESERVED2 = MODE === 'reserved2';

const entry = fileURLToPath(new URL('../src/mcp-snowluma-safe.js', import.meta.url));

const transport = new StdioClientTransport({ command: process.execPath, args: [entry] });
const client = new Client({ name: 'bridge-test', version: '0.1.0' });

try {
  await client.connect(transport);
  console.log('✅ 安全 MCP 連接成功');
  const tools = await client.listTools();
  console.log('工具:', tools.tools.map((t) => t.name).join(', '));

  const status = await client.callTool({ name: 'qq_status', arguments: {} });
  console.log('✅ qq_status:', status.content?.[0]?.text?.slice(0, 150));

  const groups = await client.callTool({ name: 'qq_list_groups', arguments: {} });
  console.log('✅ qq_list_groups:', groups.content?.[0]?.text?.slice(0, 200));

  const history = await client.callTool({ name: 'qq_get_group_history', arguments: { groupId: 123456789 } });
  const histText = history.content?.[0]?.text ?? '';
  if (RESERVED2) {
    console.log('🚫 reserved2 下舊只讀工具不可用:', history.isError ? '被拒絕 ✓' : '⚠️ 未被拒絕（異常！）', histText.slice(0, 120));
  } else {
    console.log('✅ qq_get_group_history 含 message_id:', /message_id/.test(histText) ? '是 ✓' : '否 ✗');
  }

  // 白名單外發送：應被拒絕（isError）
  const denied = await client.callTool({ name: 'qq_send_group_message', arguments: { groupId: 100003, message: '測試' } });
  console.log('🚫 白名單外發送結果:', denied.isError ? '被拒絕 ✓' : '⚠️ 未被拒絕（異常！）', denied.content?.[0]?.text?.slice(0, 120));

  // 新能力：發送工具應暴露可選 replyToMessageId
  const tools2 = await client.listTools();
  const sendTool = tools2.tools.find((t) => t.name === 'qq_send_group_message');
  const schemaText = JSON.stringify(sendTool?.inputSchema ?? {});
  console.log('✅ replyToMessageId 參數:', schemaText.includes('replyToMessageId') ? '存在 ✓' : '缺失 ✗');
  console.log('✅ qq_reply 工具:', tools2.tools.some((t) => t.name === 'qq_reply') ? '存在 ✓' : '缺失 ✗');
  console.log('✅ qq_slang_query 工具:', tools2.tools.some((t) => t.name === 'qq_slang_query') ? '存在 ✓' : '缺失 ✗');
  console.log('✅ qq_slang_submit 工具:', tools2.tools.some((t) => t.name === 'qq_slang_submit') ? '存在 ✓' : '缺失 ✗');

  // 白名單內但 replyToMessageId 非法：應在發送前被參數校驗拒絕（不會真實發消息）
  const invalidReply = await client.callTool({
    name: 'qq_send_group_message',
    arguments: { groupId: 123456789, message: '測試', replyToMessageId: 'abc' }
  });
  console.log('🚫 非法引用 id(abc) 結果:', invalidReply.isError ? '被拒絕 ✓' : '⚠️ 未被拒絕（異常！）', invalidReply.content?.[0]?.text?.slice(0, 120));

  const zeroReply = await client.callTool({
    name: 'qq_send_group_message',
    arguments: { groupId: 123456789, message: '測試', replyToMessageId: 0 }
  });
  console.log('🚫 非法引用 id(0) 結果:', zeroReply.isError ? '被拒絕 ✓' : '⚠️ 未被拒絕（異常！）', zeroReply.content?.[0]?.text?.slice(0, 120));

  // 真實 QQ 消息 id 可能是負數；負數應通過參數校驗（這裡用白名單外群，應被白名單攔截而非參數攔截）
  const negativeReply = await client.callTool({
    name: 'qq_send_group_message',
    arguments: { groupId: 100003, message: '測試', replyToMessageId: -123456789 }
  });
  const negText = negativeReply.content?.[0]?.text ?? '';
  console.log('🚫 負 id + 白名單外 結果:', negativeReply.isError ? '被拒絕 ✓' : '⚠️ 未被拒絕（異常！）', negText.slice(0, 120), '| 校驗階段:', negText.includes('白名單') ? '白名單（參數已通過）' : (RESERVED2 ? 'token/模式（reserved2 要求 agent token）' : '參數'));

  // 專用引用工具 qq_reply：白名單外 + 負 id 應被白名單攔截（參數已通過）
  const replyDenied = await client.callTool({
    name: 'qq_reply',
    arguments: { groupId: 100003, replyToMessageId: -123456789, message: '測試' }
  });
  const replyText = replyDenied.content?.[0]?.text ?? '';
  console.log('🚫 qq_reply 白名單外 結果:', replyDenied.isError ? '被拒絕 ✓' : '⚠️ 未被拒絕（異常！）', replyText.slice(0, 120), '| 校驗階段:', replyText.includes('白名單') ? '白名單（參數已通過）' : (RESERVED2 ? 'token/模式（reserved2 要求 agent token）' : '參數'));

  process.exit(0);
} catch (error) {
  console.error('❌ 測試失敗:', error?.message ?? error);
  process.exit(1);
}
