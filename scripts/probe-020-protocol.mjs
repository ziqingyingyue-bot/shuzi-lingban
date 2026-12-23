// DSH 0.2.0 協議契約實測探針（只讀觀測 + 自清理）。
//
// 目的：把「橋接依賴的每一處 DSH 線上契約」在真實運行的 DSH 上採樣一遍，
// 打印**原始幀結構**（鍵名與類型），供適配對賬。不依賴 SnowLuma，不改動任何
// 用戶狀態（探測會話/工作區跑完即歸檔刪除）。
//
// 重點回答：
//   1. session/control 的開場 baseline 幀到底是什麼形狀（0.1.7 的 queues 是否還在）
//   2. session/projections（非激活讀取）是否可用、返回什麼
//   3. session/follow 的 snapshot 幀鍵集
//   4. $events 的 ready / waterfall 幀形狀
//   5. session/updateQueue / session/cancel 的參數與回執
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { discoverDshSessionCookie } from '../src/dsh-client.js';

const BASE = process.env.DSH_BASE_URL || 'http://127.0.0.1:3080';
const cookie = discoverDshSessionCookie(BASE);
if (!cookie) { console.error('❌ 無法鑄造會話 Cookie（讀不到 browser-session 密鑰）'); process.exit(2); }

async function rpc(endpoint, args) {
  const r = await fetch(`${BASE}/api/${endpoint}`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId: 'p' + randomUUID().slice(0, 8), method: endpoint, payload: { args } })
  });
  const j = await r.json();
  return j.result;
}
const ok = (v) => v?.ok === true;

/** 只描述結構，不洩露內容：鍵名 + 值類型。 */
function shape(value, depth = 0) {
  const pad = '  '.repeat(depth);
  if (value === null) return 'null';
  if (Array.isArray(value)) {
    if (value.length === 0) return 'array(0)';
    return `array(${value.length}) of {\n${value.slice(0, 2).map((v) => pad + '  ' + shape(v, depth + 1)).join(',\n')}\n${pad}}`;
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value);
    if (keys.length === 0) return 'object{}';
    return `{\n${keys.slice(0, 25).map((k) => `${pad}  ${k}: ${shape(value[k], depth + 1)}`).join('\n')}\n${pad}}`;
  }
  if (typeof value === 'string') return `string(${value.length})`;
  if (typeof value === 'number') return `number`;
  return typeof value;
}

const url = new URL('/api/remote.mux', BASE);
url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';

const streamIds = { control: randomUUID(), follow: randomUUID(), events: randomUUID() };
const controlBaselines = [];
const controlProjections = [];
const followFrames = [];
const eventFrames = [];

const socket = new WebSocket(url, { headers: { cookie } });
let resolveReady;
const ready = new Promise((r) => { resolveReady = r; });

const finish = setTimeout(() => { try { socket.close(); } catch {} }, 25_000);

socket.addEventListener('open', () => {
  // ① 全宿主控制流（橋接用來讀 pending 隊列）
  socket.send(JSON.stringify({ type: 'open', streamId: streamIds.control, endpoint: 'session/control', payload: { args: {} } }));
  // ④ 遠端事件流（提問/審批）
  socket.send(JSON.stringify({ type: 'open', streamId: streamIds.events, endpoint: '$events', payload: { args: {} } }));
  resolveReady();
});

socket.addEventListener('message', (ev) => {
  let m; try { m = JSON.parse(ev.data); } catch { return; }
  if (m.streamId === streamIds.control && m.type === 'item') {
    const v = m.value;
    if (v?.type === 'baseline') controlBaselines.push(v);
    else controlProjections.push(v);
  } else if (m.streamId === streamIds.follow && m.type === 'item') {
    followFrames.push(m.value);
  } else if (m.streamId === streamIds.events && m.type === 'item') {
    eventFrames.push(m.value);
  }
});
socket.addEventListener('error', (e) => console.error('socket error', e?.message ?? e));

await ready;
await new Promise((r) => setTimeout(r, 800));

console.log('=== ① session/control 開場 baseline ===');
console.log(`幀數: ${controlBaselines.length}`);
if (controlBaselines[0]) console.log(shape(controlBaselines[0]));
else console.log('（未收到 baseline）');

// 探測會話：建一個工作區 + 會話，prompt 一條，觀察 control 投影幀
// 探測工作區放在系統臨時目錄：倉庫內的 state/ 被 harden-state-acl.mjs 收緊了 ACL
// （去掉繼承 ⇒ 沙箱進程的 SID 不在 ACL 裡），從沙箱裡跑探針會 EPERM。
const probeDir = path.join(os.tmpdir(), 'qq-bridge-probe-020');
fs.rmSync(probeDir, { recursive: true, force: true });
fs.mkdirSync(probeDir, { recursive: true });
const ws = await rpc('workspace/create', { request: { title: '__probe-020__', path: probeDir } });
const wsId = ws?.value?.workspace?.workspaceId ?? ws?.value?.workspaceId;
console.log(`\n[setup] workspace=${wsId ?? '(失敗)'}`);

let sessionId = null;
if (wsId) {
  const sc = await rpc('session/create', { request: { workspaceId: wsId, agentPreset: 'qq-chat-v2' } });
  if (!ok(sc)) console.log(`[setup] session/create 失敗: ${sc?.error?.code}: ${sc?.error?.message}`);
  else {
    sessionId = sc.value.sessionId;
    console.log(`[setup] session=${sessionId} preset=${sc.value.agentPreset}`);

    // ③ follow 該會話，採樣 snapshot 幀
    socket.send(JSON.stringify({
      type: 'open', streamId: streamIds.follow, endpoint: 'session/follow',
      payload: { args: { request: { address: { kind: 'session', sessionId }, activate: true, maxMessages: 5 } } }
    }));

    // ② 非激活投影讀取
    const proj = await rpc('session/projections', { request: { sessionId } });
    console.log('\n=== ② session/projections ===');
    console.log(ok(proj) ? shape(proj.value) : `❌ ${proj?.error?.code}: ${proj?.error?.message}`);

    // prompt 一條，讓 inbox 裡出現 pending 項；control 流應下發 projection 幀
    const pm = await rpc('session/prompt', {
      request: { sessionId, requestId: randomUUID(), mode: 'queue', content: [{ type: 'text', text: '只回復：ok' }] }
    });
    console.log('\n[prompt]', ok(pm) ? 'accepted' : `❌ ${pm?.error?.code}: ${pm?.error?.message}`);
    await new Promise((r) => setTimeout(r, 2500));

    console.log('\n=== ③ session/follow 幀 ===');
    for (const f of followFrames.slice(0, 2)) {
      console.log(`  type=${f?.type}`);
      if (f?.type === 'snapshot') {
        console.log(`    header keys: ${Object.keys(f.header ?? {}).join(',')}`);
        console.log(`    cursor=${f.cursor} records=${f.records?.length} hasMore=${f.hasMore}`);
        console.log(`    projections: ${shape(f.projections)}`);
      }
    }
    if (!followFrames.length) console.log('  （未收到幀）');

    // ⑤ cancel 回執
    const cx = await rpc('session/cancel', { request: { sessionId } });
    console.log('\n=== ⑤ session/cancel ===');
    console.log(ok(cx) ? JSON.stringify(cx.value) : `❌ ${cx?.error?.code}: ${cx?.error?.message}`);
    await new Promise((r) => setTimeout(r, 1200));
  }
}

console.log('\n=== ④ $events 幀 ===');
console.log(`幀數: ${eventFrames.length}`);
for (const f of eventFrames.slice(0, 3)) console.log('  ' + shape(f));

console.log('\n=== control 投影幀（prompt/cancel 觸發的增量） ===');
console.log(`幀數: ${controlProjections.length}`);
for (const f of controlProjections.slice(0, 4)) {
  console.log(`  type=${f?.type} sessionId=${String(f?.sessionId).slice(0, 20)} key=${f?.key} seq=${f?.seq}`);
  if (f?.key === 'inbox') console.log('    inbox value: ' + shape(f.value));
  if (f?.value && typeof f.value === 'object' && f.key === undefined) console.log('    ' + shape(f));
}

// ── 清理 ────────────────────────────────────────────────────────────────────
clearTimeout(finish);
try { socket.close(); } catch {}
if (sessionId) {
  await rpc('session/cancel', { request: { sessionId } });
  await rpc('workspace/archiveSession', { request: { sessionId } });
  console.log('\n[cleanup] session archived');
}
if (wsId) {
  const del = await rpc('workspace/delete', { request: { workspaceId: wsId } });
  console.log(`[cleanup] workspace delete: ${ok(del) ? 'ok' : del?.error?.code}`);
}
try { fs.rmSync(probeDir, { recursive: true, force: true }); } catch {}
process.exit(0);
