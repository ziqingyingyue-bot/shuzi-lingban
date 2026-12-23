// 角色卡注入節奏的離線迴歸（不連 DSH、不發 QQ）：
//   ① 首次喚醒必須帶完整角色卡正文（舊實現只給名字，人格等於沒注入）
//   ② 其後每 injectEveryNWakes 次喚醒才再注入一次全卡，中間只給一行提醒
//   ③ 卡文件內容/mtime 變化後必須立刻重新全量，不能等計數輪到
//   ④ 同一喚醒內的重複構建（8s 窗口）不能重複消費計數
//   ⑤ 未啟用角色時不得憑空出現【當前角色】段
//   ⑥ injectEveryNWakes=1 時退回「每次都全量」
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const KEY = 'group:456';
const CARD_V1 = '# 測試人格\n\n- 性格：偏執、只認一個稱呼。\n- 稱呼：叫他「寶寶」。\n';
const CARD_V2 = '# 測試人格\n\n- 性格：偏執、只認一個稱呼。\n- 稱呼：叫他「老闆」。\n';

let failures = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`PASS ${name}`);
  } catch (error) {
    failures += 1;
    console.error(`FAIL ${name}\n     ${error?.message ?? error}`);
  }
}

// 去重窗口關掉，才能連續調用驗證節奏（生產默認 8000ms）
const baseConfig = { role: { injectDedupeWindowMs: 0 } };
const baseFiles = () => ({
  'roles/測試人格.md': CARD_V1,
  'state/current-role.json': JSON.stringify({ role: '測試人格', mode: 'active' })
});

await test('首次喚醒注入完整角色卡正文', async () => {
  const h = await bridgeHarness({ config: baseConfig, files: baseFiles() });
  try {
    const prompt = h.buildWakePromptV2(KEY, 'atMention');
    assert.match(prompt, /【當前角色】測試人格/);
    assert.match(prompt, /叫他「寶寶」/, '首次喚醒必須帶正文，否則模型只知道名字');
    assert.match(prompt, /【角色卡結束】/, '全卡注入應有明確邊界，避免和後面的規則混淆');
  } finally { await h.close(); }
});

await test('每 N 次喚醒才重複全量，中間只給一行提醒', async () => {
  const h = await bridgeHarness({ config: baseConfig, files: baseFiles() });
  try {
    const rounds = [];
    for (let i = 1; i <= 5; i += 1) {
      const prompt = h.buildWakePromptV2(KEY, 'atMention');
      rounds.push({
        i,
        hasCard: /叫他「寶寶」/.test(prompt),
        hasRole: /【當前角色】測試人格/.test(prompt),
      });
    }
    assert.deepEqual(rounds.map((r) => r.hasCard), [true, false, false, false, true],
      '默認 injectEveryNWakes=4：第 1 次全量，第 5 次再全量');
    for (const r of rounds) assert.ok(r.hasRole, `第 ${r.i} 次喚醒都應點名當前角色`);
    const stub = h.buildWakePromptV2(KEY, 'atMention');
    assert.match(stub, /角色卡已在本會話前面完整給過/, '非全量輪次應給一行提醒');
  } finally { await h.close(); }
});

await test('卡內容變化後立刻重新全量（不等計數輪到）', async () => {
  const h = await bridgeHarness({ config: baseConfig, files: baseFiles() });
  try {
    const first = h.buildWakePromptV2(KEY, 'atMention');
    assert.match(first, /叫他「寶寶」/);
    const second = h.buildWakePromptV2(KEY, 'atMention');
    assert.doesNotMatch(second, /叫他「寶寶」/, '第二次應走提醒，證明計數生效');

    // 改卡：寫新內容並讓 mtime 前進
    const file = path.join(h.temp, 'roles/測試人格.md');
    fs.writeFileSync(file, CARD_V2);
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(file, future, future);

    const third = h.buildWakePromptV2(KEY, 'atMention');
    assert.match(third, /叫他「老闆」/, '換卡後必須立刻注入新正文');
  } finally { await h.close(); }
});

await test('同一次喚醒的重複構建不重複消費計數（默認 8s 去重）', async () => {
  const h = await bridgeHarness({ files: baseFiles() }); // 用默認去重窗口
  try {
    const a = h.buildWakePromptV2(KEY, 'atMention');
    const b = h.buildWakePromptV2(KEY, 'atMention');
    assert.match(a, /叫他「寶寶」/);
    assert.match(b, /叫他「寶寶」/, '8s 內的第二次構建應沿用「全量」判定，不能立刻降級成提醒');
  } finally { await h.close(); }
});

await test('未啟用角色時不注入【當前角色】段', async () => {
  const h = await bridgeHarness({ config: baseConfig, files: { 'state/current-role.json': JSON.stringify({ role: null, mode: 'active' }) } });
  try {
    assert.doesNotMatch(h.buildWakePromptV2(KEY, 'atMention'), /【當前角色】/);
    assert.doesNotMatch(h.buildWakeReminderPromptV2(KEY), /【當前角色】/);
  } finally { await h.close(); }
});

await test('injectEveryNWakes=1 時退回每次全量', async () => {
  const h = await bridgeHarness({ config: { role: { injectDedupeWindowMs: 0, injectEveryNWakes: 1 } }, files: baseFiles() });
  try {
    for (let i = 0; i < 3; i += 1) {
      assert.match(h.buildWakePromptV2(KEY, 'atMention'), /叫他「寶寶」/, `第 ${i + 1} 次都應全量`);
    }
  } finally { await h.close(); }
});

await test('計數落盤到 state/role-inject.json（不寫進 social-v2.json）', async () => {
  const h = await bridgeHarness({ config: baseConfig, files: baseFiles() });
  try {
    h.buildWakePromptV2(KEY, 'atMention');
    const file = path.join(h.temp, 'state/role-inject.json');
    assert.ok(fs.existsSync(file), '計數應寫入獨立文件');
    const store = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.ok(store[KEY] && typeof store[KEY].n === 'number', '計數應按會話 key 記錄');
    assert.match(String(store[KEY].sig), /測試人格:/, '簽名應包含角色名');
  } finally { await h.close(); }
});

// ⑦ 會話重建（/reset、換模式、換 preset、DSH 重啟）後上下文是空的：必須立刻重新全量，
//    不能因為「這個 QQ 會話的計數已經走到第 3 輪」就只給一行提醒。
await test('新 DSH 會話立刻重新全量，不沿用舊會話的計數', async () => {
  const h = await bridgeHarness({ config: baseConfig, files: baseFiles() });
  try {
    const first = h.buildWakePromptV2(KEY, 'atMention');
    assert.match(first, /叫他「寶寶」/, '前置條件：第 1 次是全卡');
    const second = h.buildWakePromptV2(KEY, 'atMention');
    assert.doesNotMatch(second, /叫他「寶寶」/, '前置條件：第 2 次是提醒');

    // 模擬橋接重建會話：新會話 id 是另一個 qqb-…（見 src/bridge.js encodeSelfKey）
    h.state.sessions[KEY] = 'qqb-g-456-' + 'c'.repeat(32);
    const afterReset = h.buildWakePromptV2(KEY, 'atMention');
    assert.match(afterReset, /叫他「寶寶」/, '新會話必須重新全量注入人格卡');
    assert.match(afterReset, /【角色卡結束】/, '全卡必須有明確邊界');
  } finally { await h.close(); }
});

if (failures) {
  console.error(`\n${failures} 項失敗`);
  process.exitCode = 1;
} else {
  console.log('\n角色卡注入節奏迴歸：全部通過');
}
