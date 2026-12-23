// 對比探測：逐條驗證橋接實際使用的 RPC 參數形狀在新版 DSH 上是否被接受。
import { probeCookie, probeRpc, probeWorkspaceDir } from './probe-auth.mjs';

// 鑑權與 RPC 引導統一走 probe-auth.mjs（舊的「讀 guard 日誌抓 launch token」在
// DSH 0.1.7 起已失效，會讓探針一律 401 —— 見該文件頭部說明）。
const rawRpc = probeRpc(probeCookie());
async function rpc(endpoint, args) {
  const slot = await rawRpc(endpoint, args);
  if (slot?.ok) return { ok: true, value: slot.value };
  return { ok: false, code: slot?.error?.code, msg: slot?.error?.message };
}

function report(label, r, extra = '') {
  if (r.ok) console.log(`  ✅ ${label} ${extra}`);
  else console.log(`  ❌ ${label} -> ${r.code}: ${r.msg}`);
  return r;
}

// 只報告字段校驗結果，不打印敏感內容
function shapeOf(r) {
  if (!r.ok) return '';
  const v = r.value;
  if (v === null || v === undefined) return 'value=null';
  if (Array.isArray(v)) return `array(${v.length})`;
  return 'keys=' + Object.keys(v).slice(0, 12).join(',');
}

console.log('=== 1. session/create（橋接用 { cwd }） ===');
// 探測工作區建在系統臨時目錄：state/ 的 ACL 被收緊過，沙箱裡寫不進去。
const cwd = probeWorkspaceDir('rpc-compat');
const created = report('session/create {cwd}', await rpc('session/create', { request: { cwd } }), '(待清理)');
const sessionId = created.ok ? created.value.sessionId : null;

console.log('\n=== 2. session/create 帶 agentPreset（preset 是否存在 + 是否接受該字段） ===');
const createdPreset = report('session/create {cwd, agentPreset:"qq-chat-v2"}', await rpc('session/create', { request: { cwd, agentPreset: 'qq-chat-v2' } }));
const presetSessionId = createdPreset.ok ? createdPreset.value.sessionId : null;

console.log('\n=== 3. session/selectModel（橋接用 {sessionId, provider, model, reasoningEffort}） ===');
if (sessionId) {
  report('selectModel deepseek-official/deepseek-flash/max',
    await rpc('session/selectModel', { request: { sessionId, provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'max' } }));
  report('selectModel 舊模型 deepseek-v4-flash-vision-exp（應仍可用或報錯）',
    await rpc('session/selectModel', { request: { sessionId, provider: 'deepseek-official', model: 'deepseek-v4-flash-vision-exp', reasoningEffort: 'max' } }));
}

console.log('\n=== 4. session/prompt（橋接用 {sessionId, mode:"queue", content:[{type:"text",text}]} + requestId） ===');
if (sessionId) {
  report('prompt 無 requestId',
    await rpc('session/prompt', { request: { sessionId, mode: 'queue', content: [{ type: 'text', text: '只回復：ok' }] } }));
  report('prompt 帶 requestId',
    await rpc('session/prompt', { request: { sessionId, requestId: 'probe-' + Date.now(), mode: 'queue', content: [{ type: 'text', text: '只回復：ok' }] } }), shapeOf(await rpc('session/prompt', { request: { sessionId, requestId: 'probe2-' + Date.now(), mode: 'queue', content: [{ type: 'text', text: '只回復：ok' }] } })));
}

console.log('\n=== 5. session/list（橋接用 _request 包裝） ===');
report('session/list {_request:{}}', await rpc('session/list', { _request: {} }));

console.log('\n=== 6. workspace/*（橋接用於建/查工作區） ===');
report('workspace/list', await rpc('workspace/list', { request: {} }));
report('workspace/create {title}', await rpc('workspace/create', { request: { title: '__probe-015__' } }));

console.log('\n=== 7. agentPresets/list ===');
report('agentPresets/list {}', await rpc('agentPresets/list', {}));

console.log('\n=== 8. settings/describe ===');
report('settings/describe {}', await rpc('settings/describe', {}));

console.log('\n=== 9. session/rename / session/page / session/search ===');
if (sessionId) report('session/rename', await rpc('session/rename', { request: { sessionId, title: '__probe__' } }));
report('session/page', await rpc('session/page', { request: {} }));
report('session/search', await rpc('session/search', { request: { query: 'probe' } }));

console.log('\n=== 清理探測會話 ===');
for (const sid of [sessionId, presetSessionId].filter(Boolean)) {
  const r = await rpc('workspace/archiveSession', { request: { sessionId: sid } });
  console.log(`  archive ${sid}: ${r.ok ? 'ok' : r.code + ' ' + r.msg}`);
}
// 列出 session 裡是否還有探測會話
const list = await rpc('session/list', { _request: {} });
if (list.ok) {
  const ids = (list.value.items ?? []).map((i) => i.sessionId);
  console.log('  remaining sessions count:', ids.length);
}
