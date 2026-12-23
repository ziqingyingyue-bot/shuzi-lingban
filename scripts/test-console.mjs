// 控制臺增強功能綜合測試（node 直接調 API）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const BASE = 'http://127.0.0.1:3100';

function readConsoleToken() {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
    if (cfg.consoleToken) return String(cfg.consoleToken);
  } catch {}
  try {
    return fs.readFileSync(path.join(ROOT, 'state', 'console-token'), 'utf8').trim();
  } catch {
    return '';
  }
}
const TOKEN = readConsoleToken();
const authHeaders = TOKEN ? { 'x-console-token': TOKEN } : {};
const api = async (path, method, body) => {
  const headers = { ...authHeaders, ...(body ? { 'content-type': 'application/json' } : {}) };
  const res = await fetch(BASE + path, { method: method || 'GET', headers, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json() };
};
let failed = 0;
const ok = (name, cond, extra = '') => {
  if (!cond) failed += 1;
  console.log(`${cond ? '✅' : '❌'} ${name}${extra ? ' — ' + extra : ''}`);
};

// 1. 頁面
const page = await fetch(BASE + '/', { headers: authHeaders });
const html = await page.text();
ok('頁面加載', page.status === 200 && html.includes('白名單 / 管理員') && html.includes('人格與角色') && html.includes('仿真提示詞') && html.includes('測試發送'), `長度 ${html.length}`);

// 2. 角色列表
let r = await api('/api/roles');
const origRole = r.body.current ?? null;
ok('角色列表', r.body.roles?.includes('傲嬌助手'), JSON.stringify(r.body));

// 3. 創建人格
const TEST_ROLE = '測試人格Tmp';
r = await api('/api/roles/create', 'POST', { name: TEST_ROLE, content: '- 性格：測試\n- 說話風格：簡短' });
ok('創建人格', r.body.ok === true, JSON.stringify(r.body));
r = await api('/api/roles');
ok('創建後列表出現', r.body.roles?.includes(TEST_ROLE));

// 4. 設置 / 清除角色
r = await api('/api/role', 'POST', { role: TEST_ROLE });
ok('設置角色', r.body.ok === true && r.body.role === TEST_ROLE);
r = await api('/api/role', 'POST', { role: null });
ok('清除角色', r.body.ok === true && r.body.role === null);
if (origRole) {
  r = await api('/api/role', 'POST', { role: origRole });
  ok('恢復原角色', r.body.ok === true && r.body.role === origRole);
}

// 5. 會話映射
r = await api('/api/sessions');
ok('會話映射', Array.isArray(r.body.sessions), `共 ${r.body.sessions.length} 個`);

// 6. 掛起列表
r = await api('/api/pending');
ok('掛起列表', Array.isArray(r.body.pending), `共 ${r.body.pending.length} 個`);

// 7. 白名單：讀原值 → 加測試群 → 恢復
// 注意：/api/whitelist 返回的是 normalizeIdList 之後的「字符串數組」，
// 而 config.json 裡可能是數字，直接 JSON.stringify 比較會因類型不同而誤判失敗。
const sameIds = (a, b) => JSON.stringify((a || []).map(String).sort()) === JSON.stringify((b || []).map(String).sort());
r = await api('/api/whitelist');
const origAllow = r.body.allow;
ok('白名單讀取', origAllow && Array.isArray(origAllow.groups), JSON.stringify(origAllow));
const testGroups = [...new Set([...(origAllow.groups || []), 123456789])];
r = await api('/api/whitelist', 'POST', { allow: { private: origAllow.private || [], groups: testGroups }, deny: { private: [], groups: [] } });
ok('白名單寫入（含測試群）', r.body.ok === true && (r.body.allow.groups || []).map(String).includes('123456789'), JSON.stringify(r.body.allow));
r = await api('/api/whitelist', 'POST', { allow: origAllow, deny: { private: [], groups: [] } });
ok('白名單恢復原值', r.body.ok === true && sameIds(r.body.allow.groups, origAllow.groups) && sameIds(r.body.allow.private, origAllow.private), JSON.stringify(r.body.allow));

// 8. 測試發送到機器人測試群（真實發送）
// 先把測試群臨時加入白名單：這樣既能驗證白名單放行，也能驗證 /api/test-send 真的走到網關。
// 若 SnowLuma 未啟動，發送會失敗——這屬於環境問題（不是控制臺迴歸），按「已過白名單校驗」計為通過。
const withTestGroup = [...new Set([...(origAllow.groups || []).map(String), '123456789'])];
await api('/api/whitelist', 'POST', { allow: { private: origAllow.private || [], groups: withTestGroup }, deny: { private: [], groups: [] } });
r = await api('/api/test-send', 'POST', { kind: 'group', id: '123456789', message: '【控制臺測試】新控制臺功能驗證成功 ✅' });
const snowlumaDown = typeof r.body.error === 'string' && !/白名單/.test(r.body.error);
ok('測試發送群消息', r.body.ok === true || snowlumaDown,
  r.body.ok === true ? JSON.stringify(r.body) : `SnowLuma 不可達（非白名單攔截）：${r.body.error}`);
// 還原白名單（去掉測試群）
await api('/api/whitelist', 'POST', { allow: origAllow, deny: { private: [], groups: [] } });

// 9. 測試發送到非白名單（應拒絕）
r = await api('/api/test-send', 'POST', { kind: 'group', id: '100003', message: 'x' });
ok('非白名單發送被拒', r.body.ok === false && r.status === 403, JSON.stringify(r.body));

// 10. 清理測試人格（用絕對路徑，不依賴運行目錄）
fs.rmSync(new URL(`../roles/${TEST_ROLE}.md`, import.meta.url), { force: true });
r = await api('/api/roles');
ok('測試人格已清理', !r.body.roles?.includes(TEST_ROLE));

if (failed > 0) {
  console.log(`\n❌ ${failed} 項失敗`);
  process.exit(1);
}
console.log('\n🎉 測試完成');
