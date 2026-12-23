// P3「工具面收斂」迴歸（2026-10-18）。
//
// 背景（會話實證，docs/audits/AUDIT_2026-10-18_MEDIA_AND_WATERMARK.md §3 P3）：
//   一份 reserved2 會話的請求頭是「58 個工具 / 45.5 KB schema（≈14k token/次）」，其中
//     · qq_list_groups / qq_get_group_members / qq_get_group_history：舊無令牌工具，
//       在 reserved2 下**必然** 403，白佔 schema 還誘導模型誤調（實測 turn10 踩過）；
//     · 而 qq-chat-v2 預設第 6 條又明確叫模型去用 qq_get_group_members 拿 QQ 號。
//
// 本文件驗證：
//   1. qq_get_group_members 已是 v2 形態（key + token），走橋接的 /api/socialV2/group-members；
//   2. 該端點只認 group: 會話、要令牌、不在白名單就拒（與其它 v2 讀工具同一套閘門）；
//   3. 舊只讀工具按**啟動模式**註冊（源代碼級斷言：DSH 側註冊需要真跑 MCP 子進程，
//      本機沙箱裡 spawn EPERM，因此這裡退化為結構斷言 + 下面的令牌級行為斷言）；
//   4. WS 不可用時群成員查詢走 HTTP 兜底。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const KEY = 'group:456';
let failures = 0;
let tests = 0;
async function test(name, run) {
  tests++;
  try { await run(); console.log('PASS', name); }
  catch (error) { failures++; console.error('FAIL', name, '—', error?.stack ?? error); }
}

async function withBridge(run, config = {}, globals = {}) {
  const h = await bridgeHarness({ config: { socialV2: { sticker: { enabled: false }, proactive: { enabled: false }, ...config } }, globals });
  h.setMode('reserved2');
  const st = h.getSocialV2State(KEY);
  const server = h.startConsoleServer();
  if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
  const request = (route, { token = st.agentToken, consoleToken = 'fixture-console-token', key = KEY, query = '' } = {}) => new Promise((resolve, reject) => {
    const headers = {};
    if (consoleToken) headers['x-console-token'] = consoleToken;
    if (token) headers['x-agent-token'] = token;
    const req = http.request({ hostname: '127.0.0.1', port: server.address().port,
      path: `${route.startsWith('/') ? route : `/api/socialV2/${route}`}?key=${encodeURIComponent(key)}${query}`,
      method: 'GET', headers }, (res) => {
      let data = ''; res.setEncoding('utf8');
      res.on('data', (c) => { data += c; });
      res.on('end', () => { try { resolve({ status: res.statusCode, data: JSON.parse(data) }); } catch (e) { reject(e); } });
    });
    req.on('error', reject);
    req.end();
  });
  try { await run({ h, st, request }); }
  finally { await new Promise((resolve) => server.close(resolve)); await h.close(); }
}

// ── 1. 端點行為 ────────────────────────────────────────────────────────────
await test('group-members 返回 userId/nickname/card，並帶 count/truncated', async () => {
  await withBridge(async ({ request }) => {
    const out = await request('group-members');
    assert.equal(out.status, 200, JSON.stringify(out.data));
    assert.equal(out.data.count, 3);
    assert.equal(out.data.returned, 3);
    assert.equal(out.data.truncated, false);
    assert.deepEqual(out.data.members.map((m) => m.userId), ['111', '222', '123'], 'userId 必須是字符串（模型要拿它 @ 人）');
    assert.equal(out.data.members[0].nickname, '小明');
    assert.equal(out.data.members[2].role, 'owner');
  });
});

await test('group-members 尊重 limit 上限並標記 truncated', async () => {
  await withBridge(async ({ request }) => {
    const out = await request('group-members', { query: '&limit=2' });
    assert.equal(out.status, 200);
    assert.equal(out.data.returned, 2);
    assert.equal(out.data.truncated, true);
  });
});

await test('group-members 令牌校驗：代理令牌錯 / 什麼令牌都沒有，都必須拒', async () => {
  await withBridge(async ({ st, request }) => {
    // 代理令牌存在但不對 → 403（這是 v2 讀工具的統一口徑）
    const badToken = await request('group-members', { token: 'deadbeef' });
    assert.equal(badToken.status, 403, JSON.stringify(badToken.data));
    // 既沒有代理令牌、也沒有控制臺令牌 → 不該被當成操作者放行
    const nothing = await request('group-members', { token: '', consoleToken: '' });
    assert.ok([401, 403].includes(nothing.status), `無憑據必須拒絕，實際 ${nothing.status}`);
    const privateKey = await request('group-members', { key: 'private:123', token: st.agentToken });
    assert.equal(privateKey.status, 400, '私聊沒有群成員概念，必須明確報錯而不是瞎查');
    const badKey = await request('group-members', { key: 'group:not-a-number' });
    assert.equal(badKey.status, 400);
  });
});

await test('group-members 不在白名單的群被拒（不會變成任意群枚舉入口）', async () => {
  await withBridge(async ({ st, request }) => {
    const out = await request('group-members', { key: 'group:999999', token: st.agentToken });
    assert.equal(out.status, 403, JSON.stringify(out.data));
    // 關鍵：**不帶令牌**也不能繞過白名單（closed-agent 的代理調用正是無令牌路徑）
    const noToken = await request('group-members', { key: 'group:999999', token: '' });
    assert.equal(noToken.status, 403, `無令牌也不得枚舉非白名單群：${JSON.stringify(noToken.data)}`);
  });
});

await test('closed-agent（管理員私聊，無令牌）仍能查白名單群成員，但查不到別的群', async () => {
  const h = await bridgeHarness({ config: { socialV2: { sticker: { enabled: false }, proactive: { enabled: false } } } });
  h.setMode('closed-agent');
  const st = h.getSocialV2State(KEY);
  const server = h.startConsoleServer();
  if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
  const get = (query) => new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port: server.address().port,
      path: `/api/socialV2/group-members?key=${encodeURIComponent(KEY)}${query}`,
      method: 'GET', headers: { 'x-console-token': 'fixture-console-token' } }, (res) => {
      let data = ''; res.setEncoding('utf8');
      res.on('data', (c) => { data += c; });
      res.on('end', () => { try { resolve({ status: res.statusCode, data: JSON.parse(data) }); } catch (e) { reject(e); } });
    });
    req.on('error', reject);
    req.end();
  });
  try {
    const ok = await get('');
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
    assert.ok(ok.data.members.length > 0);
    const denied = await new Promise((resolve, reject) => {
      const req = http.request({ hostname: '127.0.0.1', port: server.address().port,
        path: '/api/socialV2/group-members?key=group%3A999999', method: 'GET',
        headers: { 'x-console-token': 'fixture-console-token' } }, (res) => {
        let data = ''; res.setEncoding('utf8');
        res.on('data', (c) => { data += c; });
        res.on('end', () => resolve({ status: res.statusCode, data: JSON.parse(data) }));
      });
      req.on('error', reject); req.end();
    });
    assert.equal(denied.status, 403, `closed-agent 也不能枚舉非白名單群：${JSON.stringify(denied.data)}`);
    assert.equal(st.agentToken.length > 0, true);
  } finally { await new Promise((resolve) => server.close(resolve)); await h.close(); }
});

await test('工具開關能關掉 group-members（getGroupMembers=false）', async () => {
  await withBridge(async ({ request }) => {
    const out = await request('group-members');
    assert.equal(out.status, 403);
    assert.match(out.data.error, /qq_get_group_members/);
  }, { tools: { getGroupMembers: false } });
});

// ── 2. WS 不可用時走 HTTP 兜底 ─────────────────────────────────────────────
class WsDownBot {
  onPrivateMessage() {} onGroupMessage() {} onNotice() {} onEvent() {} onEventError() {}
  async request() { throw new Error('SnowLuma WebSocket closed before opening'); }
  async getImage() { return null; }
  async fetchFaceEntity() { return null; }
  async connect() {} close() {}
}

await test('WS 掛了，群成員查詢仍然可用（HTTP 兜底）', async () => {
  // 這個 fakeFetch 同時服務兩條路：WS 拋錯後 onebotHttpAction 會打 HTTP 拿成員數組。
  const fetchStub = async (url) => {
    if (String(url).endsWith('/get_group_member_list')) {
      return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: [{ user_id: 999, nickname: 'HTTP 成員', card: '' }] }) };
    }
    return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: {} }) };
  };
  await withBridge(async ({ request }) => {
    const out = await request('group-members');
    assert.equal(out.status, 200, JSON.stringify(out.data));
    assert.deepEqual(out.data.members.map((m) => m.nickname), ['HTTP 成員']);
  }, {}, { SnowLumaWebSocketClient: WsDownBot, fetch: fetchStub });
});

// ── 3. 源碼級斷言：註冊期按模式收斂 ────────────────────────────────────────
await test('舊只讀工具按啟動模式註冊，v2 群成員工具不依賴 closed-agent', async () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/mcp-snowluma-safe.js'), 'utf8');
  assert.match(src, /registerLegacyReadTools/, '必須有按模式決定的註冊開關');
  assert.match(src, /mode === '' \|\| bootBridgeMode === 'closed-agent'|bootBridgeMode === '' \|\| bootBridgeMode === 'closed-agent'/,
    '只在 closed-agent（或探測失敗）時註冊舊只讀工具');
  // qq_list_groups / qq_get_group_history 必須包在開關裡
  for (const name of ['qq_list_groups', 'qq_get_group_history']) {
    const at = src.indexOf(`'${name}'`);
    assert.ok(at > 0, `${name} 應當仍存在（closed-agent 下要能用）`);
    const guarded = src.lastIndexOf('if (registerLegacyReadTools) {', at);
    assert.ok(guarded > 0, `${name} 必須被 if (registerLegacyReadTools) 包住`);
    const between = src.slice(guarded, at);
    assert.ok(!between.includes('}\n\n//'), `${name} 與開關之間不能夾著別的註冊塊`);
  }
  // qq_get_group_members 必須是 v2 形態（帶 key+token），且不在開關裡
  const membersAt = src.indexOf("'qq_get_group_members'");
  assert.ok(membersAt > 0);
  const membersBlock = src.slice(membersAt, membersAt + 900);
  assert.match(membersBlock, /key: z\.string\(\)/, 'v2 形態必須有 key');
  assert.match(membersBlock, /token: z\.string\(\)/, 'v2 形態必須有 token');
  assert.doesNotMatch(membersBlock, /groupId: z\./, '不應再接受裸 groupId');
  assert.ok(src.lastIndexOf('if (registerLegacyReadTools) {', membersAt) < src.indexOf("'qq_list_groups'"),
    'qq_get_group_members 不能落在舊只讀工具的註冊開關裡');
  // 工具開關登記（否則控制臺關不掉它）
  assert.match(src, /qq_get_group_members: 'getGroupMembers'/, '工具開關要登記 getGroupMembers');
});

console.log(`\n${failures ? 'FAILED' : 'ALL PASS'}  tests=${tests} failures=${failures}`);
if (failures) process.exit(1);
