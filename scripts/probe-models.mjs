// 讀取 DSH 的 settings/describe，列出所有 namespace 與可選模型（只讀）。
//
// 輸出落在**系統臨時目錄**（不是倉庫裡的 state/）：`state/` 被
// scripts/harden-state-acl.mjs 收緊了 ACL（去掉繼承 ⇒ 沙箱進程的能力 SID 不在
// ACL 裡），在 DSH 沙箱裡往 state/ 寫文件會 EPERM。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PROBE_BASE as BASE, probeCookie, probeRpc } from './probe-auth.mjs';

// 鑑權與 RPC 引導統一走 probe-auth.mjs（舊的「讀 guard 日誌抓 launch token」在
// DSH 0.1.7 起已失效，會讓探針一律 401 —— 見該文件頭部說明）。
const rpc = probeRpc(probeCookie());
const outDir = path.join(os.tmpdir(), 'qq-bridge-probe-models');
fs.mkdirSync(outDir, { recursive: true });

const out = await rpc('settings/describe', {});
if (!out?.ok) {
  console.error(`settings/describe 失敗：${out?.error?.code}: ${out?.error?.message}`);
  process.exit(1);
}
const namespaces = out.value.namespaces;
console.log('=== settings namespaces ===');
for (const ns of namespaces) console.log(' -', ns.ns, '| value:', JSON.stringify(ns.value)?.slice(0, 200));

const modelNs = namespaces.find((n) => n.ns === 'agent-default-model');
if (modelNs) {
  console.log('\n=== agent-default-model schema (JSON) ===');
  console.log(JSON.stringify(modelNs.schema, null, 2).slice(0, 4000));
}

const describeFile = path.join(outDir, 'dsh-settings-describe.json');
fs.writeFileSync(describeFile, JSON.stringify(out, null, 2));
console.log(`\n[saved] ${describeFile}`);

const presets = await rpc('agentPresets/list', {});
const presetsFile = path.join(outDir, 'dsh-agent-presets.json');
fs.writeFileSync(presetsFile, JSON.stringify(presets, null, 2));
console.log(`[saved] ${presetsFile}`);
console.log('presets:', presets.value?.presets?.map((p) => p.id).join(', '));
