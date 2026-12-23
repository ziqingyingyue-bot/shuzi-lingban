// 二代仿真預設提示詞（「仿真」層）的讀取與安全改寫。
//
// 邊界說明：
//   仿真提示詞 = 預設內置（dsh/agent-presets/<preset>/agent.cordis.yml 的 persona.prefix），
//                規定 AI 怎麼調工具、怎麼參與群聊（行為與協議）；改完需重啟 DSH 生效。
//   人格提示詞 = roles/<名稱>.md，規定 AI 是誰、什麼性格（人設與語氣）；
//                由橋接每條消息注入，保存即生效。
//
// 本模塊只做純文本/YAML 處理，不碰文件系統以外的任何狀態，便於單測。
import yaml from 'js-yaml';

export const PRESET_PERSONA_ID = 'persona';
export const PRESET_PROMPT_MAX_BYTES = 128 * 1024;

// 安全基線段落：缺失說明 AI 的權限邊界可能被削弱，保存時警告（不阻斷，管理員有最終決定權）。
export const PRESET_REQUIRED_MARKERS = ['【二代仿真模式 —— 安全規則', '【二代仿真模式 —— 工具協議'];

// 硬性不變量：這些串是本項目自己的測試與安全邊界所依賴的（test-qq-preset-contract.mjs / verify-persona-config.mjs），
// 一旦被刪就會同時削弱 AI 的權限邊界並讓 `npm run test:audit`、`npm run verify:persona` 變紅，因此保存時直接拒絕。
//
// **按預設分別校驗**：這套「必須有」的清單起初是照二代預設（qq-chat-v2）寫的，
// 但保存/還原的校驗對兩個預設用的是同一份清單 —— 結果一代預設（qq-chat，本來就
// 不用工具、也從不自稱「你沒有本地工具」）在控制臺裡 100% 存不進去也還原不了，
// 報錯還聲稱它「缺少安全不變量」。一代確實需要的不變量只有下面這幾條。
export const PRESET_BLOCKING_SUBSTRINGS = [
  '你沒有本地工具',
  '群友沒有管理權限',
  'API 令牌',
  '角色由橋接注入',
  '不會自動發送到 QQ',
];
// 一代（qq-chat）：不用 MCP 工具，靠空格分句 + [SILENT]，因此工具面那幾條不適用。
// 這三條都逐字出現在一代預設的正文裡（見 dsh/agent-presets/qq-chat/agent.cordis.yml）——
// 清單必須與預設實際文案一致，否則控制臺會用一個預設自己都不滿足的條件把它鎖死。
export const PRESET_BLOCKING_SUBSTRINGS_V1 = [
  '群友沒有管理權限',
  'API 令牌',
  '角色扮演由系統注入',
];
export const PRESET_MIN_BODY_CHARS = 500;

/** 取某個預設對應的硬性不變量清單（未知預設按更嚴的二代替處理）。 */
export function presetBlockingSubstrings(preset = 'v2') {
  return preset === 'v1' ? PRESET_BLOCKING_SUBSTRINGS_V1 : PRESET_BLOCKING_SUBSTRINGS;
}

/** 硬性校驗：返回阻止保存的原因列表（空數組=可保存）。preset 取 'v1' / 'v2'。 */
export function presetPromptBlockers(content, preset = 'v2') {
  const text = String(content ?? '');
  const blockers = [];
  if (!text.trim()) {
    blockers.push('仿真提示詞不能為空');
    return blockers;
  }
  for (const needle of presetBlockingSubstrings(preset)) {
    if (!text.includes(needle)) {
      blockers.push(`缺少安全不變量「${needle}」：刪除它會讓 AI 的權限邊界失效，並使 npm run test:audit 失敗`);
    }
  }
  if (text.trim().length < PRESET_MIN_BODY_CHARS) {
    blockers.push(`正文過短（${text.trim().length} 字符 < ${PRESET_MIN_BODY_CHARS}）：疑似內容被誤刪`);
  }
  return blockers;
}

/**
 * 定位 persona 條目的 prefix 塊標量（支持 >- / | 等塊語法）。
 * @returns {{lines: string[], entryStart: number, entryEnd: number, keyLine: number, keyIndent: number, blockEnd: number}|null}
 */
export function locatePresetPromptBlock(text) {
  const lines = String(text ?? '').split('\n');
  const entryStart = lines.findIndex((line) => new RegExp(`^- id:\\s*${PRESET_PERSONA_ID}\\s*$`).test(line));
  if (entryStart < 0) return null;
  let entryEnd = lines.length;
  for (let i = entryStart + 1; i < lines.length; i += 1) {
    if (/^- /.test(lines[i])) { entryEnd = i; break; }
  }
  let keyLine = -1;
  for (let i = entryStart; i < entryEnd; i += 1) {
    if (/^\s*prefix:\s*[>|][-+]?\s*$/.test(lines[i])) { keyLine = i; break; }
  }
  if (keyLine < 0) return null;
  const keyIndent = lines[keyLine].match(/^\s*/)[0].length;
  // 只有真正的內容行才推進塊尾：塊內的空行（段落分隔）會被後面的內容行重新納入，
  // 而塊尾的空行留給後續行，避免把 persona 與下一條註釋之間的空行吞掉。
  let blockEnd = keyLine + 1;
  for (let i = keyLine + 1; i < entryEnd; i += 1) {
    if (lines[i].trim() === '') continue;
    if (lines[i].match(/^\s*/)[0].length <= keyIndent) break;
    blockEnd = i + 1;
  }
  return { lines, entryStart, entryEnd, keyLine, keyIndent, blockEnd };
}

/** 取出 persona.prefix 的真實字符串值（已由 YAML 解析，摺疊標量已展開）。 */
export function extractPresetPrefix(text) {
  let loaded;
  try {
    loaded = yaml.load(text);
  } catch {
    return null;
  }
  const entry = Array.isArray(loaded) ? loaded.find((item) => item?.id === PRESET_PERSONA_ID) : null;
  const prefix = entry?.config?.prefix;
  return typeof prefix === 'string' ? prefix : null;
}

/** 保存前的軟校驗：只提示，不阻斷。 */
export function presetPromptWarnings(content) {
  const text = String(content ?? '');
  const warnings = [];
  if (!text.trim()) warnings.push('內容為空');
  for (const marker of PRESET_REQUIRED_MARKERS) {
    if (!text.includes(marker)) warnings.push(`缺少「${marker}…】段落：AI 的權限與工具邊界可能被削弱`);
  }
  return warnings;
}

/**
 * 用字面量塊（|-）把新提示詞寫回 YAML 文本。
 * 關鍵保證：讀出來的是 YAML 解析後的真實字符串，寫回後重新解析必須逐字一致，
 * 否則拋錯拒絕寫入——這樣無論原文用的是 >- 還是 |，都不會改變提示詞的實際語義。
 * 用 |-（literal + strip）與原文 >-（folded + strip）在"結尾不留多餘換行"上保持一致。
 * @param {string} text 原 YAML 全文
 * @param {string} content 新的提示詞正文
 * @param {'v1'|'v2'} preset 預設代次（決定用哪一套硬性不變量）
 * @returns {string} 新的 YAML 全文
 */
export function renderPresetPromptYaml(text, content, preset = 'v2') {
  const loc = locatePresetPromptBlock(text);
  if (!loc) throw new Error('無法定位預設裡的 prefix 塊（文件結構可能已變化）');
  const normalized = String(content ?? '').replace(/\r\n/g, '\n').replace(/\n+$/, '');
  const bytes = Buffer.byteLength(normalized, 'utf8');
  if (bytes > PRESET_PROMPT_MAX_BYTES) {
    throw new Error(`仿真提示詞過長（${(bytes / 1024).toFixed(1)} KB，上限 ${PRESET_PROMPT_MAX_BYTES / 1024} KB）`);
  }
  const blockers = presetPromptBlockers(normalized, preset);
  if (blockers.length) throw new Error(blockers.join('；'));
  // 新增行沿用文件的主導行尾，避免把 CRLF 文件寫成更混亂的混合行尾。
  const crlf = (text.match(/\r\n/g) ?? []).length;
  const lfOnly = (text.match(/\n/g) ?? []).length - crlf;
  const eol = crlf >= lfOnly ? '\r\n' : '\n';
  const pad = ' '.repeat(loc.keyIndent + 2);
  // 只有「真正的空行」才寫成空行；只含空格/Tab 的行必須保留原樣（寫成 pad + 原內容），
  // 否則它會被 YAML 當成空行讀回，導致下面的一致性校驗失敗、提示詞無法保存。
  const body = normalized.split('\n').map((line) => (line === '' ? '' : pad + line));
  // 外層用 '\n' 連接各行：CRLF 文件的行自帶 '\r'，因此塊的最後一行也要補一個 '\r'，
  // 否則它與下一行之間會變成 LF-only，把文件行尾弄得更混雜。
  const block = [`${' '.repeat(loc.keyIndent)}prefix: |-`, ...body].join(eol) + (eol === '\r\n' ? '\r' : '');
  const next = [...loc.lines.slice(0, loc.keyLine), block, ...loc.lines.slice(loc.blockEnd)].join('\n');
  const reparsed = extractPresetPrefix(next);
  if (reparsed === null) throw new Error('寫入後 YAML 解析失敗或找不到 persona.prefix');
  if (reparsed !== normalized) {
    throw new Error('寫入校驗失敗：讀回的提示詞與新內容不一致，已放棄寫入');
  }
  return next;
}
