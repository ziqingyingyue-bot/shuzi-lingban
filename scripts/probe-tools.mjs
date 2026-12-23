// 端到端驗證 QQ preset 的「工具面」與「工具協議」：
//  1. 建會話掛 preset（qq-chat / qq-chat-v2）
//  2. 注入一條 prompt，要求 agent 調 mcp__snowluma-host__snowluma_status（不依賴 SnowLuma 在線）
//  3. 觀測 turn 事件裡的 tool/call 與 tool/result，確認 MCP 工具真的可調用
//  4. 同時確認本地危險工具（pwsh/bash 等）不在工具面裡
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { probeCookie, probeRpc, probeMuxSocket, probeWorkspaceDir } from './probe-auth.mjs';

// 鑑權與 RPC 引導統一走 probe-auth.mjs（舊的「讀 guard 日誌抓 launch token」在
// DSH 0.1.7 起已失效，會讓探針一律 401 —— 見該文件頭部說明）。
const cookie = probeCookie();
const rpc = probeRpc(cookie);

const PRESET = process.argv[2] || 'qq-chat';
// 探測工作區建在系統臨時目錄：state/ 的 ACL 被收緊過，沙箱裡寫不進去。
const dir = probeWorkspaceDir('tools');
const ws = await rpc('workspace/create', { request: { path: dir } });
const wsId = ws.value.workspace.workspaceId;
const model = await rpc('session/selectModel', { request: { sessionId: 'x', provider: 'x', model: 'x' } }); // 僅探測形狀，忽略

const sc = await rpc('session/create', { request: { workspaceId: wsId, agentPreset: PRESET } });
if (!sc.ok) { console.error(`❌ preset ${PRESET} 掛載失敗: ${sc.error.code}: ${sc.error.message}`); process.exit(2); }
const sessionId = sc.value.sessionId;
console.log(`session ${sessionId} (preset=${PRESET})`);

// 模型切換（橋接 ensureChatModel 的等價操作）
const sm = await rpc('session/selectModel', { request: { sessionId, provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'max' } });
console.log('selectModel ->', sm.ok ? JSON.stringify(sm.value.selected) : `FAIL ${sm.error.code}: ${sm.error.message}`);

const socket = probeMuxSocket(cookie);
const streamId = randomUUID();
const eventStreamId = randomUUID();
const toolCalls = [];
const toolResults = [];
let text = '';

const done = new Promise((resolve) => {
  const timer = setTimeout(() => resolve('timeout'), 120_000);
  const finish = (why) => { clearTimeout(timer); resolve(why); };
  socket.addEventListener('open', () => {
    socket.send(JSON.stringify({ type: 'open', streamId, endpoint: 'session/follow', payload: { args: { request: { address: { kind: 'session', sessionId }, activate: true } } } }));
    socket.send(JSON.stringify({ type: 'open', streamId: eventStreamId, endpoint: '$events', payload: { args: {} } }));
    setTimeout(async () => {
      const p = await rpc('session/prompt', {
        request: {
          sessionId, requestId: randomUUID(), mode: 'queue',
          content: [{ type: 'text', text: '請調用 mcp__snowluma-host__snowluma_status 工具一次，然後只回復：完成' }]
        }
      });
      console.log('prompt ->', JSON.stringify(p).slice(0, 120));
    }, 700);
  });
  socket.addEventListener('message', (ev) => {
    let m; try { m = JSON.parse(ev.data); } catch { return; }
    if (m.type !== 'item' || m.streamId === eventStreamId) return;
    const v = m.value;
    if (v?.type !== 'event') return;
    const e = v.event;
    if (e.type === 'assistant/message') for (const b of e.data?.message?.content ?? []) if (b?.type === 'text') text += b.text;
    if (e.type === 'tool/call') toolCalls.push({ name: e.data?.name ?? e.data?.toolName, args: e.data?.arguments ?? e.data?.args });
    if (e.type === 'tool/result') toolResults.push({ name: e.data?.name ?? e.data?.toolName, isError: e.data?.isError ?? e.data?.error !== undefined });
    if (e.type === 'turn/end') finish('done');
  });
  socket.addEventListener('close', () => finish('closed'));
  socket.addEventListener('error', () => finish('error'));
});

const why = await done;
console.log(`\n結果: ${why}`);
console.log('最終文本:', JSON.stringify(text.slice(0, 200)));
console.log('tool/call:', JSON.stringify(toolCalls));
console.log('tool/result:', JSON.stringify(toolResults));

const calledMcp = toolCalls.some((c) => String(c.name).startsWith('mcp__snowluma-host__'));
const calledLocal = toolCalls.some((c) => /^(pwsh|bash|write|edit|apply_patch|str_replace_editor|read|glob|grep)$/.test(String(c.name)));
console.log('\n判定:');
console.log(`  MCP 工具可調用          : ${calledMcp ? '✅' : '❌ 未觀測到 mcp__snowluma-host__ 調用'}`);
console.log(`  未調用本地危險工具      : ${calledLocal ? '❌ 出現了本地工具調用' : '✅'}`);

try { socket.close(); } catch {}
await rpc('workspace/archiveSession', { request: { sessionId } });
// 探針工作區也一併刪掉：`workspace/create` 建的條目會一直留在 DSH 側欄裡，
// 每跑一次探針就多一個（`qq-bridge-probe-tools` 這類名字就是這麼來的）。
try { await rpc('workspace/delete', { request: { workspaceId: wsId } }); } catch {}
// 工作區刪完目錄還在臨時區裡（空目錄 + 會話已歸檔），一併清掉，別讓探針留垃圾。
try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
console.log('[cleanup] session archived, probe workspace deleted');
process.exit(calledMcp && !calledLocal ? 0 : 1);
