// GitHub issue 迴歸：把上游 issue 裡**已確認可復現**的缺陷釘死，防止回退。
//
// 覆蓋：
//   #22 控制臺切模式被 5 秒輪詢改回去 —— DSH 0.2.0-rc.2 的 settings/update 只寫 user 層，
//       同進程內 describe().value 不更新；讀取必須 user 優先、value 回退。
//   #11/#19/#23/#26 回合結束信號丟了 → 會話永久 busy —— 回合判忙改為「起始時間 + 15 分鐘租約」，
//       無起始時間的殘留 collector 不再判忙；collector 保留，遲到回覆照常 flush。
//   #29 被 @ 了不理人 —— 機器人暱稱/QQ 號必須寫進喚醒 prompt（否則 agent 把 @自己 當 @別人）。
import assert from 'node:assert/strict';
import { bridgeHarness } from './audit-bridge-harness.mjs';

let failures = 0;
async function test(name, run) {
  try { await run(); console.log('PASS', name); }
  catch (error) { failures++; console.error('FAIL', name, '—', error?.stack ?? error); }
}

const KEY = 'group:1001';
const SID = 'session-1';

await test('#22 settingFromDshNamespace：user 層優先、value 回退', async () => {
  const h = await bridgeHarness();
  try {
    const f = h.settingFromDshNamespace;
    assert.equal(f({ value: { mode: 'reserved2' }, user: { mode: 'chat' } }, 'mode'), 'chat', 'user 層必須優先');
    assert.equal(f({ value: { mode: 'reserved2' }, user: {} }, 'mode'), 'reserved2', 'user 為空時回退 value');
    assert.equal(f({ value: { mode: 'reserved2' } }, 'mode'), 'reserved2', '沒有 user 鍵時回退 value');
    assert.equal(f({ user: { ownerQQ: '' }, value: { ownerQQ: '123' } }, 'ownerQQ'), '', '空串也是顯式值');
    assert.equal(f(undefined, 'mode'), undefined);
    assert.equal(f({ value: null }, 'mode'), undefined);
  } finally { await h.close(); }
});

await test('#22 refreshMode 採納控制臺剛寫入的 user 層（否則 5 秒後被改回去）', async () => {
  const h = await bridgeHarness();
  try {
    h.api.settings.describe = async () => ({
      result: { ok: true, value: {
        namespaces: [
          { ns: 'qq-mode', value: { mode: 'reserved2', ownerQQ: '10001' }, user: { mode: 'chat' } }
        ]
      } }
    });
    await h.refreshMode();
    assert.equal(h.getMode(), 'chat', '必須讀 user 層，而不是未熱更新的 value');

    // 老行為兜底：從沒在控制臺寫過（user 為空）時仍讀 value。
    h.api.settings.describe = async () => ({
      result: { ok: true, value: { namespaces: [{ ns: 'qq-mode', value: { mode: 'reserved' }, user: {} }] } }
    });
    await h.refreshMode();
    assert.equal(h.getMode(), 'reserved');

    // ownerQQ：user 層空串表示「不覆蓋 config.json」。
    h.cfg.ownerQQ = 20002;
    h.api.settings.describe = async () => ({
      result: { ok: true, value: { namespaces: [{ ns: 'qq-mode', value: { mode: 'chat', ownerQQ: 30003 }, user: { ownerQQ: '' } }] } }
    });
    await h.refreshMode();
    assert.equal(h.cfg.ownerQQ, 20002, 'user 層空串不得把 config.json 的 ownerQQ 抹掉');

    h.api.settings.describe = async () => ({
      result: { ok: true, value: { namespaces: [{ ns: 'qq-mode', value: { mode: 'chat' }, user: { ownerQQ: '40004' } }] } }
    });
    await h.refreshMode();
    assert.equal(h.cfg.ownerQQ, 40004, 'user 層顯式 ownerQQ 必須生效');
  } finally { await h.close(); }
});

await test('#11/#19 回合判忙：無起始時間的殘留 collector 不再永久 busy', async () => {
  const h = await bridgeHarness();
  try {
    h.state.sessions[KEY] = SID;
    const st = h.getSocialV2State(KEY);
    const collector = { push() { return true; }, size() { return 1; } };

    assert.equal(h.isConversationBusyV2(KEY, st), false, '空狀態不忙');

    h.collectors.set(SID, collector);
    assert.equal(h.isConversationBusyV2(KEY, st), false, '只有 collector、沒有起始時間 → 不判忙（舊版這裡永久忙）');

    h.v2TurnStartAt.set(SID, Date.now());
    assert.equal(h.isConversationBusyV2(KEY, st), true, '回合剛開始必須判忙');

    h.v2TurnStartAt.set(SID, Date.now() - (h.TURN_BUSY_LEASE_MS + 60_000));
    assert.equal(h.isConversationBusyV2(KEY, st), false, '超過租約必須解除忙碌');
    assert.equal(h.collectors.has(SID), true, '租約過期不能丟掉 collector（遲到回覆仍要 flush）');

    h.v2TurnStartAt.delete(SID);
    h.collectors.delete(SID);
    h.v2TurnStartAt.set(SID, Date.now());
    assert.equal(h.isConversationBusyV2(KEY, st), true, '只有起始時間（collector 還沒建）也算回合在進行');

    h.promptQueues.set(KEY, { running: true, queue: [] });
    assert.equal(h.isConversationBusyV2(KEY, st), true, 'prompt 在途仍算忙');
  } finally { await h.close(); }
});

await test('#29 喚醒 prompt 必須寫明機器人自己的暱稱與 QQ 號', async () => {
  const h = await bridgeHarness();
  try {
    h.setSelfIdentity('樰', '10001');
    const line = h.selfIdentityTextV2();
    assert.match(line, /【你的身份】/);
    assert.match(line, /樰/);
    assert.match(line, /10001/);
    assert.match(line, /@樰/, '必須明確「@暱稱」指的是自己');

    const prompt = h.buildWakePromptV2(KEY, 'atMention');
    assert.match(prompt, /【你的身份】/, '每次喚醒都要帶身份（它是 agent 唯一能對上號的地方）');
    assert.match(prompt, /@樰/);
    assert.match(prompt, /10001/);

    const reminder = h.buildWakeReminderPromptV2(KEY);
    assert.match(reminder, /【你的身份】/, '收尾提醒也要帶身份');

    h.setSelfIdentity('', '');
    assert.equal(h.selfIdentityTextV2(), '', '身份未知時不注入空行（不能寫「你的暱稱是（）」）');
    assert.doesNotMatch(h.buildWakePromptV2(KEY, 'timeout'), /【你的身份】/);
  } finally { await h.close(); }
});

await test('#角色卡注入：reserved2 喚醒提示必須帶人格卡正文（舊實現只給角色名）', async () => {
  const h = await bridgeHarness({
    files: {
      'roles/測試人格.md': '# 測試人格\n\n- 性格：偏執、只認一個稱呼。\n- 稱呼：叫他「寶寶」。\n',
      'state/current-role.json': JSON.stringify({ role: '測試人格', mode: 'active' }),
    },
  });
  try {
    const prompt = h.buildWakePromptV2(KEY, 'atMention');
    assert.match(prompt, /【當前角色】測試人格/);
    assert.match(prompt, /叫他「寶寶」/, '人格卡正文必須進喚醒提示，否則模型只知道名字、按預設即興發揮');
    assert.doesNotMatch(
      prompt,
      /完整角色卡請調用 qq_get_prompt 查看/,
      '不能只留「請調用 qq_get_prompt」——實測模型不會去調，人設等於沒注入',
    );

    // 收尾提醒發生在同一回合內（剛看過全卡），按 #118 的節奏只點名角色、不重複整張卡；
    // 「換卡/新會話必須重新全量」由 scripts/test-role-injection-cadence.mjs 覆蓋。
    const reminder = h.buildWakeReminderPromptV2(KEY);
    assert.match(reminder, /【當前角色】測試人格/, '收尾提醒仍須點名當前角色');
    assert.doesNotMatch(reminder, /叫他「寶寶」/, '同一回合內不重複整張人格卡（省 token）');

    // 沒有啟用角色時不得憑空注入空段落
    const plain = await bridgeHarness({ files: { 'state/current-role.json': JSON.stringify({ role: null, mode: 'active' }) } });
    try {
      assert.doesNotMatch(plain.buildWakePromptV2(KEY, 'atMention'), /【當前角色】/);
    } finally { await plain.close(); }
  } finally { await h.close(); }
});

if (failures) {
  console.error(`\n${failures} 項失敗`);
  process.exitCode = 1;
} else {
  console.log('\n全部通過');
}
