// 交付鏈路迴歸（真實 bridge 源碼在內存 VM 裡跑，不發真實 QQ/DSH）：
//   1) 普通聊天的「圖片 + 文本」必須按到達順序提交 —— 圖片解析慢時不能被純文本超車；
//   2) prompt 拒絕不外發原始錯誤，reserved2 不自動通知，其他模式固定提示並節流；
//   3) 斷線期間完成的回覆要從重連快照補發，並且按 turn 去重（重複快照/重連不重發）；
//   4) 已由 MCP 發送工具發出的回合、靜默/空回覆/中止回合不得補發；
//   5) reserved2 不參與補發（其文本由 AI 自己用工具發送）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { bridgeHarness } from './audit-bridge-harness.mjs';

let failures = 0;
async function test(name, run) {
  try {
    await run();
    console.log('PASS', name);
  } catch (error) {
    failures++;
    console.error('FAIL', name, '—', error?.stack ?? error);
  }
}

const KEY = 'group:456';
const SID = 'session-delivery';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function attachSession(h) {
  h.setMode('chat');
  h.state.sessions[KEY] = SID;
  h.state.sessionPolicies[KEY] = h.sessionPolicy(KEY);
  h.reverse.set(SID, KEY); // 真實 bridge 在 ensureSession 裡維護；夾具直接建映射時要同步。
}

const entry = (type, data) => ({ type: 'event', event: { type, data } });
const start = (turn) => entry('turn/start', { turn });
const reply = (turn, text) => entry('assistant/message', {
  turn,
  message: { content: [{ type: 'text', text }] }
});
const end = (turn, kind = 'completed') => entry('turn/end', { turn, reason: { kind } });
const sendToolCall = (callId) => entry('tool/call', { callId, name: 'mcp__snowluma__qq_send_group_message', arguments: '{}' });
const sendToolResult = (callId) => entry('tool/result', {
  message: { source: { callId }, content: [{ isError: false }] }
});
const turn = (id, text, { kind = 'completed', sendTool = false } = {}) => [
  start(id),
  ...(text ? [reply(id, text)] : []),
  ...(sendTool ? [sendToolCall(`call-${id}`), sendToolResult(`call-${id}`)] : []),
  end(id, kind)
];

// 帶 seq 的快照記錄：真實 DSH 的 SessionEvent 自帶單調 seq，補發水位優先用它。
const turnWithSeq = (id, text, startSeq, endSeq) => [
  { type: 'event', seq: startSeq, event: { type: 'turn/start', data: { turn: id } } },
  ...(text ? [{ type: 'event', seq: startSeq + 1, event: { type: 'assistant/message', data: { turn: id, message: { content: [{ type: 'text', text }] } } } }] : []),
  { type: 'event', seq: endSeq, event: { type: 'turn/end', data: { turn: id, reason: { kind: 'completed' } } } }
];

await test('圖片先到、文本後到：普通聊天也必須按到達順序提交（圖片解析慢不超車）', async () => {
  const h = await bridgeHarness({ config: { sendDelayMs: 0 } });
  try {
    attachSession(h);
    let imageStarted;
    const started = new Promise((resolve) => { imageStarted = resolve; });
    h.bot.getImage = async () => {
      imageStarted();
      await sleep(150);
      // 1×1 PNG，和夾具網關返回的一致。
      return { base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+k3ioAAAAASUVORK5CYII=' };
    };
    const imageEvent = {
      post_type: 'message', message_type: 'group', self_id: 10002, group_id: 456,
      user_id: 999, message_id: 8001,
      sender: { nickname: '小明', card: '小明' },
      raw_message: '[圖片]', message: [{ type: 'image', data: { file: 'fixture.png' } }]
    };
    const textEvent = {
      post_type: 'message', message_type: 'group', self_id: 10002, group_id: 456,
      user_id: 999, message_id: 8002,
      sender: { nickname: '小明', card: '小明' },
      raw_message: '第二句', message: [{ type: 'text', data: { text: '第二句' } }]
    };

    const imageDelivery = h.handleIncoming('group', '456', imageEvent, h.cfg);
    await started; // 圖片已經進入隊列、正卡在媒體解析
    const textDelivery = h.handleIncoming('group', '456', textEvent, h.cfg);
    await Promise.all([imageDelivery, textDelivery]);

    assert.equal(h.calls.prompts.length, 2, '兩條消息都應提交');
    const [first, second] = h.calls.prompts;
    assert.ok(first.content.some((part) => part.type === 'image'), '第一條提交必須包含圖片（不能被後到的文本超車）');
    assert.ok(second.content.length === 1 && second.content[0].type === 'text' && second.content[0].text.includes('第二句'), '第二條提交應為純文本');
  } finally { await h.close(); }
});

await test('普通聊天改走 promptQueues 後仍按原語義發送 ack', async () => {
  const h = await bridgeHarness({ config: { sendDelayMs: 0, ackMessage: '已收到' } });
  try {
    attachSession(h);
    await h.handleIncoming('group', '456', {
      post_type: 'message', message_type: 'group', self_id: 10002, group_id: 456,
      user_id: 999, message_id: 8101,
      sender: { nickname: '小明', card: '小明' },
      raw_message: '在嗎', message: [{ type: 'text', data: { text: '在嗎' } }]
    }, h.cfg);
    assert.equal(h.calls.prompts.length, 1, '消息應照常提交');
    assert.deepEqual(h.calls.sent.map((m) => m.text), ['已收到'], 'ack 仍應在提交成功後發送');
  } finally { await h.close(); }
});

await test('#104 prompt 拒絕不外發原始錯誤：reserved2 保持私密，其他模式固定提示並節流', async () => {
  const h = await bridgeHarness({ config: { sendDelayMs: 0 } });
  try {
    attachSession(h);
    const raw = '503 {"gateway_hint":"private-account-pool-detail"}';
    h.api.sessions.prompt = async () => ({
      result: { ok: false, error: { code: 'UPSTREAM_ERROR', message: raw } }
    });

    h.setMode('reserved2');
    const rejected = await h.deliverPrompt(KEY, 'fixture');
    assert.equal(rejected.ok, false);
    assert.equal(h.calls.sent.length, 0, 'reserved2 不得自動外發 prompt 拒絕詳情');

    h.setMode('chat');
    await h.deliverPrompt(KEY, 'fixture');
    await h.deliverPrompt(KEY, 'fixture');
    assert.deepEqual(h.calls.sent.map((m) => m.text), ['⚠️ 暫時無法處理消息，請稍後再試。']);
    assert.ok(!h.calls.sent.some((m) => m.text.includes('private-account-pool-detail')));
  } finally { await h.close(); }
});

await test('重連快照：補發斷線期間完成的回覆，且重複快照不重發', async () => {
  const h = await bridgeHarness({ config: { sendDelayMs: 0 } });
  try {
    attachSession(h);
    // 第一次快照只有歷史：沒有遊標 → 初始化，不把舊回覆灌進 QQ。
    await h.handleSessionSnapshot(SID, { records: turn('T1', '歷史回覆') });
    assert.equal(h.calls.sent.length, 0, '首次建立遊標時不得補發歷史回覆');
    assert.equal(h.deliveryCursors.get(SID).deliveredTurn, 'T1');

    // 斷線期間跑完 T2：live turn/end 沒到，快照裡有完整回覆。
    await h.handleSessionSnapshot(SID, { records: [...turn('T1', '歷史回覆'), ...turn('T2', '斷線期間的回覆')] });
    assert.equal(h.calls.sent.length, 1, '斷線期間完成的回覆應補發一次');
    assert.equal(h.calls.sent[0].text, '斷線期間的回覆');
    assert.equal(h.deliveryCursors.get(SID).deliveredTurn, 'T2');

    // 重複下發同一份快照（每次重連都會重發快照）→ 不得重複。
    await h.handleSessionSnapshot(SID, { records: [...turn('T1', '歷史回覆'), ...turn('T2', '斷線期間的回覆')] });
    assert.equal(h.calls.sent.length, 1, '重複快照不得重複補發');

    // 遊標落盤：bridge 重啟後仍能去重。
    const file = path.join(h.temp, 'state', 'delivery-cursors.json');
    assert.ok(fs.existsSync(file), '交付遊標應持久化到 state/delivery-cursors.json');
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(saved.sessions[SID].deliveredTurn, 'T2');
  } finally { await h.close(); }
});

await test('同一會話併發到達兩份相同快照也只補發一次', async () => {
  const h = await bridgeHarness({ config: { sendDelayMs: 0 } });
  try {
    attachSession(h);
    await h.handleSessionSnapshot(SID, { records: turn('T1', 'anchor') });
    const records = [...turn('T1', 'anchor'), ...turn('T2', '併發快照回覆')];
    await Promise.all([
      h.handleSessionSnapshot(SID, { records }),
      h.handleSessionSnapshot(SID, { records })
    ]);
    assert.deepEqual(h.calls.sent.map((m) => m.text), ['併發快照回覆'], '併發快照必須串行並去重');
  } finally { await h.close(); }
});

await test('live turn/end 已交付的回合不會在重連快照裡重發（含工具已發送的回合）', async () => {
  const h = await bridgeHarness({ config: { sendDelayMs: 0 } });
  try {
    attachSession(h);
    // 模擬 live 通道完整跑完 T1（trackTurnEvent 是 pumpMux 用的同一入口）。
    h.trackTurnEvent(SID, { type: 'turn/start', data: { turn: 'T1' } });
    h.trackTurnEvent(SID, { type: 'assistant/message', data: { turn: 'T1', message: { content: [{ type: 'text', text: '已經發過的回覆' }] } } });
    const ended = h.trackTurnEvent(SID, { type: 'turn/end', data: { turn: 'T1', reason: { kind: 'completed' } } });
    assert.equal(ended.ended.reason.kind, 'completed');
    assert.equal(h.deliveryCursors.get(SID).deliveredTurn, 'T1');

    await h.handleSessionSnapshot(SID, { records: turn('T1', '已經發過的回覆') });
    assert.equal(h.calls.sent.length, 0, 'live 已交付的回合不得補發');

    // T2 斷線期間完成，但本回合已用 MCP 發送工具發出 → 只推進遊標，不重複發文本。
    await h.handleSessionSnapshot(SID, { records: [...turn('T1', '已經發過的回覆'), ...turn('T2', '工具已發', { sendTool: true })] });
    assert.equal(h.calls.sent.length, 0, '工具已發送的回合不得自動補發');
    assert.equal(h.deliveryCursors.get(SID).deliveredTurn, 'T2');
  } finally { await h.close(); }
});

await test('空回覆 / 中止回合只推進遊標，不補發', async () => {
  const h = await bridgeHarness({ config: { sendDelayMs: 0 } });
  try {
    attachSession(h);
    await h.handleSessionSnapshot(SID, { records: turn('T1', 'anchor') });
    await h.handleSessionSnapshot(SID, { records: [...turn('T1', 'anchor'), ...turn('T2', ''), ...turn('T3', '被中止', { kind: 'aborted' })] });
    assert.equal(h.calls.sent.length, 0);
    assert.equal(h.deliveryCursors.get(SID).deliveredTurn, 'T3');
  } finally { await h.close(); }
});

await test('首輪就崩潰（沒有 deliveredTurn）：用 inflight 錨點補發該回合及之後', async () => {
  const h = await bridgeHarness({ config: { sendDelayMs: 0 } });
  try {
    attachSession(h);
    // 模擬上一進程已看到 turn/start、但還沒交付就退出：只有 inflight 遊標。
    h.deliveryCursors.set(SID, { deliveredTurn: '', inflightTurn: 'T1' });
    await h.handleSessionSnapshot(SID, { records: [...turn('T1', '首輪迴復'), ...turn('T2', '第二輪迴復')] });
    assert.deepEqual(h.calls.sent.map((m) => m.text), ['首輪迴復', '第二輪迴復']);
    assert.equal(h.deliveryCursors.get(SID).deliveredTurn, 'T2');
  } finally { await h.close(); }
});

await test('已交付錨點掉出窗口時，仍能用 inflight 錨點補發', async () => {
  const h = await bridgeHarness({ config: { sendDelayMs: 0 } });
  try {
    attachSession(h);
    h.deliveryCursors.set(SID, { deliveredTurn: 'T0', deliveredSeq: -1, inflightTurn: 'T2', inflightSeq: -1 });
    await h.handleSessionSnapshot(SID, { records: [...turn('T2', '窗口內新回覆'), ...turn('T3', '後續回覆')] });
    assert.deepEqual(h.calls.sent.map((m) => m.text), ['窗口內新回覆', '後續回覆']);
  } finally { await h.close(); }
});

await test('發送失敗不推進遊標，下一次快照重試', async () => {
  const h = await bridgeHarness({ config: { sendDelayMs: 0 } });
  try {
    attachSession(h);
    await h.handleSessionSnapshot(SID, { records: turn('T1', 'anchor') });
    const original = h.bot.sendGroupMessage.bind(h.bot);
    let failOnce = true;
    h.bot.sendGroupMessage = async (...args) => {
      if (failOnce) { failOnce = false; throw new Error('fixture send failure'); }
      return original(...args);
    };
    await h.handleSessionSnapshot(SID, { records: [...turn('T1', 'anchor'), ...turn('T2', '需要重試的回覆')] });
    assert.equal(h.calls.sent.length, 0, '發送失敗時不能算已交付');
    assert.equal(h.deliveryCursors.get(SID).deliveredTurn, 'T1', '失敗後遊標應停在失敗回合之前');

    await h.handleSessionSnapshot(SID, { records: [...turn('T1', 'anchor'), ...turn('T2', '需要重試的回覆')] });
    assert.deepEqual(h.calls.sent.map((m) => m.text), ['需要重試的回覆'], '下一次快照應重試成功');
    assert.equal(h.deliveryCursors.get(SID).deliveredTurn, 'T2');
  } finally { await h.close(); }
});

await test('seq 水位：舊遊標掉出快照窗口後，窗口內的新回合仍能補發且不重複', async () => {
  const h = await bridgeHarness({ config: { sendDelayMs: 0 } });
  try {
    attachSession(h);
    // live 跑完 T1（seq 5..10），隨後斷線：快照窗口已被截斷，T1 不在 records 裡。
    h.trackTurnEvent(SID, { type: 'turn/start', seq: 5, data: { turn: 'T1' } });
    h.trackTurnEvent(SID, { type: 'assistant/message', seq: 6, data: { turn: 'T1', message: { content: [{ type: 'text', text: '已經發過' }] } } });
    h.trackTurnEvent(SID, { type: 'turn/end', seq: 10, data: { turn: 'T1', reason: { kind: 'completed' } } });
    assert.equal(h.deliveryCursors.get(SID).deliveredSeq, 10);

    const window = [...turnWithSeq('T2', '斷線回覆一', 21, 30), ...turnWithSeq('T3', '斷線回覆二', 31, 40)];
    await h.handleSessionSnapshot(SID, { records: window });
    assert.deepEqual(h.calls.sent.map((m) => m.text), ['斷線回覆一', '斷線回覆二'], '窗口內 seq > 10 的回合都應補發');
    assert.equal(h.deliveryCursors.get(SID).deliveredSeq, 40);

    await h.handleSessionSnapshot(SID, { records: window });
    assert.equal(h.calls.sent.length, 2, '同一窗口重放不得重複補發');
  } finally { await h.close(); }
});

await test('reserved2 不補發（內部文本不能當普通聊天回覆發出）', async () => {
  const h = await bridgeHarness({ config: { sendDelayMs: 0 } });
  try {
    attachSession(h);
    h.setMode('reserved2');
    await h.handleSessionSnapshot(SID, { records: turn('T1', 'reserved2 內部輸出') });
    assert.equal(h.calls.sent.length, 0);
    assert.equal(h.deliveryCursors.get(SID), undefined, 'reserved2 不應改動補發遊標');
  } finally { await h.close(); }
});

await test('模式未確定時快照先暫存，refreshMode 之後再決定（不能按初始 chat 補發）', async () => {
  const h = await bridgeHarness({ config: { sendDelayMs: 0 } });
  try {
    // 注意：這裡刻意不調用 setMode，模擬 mux 快照先於 checkDsh/refreshMode 到達。
    h.state.sessions[KEY] = SID;
    h.state.sessionPolicies[KEY] = h.sessionPolicy(KEY);
    h.reverse.set(SID, KEY);
    await h.handleSessionSnapshot(SID, { records: turn('T1', '歷史回覆') });
    assert.equal(h.calls.sent.length, 0);
    assert.equal(h.deliveryCursors.get(SID), undefined, '模式未知時不得讀寫交付遊標');

    await h.refreshMode(); // 夾具 settings 無 qq-mode → 回退本地 mode.json（缺失時保持 chat）
    await h.replayDeferredDeliveries();
    assert.equal(h.calls.sent.length, 0, '暫存快照只用於建立遊標，不得補發歷史');
    assert.equal(h.deliveryCursors.get(SID).deliveredTurn, 'T1');
  } finally { await h.close(); }
});

console.log(failures === 0 ? '\n✅ 交付鏈路迴歸通過' : `\n❌ ${failures} 項失敗`);
process.exitCode = failures === 0 ? 0 : 1;
