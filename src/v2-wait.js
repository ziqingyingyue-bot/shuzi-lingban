// 二代仿真模式：等待/結束回合相關的輕量判斷工具。
// 這些是“提示/軟信號”，不是硬規則；最終是否等待、是否發催話仍由 AI 自主決定。

// 常見“話說一半/沒說完”的結尾特徵。
const UNFINISHED_TAIL_RE = /(?:你知道|等一下|我跟你講|其實吧|但是|所以說|然後|那個|就是|我想說|對了|等我|等等|我看看|還有|再說|主要是|畢竟|因為|所以|但是吧|回頭|回頭說|待會|晚點|等會|再說吧)$/;

// 以中文逗號/頓號/分號/冒號等“非終止標點”結尾，也常表示還沒說完。
const UNFINISHED_PUNCT_RE = /[，、；：,;:]$/;

// 明確以終止標點/省略號結尾的消息視為說完。
const FINISHED_TAIL_RE = /[。！？!?…～~]+$/;

export function looksLikeUnfinished(text) {
  const s = String(text ?? '').trim();
  if (!s) return false;
  if (FINISHED_TAIL_RE.test(s)) return false;
  if (UNFINISHED_TAIL_RE.test(s)) return true;
  if (UNFINISHED_PUNCT_RE.test(s)) return true;
  return false;
}

// AI 等不到下文時可以用的“催話”短句。
export const UNFINISHED_PROMPT_REPLIES = ['什麼', '啥', '你說啊', '然後呢', '？'];

// 建議的“結束前再等一輪”的等待時長範圍（毫秒）。
export const END_ROUND_WAIT_MIN_MS = 5 * 60 * 1000;
export const END_ROUND_WAIT_MAX_MS = 10 * 60 * 1000;
