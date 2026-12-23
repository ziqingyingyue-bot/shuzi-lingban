// 探測 DSH settings 命名空間機制：列出全部命名空間（重點 `qq-mode`）並**冪等寫回原值**
// 驗證寫入路徑，同時打印橋接關心的幾個命名空間。
//
// 用途：控制臺「改模式不生效 / 被回滾」時的第一手診斷 —— 它能區分「命名空間不可見」
// 「schema 校驗拒了」「寫穿失敗」三種情況。鑑權走 probe-auth.mjs（離線鑄造 Cookie）。
//
// 冪等性：只把**讀到的值原樣寫回**，不會改動用戶配置。
import { PROBE_BASE as BASE, probeCookie, probeRpc } from './probe-auth.mjs';

const rpc = probeRpc(probeCookie({ base: BASE }));

const st = await rpc('settings/describe', {});
console.log('settings/describe ok =', st?.ok === true);
const namespaces = st?.value?.namespaces ?? [];
console.log('命名空間總數:', namespaces.length);
console.log('全部命名空間:', namespaces.map((n) => n.ns).join(', '));

const qq = namespaces.find((n) => n.ns === 'qq-mode');
console.log('\n=== qq-mode 命名空間 ===');
if (!qq) console.log('❌ 未出現在 describe 裡');
else {
  console.log('ns       =', qq.ns);
  console.log('keys     =', Object.keys(qq).join(','));
  console.log('value    =', JSON.stringify(qq.value));
  console.log('revision =', qq.revision);
}

// 冪等寫回：把當前 mode 原樣寫回一次，驗證寫入路徑通不通。
// 注意 0.2.0 的 settings/update 是**多參數** RPC：args 是 { ns, patch, expectedRevision }
// 平鋪，不是 { request: {...} }（探測時傳 request 會被網關拒為
// `gateway/arguments-invalid: missing "ns", "patch"; unexpected "request"`）。
if (qq) {
  const current = qq.value?.mode;
  const up = await rpc('settings/update', { ns: 'qq-mode', patch: { mode: current }, expectedRevision: qq.revision });
  console.log('\n=== settings/update（寫回原值） ===');
  console.log(up?.ok === true ? `✅ 寫入成功 accepted=${JSON.stringify(up.value)}` : `❌ ${up?.error?.code}: ${up?.error?.message}`);
  const again = await rpc('settings/describe', {});
  const qq2 = (again?.value?.namespaces ?? []).find((n) => n.ns === qq.ns);
  console.log('寫回後 value =', JSON.stringify(qq2?.value), 'revision =', qq2?.revision);
}

// 其他橋接關心的命名空間
console.log('\n=== 橋接關心的命名空間 ===');
for (const want of ['agent-preset-registry', 'agent-default-model', 'llm-deepseek', 'permission-presets']) {
  const hit = namespaces.find((n) => n.ns === want);
  console.log(`  ${hit ? '✅' : '❌'} ${want}${hit ? ` = ${JSON.stringify(hit.value)?.slice(0, 120)}` : ''}`);
}
process.exit(0);
