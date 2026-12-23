// 驗證 DSH 0.1.7 的 agent preset 是否真的裝上了（只讀探測 + 斷言）。
//
// 0.1.7 起 preset 不再是 ~/.dsh/.agent-presets/ 下的目錄：註冊表既不掃描目錄也不接受
// preset 路徑，preset 變成一條普通的 loader 行（@deepseek-ai/dsh-agent-preset），
// 由 bundle 的 patch 文件插入。所以「裝上了沒有」只能在運行中的 DSH 上問註冊表：
// agentPresets/list 返回的每個 id 都會帶 broken 字段（掛載失敗時的診斷）。
//
// 用法：node scripts/verify-agent-presets-017.mjs [baseUrl]
//
// 退出碼：全部通過 0，任一斷言失敗 1。
// ⚠️ 不要用 process.exit()：成功路徑上 undici 的 keep-alive socket 仍在關閉，
// 強行退出會在 Windows 上觸發 libuv 斷言（0xC0000409），把成功跑成非 0 退出碼。
// 這裡只設 process.exitCode，讓事件循環自己排空。
import { discoverDshSessionCookie } from '../src/dsh-client.js';

const BASE = process.argv[2] || process.env.DSH_BASE_URL || 'http://127.0.0.1:3080';
const WANTED = ['qq-chat', 'qq-chat-v2'];

let failed = 0;
function check(label, ok, detail = '') {
  console.log(`${ok ? '✅' : '❌'} ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failed += 1;
}

async function rpc(cookie, method, args = {}) {
  const rpcId = `verify-${Math.random().toString(36).slice(2, 8)}`;
  const res = await fetch(`${BASE}/api/${method}`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId, method, payload: { args } }),
  });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = null; }
  if (res.status !== 200 || (body && body.error)) {
    throw new Error(`${method} 失敗：HTTP ${res.status} ${body?.error?.message ?? text.slice(0, 200)}`);
  }
  return body?.result?.value;
}

async function main() {
  console.log(`DSH: ${BASE}`);
  const cookie = discoverDshSessionCookie(BASE);
  if (!cookie) {
    console.error('❌ 拿不到 DSH 會話 Cookie（讀不到本機 browser session secret）');
    failed += 1;
    return;
  }

  let presets;
  try {
    const value = await rpc(cookie, 'agentPresets/list');
    presets = value?.presets ?? [];
  } catch (error) {
    console.error(`❌ agentPresets/list 調用失敗：${error.message}`);
    failed += 1;
    return;
  }
  console.log(`agentPresets/list → ${presets.map((p) => p.id).join(', ')}`);
  for (const preset of presets) {
    if (preset.broken) console.log(`   ⚠️ ${preset.id} broken: ${preset.broken}`);
  }
  for (const id of WANTED) {
    const found = presets.find((p) => p.id === id);
    check(`agentPresets/list 含 ${id}`, found !== undefined);
    // 註冊表把「行導入失敗 / 服務洩漏」都寫進 broken：非空即 preset 不可用（橋接會 fail-closed 拒絕建會話）。
    if (found) check(`${id} 掛載無錯誤（broken 為空）`, !found.broken, found.broken ?? '');
  }

  // 子行是否真的裝上了：agentPresets/read 會把該 preset 的子行清單渲染回 YAML。
  for (const id of WANTED) {
    if (!presets.some((p) => p.id === id)) continue;
    try {
      const doc = await rpc(cookie, 'agentPresets/read', { agentPreset: id });
      const text = String(doc?.content ?? '');
      const rows = text.split('\n').filter((l) => /^- id:/.test(l)).map((l) => l.trim().slice(2));
      check(`${id} 可讀回子行清單`, rows.length > 0, rows.join(' | '));
      check(`${id} 含 qq-tool-restrict 守衛行`, text.includes('qq-tool-restrict'));
    } catch (error) {
      check(`${id} agentPresets/read`, false, error.message);
    }
  }
}

await main();
console.log(failed === 0 ? '\n✅ agent preset 驗證通過' : `\n❌ ${failed} 項失敗`);
process.exitCode = failed === 0 ? 0 : 1;
