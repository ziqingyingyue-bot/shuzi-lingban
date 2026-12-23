// 共享的敏感信息審計正則：橋接回復、MCP 發送、審批/提問文本等統一使用，避免兩處維護不一致。
// 攔截本機路徑/憑據特徵；憑據關鍵詞需帶賦值關係才判定，避免誤傷正常聊天。
// UNC 的主機/共享名之間只有一個反斜槓；JSON 鍵名可能帶引號。
// 這是內容審計的啟發式規則，不能代替會話權限控制或對已知令牌的精確攔截。
//
// 兩道內容閘門是**有意互補**的，不是重複實現：
//   ① 這裡（啟發式）：抓"長得像路徑 / 像憑據賦值"的文本，任何一條出站文本都能過；
//   ② KNOWN_AGENT_TOKENS 精確名單（bridge.js）：抓**已知的**會話令牌原文，
//      覆蓋 onebotSend / redactKnownTokensOnly 這類刻意不跑 SENSITIVE_RE 的發送路徑。
// 為什麼第二條不可省：32 位十六進制的裸會話令牌**不匹配**下面的正則（它既不是路徑，
// 也沒有 token= 這種賦值形態），只有精確名單能攔住它。
// 反過來，**不要**為了讓這條正則"順帶"覆蓋裸 32-hex 而往裡加 [0-9a-f]{32}：
// 表情 md5、圖片 URL、消息裡的十六進制串本身就是 32-hex，加進去會把正常的表情包與消息
// 整條攔掉/打碼（誤傷面遠大於收益）。要收緊令牌洩漏，請走精確名單那條路。
//
// ── 偽裝歸一化（為什麼需要）────────────────────────────────────────────────
//
// 上面那條正則是**逐字匹配**的，而攻擊者只需要讓文本"看起來一樣、字節不同"就能繞過：
//
//   `C:\Users\…`  →  `C：＼Users＼…`（全角冒號 + 全角反斜槓，NFKC 歸一後相同）
//   `C:\Users\…`  →  `C:` + U+200B + `\Users\…`（零寬空格，肉眼不可見）
//   `token=abc`   →  base64(`token=abc`)（整段編碼）
//
// 因此判定前先把文本**歸一化成若干等價形式**，逐一看是否命中：
//   · 規範形式：NFKC 歸一 + 剝掉零寬/雙向控制字符；
//   · 緊湊形式：再吃掉空白與 `.` `_` `-`（`t o k e n = a b c` / `to-ken=abc`）；
//   · base64 解碼形式：對看起來是 base64 的片段**嘗試解碼**，解碼結果同樣過一遍。
//     只接受"能嚴格往返"的候選（重新編碼後與原文一致）與合法 UTF-8，
//     避免把隨機的十六進制串誤當 base64 而誤傷正常消息。
//
// 注意：歸一化只影響**判定**，不改寫要發送的原文（脫敏仍在原文上做替換）。

/** NFKC 歸一 + 剝掉零寬與雙向控制字符。 */
export function normalizeSensitiveText(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .replace(/[\u00ad\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g, '');
}

/** 生成一份文本的等價形式集合，供逐條判定。 */
export function sensitiveTextForms(value) {
  const canonical = normalizeSensitiveText(value);
  const compact = (text) => text.replace(/[\s._-]+/g, '');
  const forms = new Set([canonical, compact(canonical)]);
  // 只解碼"看起來像 base64"的片段，且要求嚴格往返 —— 否則隨機十六進制串會被誤判。
  for (const form of [...forms]) {
    for (const match of form.matchAll(/[A-Za-z0-9+/_-]{16,}={0,2}/g)) {
      const raw = match[0].replace(/-/g, '+').replace(/_/g, '/');
      const padded = raw.replace(/=+$/, '');
      if (padded.length % 4 === 1) continue;
      const buffer = Buffer.from(padded, 'base64');
      if (buffer.length === 0) continue;
      if (buffer.toString('base64').replace(/=+$/, '') !== padded) continue; // 非嚴格 base64
      const decoded = buffer.toString('utf8');
      if (!Buffer.from(decoded, 'utf8').equals(buffer)) continue;           // 非合法 UTF-8
      const text = normalizeSensitiveText(decoded);
      forms.add(text);
      forms.add(compact(text));
    }
  }
  return [...forms];
}

const BASE_SENSITIVE_RE = /((?<![A-Za-z0-9])[A-Za-z]:[\\/][^\s"'<>|]+|\\\\[^\\\s"'<>|]+\\[^\s"'<>|]+|(?<![A-Za-z0-9])(?:\/home\/|\/Users\/|\/etc\/|\/var\/|\/root\/)[^\s"'<>|]*|(?:token|密碼|密鑰|口令|password|passwd|secret|api[_-]?key|authorization|bearer|access[_-]?key|credential)["']?(?:\s*(?:[:=：]|是|為)\s*["']?[^\s，。；、"']{3,}|\s+[A-Za-z0-9_\-./]{3,}))/i;

/**
 * 結構化敏感判定：`.test()` 會先歸一化再匹配（偽裝形態也能命中）。
 *
 * 保持 `RegExp` 的形狀（`source` / `flags` / `.test()`）是為了不改動既有調用方 ——
 * 橋接裡有 15 處直接用 `SENSITIVE_RE.test(...)`，還有一處用 `SENSITIVE_RE.source`
 * 動態補 `g` 做替換。
 */
export const SENSITIVE_RE = new class StructuredSensitiveRegExp extends RegExp {
  test(value) {
    return sensitiveTextForms(value).some((form) => BASE_SENSITIVE_RE.test(form));
  }
}(BASE_SENSITIVE_RE.source, BASE_SENSITIVE_RE.flags);

/** 供需要"原始正則"的調用方使用（例如做替換時）。 */
export const SENSITIVE_PATTERN = BASE_SENSITIVE_RE;
