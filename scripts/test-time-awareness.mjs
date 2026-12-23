// 時間觀念迴歸：沉睡很久後被喚醒，模型必須看得出「這條是舊賬」。
//
// 真實故障（操作者報告 + 會話實證）：
//   有人發消息時 AI 正在沉睡；很久以後被喚醒，看到那條舊消息仍然當成"剛發的"去回覆，
//   甚至搶進早已散場的話題。兩個根因：
//     ① 模型看到的時間是裸 epoch（`time:1792294529471`），算不出"這是 38 分鐘前"；
//     ② 提示詞裡沒有一條規則說"舊消息不該按實時對話接"。
//
// 本文件驗證修復後的契約：at/ago 字段、提示詞裡的時間感分檔、喚醒原因的年齡、���照頭的時間。
import assert from 'node:assert/strict';
import { bridgeHarness } from './audit-bridge-harness.mjs';
import { compactModelMessage, compactModelData, describeAge, serializeModelData } from '../src/qq-model-view.js';

const KEY = 'group:456';
const MIN = 60000;
let failures = 0;
let tests = 0;
async function test(name, run) {
  tests++;
  try { await run(); console.log('PASS', name); }
  catch (error) { failures++; console.error('FAIL', name, '—', error?.stack ?? error); }
}

// 固定 now 便於斷言：2026-10-18 11:31:05 本地時間
const NOW = new Date(2026, 9, 18, 11, 31, 5).getTime();

// ── 1. 模型視圖：epoch → at / ago ───────────────────────────────────────────
await test('compactModelMessage 把 epoch 換成 at/ago，並去掉裸 time', () => {
  const compact = compactModelMessage(
    { seq: 7, sender: '小明', text: '在嗎', time: NOW - 38 * MIN },
    { now: NOW }
  );
  assert.equal(compact.time, undefined, '裸 epoch 不該再出現在模型視圖裡');
  assert.equal(compact.ago, '38m');
  assert.equal(compact.at, '10:53');
  assert.equal(compact.text, '在嗎');
});

await test('ago 單位：秒/分/時/天，未來時間夾到 0s', () => {
  assert.equal(describeAge(NOW - 3000, NOW), '3s');
  assert.equal(describeAge(NOW - 59 * 1000, NOW), '59s');
  assert.equal(describeAge(NOW - 18 * MIN, NOW), '18m');
  assert.equal(describeAge(NOW - 5 * 60 * MIN, NOW), '5h');
  assert.equal(describeAge(NOW - 3 * 24 * 60 * MIN, NOW), '3d');
  assert.equal(describeAge(NOW + 5 * MIN, NOW), '0s', '未來時間不能顯示成負數');
});

await test('跨天的消息 at 帶日期（否則"23:40"會被誤讀成今天）', () => {
  const compact = compactModelMessage({ text: '晚安', time: new Date(2026, 9, 16, 23, 40).getTime() }, { now: NOW });
  assert.equal(compact.at, '10-16 23:40');
  // 10-16 23:40 → 10-18 11:31 約 36 小時，按天向下取整 = 1d
  assert.equal(compact.ago, '1d');
});

await test('time 缺失/為 0 時保持原樣（不把"沒有時間"偽裝成"剛剛"）', () => {
  assert.deepEqual(compactModelMessage({ text: '好', time: 0 }, { now: NOW }), { text: '好', time: 0 });
  assert.deepEqual(compactModelMessage({ text: '好' }, { now: NOW }), { text: '好' });
});

await test('一次序列化共用一個 now：同批消息的 ago 不會跨分鐘自相矛盾', () => {
  const data = {
    messages: [
      { seq: 1, text: 'a', time: NOW - 70 * 1000 },
      { seq: 2, text: 'b', time: NOW - 10 * 1000 }
    ]
  };
  const out = JSON.parse(serializeModelData(data, { now: NOW }));
  assert.equal(out.messages[0].ago, '1m');
  assert.equal(out.messages[1].ago, '10s');
  // compactModelData 也要把 now 透傳下去
  assert.equal(compactModelData(data, { now: NOW }).messages[1].ago, '10s');
});

// ── 2. 喚醒提示：時間感規則 + 具體數字 ─────────────────────────────────────
async function withBridge(run, config = {}) {
  const h = await bridgeHarness({ config: { socialV2: { sticker: { enabled: false }, ...config } } });
  h.setMode('reserved2');
  try { await run(h); } finally { await h.close(); }
}

const append = (h, text, { ageMs = 0, sender = '小明' } = {}) => {
  const st = h.getSocialV2State(KEY);
  const seq = st.lastUnreadSeq + 1;
  h.appendSocialV2Message(KEY, sender, text, text, false, false, `fixture-${seq}`, [], '789');
  if (ageMs > 0) {
    // 模擬"消息是 40 分鐘前發的"：把存儲層的時間戳往前推（模擬沉睡期間堆積）
    const stored = st.unread.find((m) => m.seq === seq);
    if (stored) stored.time = Date.now() - ageMs;
  }
  return seq;
};

await test('新消息（幾秒前）不觸發舊賬警告', async () => {
  await withBridge(async (h) => {
    append(h, '在嗎');
    const prompt = h.buildWakePromptV2(KEY, 'atMention@seq1');
    assert.match(prompt, /【時間感/);
    assert.match(prompt, /最新一條來自「小明」/);
    assert.doesNotMatch(prompt, /舊賬/, '剛發的消息不該被判成舊賬');
  });
});

await test('40 分鐘前的消息：提示詞給出 ago 並明確標記「舊賬」', async () => {
  await withBridge(async (h) => {
    append(h, '晚上開黑嗎', { ageMs: 40 * MIN });
    const prompt = h.buildWakePromptV2(KEY, 'atMention@seq1');
    assert.match(prompt, /40m 之前發的/, '最新一條的年齡要寫進提示詞');
    assert.match(prompt, /舊賬/, '超過 staleChatMinutes 必須打「舊賬」警告');
    assert.match(prompt, /不要用秒回語氣/, '要給出可執行的替代動作');
    assert.match(prompt, /觸發這條是 40m 前發的/, '喚醒原因那條的年齡也要寫清楚');
  });
});

await test('超過 staleSilentMinutes：規則要求默認不回、直接收尾', async () => {
  await withBridge(async (h) => {
    append(h, '有人嗎', { ageMs: 5 * 60 * MIN });
    const prompt = h.buildWakePromptV2(KEY, 'keyword:大肥魚@seq1');
    assert.match(prompt, /5h 之前發的/);
    assert.match(prompt, /默認不回，直接 qq_mark_read 收尾/);
    assert.match(prompt, /超過 120 分鐘/, '默認閾值應寫進警告裡');
  });
});

await test('閾值可由 config 調整（staleChatMinutes / staleSilentMinutes）', async () => {
  // 默認閾值（10 / 120 分鐘）：12 分鐘已算舊賬
  await withBridge(async (h) => {
    append(h, '剛剛那條', { ageMs: 12 * MIN });
    assert.match(h.buildWakePromptV2(KEY, 'atMention@seq1'), /舊賬/);
  });
  // 抬高到 60 分鐘：12 分鐘不該算舊賬，分檔文本要跟著變
  await withBridge(async (h) => {
    append(h, '剛剛那條', { ageMs: 12 * MIN });
    const prompt = h.buildWakePromptV2(KEY, 'atMention@seq1');
    assert.doesNotMatch(prompt, /舊賬/);
    assert.match(prompt, /60 分鐘以內：正常接/);
  }, { wake: { staleChatMinutes: 60 } });
  // silentMinutes 低於 chatMinutes 時必須被抬平：否則中間檔會寫成自相矛盾的「60～60 分鐘」
  await withBridge(async (h) => {
    append(h, '剛剛那條', { ageMs: 12 * MIN });
    const prompt = h.buildWakePromptV2(KEY, 'atMention@seq1');
    assert.doesNotMatch(prompt, /60～60/);
    assert.match(prompt, /超過 60 分鐘/);
  }, { wake: { staleChatMinutes: 60, staleSilentMinutes: 15 } });
});

await test('定時/引導喚醒不背時間感那段（沒有可判斷的消息時）', async () => {
  await withBridge(async (h) => {
    const prompt = h.buildWakePromptV2(KEY, 'bootstrap');
    assert.doesNotMatch(prompt, /【時間感/, '沒有消息時不該注入時間感規則');
  });
});

// ── 3. 喚醒快照：now / newestAgo / 每條 at-ago ─────────────────────────────
await test('快照頭部帶 now 與 newestAgo，消息體帶 at/ago 且不再有裸 time', async () => {
  await withBridge(async (h) => {
    append(h, '第一條');
    append(h, '第二條', { ageMs: 25 * MIN });
    const snapshot = h.buildWakeSnapshotV2(KEY);
    assert.match(snapshot.now, /^\d{2}:\d{2}$/);
    assert.equal(snapshot.newestAgo, '25m');
    for (const message of snapshot.messages) {
      assert.equal(message.time, undefined, '快照裡不該再有裸 epoch');
      assert.match(message.at, /^\d{2}:\d{2}$/);
      assert.match(message.ago, /^\d+[smhd]$/);
    }
    assert.equal(snapshot.messages[1].ago, '25m');
  });
});

// ── 4. 工具結果也走同一套視圖（MCP 與橋接共用 qq-model-view） ───────────────
await test('serializeModelData 對 messages/newMessages 同時生效（工具結果同口徑）', () => {
  const data = { ok: true, unreadCount: 1, messages: [{ seq: 3, text: 'x', time: NOW - 90 * 1000 }], newMessages: [{ seq: 4, text: 'y', time: NOW - 5 * MIN }] };
  const out = JSON.parse(serializeModelData(data, { now: NOW }));
  assert.equal(out.messages[0].ago, '1m');
  assert.equal(out.newMessages[0].ago, '5m');
  assert.equal(out.unreadCount, 1, '信封字段不受影響');
});

console.log(`\n${failures ? 'FAILED' : 'ALL PASS'}  tests=${tests} failures=${failures}`);
if (failures) process.exit(1);
