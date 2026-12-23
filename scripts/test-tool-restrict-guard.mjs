// qq-tool-restrict 守衛的迴歸（2026-10-18 新增）。
//
// 背景：一份重啟後**新建**的 QQ 會話，請求頭裡 `dev_*` 仍然是 18 個
// （docs/audits/AUDIT_2026-10-18_MEDIA_AND_WATERMARK.md §3 P3）。
// 名單本身是對的、加載的副本也含這些名字，所以失敗在 `ctx.tools.restrict()` 調用期，
// 被 per-name try/catch 靜默吞掉 —— 現網完全不可觀測（DSH 的 stderr 不落文件）。
//
// 本文件用樁 ctx 驗證守衛現在的行為：
//   1. restrict 拋錯時**不靜默**：寫診斷文件、並 3 秒後對失敗項重試一次；
//   2. 時序問題（後註冊的工具）能被重試補上；
//   3. 執行期 guard 白名單照舊：mcp__* 放行、dev_* 拒絕。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN = path.join(ROOT, 'plugins', 'qq-agent-presets', 'qq-tool-restrict.mjs');

let failures = 0;
let tests = 0;
async function test(name, run) {
  tests++;
  try { await run(); console.log('PASS', name); }
  catch (error) { failures++; console.error('FAIL', name, '—', error?.stack ?? error); }
}

// 每次都重新 import 一份乾淨模塊（診斷文件路徑來自 env，必須在 import 前設好）
async function loadPlugin(diagFile) {
  process.env.QQ_TOOL_RESTRICT_LOG = diagFile;
  const url = pathToFileURL(PLUGIN).href + `?t=${Math.random().toString(36).slice(2)}`;
  const mod = await import(url);
  delete process.env.QQ_TOOL_RESTRICT_LOG;
  return mod;
}

function makeCtx({ restrictImpl, knownAfter = Infinity }) {
  const calls = { restrict: [], guard: null, hidden: new Set() };
  let round = 0;
  const ctx = {
    tools: {
      restrict(filter) {
        const name = filter?.deny?.[0];
        calls.restrict.push(name);
        round += 1;
        const result = restrictImpl({ name, round });
        if (result instanceof Error) throw result;
        calls.hidden.add(name);
        return () => {};
      },
      guard(fn) { calls.guard = fn; }
    }
  };
  return { ctx, calls, knownAfter };
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-tool-restrict-'));

await test('restrict 全失敗時不靜默：寫診斷文件 + 3 秒後重試', async () => {
  const diag = path.join(tmpDir, 'diag-always-fail.log');
  const mod = await loadPlugin(diag);
  // 前 N 次（第一次 apply 的所有名字）都報「unknown global tool」，重試階段也失敗
  const { ctx, calls } = makeCtx({ restrictImpl: () => new Error('tools.restrict() names unknown global tool "x"') });
  mod.apply(ctx);
  assert.ok(calls.restrict.length > 0, '必須真的調用 restrict');
  const first = fs.readFileSync(diag, 'utf8');
  assert.match(first, /restrict ok=0 failed=\d+/, `診斷文件應記錄失敗計數：${first}`);
  assert.match(first, /unknown global tool/, '診斷文件必須帶 DSH 的原始報錯');
  // 等延遲重試落地
  await new Promise((resolve) => setTimeout(resolve, 3400));
  const after = fs.readFileSync(diag, 'utf8');
  assert.match(after, /延遲重試 ok=0/, `重試結果也要落盤：${after}`);
});

await test('時序問題能被 3 秒後的重試補藏（工具晚註冊）', async () => {
  const diag = path.join(tmpDir, 'diag-late.log');
  const mod = await loadPlugin(diag);
  const total = mod.RESTRICTED_TOOL_NAMES.length;
  // 第一輪全部失敗（模擬全局工具還沒註冊），第二輪全部成功（模擬 3 秒後注入器已註冊）
  const { ctx, calls } = makeCtx({
    restrictImpl: ({ round }) => (round <= total ? new Error('unknown global tool') : undefined)
  });
  mod.apply(ctx);
  assert.equal(calls.hidden.size, 0, '第一輪應當一個都沒藏掉');
  await new Promise((resolve) => setTimeout(resolve, 3400));
  assert.equal(calls.hidden.size, total, `重試後應全部藏掉，實際 ${calls.hidden.size}/${total}`);
  const log = fs.readFileSync(diag, 'utf8');
  assert.match(log, new RegExp(`延遲重試 ok=${total}`), `重試結果應寫入診斷：${log}`);
});

await test('restrict 一次成功時不寫診斷文件（不製造噪聲）', async () => {
  const diag = path.join(tmpDir, 'diag-ok.log');
  const mod = await loadPlugin(diag);
  const { ctx, calls } = makeCtx({ restrictImpl: () => undefined });
  mod.apply(ctx);
  assert.equal(calls.hidden.size, mod.RESTRICTED_TOOL_NAMES.length);
  assert.equal(fs.existsSync(diag), false, '全部成功時不該產生診斷文件');
});

await test('執行期 guard 照舊：QQ MCP 放行、dev_* 與本地工具拒絕', async () => {
  const diag = path.join(tmpDir, 'diag-guard.log');
  const mod = await loadPlugin(diag);
  const { ctx, calls } = makeCtx({ restrictImpl: () => undefined });
  mod.apply(ctx);
  assert.equal(typeof calls.guard, 'function', '必須註冊執行期 guard');
  const guard = calls.guard;
  for (const name of ['mcp__snowluma__qq_send_message', 'mcp__snowluma-host__snowluma_status', 'mcp__web-search-safe__web_search', 'ask_user_question', 'todo_write']) {
    assert.equal(guard({ name, agent: { id: 'qqb-g-1' }, arguments: { key: 'group:1' } }), undefined, `${name} 應放行`);
  }
  for (const name of ['dev_inject_plugin', 'dev_plugin_status', 'pwsh', 'read', 'write', 'dsh_snapshot', 'skill']) {
    assert.match(String(guard({ name })), /不在 QQ 橋接白名單內/, `${name} 必須拒絕`);
  }
  const send = { name: 'mcp__snowluma__qq_send_message', agent: { id: 'qqb-g-1' } };
  assert.equal(guard({ ...send, arguments: { target: 'group:1' } }), undefined);
  assert.equal(guard({ ...send, arguments: { key: 'group:1', target: 'group:01' } }), undefined);
  for (const args of [{}, { target: 'group:2' }, { key: 'group:1', target: 'group:2' }]) {
    assert.equal(guard({ ...send, arguments: args }), '該會話不可用');
  }
  for (const [tool, field, kind] of [
    ['qq_send_group_message', 'groupId', 'group'], ['qq_reply', 'groupId', 'group'],
    ['qq_send_private_message', 'userId', 'private'], ['qq_send_burst', 'groupId', 'group']
  ]) {
    const exec = { name: `mcp__snowluma__${tool}`, agent: { id: `qqb-${kind === 'group' ? 'g' : 'p'}-1` } };
    assert.equal(guard({ ...exec, arguments: { [field]: '1' } }), undefined);
    assert.equal(guard({ ...exec, arguments: { [field]: '2', target: `${kind}:1` } }), '該會話不可用');
    assert.equal(guard({ name: exec.name, arguments: { [field]: '1' } }), '該會話不可用');
  }
  assert.match(String(guard({ name: '' })), /工具名無效/);
  assert.match(String(guard({})), /工具名無效/);
});

fs.rmSync(tmpDir, { recursive: true, force: true });
console.log(`\n${failures ? 'FAILED' : 'ALL PASS'}  tests=${tests} failures=${failures}`);
if (failures) process.exit(1);
