// Token 用量賬本：把 DSH 會話事件裡的 provider usage 落成「按會話 × 按回合」的可查明細，
// 並在讀取時用價目表折算成金額。
//
// 為什麼這樣設計（三條約束決定了實現形態）：
//
// 1. **權威總量來自 DSH 的 tokenUsage 投影，不來自橋接自己累加。**
//    `session/follow` 的 snapshot 幀帶 `projections.values.tokenUsage`，是**整條會話日誌**的
//    累計桶（含橋接啟動之前的歷史）。橋接只補「基線之後」的增量，所以總量是精確的，
//    不需要重放全部歷史。
//
// 2. **逐輪明細靠事件摺疊，且必須冪等。**
//    snapshot 幀的 `records` 是最多 maxMessages 條歷史事件，重連時會**重新下發**；
//    因此同一 (session, turn, step, retry) 的採樣必須「後到覆蓋先到」，而不是累加。
//    這與 DSH `dsh-token-meter` 的 tokenUsage 摺疊語義一致：
//      - `assistant/message` / `assistant/attempt` 帶 usage 時，同 (turn, step) 覆蓋上一次採樣；
//      - `llm/retry-started` 結束該覆蓋作用域，於是重試的第二次請求**另算一次**（retry 軸 +1）。
//
// 3. **不能把唯一副本放在會被重連清空的內存裡。**
//    `pumpMux` 的 finally 會清掉所有 per-turn Map（否則重連後回覆會重複累加）。
//    所以每條採樣一到就 append 到 JSONL 日誌，內存只是它的投影。
//
// 存儲：`state/token-usage.jsonl`，兩種行：
//   {"k":"base", t, sid, key, seq, model, provider, b:{cacheMiss,cacheHit,cacheWrite,output,reasoning}}
//   {"k":"turn", t, sid, key, seq, turn, step, retry, model, provider, b:{...}}
// 行數超過上限時按內存態重寫（自動去重 + 丟棄被覆蓋的舊採樣）。
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_PRICE_TABLE,
  ZERO_BUCKETS,
  addBuckets,
  costOfBuckets,
  isPeakAt,
  normalizeUsage,
  priceUsage,
  ratesAt,
  totalTokensOf
} from './model-prices.js';

/** 採樣鍵：同一回合同一步驟同一次重試只保留一條（後到覆蓋先到）。 */
function sampleKeyOf(sessionId, turn, step, retry) {
  return `${sessionId}|${turn}|${step}|${retry}`;
}

/**
 * 走勢圖的桶寬階梯（毫秒）與選擇規則。
 *
 * 導出給離線 fixture 複用：控制臺走勢圖的示例數據必須和生產用**同一套桶寬**，
 * 否則「近 7 天」在離線預覽裡和生產裡會是兩種粒度，預覽就失去意義了
 * （這類兩邊各寫一份常量的漂移，正是這次體檢裡反覆出現的問題）。
 */
export const BUCKET_LADDER_MS = [
  5 * 60 * 1000, 15 * 60 * 1000, 30 * 60 * 1000,
  60 * 60 * 1000, 2 * 60 * 60 * 1000, 3 * 60 * 60 * 1000,
  6 * 60 * 60 * 1000, 12 * 60 * 60 * 1000,
  24 * 60 * 60 * 1000, 2 * 24 * 60 * 60 * 1000, 7 * 24 * 60 * 60 * 1000
];

/** 在不超過 maxBuckets 的前提下選最細的桶。 */
export function pickBucketMs(windowMs, maxBuckets) {
  for (const candidate of BUCKET_LADDER_MS) {
    if (windowMs / candidate <= maxBuckets) return candidate;
  }
  return BUCKET_LADDER_MS[BUCKET_LADDER_MS.length - 1];
}

/**
 * 從 assistant stream 記錄裡取最後一個 usage 採樣。
 * 與 DSH `dsh-token-meter` 的 `lastAssistantStreamChunk(stream, 'usage')` 同義。
 */
export function usageFromStream(stream) {
  if (!Array.isArray(stream)) return undefined;
  for (let i = stream.length - 1; i >= 0; i -= 1) {
    const chunk = stream[i];
    if (chunk && typeof chunk === 'object' && chunk.usage !== undefined) return chunk.usage;
  }
  return undefined;
}

/**
 * 取一條會話事件攜帶的 provider usage（原始桶，未歸一化）。
 * 與 DSH `usageOf(event)` 一致：assistant/message 優先用 data.usage，
 * 否則回落到 assistant/attempt / assistant/message 的 stream 尾部採樣。
 */
export function usageOfEvent(event) {
  if (!event || typeof event !== 'object') return undefined;
  if (event.type === 'assistant/message' && event.data?.usage !== undefined) return event.data.usage;
  if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') return undefined;
  return usageFromStream(event.data?.stream);
}

/**
 * 建立一個 token 賬本。
 * @param {object} options
 * @param {string} options.file           JSONL 落盤路徑
 * @param {(msg: string, err?: unknown) => void} [options.log]
 * @param {object} [options.priceTable]   價目表（`resolvePriceTable()` 的結果）
 * @param {(sessionId: string) => (string|undefined)} [options.resolveKey] 運行期 sessionId → 會話 key 解析
 * @param {number} [options.maxLines]     日誌行數上限，超出即壓縮重寫
 * @param {() => number} [options.now]
 */
export function createTokenLedger({
  file,
  log = () => {},
  priceTable = DEFAULT_PRICE_TABLE,
  resolveKey,
  maxLines = 20000,
  now = () => Date.now()
} = {}) {
  if (typeof file !== 'string' || !file) throw new Error('createTokenLedger: file is required');

  /** sessionId -> 最新一條投影基線 */
  const baselines = new Map();
  /** sampleKey -> 採樣記錄 */
  const samples = new Map();
  /** sessionId -> { turn, step, retry, seq }：重試軸，用於區分同一步驟的多次計費請求 */
  const retryAxis = new Map();
  /** sessionId -> 最近一次見到的會話 key（會話退役後仍可歸屬到原 QQ 會話） */
  const sessionKeys = new Map();
  /** sessionId -> 被淘汰（只剩累計值、無法再拆到某一輪）的採樣彙總 */
  const evicted = new Map();
  let evictedDirty = false;
  /** sessionId -> 最近一次活動時間 */
  const sessionSeen = new Map();
  /** 落盤行數（含被覆蓋的舊採樣），用於決定何時壓縮 */
  let journalLines = 0;
  let lastIngestAt = 0;
  let lastCompactedAt = 0;
  let droppedLines = 0;

  function keyOf(sessionId) {
    let key;
    try {
      key = resolveKey?.(sessionId);
    } catch {
      key = undefined;
    }
    if (key) {
      sessionKeys.set(sessionId, key);
      return key;
    }
    return sessionKeys.get(sessionId);
  }

  // ── 載入 ────────────────────────────────────────────────────────────────
  function applyRecord(record, { fromDisk }) {
    if (!record || typeof record !== 'object') return false;
    const sid = record.sid;
    if (typeof sid !== 'string' || !sid) return false;
    if (record.key) sessionKeys.set(sid, record.key);
    const seq = Number.isFinite(Number(record.seq)) ? Number(record.seq) : -1;
    const t = Number.isFinite(Number(record.t)) ? Number(record.t) : 0;
    const buckets = normalizeUsage(record.b);

    // 被淘汰的逐輪採樣：只保留累計桶與花費，不保留回合歸屬。
    if (record.k === 'evict') {
      const prevEvicted = evicted.get(sid);
      if (prevEvicted && prevEvicted.dropped >= (Number(record.dropped) || 0)) return false;
      evicted.set(sid, {
        sessionId: sid,
        key: record.key,
        buckets,
        cost: Number(record.cost) || 0,
        byTier: {
          peak: Number(record.peak) || 0,
          off: Number(record.off) || 0
        },
        estimated: record.estimated === true,
        dropped: Number(record.dropped) || 0,
        maxSeq: Number.isFinite(Number(record.maxSeq)) ? Number(record.maxSeq) : -1
      });
      if (t > (sessionSeen.get(sid) ?? 0)) sessionSeen.set(sid, t);
      return true;
    }

    if (record.k === 'base') {
      const prev = baselines.get(sid);
      if (prev && prev.seq > seq) return false; // 舊基線不得覆蓋新基線
      baselines.set(sid, {
        sessionId: sid,
        key: record.key,
        seq,
        t,
        model: record.model,
        provider: record.provider,
        buckets
      });
      if (t > (sessionSeen.get(sid) ?? 0)) sessionSeen.set(sid, t);
      return true;
    }

    if (record.k === 'turn') {
      const turn = Number(record.turn);
      const step = Number(record.step);
      const retry = Number.isFinite(Number(record.retry)) ? Number(record.retry) : 0;
      if (!Number.isFinite(turn) || !Number.isFinite(step)) return false;
      const sk = sampleKeyOf(sid, turn, step, retry);
      const prev = samples.get(sk);
      // 冪等關鍵：只有 seq **嚴格更新**才允許覆蓋。
      // 相等 seq 只可能是同一條事件的重放（重連時 snapshot 會重發），
      // 若放行「相等 seq 覆蓋」，舊快照就能把新數據改小 —— 花費會憑空縮水。
      if (prev && seq >= 0 && prev.seq >= seq) return false;
      samples.set(sk, {
        sessionId: sid,
        key: record.key,
        seq,
        t,
        turn,
        step,
        retry,
        model: record.model,
        provider: record.provider,
        buckets
      });
      const axis = retryAxis.get(sid);
      if (!axis || axis.seq <= seq) retryAxis.set(sid, { turn, step, retry, seq });
      if (t > (sessionSeen.get(sid) ?? 0)) sessionSeen.set(sid, t);
      return true;
    }
    return false;
  }

  function load() {
    baselines.clear();
    samples.clear();
    retryAxis.clear();
    sessionKeys.clear();
    sessionSeen.clear();
    journalLines = 0;
    droppedLines = 0;
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch {
      return; // 首次運行：文件還不存在
    }
    const lines = raw.split('\n');
    for (const line of lines) {
      if (!line) continue;
      journalLines += 1;
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        droppedLines += 1; // 進程中斷留下的半行：跳過
        continue;
      }
      try {
        applyRecord(record, { fromDisk: true });
      } catch (error) {
        droppedLines += 1;
        log('token 賬本：丟棄無法應用的行', error?.message ?? error);
      }
    }
  }

  // ── 落盤 ────────────────────────────────────────────────────────────────
  function appendLine(record) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf8');
      journalLines += 1;
      return true;
    } catch (error) {
      log('token 賬本：寫入失敗', error?.message ?? error);
      return false;
    }
  }

  /**
   * 把內存態整體重寫回磁盤：順帶丟掉被覆蓋的舊採樣，控制文件體積。
   */
  function compact() {
    const out = [];
    for (const base of baselines.values()) {
      out.push({
        k: 'base', t: base.t, sid: base.sessionId, key: base.key, seq: base.seq,
        model: base.model, provider: base.provider, b: base.buckets
      });
    }
    for (const s of samples.values()) {
      out.push({
        k: 'turn', t: s.t, sid: s.sessionId, key: s.key, seq: s.seq,
        turn: s.turn, step: s.step, retry: s.retry,
        model: s.model, provider: s.provider, b: s.buckets
      });
    }
    for (const e of evicted.values()) {
      out.push({
        k: 'evict', t: sessionSeen.get(e.sessionId) ?? 0, sid: e.sessionId, key: e.key,
        b: e.buckets, cost: e.cost, peak: e.byTier.peak, off: e.byTier.off,
        estimated: e.estimated, dropped: e.dropped, maxSeq: Number(e.maxSeq) >= 0 ? Number(e.maxSeq) : -1
      });
    }
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.${Math.random().toString(16).slice(2, 10)}.tmp`;
      fs.writeFileSync(tmp, out.map((r) => `${JSON.stringify(r)}\n`).join(''), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, file);
      journalLines = out.length;
      evictedDirty = false;
      lastCompactedAt = now();
      return true;
    } catch (error) {
      log('token 賬本：壓縮失敗', error?.message ?? error);
      return false;
    }
  }

  /**
   * 淘汰最舊的逐輪採樣，把內存與磁盤都壓在 maxLines 條以內。
   *
   * 為什麼必須有淘汰：`compact()` 只是把內存態「重寫」一遍 —— 如果內存本身無限增長，
   * 那麼一旦條數越過上限，**之後每一條採樣**都會觸發一次整文件同步重寫（多 MB 的
   * JSONL 寫在 QQ 事件路徑上），而且內存會一直漲。所以壓縮必須真的丟東西。
   *
   * 關鍵：**丟明細不能丟總量**。被淘汰的採樣先把桶累加進 `evicted`（連同它自己那一次的
   * 計價結果），讀取時照樣算進權威累計；只是這些舊回合不再能拆到具體某一輪，控制臺會
   * 把它歸進「未逐輪歸屬」。這樣即使某個會話還沒有投影基線，總量也依然精確。
   */
  function evictOldestSamples() {
    const overflow = samples.size - maxLines;
    if (overflow <= 0) return 0;
    const ordered = [...samples.entries()].sort((a, b) => a[1].t - b[1].t);
    for (let i = 0; i < overflow; i += 1) {
      const [sampleId, sample] = ordered[i];
      samples.delete(sampleId);
      const acc = evicted.get(sample.sessionId) ?? {
        sessionId: sample.sessionId,
        key: sample.key,
        buckets: { ...ZERO_BUCKETS },
        cost: 0,
        byTier: { peak: 0, off: 0 },
        estimated: false,
        dropped: 0,
        // 被淘汰採樣裡最大的 seq：一旦更新的投影基線覆蓋到它，這些桶就已經包含在
        // 基線裡了，再相加就是重複計費（見 evictionCovered()）。
        maxSeq: -1
      };
      acc.buckets = addBuckets(acc.buckets, sample.buckets);
      const sampleSeq = Number(sample.seq);
      if (Number.isFinite(sampleSeq) && sampleSeq >= 0) {
        acc.maxSeq = Math.max(Number(acc.maxSeq) >= 0 ? Number(acc.maxSeq) : -1, sampleSeq);
      }
      const p = priceUsage(sample.buckets, { model: sample.model, at: sample.t || now(), table: priceTable });
      acc.cost += p.cost.total;
      acc.byTier[p.rates.tier] += p.cost.total;
      acc.estimated ||= p.rates.estimated;
      acc.dropped += 1;
      if (sample.key) acc.key = sample.key;
      evicted.set(sample.sessionId, acc);
      evictedDirty = true;
    }
    return overflow;
  }

  /**
   * 被淘汰的累計桶是否已經被更**新的投影基線**整塊覆蓋。
   *
   * 為什麼必須判斷：基線（session/follow 快照的 tokenUsage）本身就是"整條會話日誌"的
   * 權威累計，包含 seq <= asOfSeq 的全部事件；而淘汰桶沒有 seq，舊代碼無條件把它和基線
   * 相加 —— 一旦重連後拿到的基線覆蓋了被淘汰的採樣，這部分 token 與花費就被算了兩遍
   * （實測 +33%，且只有 reset() 能清掉）。
   */
  function evictionCovered(entry) {
    if (!entry) return false;
    const base = baselines.get(entry.sessionId);
    const maxSeq = Number(entry.maxSeq);
    if (!base || !Number.isFinite(maxSeq) || maxSeq < 0) return false;
    return Number(base.seq) >= maxSeq;
  }

  function maybeCompact() {
    if (journalLines <= maxLines && samples.size <= maxLines && !evictedDirty) return;
    const dropped = evictOldestSamples();
    if (dropped > 0) log(`token 賬本：逐輪明細超過 ${maxLines} 條，已淘汰最舊的 ${dropped} 條（累計總量不受影響）`);
    compact();
  }

  // ── 攝入 ────────────────────────────────────────────────────────────────

  /**
   * 攝入一條會話事件。
   * @param {object} args
   * @param {string} args.sessionId
   * @param {object} args.event       SessionEvent（含 seq/type/data）
   * @param {'live'|'snapshot'} [args.origin] 事件來源；僅用於統計，兩路都走同一套冪等摺疊
   * @param {number} [args.at]        事件時間（缺省用事件自帶的 time）
   * @param {string} [args.model]     實際模型（調用方按會話跟蹤；缺省嘗試從事件裡取）
   * @param {string} [args.provider]
   * @returns {boolean} 是否產生了新的賬本記錄
   */
  function ingestEvent({ sessionId, event, origin = 'live', at, model, provider } = {}) {
    if (typeof sessionId !== 'string' || !sessionId || !event || typeof event !== 'object') return false;
    // 時間優先取事件自帶的 `time`（Unix 毫秒，由 DSH 寫入），它決定峰谷檔位；
    // 取不到才回落到「收到時間」，避免機器時鐘/重放順序影響計價。
    const t = Number.isFinite(Number(at)) ? Number(at)
      : (Number.isFinite(Number(event.time)) ? Number(event.time) : now());
    const seq = Number.isFinite(Number(event.seq)) ? Number(event.seq) : -1;
    const eventModel = model ?? event.data?.model ?? event.data?.usage?.model;
    const eventProvider = provider ?? event.data?.provider;

    if (event.type === 'llm/retry-started') {
      const turn = Number(event.data?.turn);
      const step = Number(event.data?.step);
      if (!Number.isFinite(turn) || !Number.isFinite(step)) return false;
      const retry = Number.isFinite(Number(event.data?.retry)) ? Number(event.data.retry) : 1;
      const axis = retryAxis.get(sessionId);
      if (axis && axis.seq > seq) return false;
      retryAxis.set(sessionId, { turn, step, retry, seq });
      return false; // 軸本身不入賬
    }

    if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') return false;
    const raw = usageOfEvent(event);
    if (!raw) return false;
    const turn = Number(event.data?.turn);
    const step = Number(event.data?.step);
    if (!Number.isFinite(turn) || !Number.isFinite(step)) return false;
    const axis = retryAxis.get(sessionId);
    const retry = axis && axis.turn === turn && axis.step === step ? axis.retry : 0;
    const buckets = normalizeUsage(raw);
    if (totalTokensOf(buckets) === 0) return false;

    const key = keyOf(sessionId);
    const sk = sampleKeyOf(sessionId, turn, step, retry);
    const prev = samples.get(sk);
    if (prev && seq >= 0 && prev.seq >= seq) return false;

    const record = {
      k: 'turn', t, sid: sessionId, key, seq,
      turn, step, retry,
      model: eventModel ?? prev?.model,
      provider: eventProvider ?? prev?.provider,
      b: buckets
    };
    samples.set(sk, {
      sessionId, key, seq, t, turn, step, retry,
      model: record.model, provider: record.provider, buckets
    });
    if (t > (sessionSeen.get(sessionId) ?? 0)) sessionSeen.set(sessionId, t);
    lastIngestAt = now();
    appendLine(record);
    maybeCompact();
    return true;
  }

  /**
   * 攝入 `session/follow` snapshot 幀的投影基線（整條會話日誌的權威累計桶）。
   * 語義：基線與「seq 大於 baseline.seq 的採樣」相加才是會話總量。
   */
  function ingestBaseline({ sessionId, projection, at, model, provider } = {}) {
    if (typeof sessionId !== 'string' || !sessionId || !projection) return false;
    const values = projection.values ?? projection;
    const tokenUsage = values?.tokenUsage;
    if (!tokenUsage) return false;
    const seq = Number.isFinite(Number(projection.asOfSeq)) ? Number(projection.asOfSeq) : -1;
    const t = Number.isFinite(Number(at)) ? Number(at) : now();
    const buckets = normalizeUsage(tokenUsage);
    const prev = baselines.get(sessionId);
    if (prev && prev.seq > seq) return false;
    const key = keyOf(sessionId);
    const same = prev && prev.seq === seq
      && prev.buckets.cacheMiss === buckets.cacheMiss
      && prev.buckets.cacheHit === buckets.cacheHit
      && prev.buckets.cacheWrite === buckets.cacheWrite
      && prev.buckets.output === buckets.output;
    baselines.set(sessionId, { sessionId, key, seq, t, model, provider, buckets });
    if (t > (sessionSeen.get(sessionId) ?? 0)) sessionSeen.set(sessionId, t);
    // 內容與 seq 都沒變的重複基線（重連重發）不再落盤：否則每重連一次就多一行，
    // 而 follow 集合只會增長，日誌會被無意義地推大。
    if (same) return false;
    lastIngestAt = now();
    appendLine({
      k: 'base', t, sid: sessionId, key, seq,
      model, provider, b: buckets
    });
    // 基線也要參與壓縮判斷：重連風暴會在每個會話上各追加一行基線，
    // 只靠 ingestEvent 觸發壓縮的話，這些行可能永遠等不到一次壓縮。
    maybeCompact();
    return true;
  }

  /** 攝入 snapshot 的全部歷史記錄（逐輪明細回填）。 */
  function ingestSnapshotRecords({ sessionId, records, at } = {}) {
    if (!Array.isArray(records)) return 0;
    let n = 0;
    for (const entry of records) {
      const event = entry?.type === 'event' ? entry.event : entry;
      if (!event || typeof event !== 'object') continue;
      if (ingestEvent({ sessionId, event, origin: 'snapshot', at })) n += 1;
    }
    return n;
  }

  // ── 讀取 ────────────────────────────────────────────────────────────────

  /** 按 sessionId 取「基線 + 基線之後採樣」的權威桶。 */
  /**
   * 單遍索引：一次掃過所有采樣，算出每個會話需要的全部聚合量。
   *
   * 為什麼必須這麼寫：控制臺每 3 秒拉一次 `/api/tokens/summary`，而它跑在**和 QQ 事件
   * 同一個事件循環**裡。原先 summary 對每個會話都重掃一遍全部採樣（O(會話數 × 採樣數)，
   * 而且 sessionTotals/sessionCost/turnRows 各掃一遍 = 3 倍），幾千條採樣、幾十個會話
   * 就是百萬級迭代。這裡壓成單遍 O(採樣數)。
   *
   * 基線單獨計價（它沒有逐時明細，只能整體按快照時刻的峰谷算），並只把
   * `seq > 基線 seq` 的採樣算進「權威累計」，避免和基線重複計費。
   */
  function buildIndex() {
    const index = new Map();
    for (const s of samples.values()) {
      let entry = index.get(s.sessionId);
      if (!entry) {
        entry = {
          liveBuckets: { ...ZERO_BUCKETS },
          liveCost: 0,
          liveByTier: { peak: 0, off: 0 },
          allCost: 0,
          allByTier: { peak: 0, off: 0 },
          estimated: false,
          turns: new Map(),
          models: new Set()
        };
        index.set(s.sessionId, entry);
      }
      const base = baselines.get(s.sessionId);
      const isLive = !base || s.seq > base.seq;
      const p = priceUsage(s.buckets, { model: s.model, at: s.t || now(), table: priceTable });
      entry.estimated ||= p.rates.estimated;
      entry.allCost += p.cost.total;
      entry.allByTier[p.rates.tier] += p.cost.total;
      if (isLive) {
        entry.liveBuckets = addBuckets(entry.liveBuckets, s.buckets);
        entry.liveCost += p.cost.total;
        entry.liveByTier[p.rates.tier] += p.cost.total;
      }
      let row = entry.turns.get(s.turn);
      if (!row) {
        row = {
          sessionId: s.sessionId,
          key: s.key,
          turn: s.turn,
          steps: 0,
          attempts: 0,
          startedAt: s.t,
          endedAt: s.t,
          model: s.model,
          provider: s.provider,
          buckets: { ...ZERO_BUCKETS },
          cost: 0,
          tier: null
        };
        entry.turns.set(s.turn, row);
      }
      row.buckets = addBuckets(row.buckets, s.buckets);
      row.steps += 1;
      row.attempts += s.retry > 0 ? 1 : 0;
      if (s.t < row.startedAt) row.startedAt = s.t;
      if (s.t > row.endedAt) row.endedAt = s.t;
      if (s.model) { row.model = s.model; entry.models.add(s.model); }
      if (s.provider) row.provider = s.provider;
      row.cost += p.cost.total;
      row.tier = row.tier === null || row.tier === p.rates.tier ? p.rates.tier : 'mixed';
    }
    return index;
  }

  /** 把一個會話的索引項 + 投影基線合成「會話視圖」。 */
  function sessionView(key, sessionIds, index) {
    const view = {
      key,
      sessionIds,
      sessions: sessionIds.length,
      buckets: { ...ZERO_BUCKETS },
      cost: 0,
      unattributedCost: 0,
      attributedCost: 0,
      byTier: { peak: 0, off: 0 },
      turns: 0,
      steps: 0,
      estimated: false,
      lastAt: 0,
      firstAt: 0,
      models: []
    };
    const models = new Set();
    for (const sid of sessionIds) {
      const base = baselines.get(sid);
      const entry = index.get(sid) ?? null;
      const rawGone = evicted.get(sid) ?? null;
      const gone = evictionCovered(rawGone) ? null : rawGone;
      const liveBuckets = entry?.liveBuckets ?? { ...ZERO_BUCKETS };
      const cumulative = addBuckets(base?.buckets ?? ZERO_BUCKETS, gone?.buckets ?? ZERO_BUCKETS);
      const total = addBuckets(cumulative, liveBuckets);
      view.buckets = addBuckets(view.buckets, total);

      let cost = (entry?.liveCost ?? 0) + (gone?.cost ?? 0);
      view.byTier.peak += (entry?.liveByTier.peak ?? 0) + (gone?.byTier.peak ?? 0);
      view.byTier.off += (entry?.liveByTier.off ?? 0) + (gone?.byTier.off ?? 0);
      view.estimated ||= (entry?.estimated ?? false) || (gone?.estimated ?? false);
      if (base) {
        const p = priceUsage(base.buckets, { model: base.model, at: base.t || now(), table: priceTable });
        cost += p.cost.total;
        view.byTier[p.rates.tier] += p.cost.total;
        view.estimated ||= p.rates.estimated;
      }
      view.cost += cost;
      if (entry) {
        for (const model of entry.models) models.add(model);
        for (const row of entry.turns.values()) {
          view.steps += row.steps;
          if (!view.firstAt || row.startedAt < view.firstAt) view.firstAt = row.startedAt;
          if (row.endedAt > view.lastAt) view.lastAt = row.endedAt;
        }
        view.turns += entry.turns.size;
      }
      // 能拆到具體某一輪的花費 = 所有采樣的花費之和；差額是只剩累計值的歷史。
      const attributed = entry?.allCost ?? 0;
      view.attributedCost += attributed;
      view.unattributedCost += Math.max(0, cost - attributed);
    }
    view.models = [...models];
    for (const sid of sessionIds) {
      const t = sessionSeen.get(sid);
      if (t && t > view.lastAt) view.lastAt = t;
    }
    return view;
  }

  /** 某個會話的逐輪明細（新的在前）。 */
  function turnsOf(sessionIds, index) {
    const rows = [];
    for (const sid of sessionIds) {
      const entry = index.get(sid);
      if (entry) rows.push(...entry.turns.values());
    }
    rows.sort((a, b) => b.turn - a.turn || b.endedAt - a.endedAt);
    return rows;
  }

  /** 賬本里出現過的全部 sessionId（基線、採樣、被淘汰彙總、活動記錄四處的並集）。 */
  function allSessionIds() {
    const ids = new Set([...baselines.keys(), ...sessionSeen.keys(), ...evicted.keys()]);
    for (const s of samples.values()) ids.add(s.sessionId);
    return ids;
  }

  /** 彙總：全局 + 每個會話。 */
  function summary({ limit = 200 } = {}) {
    const index = buildIndex();
    const byKey = new Map();
    for (const sid of allSessionIds()) {
      const key = keyOf(sid) ?? (baselines.get(sid)?.key) ?? null;
      const bucketKey = key ?? `未歸屬:${sid.slice(0, 8)}`;
      if (!byKey.has(bucketKey)) byKey.set(bucketKey, []);
      byKey.get(bucketKey).push(sid);
    }
    const conversations = [];
    for (const [key, sids] of byKey) conversations.push(sessionView(key, sids, index));
    conversations.sort((a, b) => b.cost - a.cost || totalTokensOf(b.buckets) - totalTokensOf(a.buckets));

    const totals = {
      buckets: { ...ZERO_BUCKETS },
      cost: 0,
      attributedCost: 0,
      unattributedCost: 0,
      byTier: { peak: 0, off: 0 },
      turns: 0,
      steps: 0,
      conversations: conversations.length,
      estimated: false
    };
    for (const c of conversations) {
      totals.buckets = addBuckets(totals.buckets, c.buckets);
      totals.cost += c.cost;
      totals.attributedCost += c.attributedCost;
      totals.unattributedCost += c.unattributedCost;
      totals.byTier.peak += c.byTier.peak;
      totals.byTier.off += c.byTier.off;
      totals.turns += c.turns;
      totals.steps += c.steps;
      totals.estimated ||= c.estimated;
    }
    const totalTok = totalTokensOf(totals.buckets);
    const inputTok = totals.buckets.cacheMiss + totals.buckets.cacheHit + totals.buckets.cacheWrite;
    return {
      ok: true,
      generatedAt: now(),
      priceVersion: priceTable.version,
      currency: priceTable.currency,
      symbol: priceTable.symbol,
      nowTier: ratesAt(undefined, now(), priceTable),
      priceTable: {
        version: priceTable.version,
        currency: priceTable.currency,
        symbol: priceTable.symbol,
        unit: priceTable.unit,
        peakMultiplier: priceTable.peakMultiplier,
        peakWindows: priceTable.peakWindows,
        peakWeekdays: priceTable.peakWeekdays,
        holidayCount: (priceTable.holidays ?? []).length,
        models: Object.fromEntries(Object.entries(priceTable.models).map(([name, m]) => [name, { label: m.label, off: m.off }]))
      },
      totals: {
        ...totals,
        totalTokens: totalTok,
        inputTokens: inputTok,
        cacheHitRate: inputTok > 0 ? totals.buckets.cacheHit / inputTok : 0,
        avgCostPerTurn: totals.turns > 0 ? totals.cost / totals.turns : 0,
        avgCostPerStep: totals.steps > 0 ? totals.cost / totals.steps : 0
      },
      conversations: conversations.slice(0, Math.max(1, Math.min(500, Number(limit) || 200)))
    };
  }

  /** 單會話明細：彙總 + 逐輪（新的在前）。 */
  function conversation(key, { turnLimit = 200 } = {}) {
    if (typeof key !== 'string' || !key) return null;
    const sids = [];
    for (const sid of allSessionIds()) {
      if (keyOf(sid) === key) sids.push(sid);
    }
    if (!sids.length) return null;
    const index = buildIndex();
    const view = sessionView(key, sids, index);
    const rows = turnsOf(sids, index);
    return {
      ok: true,
      generatedAt: now(),
      currency: priceTable.currency,
      symbol: priceTable.symbol,
      ...view,
      turnLimit,
      turns: rows.slice(0, Math.max(1, Math.min(1000, Number(turnLimit) || 200)))
    };
  }

  /**
   * 按時間分桶的走勢數據（控制臺走勢圖用）。
   *
   * 三個刻意的設計：
   * 1. **單遍掃描**：控制臺每 3 秒拉一次，不能是 O(會話×採樣) 或多次遍歷。
   * 2. **空桶補零**：沒有調用的時段必須出現在圖裡（值為 0），否則"那段時間很安靜"
   *    會被畫成"那兩個小時之間什麼都沒有"，圖會撒謊。
   * 3. **桶的峰谷檔位**：桶裡只有一種檔位就用它；混了就標 `mixed`；**空桶按該時刻
   *    實際屬於高峰還是空閒來標** —— 這樣即使某段時間完全沒用量，圖上也能看出
   *    "這段時間本來就是 2 倍價"。
   * 桶寬階梯與選擇規則在模塊級（`BUCKET_LADDER_MS` / `pickBucketMs`），離線 fixture 複用同一份。
   */
  function series({ hours = 24, maxBuckets = 48, at } = {}) {
    const endAt = Number.isFinite(Number(at)) ? Number(at) : now();
    const windowHours = Math.min(24 * 90, Math.max(1, Number(hours) || 24));
    const windowMs = windowHours * 60 * 60 * 1000;
    const bucketMs = pickBucketMs(windowMs, Math.max(6, Math.min(120, Number(maxBuckets) || 48)));
    // 桶邊界對齊到 bucketMs 的整數倍，這樣刷新之間桶不會"漂移"。
    const end = Math.floor(endAt / bucketMs) * bucketMs + bucketMs;
    const start = end - Math.ceil(windowMs / bucketMs) * bucketMs;
    const count = Math.round((end - start) / bucketMs);

    const rows = [];
    for (let i = 0; i < count; i += 1) {
      const t = start + i * bucketMs;
      rows.push({
        t,
        cost: 0,
        tokens: 0,
        cacheMiss: 0,
        cacheHit: 0,
        cacheWrite: 0,
        output: 0,
        turns: 0,
        steps: 0,
        tier: null,
        keys: new Set()
      });
    }
    const totals = { cost: 0, tokens: 0, turns: 0, steps: 0 };
    let estimated = false;
    let countedSamples = 0;
    // 逐桶的「輪次」去重集合（鍵 = sessionId|turn）。
    // steps 數的是計費請求（同一回合的多個 step / 重試各算一條），turns 數的是真正的對話輪次；
    // 舊代碼把去重集合的鍵寫成 sampleKeyOf(sid, turn, step, retry) —— 那**正是 samples 的鍵**，
    // 遍歷 samples 時每個鍵天然唯一，去重永不命中，於是 row.turns 恆等於 row.steps：
    // 圖上標的「輪次」其實一直是「請求數」，且這層去重是純粹的死代碼。
    const turnSeen = new Set();
    const rowTurnSeen = rows.map(() => new Set());
    // 權威總額（含窗口之外）的三個組成部分，按 summary() 的同一口徑在**同一次遍歷**裡累加：
    //   ① 被淘汰採樣的累計（evicted）② 投影基線自身 ③ 仍然逐輪可拆、且沒被基線覆蓋的採樣（seq > 基線 seq）。
    // 非 live 採樣絕不能計入：基線已經包含了它的歷史，再算一次就是重複計費，offChartCost 會憑空變大。
    let ledgerCost = 0;
    let ledgerBuckets = { ...ZERO_BUCKETS };
    for (const e of evicted.values()) {
      if (evictionCovered(e)) continue; // 已被投影基線覆蓋：再加一次就是重複計費
      ledgerCost += Number(e.cost) || 0;
      ledgerBuckets = addBuckets(ledgerBuckets, e.buckets);
    }
    for (const base of baselines.values()) {
      // 與 sessionView() 同口徑：基線沒有逐時明細，按快照時刻（缺失時取當前）整體計價。
      ledgerCost += priceUsage(base.buckets, { model: base.model, at: base.t || now(), table: priceTable }).cost.total;
      ledgerBuckets = addBuckets(ledgerBuckets, base.buckets);
    }
    for (const s of samples.values()) {
      // 這條採樣的計價只算一次：窗口內的桶與窗口外的"總額"共用同一個 p。
      const p = priceUsage(s.buckets, { model: s.model, at: s.t || endAt, table: priceTable });
      const tokens = totalTokensOf(s.buckets);
      const base = baselines.get(s.sessionId);
      if (!base || s.seq > base.seq) {
        ledgerCost += p.cost.total;
        ledgerBuckets = addBuckets(ledgerBuckets, s.buckets);
      }
      if (s.t < start || s.t >= end) continue;
      const idx = Math.min(count - 1, Math.max(0, Math.floor((s.t - start) / bucketMs)));
      const row = rows[idx];
      row.cost += p.cost.total;
      row.tokens += tokens;
      row.cacheMiss += s.buckets.cacheMiss;
      row.cacheHit += s.buckets.cacheHit;
      row.cacheWrite += s.buckets.cacheWrite;
      row.output += s.buckets.output;
      row.steps += 1;
      row.tier = row.tier === null || row.tier === p.rates.tier ? p.rates.tier : 'mixed';
      row.keys.add(keyOf(s.sessionId) ?? s.key ?? null);
      const turnId = `${s.sessionId}|${s.turn}`;
      if (!rowTurnSeen[idx].has(turnId)) {
        rowTurnSeen[idx].add(turnId);
        row.turns += 1;
      }
      // 窗口級輪次：跨桶的同一回合只算一次（所以各桶 turns 之和 ≥ totals.turns）。
      if (!turnSeen.has(turnId)) {
        turnSeen.add(turnId);
        totals.turns += 1;
      }
      totals.cost += p.cost.total;
      totals.tokens += tokens;
      totals.steps += 1;
      estimated ||= p.rates.estimated;
      countedSamples += 1;
    }
    for (const row of rows) {
      // 空桶也要有檔位：用該時刻真實的峰谷歸屬，而不是留空。
      if (row.tier === null) row.tier = isPeakAt(row.t, priceTable) ? 'peak' : 'off';
      row.keys = [...row.keys].filter(Boolean);
    }

    let busiest = null;
    for (const row of rows) {
      if (row.cost <= 0) continue;
      if (!busiest || row.cost > busiest.cost) busiest = row;
    }
    // 時間軸之外的那部分（更早的回合 / 投影基線覆蓋的歷史）。
    //
    // 舊實現在這裡調 summary({ limit: 1 }) 只為拿一個總額 —— 那是又一次 buildIndex()（全量採樣、
    // 每條約一次 priceUsage、還建兩層 Map）加逐會話聚合，把控制臺每 3 秒輪詢一次的最熱端點成本
    // 直接翻倍，也違背了本函數頭「單遍掃描」的約定。現在用上面同一次遍歷累出的權威總額。
    const ledgerTokens = totalTokensOf(ledgerBuckets);
    return {
      ok: true,
      generatedAt: endAt,
      currency: priceTable.currency,
      symbol: priceTable.symbol,
      hours: windowHours,
      bucketMs,
      from: start,
      to: end,
      buckets: rows.map(({ keys, ...rest }) => ({ ...rest, keys })),
      totals,
      busiest: busiest ? { t: busiest.t, cost: busiest.cost, tokens: busiest.tokens } : null,
      estimated,
      countedSamples,
      // 時間軸之外的部分：圖上畫不出來，控制臺會單獨說明，避免"圖上加起來 ≠ 總花費"引起誤會。
      offChartCost: Math.max(0, ledgerCost - totals.cost),
      offChartTokens: Math.max(0, ledgerTokens - totals.tokens)
    };
  }

  /** 最近採樣流水（實時觀察用，按時間倒序）。 */
  function recent(limit = 50) {
    const n = Math.max(1, Math.min(500, Number(limit) || 50));
    const all = [...samples.values()].sort((a, b) => b.t - a.t);
    const out = [];
    for (const s of all.slice(0, n)) {
      const p = priceUsage(s.buckets, { model: s.model, at: s.t || now(), table: priceTable });
      out.push({
        time: s.t,
        key: keyOf(s.sessionId) ?? s.key ?? null,
        sessionId: s.sessionId,
        turn: s.turn,
        step: s.step,
        retry: s.retry,
        model: s.model ?? null,
        tokens: totalTokensOf(s.buckets),
        ...s.buckets,
        cost: p.cost.total,
        tier: p.rates.tier,
        estimated: p.rates.estimated
      });
    }
    return out;
  }

  function stats() {
    return {
      file,
      journalLines,
      maxLines,
      droppedLines,
      sessions: new Set([...baselines.keys(), ...sessionSeen.keys()]).size,
      baselines: baselines.size,
      samples: samples.size,
      lastIngestAt,
      lastCompactedAt,
      priceVersion: priceTable.version
    };
  }

  /** 清空賬本（控制臺手動重置）。 */
  function reset() {
    baselines.clear();
    samples.clear();
    retryAxis.clear();
    sessionKeys.clear();
    sessionSeen.clear();
    // 被淘汰採樣彙總是「權威累計」的一部分：漏清它，控制臺點完重置仍會報出舊花費，
    // 用戶以為沒清掉。更隱蔽的是 evictedDirty 若保持 true，下一次 maybeCompact() 會走
    // compact()，把內存裡這份 **已經被刪掉** 的 evicted 重新序列化回磁盤 ——
    // 「刪除」的總額在下一個採樣到來時原地復活，而且文件被寫壞成"重置前的量"。
    evicted.clear();
    evictedDirty = false;
    droppedLines = 0;
    lastCompactedAt = 0;
    journalLines = 0;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '', { encoding: 'utf8', mode: 0o600 });
    } catch (error) {
      log('token 賬本：重置失敗', error?.message ?? error);
    }
    lastIngestAt = 0;
  }

  load();

  return {
    ingestEvent,
    ingestBaseline,
    ingestSnapshotRecords,
    summary,
    conversation,
    series,
    recent,
    stats,
    reset,
    compact,
    hasSession: (sid) => baselines.has(sid) || sessionSeen.has(sid),
    file
  };
}
