// Token 用量賬本 + 價目表測試。
//
// 覆蓋點（每一條都對應一個曾經容易寫錯的地方）：
// 1. 峰谷分時判定按北京時間，且排除中國法定節假日；
// 2. 四個計費桶互不重疊，金額 = Σ(桶 token × 單價)；
// 3. 未知模型走兜底價並標記 estimated；
// 4. 同一 (turn, step, retry) 的採樣「後到覆蓋先到」，不是累加；
// 5. 重連重放同一批 snapshot 記錄不會讓用量翻倍（冪等）；
// 6. `llm/retry-started` 之後同一步驟的第二次請求另算一次；
// 7. 權威總量 = 投影基線 + 基線之後 seq 的增量；
// 8. 逐輪明細與「未逐輪歸屬」差額自洽；
// 9. 半行（進程中斷）不會讓整個賬本讀不出來；
// 10. 日誌行數超上限會壓縮重寫且不丟數據。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_PRICE_TABLE,
  CN_HOLIDAYS_2026,
  beijingParts,
  costOfBuckets,
  isPeakAt,
  normalizeUsage,
  priceUsage,
  ratesAt,
  resolvePriceTable,
  totalTokensOf
} from '../src/model-prices.js';
import { createTokenLedger, usageOfEvent, usageFromStream } from '../src/token-ledger.js';

let failed = 0;
function assert(cond, label) {
  if (cond) console.log(`✅ ${label}`);
  else { console.error(`❌ ${label}`); failed = 1; }
}
function near(a, b, eps = 1e-9) { return Math.abs(a - b) <= eps; }

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-token-ledger-'));
const ledgerFile = path.join(tmpDir, 'token-usage.jsonl');
function freshLedger(opts = {}) {
  try { fs.unlinkSync(ledgerFile); } catch {}
  return createTokenLedger({ file: ledgerFile, priceTable: DEFAULT_PRICE_TABLE, ...opts });
}

// ── 1. 峰谷分時 ─────────────────────────────────────────────────────────
// 北京時間 = UTC+8。2026-03-02 是週一。
const mon = (hhmm) => Date.parse(`2026-03-02T${hhmm}:00+08:00`);
assert(beijingParts(mon('10:00')).weekday === 1, '2026-03-02 是週一');
assert(isPeakAt(mon('10:00')) === true, '週一 10:00 屬高峰時段');
assert(isPeakAt(mon('13:00')) === false, '週一 13:00（午休）屬空閒時段');
assert(isPeakAt(mon('15:00')) === true, '週一 15:00 屬高峰時段');
assert(isPeakAt(mon('08:59')) === false, '週一 08:59 屬空閒時段');
assert(isPeakAt(mon('12:00')) === false, '窗口為半開區間：12:00 已不在高峰');
assert(isPeakAt(mon('18:00')) === false, '窗口為半開區間：18:00 已不在高峰');
// 週六（2026-03-07）全天空閒
assert(isPeakAt(Date.parse('2026-03-07T10:00:00+08:00')) === false, '週六 10:00 屬空閒時段');
// 節假日：2026-10-01 是週四，但屬國慶假期 → 空閒
assert(beijingParts(Date.parse('2026-10-01T10:00:00+08:00')).weekday === 4, '2026-10-01 是週四');
assert(isPeakAt(Date.parse('2026-10-01T10:00:00+08:00')) === false, '國慶節（週四）10:00 屬空閒時段');
// 春節段
assert(isPeakAt(Date.parse('2026-02-17T10:00:00+08:00')) === false, '春節（週二）10:00 屬空閒時段');
// 節假日表的邊界不應誤傷相鄰工作日
assert(isPeakAt(Date.parse('2026-10-08T10:00:00+08:00')) === true, '2026-10-08（節後週四）10:00 恢復高峰');
assert(CN_HOLIDAYS_2026.length === 33, `2026 法定節假日共 33 天（實得 ${CN_HOLIDAYS_2026.length}）`);

// ── 2. 單價與金額 ───────────────────────────────────────────────────────
const offRates = ratesAt('deepseek-flash', mon('20:00'), DEFAULT_PRICE_TABLE);
const peakRates = ratesAt('deepseek-flash', mon('10:00'), DEFAULT_PRICE_TABLE);
assert(offRates.tier === 'off' && peakRates.tier === 'peak', '同一模型峰谷檔位判定正確');
assert(near(peakRates.cacheMiss, offRates.cacheMiss * 2), '高峰單價為空閒單價的 2 倍');
assert(near(offRates.cacheHit, 0.02) && near(offRates.cacheMiss, 1) && near(offRates.output, 4), 'flash 空閒單價與官方一致（0.02/1/4）');

// 100 萬 token 各桶 → 正好等於單價
const cost1M = costOfBuckets({ cacheHit: 1e6, cacheMiss: 1e6, cacheWrite: 0, output: 1e6 }, offRates);
assert(near(cost1M.cacheHit, 0.02) && near(cost1M.cacheMiss, 1) && near(cost1M.output, 4), '桶計價 = 單價 × 百萬 token');
assert(near(cost1M.total, 5.02), '合計 = 分項之和');

// 桶互不重疊：normalizeUsage 不能把 cacheRead 也算進未命中
const norm = normalizeUsage({ inputTokens: 100, outputTokens: 10, cacheReadTokens: 900, cacheWriteTokens: 5 });
assert(norm.cacheMiss === 100 && norm.cacheHit === 900 && norm.cacheWrite === 5 && norm.output === 10,
  'normalizeUsage 四桶互不重疊（inputTokens 只算未命中）');
assert(totalTokensOf(norm) === 1015, 'token 總量 = 四桶之和');

// ── 3. 未知模型兜底 ─────────────────────────────────────────────────────
const unknown = ratesAt('some-future-model', mon('10:00'), DEFAULT_PRICE_TABLE);
assert(unknown.estimated === true, '未知模型標記 estimated');
assert(near(unknown.cacheMiss, 2), '未知模型按 flash 兜底（高峰期 1×2）');
const tbl = resolvePriceTable({ models: { 'my-model': { label: '自定義', off: { cacheHit: 0.5, cacheMiss: 3, output: 9 } } } });
assert(tbl.models['my-model'].off.cacheWrite === 3, '自定義模型未給 cacheWrite 時跟隨 cacheMiss');
assert(tbl.models['deepseek-flash'].off.cacheMiss === 1, '自定義覆蓋不影響內置模型');

// ── 4~8. 賬本摺疊語義 ───────────────────────────────────────────────────
const usage = (inputTokens, outputTokens, cacheReadTokens = 0, extra = {}) =>
  ({ inputTokens, outputTokens, cacheReadTokens, ...extra });
// ⚠️ `time` 必須顯式給：賬本對**沒有時間戳**的採樣會回退到 `now()`，
// 而 `now()` 落在高峰時段（週一至週五 9:00-12:00、14:00-18:00）時單價是 2 倍
// ⇒ 這個測試會隨"跑測試的時刻"時紅時綠（實測：週一 17:29 會失敗，12:00-16:00 通過）。
// 這裡統一釘到下面的 `at`（週一 20:00，空閒檔），讓期望值與任何跑測試的時刻無關。
const at = mon('20:00');
const evMsg = (seq, turn, step, u) => ({ seq, time: at, type: 'assistant/message', data: { turn, step, usage: u } });
const evRetry = (seq, turn, step, retry) => ({ seq, time: at, type: 'llm/retry-started', data: { turn, step, retry } });

let ledger = freshLedger({ resolveKey: (sid) => (sid === 's1' ? 'group:100' : undefined) });

// 流式採樣 → 最終結算應覆蓋，而不是累加
ledger.ingestEvent({ sessionId: 's1', event: { seq: 10, time: at, type: 'assistant/attempt', data: { turn: 1, step: 1, stream: [{ usage: usage(1000, 50, 0) }] } } });
ledger.ingestEvent({ sessionId: 's1', event: evMsg(11, 1, 1, usage(1200, 80, 4000)) });
let conv = ledger.conversation('group:100');
assert(conv.turns.length === 1, '同一 (turn, step) 只有一行逐輪明細（流式被結算覆蓋）');
assert(conv.turns[0].buckets.cacheMiss === 1200 && conv.turns[0].buckets.output === 80,
  '覆蓋語義：保留最終結算值 1200/80');
assert(conv.turns[0].steps === 1, 'steps 計為該回合的採樣條數（1）');

// 同回合第二個 step 累加
ledger.ingestEvent({ sessionId: 's1', event: evMsg(12, 1, 2, usage(300, 20, 100)) });
conv = ledger.conversation('group:100');
assert(conv.turns[0].steps === 2, '同回合第 2 個 step 計入同一行');
assert(conv.turns[0].buckets.cacheMiss === 1500 && conv.turns[0].buckets.output === 100, '同回合跨 step 累加');
assert(conv.turns.length === 1, '兩個 step 仍是同一輪對話');

// 重連重放：同 seq 同內容不得翻倍
const before = ledger.recent(50).length;
ledger.ingestEvent({ sessionId: 's1', event: evMsg(11, 1, 1, usage(1200, 80, 4000)) });
ledger.ingestEvent({ sessionId: 's1', event: evMsg(12, 1, 2, usage(300, 20, 100)) });
assert(ledger.recent(50).length === before, '重連重放同樣的事件不新增採樣（冪等）');
conv = ledger.conversation('group:100');
assert(conv.turns[0].buckets.cacheMiss === 1500, '重放後用量不翻倍');

// 舊快照不得覆蓋新數據：seq 更舊、以及 seq 相等但內容不同，都必須被拒絕
ledger.ingestEvent({ sessionId: 's1', event: evMsg(5, 1, 1, usage(1, 1, 0)) });
conv = ledger.conversation('group:100');
assert(conv.turns[0].buckets.cacheMiss === 1500, 'seq 更舊的採樣被拒絕（不回退）');
ledger.ingestEvent({ sessionId: 's1', event: evMsg(11, 1, 1, usage(1, 1, 0)) });
conv = ledger.conversation('group:100');
assert(conv.turns[0].buckets.cacheMiss === 1500, 'seq 相等但內容不同的採樣被拒絕（只信嚴格更新的 seq）');

// 重試軸：同一步驟的第二次請求另算
ledger.ingestEvent({ sessionId: 's1', event: evMsg(20, 2, 1, usage(500, 10, 0)) });
ledger.ingestEvent({ sessionId: 's1', event: evRetry(21, 2, 1, 1) });
ledger.ingestEvent({ sessionId: 's1', event: evMsg(22, 2, 1, usage(600, 12, 0)) });
conv = ledger.conversation('group:100');
const t2 = conv.turns.find((r) => r.turn === 2);
assert(t2.buckets.cacheMiss === 1100 && t2.buckets.output === 22, 'llm/retry-started 之後同一 step 的第二次請求另算一次');
assert(t2.attempts === 1, '重試次數被記錄');

// 基線：權威總量 = 基線 + 基線之後的增量
ledger = freshLedger({ resolveKey: () => 'group:100' });
ledger.ingestBaseline({ sessionId: 's1', projection: { asOfSeq: 100, values: { tokenUsage: { uncachedInputTokens: 5000, outputTokens: 500, cacheReadTokens: 50000, cacheWriteTokens: 0 } } }, at: mon('20:00'), model: 'deepseek-flash' });
// seq <= 100 的採樣屬於基線範圍，只進逐輪明細、不再計入總量
ledger.ingestEvent({ sessionId: 's1', event: evMsg(80, 1, 1, usage(5000, 500, 50000)) });
// seq > 100 的採樣是增量
ledger.ingestEvent({ sessionId: 's1', event: evMsg(120, 2, 1, usage(1000, 100, 0)) });
let sum = ledger.summary();
let c = sum.conversations.find((x) => x.key === 'group:100');
assert(c.buckets.cacheMiss === 6000, '權威總量 = 基線 5000 + 增量 1000');
assert(c.buckets.cacheHit === 50000, '基線命中量計入總量');
assert(c.buckets.output === 600, '基線輸出計入總量');
const expectCost = (5000 / 1e6) * 1 + (50000 / 1e6) * 0.02 + (500 / 1e6) * 4 + (1000 / 1e6) * 1 + (100 / 1e6) * 4;
assert(near(c.cost, expectCost, 1e-9), `花費 = 基線 + 增量，實得 ${c.cost.toFixed(8)} 期望 ${expectCost.toFixed(8)}`);
assert(c.turns === 2, '基線範圍內的回合仍出現在逐輪明細裡（共 2 輪）');
assert(near(c.unattributedCost, Math.max(0, c.cost - c.attributedCost), 1e-9), '未逐輪歸屬差額自洽');
assert(near(sum.totals.cost, c.cost, 1e-9), '全局合計 = 各會話之和');
assert(sum.totals.cacheHitRate > 0.85, `緩存命中率按輸入桶計算（${(sum.totals.cacheHitRate * 100).toFixed(1)}%）`);

// 峰谷混算：同一會話內高峰與空閒的採樣各按各的檔位
ledger = freshLedger({ resolveKey: () => 'group:100' });
ledger.ingestEvent({ sessionId: 's1', event: evMsg(10, 1, 1, usage(1e6, 1e6, 0)), at: mon('10:00') }); // 高峰：1 + 4 → ×2
ledger.ingestEvent({ sessionId: 's1', event: evMsg(20, 2, 1, usage(1e6, 1e6, 0)), at: mon('20:00') }); // 空閒：1 + 4
c = ledger.summary().conversations[0];
assert(near(c.cost, (1 + 4) * 2 + (1 + 4)), `峰谷分時計價：高峰輪 ¥10 + 空閒輪 ¥5 = ¥15（實得 ${c.cost}）`);
assert(near(c.byTier.peak, 10) && near(c.byTier.off, 5), '高峰期/空閒期花費分開統計');

// ── 9. 半行容錯 ─────────────────────────────────────────────────────────
fs.appendFileSync(ledgerFile, '{"k":"turn","sid":"s1","turn":9,"ste', 'utf8');
ledger = createTokenLedger({ file: ledgerFile, priceTable: DEFAULT_PRICE_TABLE, resolveKey: () => 'group:100' });
assert(ledger.stats().droppedLines === 1, '進程中斷留下的半行被跳過而不是讓賬本讀不出來');
assert(ledger.summary().conversations.length === 1, '半行之後仍能讀出既有數據');

// ── 10. 壓縮與淘汰 ──────────────────────────────────────────────────────
// 逐輪明細超過上限時必須真的淘汰（否則每次採樣都會整文件重寫），
// 但**累計總量必須精確**——即使這個會話沒有投影基線。
ledger = freshLedger({ resolveKey: () => 'group:100', maxLines: 20 });
for (let i = 0; i < 30; i += 1) {
  ledger.ingestEvent({ sessionId: 's1', event: evMsg(1000 + i, i + 1, 1, usage(10, 1, 0)), at: mon('20:00') });
}
const stats = ledger.stats();
assert(stats.samples <= 20, `逐輪明細被壓到上限內（實得 ${stats.samples}）`);
assert(stats.journalLines <= 40, `壓縮後磁盤行數受控（實得 ${stats.journalLines}）`);
const afterEvict = ledger.summary().totals;
const expectEvictCost = 30 * ((10 / 1e6) * 1 + (1 / 1e6) * 4);
assert(afterEvict.buckets.cacheMiss === 300, `淘汰後累計未命中輸入仍為 30×10=300（實得 ${afterEvict.buckets.cacheMiss}）`);
assert(afterEvict.buckets.output === 30, `淘汰後累計輸出仍為 30（實得 ${afterEvict.buckets.output}）`);
assert(near(afterEvict.cost, expectEvictCost, 1e-9), `淘汰後累計花費不變（實得 ${afterEvict.cost.toFixed(8)} 期望 ${expectEvictCost.toFixed(8)}）`);
assert(afterEvict.unattributedCost > 0, '被淘汰的回合歸入「未逐輪歸屬」而不是憑空消失');
const reloaded = createTokenLedger({ file: ledgerFile, priceTable: DEFAULT_PRICE_TABLE, resolveKey: () => 'group:100' });
assert(reloaded.stats().samples === stats.samples, '淘汰後重新載入不丟採樣');
assert(near(reloaded.summary().totals.cost, afterEvict.cost, 1e-9), '淘汰結果的累計花費可跨重啟復現');

// ── 10b. 讀取路徑是單遍索引：總量不隨採樣數二次膨脹 ─────────────────────
ledger = freshLedger({ resolveKey: () => 'group:100', maxLines: 5000 });
for (let turn = 1; turn <= 40; turn += 1) {
  for (let step = 1; step <= 5; step += 1) {
    ledger.ingestEvent({ sessionId: 's1', event: evMsg(turn * 100 + step, turn, step, usage(100, 10, 0)), at: mon('20:00') });
  }
}
const multi = ledger.summary();
assert(multi.conversations.length === 1 && multi.conversations[0].turns === 40,
  `40 輪 × 5 步聚合成 40 行逐輪明細（實得 ${multi.conversations[0]?.turns}）`);
assert(multi.totals.steps === 200, `步數統計正確（實得 ${multi.totals.steps}）`);
assert(multi.totals.buckets.cacheMiss === 40 * 5 * 100, '多輪多步累計正確');
const detail = ledger.conversation('group:100');
assert(detail.turns.length === 40 && detail.turns[0].turn === 40, '逐輪明細按回合倒序返回');

// ── 11. 走勢分桶（series） ───────────────────────────────────────────────
// 三條不能錯的性質：空桶補零（否則圖會撒謊）、桶的峰谷檔位、圖與數字自洽。
ledger = freshLedger({ resolveKey: () => 'group:100' });
const sBase = Date.parse('2026-03-02T09:00:00+08:00'); // 週一 09:00 = 高峰窗口起點
const sAt = sBase + 6 * 3600_000;                      // 觀察時刻
const emitAt = (ms, turn, step, u) => ledger.ingestEvent({
  sessionId: 's1',
  event: { seq: turn * 100 + step, time: ms, type: 'assistant/message', data: { turn, step, usage: u } },
  at: ms
});
// 09:30、09:45（高峰）各一筆；13:00（午休空閒）一筆；中間留出 3 小時空檔
const peak1 = sBase + 30 * 60_000;
const peak2 = sBase + 45 * 60_000;
const off1 = sBase + 4 * 3600_000;
emitAt(peak1, 1, 1, usage(1000, 100, 0));
emitAt(peak2, 1, 2, usage(1000, 100, 0));
emitAt(off1, 2, 1, usage(2000, 200, 0));

const ser = ledger.series({ hours: 6, at: sAt });
assert(ser.ok === true && Array.isArray(ser.buckets), 'series 返回桶數組');
assert(ser.bucketMs > 0 && ser.buckets.length > 0, `桶寬與桶數有效（${ser.bucketMs}ms × ${ser.buckets.length}）`);
assert(ser.buckets.length <= 48, `桶數不超過上限（實得 ${ser.buckets.length}）`);
assert(ser.buckets.every((b) => b.t % ser.bucketMs === 0), '桶邊界對齊到桶寬整數倍（刷新之間不漂移）');
// 窗口按桶對齊：覆蓋最近 hours 小時，起止最多各差一個桶（否則刷新時整條圖會抖）
assert(ser.from % ser.bucketMs === 0 && ser.to % ser.bucketMs === 0, '窗口起止也對齊到桶邊界');
assert(ser.to - ser.from >= 6 * 3600_000 && ser.to - ser.from < 6 * 3600_000 + ser.bucketMs,
  `窗口長度≈6 小時（實得 ${((ser.to - ser.from) / 3600_000).toFixed(2)}h）`);
assert(ser.buckets.filter((b) => b.cost === 0).length >= 3, '沒有調用的時段被補成 0 值桶（不會在圖上憑空消失）');
assert(ser.countedSamples === 3, `三筆採樣全部落入窗口（實得 ${ser.countedSamples}）`);

// 峰谷檔位：09:30/09:45 與 13:00 分別落在高峰與空閒
const tierAt = (ms) => ser.buckets.find((b) => ms >= b.t && ms < b.t + ser.bucketMs)?.tier;
assert(tierAt(peak1) === 'peak', '09:30（週一高峰）的桶標為 peak');
assert(tierAt(off1) === 'off', '13:00（午休空閒）的桶標為 off');
assert(ser.buckets.some((b) => b.tier === 'peak') && ser.buckets.some((b) => b.tier === 'off'),
  '空桶也有檔位（圖上能看出"這段時間本來就是 2 倍價"）');

// 合計：每筆按自己時刻的峰谷計價（高峰 2 倍）
const expectWindow = 2 * ((1000 / 1e6) * 2 + (100 / 1e6) * 8) + ((2000 / 1e6) * 1 + (200 / 1e6) * 4);
assert(near(ser.totals.cost, expectWindow, 1e-9),
  `窗口合計按各桶自身時刻的峰谷計價（實得 ${ser.totals.cost.toFixed(6)} 期望 ${expectWindow.toFixed(6)}）`);
assert(ser.totals.steps === 3 && ser.totals.turns === 2, `步數 3 / 輪次 2（實得 ${ser.totals.steps}/${ser.totals.turns}）`);
assert(ser.buckets.some((b) => b.t === peak1 - (peak1 % ser.bucketMs) || b.tier === 'peak'), '高峰桶確實存在');
assert(ser.busiest && tierAt(ser.busiest.t) === 'peak', '最貴的一格是高峰那一格');
assert(near(ser.buckets.reduce((s, b) => s + b.cost, 0), ser.totals.cost, 1e-12),
  '各桶花費之和 = 窗口合計（圖與數字自洽）');
assert(near(ser.buckets.reduce((s, b) => s + b.tokens, 0), ser.totals.tokens, 1e-9), 'token 同樣自洽');
assert(ser.offChartCost >= 0, '給出"時間軸之外"的花費，避免圖合計 ≠ 總花費引起誤解');

// 窗口大小決定桶寬；窗口外的採樣不計入
const wide = ledger.series({ hours: 24 * 30, at: sAt, maxBuckets: 48 });
assert(wide.bucketMs > ser.bucketMs, `更大的窗口用更粗的桶（${ser.bucketMs} → ${wide.bucketMs}）`);
assert(wide.buckets.length <= 48, '放大窗口後桶數仍受上限約束');
const emptyWindow = ledger.series({ hours: 1, at: sBase - 60 * 60 * 1000 });
assert(emptyWindow.countedSamples === 0, '採樣發生在窗口之後時不計入');
assert(emptyWindow.buckets.every((b) => b.cost === 0), '窗口內無用量時全為 0 桶');

// ── reset ───────────────────────────────────────────────────────────────
ledger.reset();
assert(ledger.summary().conversations.length === 0, 'reset 清空內存態');
assert(fs.readFileSync(ledgerFile, 'utf8') === '', 'reset 清空磁盤日誌');

// ── usageOfEvent ────────────────────────────────────────────────────────
assert(usageOfEvent({ type: 'assistant/message', data: { usage: { inputTokens: 1 } } })?.inputTokens === 1, 'usageOfEvent 優先取 data.usage');
assert(usageFromStream([{ usage: { inputTokens: 7 } }, { text: 'x' }])?.inputTokens === 7, 'usageFromStream 從流尾部找 usage');
assert(usageOfEvent({ type: 'tool/call', data: {} }) === undefined, '非 assistant 事件不產生 usage');

// ── 收尾 ────────────────────────────────────────────────────────────────
try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}

if (failed) {
  console.error('\n❌ token 賬本測試失敗');
  process.exit(1);
}
console.log('\n🎉 token 賬本 / 價目表測試通過');
