// 驗證 workspace/session RPC 參數形狀與返回值結構（對照 bridge.js 實際用法）。
import { probeCookie, probeRpc, probeWorkspaceDir } from './probe-auth.mjs';

// 鑑權與 RPC 引導統一走 probe-auth.mjs（舊的「讀 guard 日誌抓 launch token」在
// DSH 0.1.7 起已失效，會讓探針一律 401 —— 見該文件頭部說明）。
const rpc = probeRpc(probeCookie());
const sh = (r, n = 400) => r.ok ? JSON.stringify(r.value).slice(0, n) : `${r.error.code}: ${r.error.message}`;

// 探測工作區建在系統臨時目錄：state/ 的 ACL 被收緊過，沙箱裡寫不進去。
const dir = probeWorkspaceDir('workspace');

console.log('=== workspace/create {path} ===');
const ws = await rpc('workspace/create', { request: { path: dir } });
console.log('  ', sh(ws));
const wsId = ws.ok ? ws.value.workspace.workspaceId : null;
console.log('   created =', ws.ok ? ws.value.created : 'n/a');

console.log('\n=== workspace/create 冪等（第二次） ===');
const ws2 = await rpc('workspace/create', { request: { path: dir } });
console.log('   created =', ws2.ok ? ws2.value.created : sh(ws2), '| same id =', ws2.ok && ws2.value.workspace.workspaceId === wsId);

console.log('\n=== workspace/rename {workspaceId,title} ===');
console.log('  ', sh(await rpc('workspace/rename', { request: { workspaceId: wsId, title: '__probe_title__' } })));

console.log('\n=== session/create {workspaceId} 無 preset ===');
const s1 = await rpc('session/create', { request: { workspaceId: wsId } });
console.log('  ', sh(s1));
const sid = s1.ok ? s1.value.sessionId : null;

console.log('\n=== session/create {workspaceId, agentPreset: 不存在的名字} 看報錯形態 ===');
console.log('  ', sh(await rpc('session/create', { request: { workspaceId: wsId, agentPreset: '__nope__' } }), 200));

console.log('\n=== session/list 結構（bridge 用 items） ===');
const list = await rpc('session/list', { _request: {} });
console.log('   keys =', list.ok ? Object.keys(list.value).join(',') : sh(list));
if (list.ok) console.log('   item0 keys =', Object.keys(list.value.items?.[0] ?? {}).join(','));

console.log('\n=== session/selectModel 返回結構（bridge 讀 result.selected） ===');
const sm = await rpc('session/selectModel', { request: { sessionId: sid, provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'max' } });
console.log('  ', sh(sm, 300));

console.log('\n=== session/prompt 返回結構（bridge 讀 accepted） ===');
console.log('  ', sh(await rpc('session/prompt', { request: { sessionId: sid, requestId: 'pr-' + Date.now(), mode: 'queue', content: [{ type: 'text', text: '只回復：pong' }] } }), 200));

console.log('\n=== session/page（bridge 是否用到結構） ===');
console.log('  ', sh(await rpc('session/page', { request: { sessionId: sid } }), 200));

console.log('\n=== 清理：archive ===');
console.log('  ', sh(await rpc('workspace/archiveSession', { request: { sessionId: sid } })));
