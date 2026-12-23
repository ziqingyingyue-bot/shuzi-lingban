// DSH 0.2.0 會話隊列（inbox 投影）解析的登記期迴歸測試。
//
// 為什麼需要這個文件
// ------------------
// 橋接退役/重置 QQ 會話時要先清掉 DSH 側還沒跑的**待處理隊列**，再取消當前 turn
// （`stopSessionWork`）。讀隊列這一步過去只認 `session/control` 開場 baseline 裡的
// `value.queues[<sessionId>]`：
//
//     const queues = frame.value.value?.queues;
//     if (!queues || ...) throw new Error('invalid session/control baseline');
//
// DSH 0.2.0 把隊列並進了**投影表**——`value.projections[<sessionId>].values.inbox`
// （形狀 `{ 'next-turn': UserMessage[], 'next-step': UserMessage[] }`）——
// `queues` 這個鍵不復存在。後果不是「少清幾條」，而是**每一次退役都拋錯**：
// 隊列清不掉、舊任務繼續在 DSH 裡跑，橋接日誌裡只有一行
// 「⚠️ 停止舊會話失敗 … invalid session/control baseline」。
// 這條缺陷在升級到 0.2.0 後才被注意到，說明它此前**沒有任何測試覆蓋**。
//
// 本文件用**從真實 DSH 0.2.0 採樣下來的幀骨架**把解析釘死：
// 結構再變就是測試紅，而不是線上靜默漏水。
//
// ⚠️ 這裡的幀骨架刻意保留 `asOfSeq`/`values`/`inbox` 的真實層級與鍵名
// （含 `next-turn` 這種帶連字符的鍵），因為**層級寫錯**正是上一版缺陷的形態。
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  inboxItemsOfProjections,
  inboxItemIds,
  controlBaselineInboxItems,
} from '../src/dsh-client.js';

/** 一條真實的 DSH 0.2.0 inbox 項（2026 實測採樣，內容已替換為佔位符）。 */
const realInboxItem = (id, text) => ({
  content: [{ type: 'text', text }],
  source: { kind: 'user', rpcId: 'rpc-0000-0000-0000-000000000000' },
  role: 'user',
  id,
});

/** DSH 0.2.0 的 SessionProjectionValues 骨架（只保留本測試關心的鍵）。 */
const projectionValues = (inbox) => ({
  title: 'QQ 聊天',
  tokenUsage: { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
  ...(inbox === undefined ? {} : { inbox }),
});

/** DSH 0.2.0 的 session/control 開場 baseline 幀（真實採樣層級）。 */
const controlBaseline = (sessions) => ({
  type: 'baseline',
  value: {
    projections: Object.fromEntries(
      Object.entries(sessions).map(([id, values]) => [id, { asOfSeq: 7, values }]),
    ),
  },
});

// ── 1. 投影解析 ─────────────────────────────────────────────────────────────
test('inbox 投影：兩個邊界一起取，順序為 next-turn → next-step', () => {
  const values = projectionValues({
    'next-turn': [realInboxItem('m-1', '第一輪')],
    'next-step': [realInboxItem('m-2', '插話')],
  });
  assert.deepEqual(inboxItemsOfProjections(values).map((i) => i.id), ['m-1', 'm-2']);
});

test('inbox 投影：空隊列返回空數組（不是錯誤）', () => {
  assert.deepEqual(inboxItemsOfProjections(projectionValues({ 'next-turn': [], 'next-step': [] })), []);
});

test('inbox 投影：能力缺失（無 inbox 鍵 / values 為 null）視為無待處理項', () => {
  // 會話沒有活動 agent 時，投影表裡可能沒有 inbox 這一項。
  assert.deepEqual(inboxItemsOfProjections(projectionValues(undefined)), []);
  assert.deepEqual(inboxItemsOfProjections(null), []);
  // session/projections 對不存在的會話返回 null。
  assert.deepEqual(inboxItemsOfProjections(undefined), []);
});

test('inbox 投影：只有一個邊界存在時也能解析（另一個是可選能力）', () => {
  assert.deepEqual(
    inboxItemsOfProjections(projectionValues({ 'next-turn': [realInboxItem('m-1', 'x')] })).map((i) => i.id),
    ['m-1'],
  );
  assert.deepEqual(
    inboxItemsOfProjections(projectionValues({ 'next-step': [] })).map((i) => i.id),
    [],
  );
});

test('inbox 投影：結構變了必須顯式失敗，不能靜默當成空隊列', () => {
  // 靜默返回 [] 正是「隊列清不掉卻毫無提示」的成因。
  for (const bad of [
    { 'next-turn': null },
    { 'next-turn': {} },
    { 'next-turn': 'm-1' },
    { 'next-step': 3 },
  ]) {
    assert.throws(
      () => inboxItemsOfProjections(projectionValues(bad)),
      /invalid session inbox projection/,
      `結構 ${JSON.stringify(bad)} 應拋錯`,
    );
  }
  assert.throws(() => inboxItemsOfProjections(projectionValues([])), /invalid session inbox projection/);
  assert.throws(() => inboxItemsOfProjections(projectionValues('inbox')), /invalid session inbox projection/);
});

// ── 2. itemId 抽取 ─────────────────────────────────────────────────────────
test('itemId 抽取：取出 MessageId 字符串', () => {
  assert.deepEqual(
    inboxItemIds([realInboxItem('m-1', 'a'), realInboxItem('m-2', 'b')]),
    ['m-1', 'm-2'],
  );
});

test('itemId 抽取：缺 id / id 非字符串必須拋錯（否則 updateQueue 無從下手）', () => {
  for (const bad of [
    [{ content: [] }],
    [{ id: '' }],
    [{ id: 42 }],
    [{ id: null }],
    [null],
    [undefined],
  ]) {
    assert.throws(() => inboxItemIds(bad), /invalid session inbox item/, JSON.stringify(bad));
  }
});

// ── 3. control baseline 幀解析（0.2.0 的真實層級）──────────────────────────
test('control baseline：從 projections[<sessionId>].values.inbox 取隊列', () => {
  const frame = controlBaseline({
    'session-a': projectionValues({
      'next-turn': [realInboxItem('m-a1', '給 A 的')],
      'next-step': [],
    }),
    'session-b': projectionValues({
      'next-turn': [realInboxItem('m-b1', '給 B 的'), realInboxItem('m-b2', '還有一條')],
      'next-step': [],
    }),
  });
  assert.deepEqual(inboxItemIds(controlBaselineInboxItems(frame, 'session-b')), ['m-b1', 'm-b2']);
  assert.deepEqual(inboxItemIds(controlBaselineInboxItems(frame, 'session-a')), ['m-a1']);
});

test('control baseline：會話不在 baseline 裡 ⇒ 沒有活動 agent ⇒ 無待處理項', () => {
  const frame = controlBaseline({ 'session-a': projectionValues({ 'next-turn': [], 'next-step': [] }) });
  assert.deepEqual(controlBaselineInboxItems(frame, 'session-zzz'), []);
});

test('control baseline：0.1.7 的舊形狀 queues 已不存在——舊字段必須不再被接受', () => {
  // 這一條釘的是「缺陷本身」：把 queues 形狀喂進去必須**拿不到隊列**，
  // 而不是像老實現那樣先撞上結構校驗、把每一次退役都變成一次報錯。
  const legacy = {
    type: 'baseline',
    value: { queues: { 'session-a': [{ id: 'm-a1' }] } },
  };
  assert.throws(() => controlBaselineInboxItems(legacy, 'session-a'), /invalid session\/control baseline/);
});

test('control baseline：投影表結構不符必須拋錯', () => {
  for (const bad of [
    { type: 'baseline', value: {} },
    { type: 'baseline', value: { projections: null } },
    { type: 'baseline', value: { projections: [] } },
    { type: 'baseline', value: { projections: 'x' } },
    { type: 'baseline' },
    undefined,
  ]) {
    assert.throws(
      () => controlBaselineInboxItems(bad, 'session-a'),
      /invalid session\/control baseline/,
      JSON.stringify(bad),
    );
  }
});

test('control baseline：投影項缺 values 時視為能力缺失（無待處理項）', () => {
  const frame = { type: 'baseline', value: { projections: { 'session-a': { asOfSeq: 3 } } } };
  assert.deepEqual(controlBaselineInboxItems(frame, 'session-a'), []);
});
