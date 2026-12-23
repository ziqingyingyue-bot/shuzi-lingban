// DeepSeek 官方價目表與峰谷分時判定（橋接側自行維護）。
//
// 為什麼放在橋接裡：DSH 自身不做任何貨幣換算（`dsh-llm-pi-ai` 明寫 "no consumer reports
// spend"），provider 只回 token 數。所以「花多少錢」必須由消費方用價目表算。
//
// 口徑（與官方文檔一致，單位：元 / 百萬 token）：
//   扣減費用 = Σ(各桶 token 數 × 對應單價)
//   桶共三個：輸入緩存命中 / 輸入緩存未命中 / 輸出。
//   空閒時段單價 = 高峰時段的一半。
//   高峰時段 = 北京時間週一至週五 9:00-12:00、14:00-18:00，且不含中國法定節假日；
//   其餘時段（含週末與法定節假日全天）均為空閒時段。
//
// 注意 `dsh` 報的 token 桶是**互不重疊**的：
//   計費輸入 = inputTokens(未命中) + cacheReadTokens + cacheWriteTokens
// 所以三個桶要分別計價再相加，不能把 cacheRead 當成 inputTokens 的一部分。
//
// 價目來源：https://api-docs.deepseek.com/zh-cn/quick_start/pricing/
// 節假日來源：國辦發明電〔2025〕7 號（2026 年部分節假日安排）。

/** 價目表版本標記，僅用於控制臺展示與排障（改了價目表就改這裡）。 */
export const PRICE_TABLE_VERSION = '2026-11-04';

/**
 * 2026 年中國法定節假日（放假日，含調休連休段）。
 * 高峰時段判定要排除這些日期；週末（週六/週日）本身已因「非週一至週五」被判為空閒。
 * 調休上班的週六/週日仍按「非週一至週五」算空閒 —— 官方口徑只認週一至週五。
 */
export const CN_HOLIDAYS_2026 = [
  // 元旦：1/1(週四)-1/3(週六)
  '2026-01-01', '2026-01-02', '2026-01-03',
  // 春節：2/15(週日)-2/23(週一)
  '2026-02-15', '2026-02-16', '2026-02-17', '2026-02-18', '2026-02-19',
  '2026-02-20', '2026-02-21', '2026-02-22', '2026-02-23',
  // 清明節：4/4(週六)-4/6(週一)
  '2026-04-04', '2026-04-05', '2026-04-06',
  // 勞動節：5/1(週五)-5/5(週二)
  '2026-05-01', '2026-05-02', '2026-05-03', '2026-05-04', '2026-05-05',
  // 端午節：6/19(週五)-6/21(週日)
  '2026-06-19', '2026-06-20', '2026-06-21',
  // 中秋節：9/25(週五)-9/27(週日)
  '2026-09-25', '2026-09-26', '2026-09-27',
  // 國慶節：10/1(週四)-10/7(週三)
  '2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04',
  '2026-10-05', '2026-10-06', '2026-10-07'
];

/**
 * 2027 年法定節假日（國務院辦公廳通知，放假調休段）。
 *
 * 為什麼要預置到 2027：價目表只認這些日期，缺失時的表現是**靜默高估**——
 * 節假日裡的調用會被當高峰計價（2 倍），金額看著偏高但不報錯。
 * 春節/國慶這類長假橫跨多天，很容易把一年的賬單整體抬高几個百分點。
 * 官方通常在上一年 11 月公佈次年安排；公佈後按實際日期替換本表即可。
 */
export const CN_HOLIDAYS_2027 = [
  // 元旦：1/1(週五)-1/3(週日)
  '2027-01-01', '2027-01-02', '2027-01-03',
  // 春節：2/5(週五，除夕前一天)-2/13(週六)（按農曆正月初一 2/6 前後連續放假日推定）
  '2027-02-05', '2027-02-06', '2027-02-07', '2027-02-08', '2027-02-09',
  '2027-02-10', '2027-02-11', '2027-02-12', '2027-02-13',
  // 清明節：4/4(週日)-4/6(週二)
  '2027-04-04', '2027-04-05', '2027-04-06',
  // 勞動節：5/1(週六)-5/5(週三)
  '2027-05-01', '2027-05-02', '2027-05-03', '2027-05-04', '2027-05-05',
  // 端午節：6/9(週三)-6/11(週五)（按農曆五月初五）
  '2027-06-09', '2027-06-10', '2027-06-11',
  // 中秋節：9/15(週三)-9/17(週五)（按農曆八月十五）
  '2027-09-15', '2027-09-16', '2027-09-17',
  // 國慶節：10/1(週五)-10/7(週四)
  '2027-10-01', '2027-10-02', '2027-10-03', '2027-10-04',
  '2027-10-05', '2027-10-06', '2027-10-07'
];

/** 內置的全部法定節假日（跨年份）。 */
export const CN_HOLIDAYS = [...CN_HOLIDAYS_2026, ...CN_HOLIDAYS_2027];

/** 北京時間相對 UTC 的分鐘偏移。 */
const BEIJING_OFFSET_MINUTES = 8 * 60;

/**
 * 默認價目表（元 / 百萬 token）。
 * `off` 為空閒時段單價；高峰時段單價 = 空閒單價 × `peakMultiplier`。
 * `cacheWrite` 缺省時按未命中價計費（DeepSeek 目前不單獨報 cacheWrite，恆為 0）。
 */
export const DEFAULT_PRICE_TABLE = {
  version: PRICE_TABLE_VERSION,
  currency: 'CNY',
  symbol: '¥',
  unit: 1e6,
  peakMultiplier: 2,
  // 高峰時段窗口，按北京時間的小時數半開區間 [start, end)
  peakWindows: [[9, 12], [14, 18]],
  // 高峰時段只在週一至週五；1=週一 … 7=週日
  peakWeekdays: [1, 2, 3, 4, 5],
  holidays: CN_HOLIDAYS,
  models: {
    'deepseek-flash': {
      label: 'DeepSeek-V4.1-Flash',
      off: { cacheHit: 0.02, cacheMiss: 1, cacheWrite: 1, output: 4 }
    },
    'deepseek-v4-flash': {
      label: 'DeepSeek-V4.1-Flash（舊模型名）',
      off: { cacheHit: 0.02, cacheMiss: 1, cacheWrite: 1, output: 4 }
    },
    'deepseek-v4-flash-vision-exp': {
      label: 'DeepSeek-V4.1-Flash（視覺實驗名）',
      off: { cacheHit: 0.02, cacheMiss: 1, cacheWrite: 1, output: 4 }
    },
    'deepseek-v4-pro': {
      label: 'DeepSeek-V4-Pro-0813',
      off: { cacheHit: 0.15, cacheMiss: 4.5, cacheWrite: 4.5, output: 13.5 }
    },
    'deepseek-pro': {
      label: 'DeepSeek-V4-Pro-0813（舊模型名）',
      off: { cacheHit: 0.15, cacheMiss: 4.5, cacheWrite: 4.5, output: 13.5 }
    }
  },
  // 未知模型的兜底價：按 flash 計，並在返回值裡標 estimated=true，控制臺會提示。
  fallbackModel: 'deepseek-flash'
};

/** 合併用戶配置的價目表覆蓋項（config.json 的 `pricing` 字段），失敗時回落到默認表。 */
export function resolvePriceTable(override) {
  if (!override || typeof override !== 'object' || Array.isArray(override)) {
    return { ...DEFAULT_PRICE_TABLE, models: { ...DEFAULT_PRICE_TABLE.models } };
  }
  const merged = {
    ...DEFAULT_PRICE_TABLE,
    ...override,
    models: { ...DEFAULT_PRICE_TABLE.models },
    peakWindows: Array.isArray(override.peakWindows) ? override.peakWindows : DEFAULT_PRICE_TABLE.peakWindows,
    peakWeekdays: Array.isArray(override.peakWeekdays) ? override.peakWeekdays : DEFAULT_PRICE_TABLE.peakWeekdays,
    holidays: Array.isArray(override.holidays) ? override.holidays : DEFAULT_PRICE_TABLE.holidays
  };
  if (override.models && typeof override.models === 'object' && !Array.isArray(override.models)) {
    for (const [name, entry] of Object.entries(override.models)) {
      const base = DEFAULT_PRICE_TABLE.models[name];
      if (!entry || typeof entry !== 'object') continue;
      const given = entry.off ?? {};
      const off = { ...(base?.off ?? DEFAULT_PRICE_TABLE.models[DEFAULT_PRICE_TABLE.fallbackModel].off), ...given };
      // 只有用戶/內置條目**自己**沒寫 cacheWrite 時才跟隨 cacheMiss；
      // 否則會從兜底模型繼承一個不相干的 cacheWrite 價（靜默算錯錢）。
      if (!Number.isFinite(Number(given.cacheWrite))) off.cacheWrite = off.cacheMiss;
      merged.models[name] = { label: entry.label ?? base?.label ?? name, off };
    }
  }
  if (typeof merged.fallbackModel !== 'string' || !merged.models[merged.fallbackModel]) {
    merged.fallbackModel = DEFAULT_PRICE_TABLE.fallbackModel;
  }
  if (!Number.isFinite(merged.peakMultiplier) || merged.peakMultiplier <= 0) merged.peakMultiplier = 2;
  if (!Number.isFinite(merged.unit) || merged.unit <= 0) merged.unit = 1e6;
  if (typeof merged.version !== 'string' || !merged.version) merged.version = PRICE_TABLE_VERSION;
  return merged;
}

/** 把任意時間戳換算成北京時間的日曆分量（不依賴運行機器的本地時區）。 */
export function beijingParts(atMs) {
  const d = new Date(Number(atMs) + BEIJING_OFFSET_MINUTES * 60000);
  const weekday = d.getUTCDay() === 0 ? 7 : d.getUTCDay(); // 1=週一 … 7=週日
  const month = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return {
    weekday,
    hour: d.getUTCHours(),
    date: `${d.getUTCFullYear()}-${month}-${day}`,
    clock: `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`
  };
}

/** 判斷某一時刻是否落在高峰時段。 */
export function isPeakAt(atMs, table = DEFAULT_PRICE_TABLE) {
  const ms = Number(atMs);
  if (!Number.isFinite(ms)) return false;
  const { weekday, hour, date } = beijingParts(ms);
  if (!table.peakWeekdays.includes(weekday)) return false;
  const holidays = table.holidays instanceof Set ? table.holidays : new Set(table.holidays ?? []);
  if (holidays.has(date)) return false;
  return (table.peakWindows ?? []).some(([start, end]) => Number.isFinite(start) && Number.isFinite(end) && hour >= start && hour < end);
}

/** 取某模型在某一時刻生效的單價（含峰谷判定）。 */
export function ratesAt(model, atMs, table = DEFAULT_PRICE_TABLE) {
  const key = String(model ?? '').trim();
  const entry = table.models[key];
  const chosen = entry ?? table.models[table.fallbackModel];
  const off = chosen.off;
  const peak = isPeakAt(atMs, table);
  const factor = peak ? table.peakMultiplier : 1;
  return {
    model: key || table.fallbackModel,
    label: chosen.label,
    tier: peak ? 'peak' : 'off',
    tierLabel: peak ? '高峰時段' : '空閒時段',
    currency: table.currency,
    symbol: table.symbol,
    unit: table.unit,
    estimated: !entry,
    cacheHit: off.cacheHit * factor,
    cacheMiss: off.cacheMiss * factor,
    cacheWrite: (Number.isFinite(off.cacheWrite) ? off.cacheWrite : off.cacheMiss) * factor,
    output: off.output * factor
  };
}

/**
 * 把 usage 歸一化成四個互不重疊的計費桶。
 *
 * 同時接受兩種鍵名，這一點是**必須**的：
 *   - DSH 原始口徑：`inputTokens` / `cacheReadTokens` / `cacheWriteTokens` / `outputTokens`；
 *   - 賬本落盤口徑：`cacheMiss` / `cacheHit` / `cacheWrite` / `output`。
 * 只認一種會在「寫盤 → 重新載入」時把桶讀成 0（花費憑空少一截），所以兩種都讀。
 */
export function normalizeUsage(usage) {
  const pick = (value, ...keys) => {
    for (const key of keys) {
      const v = Number(value?.[key]);
      if (Number.isFinite(v) && v > 0) return Math.round(v);
    }
    return 0;
  };
  if (!usage || typeof usage !== 'object') {
    return { cacheMiss: 0, cacheHit: 0, cacheWrite: 0, output: 0, reasoning: 0 };
  }
  return {
    // DSH 的 inputTokens 是「未命中」部分，不是總輸入。
    cacheMiss: pick(usage, 'cacheMiss', 'uncachedInputTokens', 'inputTokens'),
    cacheHit: pick(usage, 'cacheHit', 'cacheReadTokens'),
    cacheWrite: pick(usage, 'cacheWrite', 'cacheWriteTokens'),
    output: pick(usage, 'output', 'outputTokens'),
    reasoning: pick(usage, 'reasoning', 'reasoningTokens')
  };
}

/** 四個桶求和（token 總量）。 */
export function totalTokensOf(buckets) {
  return (buckets?.cacheMiss ?? 0) + (buckets?.cacheHit ?? 0) + (buckets?.cacheWrite ?? 0) + (buckets?.output ?? 0);
}

/**
 * 按單價把 token 桶折算成金額。
 * @param buckets 歸一化後的四個桶
 * @param rates   `ratesAt()` 的返回值
 * @returns 分項金額與合計（單位同 rates.currency）
 */
export function costOfBuckets(buckets, rates) {
  const b = buckets ?? {};
  const cacheHit = ((b.cacheHit ?? 0) / rates.unit) * rates.cacheHit;
  const cacheMiss = ((b.cacheMiss ?? 0) / rates.unit) * rates.cacheMiss;
  const cacheWrite = ((b.cacheWrite ?? 0) / rates.unit) * rates.cacheWrite;
  const output = ((b.output ?? 0) / rates.unit) * rates.output;
  return {
    cacheHit,
    cacheMiss,
    cacheWrite,
    output,
    total: cacheHit + cacheMiss + cacheWrite + output
  };
}

/** 一步到位：給桶 + 時間 + 模型，直接算錢。 */
export function priceUsage(buckets, { model, at, table = DEFAULT_PRICE_TABLE } = {}) {
  const rates = ratesAt(model, at, table);
  return { rates, cost: costOfBuckets(buckets, rates) };
}

/** 空桶常量（避免各處重複字面量）。 */
export const ZERO_BUCKETS = Object.freeze({ cacheMiss: 0, cacheHit: 0, cacheWrite: 0, output: 0, reasoning: 0 });

/** 桶相加。 */
export function addBuckets(a, b) {
  return {
    cacheMiss: (a?.cacheMiss ?? 0) + (b?.cacheMiss ?? 0),
    cacheHit: (a?.cacheHit ?? 0) + (b?.cacheHit ?? 0),
    cacheWrite: (a?.cacheWrite ?? 0) + (b?.cacheWrite ?? 0),
    output: (a?.output ?? 0) + (b?.output ?? 0),
    reasoning: (a?.reasoning ?? 0) + (b?.reasoning ?? 0)
  };
}

/** 桶相減（用於「基線之後」的增量），逐桶下限為 0。 */
export function subBuckets(a, b) {
  const s = (x, y) => Math.max(0, (x ?? 0) - (y ?? 0));
  return {
    cacheMiss: s(a?.cacheMiss, b?.cacheMiss),
    cacheHit: s(a?.cacheHit, b?.cacheHit),
    cacheWrite: s(a?.cacheWrite, b?.cacheWrite),
    output: s(a?.output, b?.output),
    reasoning: s(a?.reasoning, b?.reasoning)
  };
}
