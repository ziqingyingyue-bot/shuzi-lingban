// DSH 鑑權適配迴歸測試（0.1.7 起）。
//
// 為什麼需要這個測試：橋接過去靠「從 ~/.dsh/guard/logs/server-*.out.log 裡讀
// `?token=`」來拿 DSH 的進程啟動 token。DSH 0.1.7 把那個 token 改成
// processLaunchToken() 現生成的 32 字節隨機數（只在內存 WeakMap 裡，不落盤、
// 不可推導），而 guard 插件退役後也沒有啟動器再把 stdout 重定向到那個目錄 ——
// 於是自動發現會讀到**上一個進程的陳舊 token**，換 Cookie 得到 401，
// 整個橋接靜默失聯。
//
// 現方案：用 ~/.dsh/.credentials.yaml 裡持久化的
// `client-connection/browser-session` 簽名密鑰離線鑄造會話 Cookie（見
// src/dsh-client.js）。本測試斷言這條路在真實運行的 DSH 上確實通，
// 並且陳舊 token 確實不通（防止有人把發現邏輯改回去而不自知）。
//
// 用法：node scripts/test-dsh-auth.mjs   （需要 DSH 正在運行）
import {
  NodeApiClient, discoverDshLaunchToken, discoverDshSessionCookie,
  readBrowserSessionSecret, resolveDshHome, mintBrowserSessionCookie, isLoopbackBase
} from '../src/dsh-client.js';

const BASE = process.env.DSH_BASE_URL || 'http://127.0.0.1:3080';

let pass = 0;
let fail = 0;
const results = [];
function check(label, cond, extra = '') {
  if (cond) { pass += 1; results.push(`OK   ${label}${extra ? ' — ' + extra : ''}`); }
  else { fail += 1; results.push(`FAIL ${label}${extra ? ' — ' + extra : ''}`); }
  return cond;
}

// ── 純函數層（不需要 DSH 在線）────────────────────────────────────────────
check('isLoopbackBase 認迴環', isLoopbackBase('http://127.0.0.1:3080') === true);
check('isLoopbackBase 拒非迴環', isLoopbackBase('http://10.0.0.5:3080') === false);

const secret = readBrowserSessionSecret();
check('讀到 browser-session 簽名密鑰（32 字節）', secret?.byteLength === 32, secret ? `${secret.byteLength} bytes` : `未讀到（${resolveDshHome()}）`);

if (secret) {
  // Cookie 的形狀必須與服務端 decodeCookie/isAuthenticated 的校驗一致：
  //   name = 'dsh-auth-' + base64url(sha256(authority))
  //   value = v1.<base64url(json payload)>.<base64url(hmac-sha256)>
  const cookie = mintBrowserSessionCookie(BASE, secret);
  const [name, value] = cookie.split('=');
  const parts = value.split('.');
  check('Cookie 名以 dsh-auth- 開頭', name.startsWith('dsh-auth-'));
  check('Cookie 值形如 v1.<body>.<sig>', parts.length === 3 && parts[0] === 'v1');
  const payload = JSON.parse(Buffer.from(parts[1].replaceAll('-', '+').replaceAll('_', '/'), 'base64').toString('utf8'));
  check('payload.authority 等於 baseUrl 的 authority', payload.authority === new URL(BASE).host, payload.authority);
  check('payload 有效期為正且不超過 30 天上限', payload.expiresAt > payload.issuedAt && (payload.expiresAt - payload.issuedAt) <= 30 * 86400000);
}

// ── 端到端（需要 DSH 在線）────────────────────────────────────────────────
const rpc = async (cookie, method, args) => {
  const res = await fetch(`${BASE}/api/${method}`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId: 'ta' + Math.random().toString(36).slice(2, 8), method, payload: { args } })
  });
  return { status: res.status, body: await res.json().catch(() => null) };
};

const cookie = discoverDshSessionCookie(BASE);
if (!check('鑄造出會話 Cookie', Boolean(cookie))) {
  console.log(results.join('\n'));
  console.log(`\n總計: ${pass} 通過, ${fail} 失敗`);
  process.exit(1);
}

const st = await rpc(cookie, 'settings/describe', {});
check('鑄造的 Cookie 能過鑑權（settings/describe）', st.status === 200 && st.body?.result?.ok === true, `HTTP ${st.status}`);

const ap = await rpc(cookie, 'agentPresets/list', {});
const presets = ap.body?.result?.value?.presets?.map((p) => p.id) ?? [];
check('agentPresets/list 可達', ap.status === 200 && presets.length > 0, presets.join(', '));

// NodeApiClient 走真實路徑：不傳 token、不顯式配置 → 應當自動鑄造。
const client = new NodeApiClient(BASE, 15000, { tokenExplicit: false });
const viaClient = await client.callUnary('settings/describe', {});
check('NodeApiClient 無 token 也能鑑權', viaClient.result?.ok === true);
check('NodeApiClient 走的是 minted 策略', client._strategy === 'minted', String(client._strategy));

// 迴歸：remote.mux 流結束（WS 抖動 / DSH 重啟 / 服務端回收）會調用 invalidateAuth()，
// 那是**常態事件**。曾經這裡會順手把策略釘到 launch token 上，於是一次普通斷線就讓
// 客戶端永久改用日誌裡那個過期 token，此後所有 RPC 401，QQ 消息全部靜默堆積。
for (let i = 0; i < 3; i += 1) {
  client.invalidateAuth();
  const again = await client.callUnary('settings/describe', {});
  if (!check(`invalidateAuth() 第 ${i + 1} 次後仍走鑄造策略`, again.result?.ok === true && client._strategy === 'minted', String(client._strategy))) break;
}

// 鑄造的 Cookie 必須能在「到期前主動重鑄」——1 小時有效期，沒有到期跟蹤的話
// 每小時都會先撞一次 401 才恢復。
const firstCookie = client.cookie;
client._cookieExpiresAt = Date.now() - 1; // 假裝已過期
const refreshed = await client.callUnary('settings/describe', {});
check('Cookie 過期後自動重鑄並繼續可用', refreshed.result?.ok === true && client.cookie !== firstCookie, `strategy=${client._strategy}`);

// 陳舊 token 必須失敗：證明「讀日誌」這條老路已經不成立，
// 也防止有人誤以為它還在工作。
const stale = discoverDshLaunchToken();
if (stale) {
  const res = await fetch(`${BASE}/?token=${stale}`, { redirect: 'manual' });
  check('日誌裡的陳舊 token 換 Cookie 失敗（老路徑確已失效）', res.status !== 303, `HTTP ${res.status}`);
} else {
  results.push('SKIP 日誌裡沒有可發現的 token（若啟動器不再記日誌，這是預期結果）');
}

console.log(results.join('\n'));
console.log(`\n總計: ${pass} 通過, ${fail} 失敗`);
process.exit(fail === 0 ? 0 : 1);
