// 把 agent 的 Markdown 回覆轉成適合 QQ 發送的純文本。
export function mdToPlain(md) {
  let s = String(md ?? '');
  // 代碼塊：保留內容，去掉圍欄（內容尾部換行去掉，圍欄後的換行自然保留一個分隔）
  s = s.replace(/```[a-zA-Z0-9_+-]*\n?([\s\S]*?)```/g, (_, body) => body.replace(/\n+$/, ''));
  // 行內代碼
  s = s.replace(/`([^`\n]+)`/g, '$1');
  // 圖片/鏈接：保留文字，鏈接附在括號裡（QQ 可點）。
  // 候選長度必須有界：`[^\]]*` 在大量 "!["（模型被誘導輸出）時每次都要掃到串尾，
  // 整體是 O(n²)，會把 QQ 收發/定時器所在的事件循環卡住若干秒。排除換行 + 上限 500
  // 既不影響正常 Markdown，又把每次嘗試的代價壓成常數。
  s = s.replace(/!\[([^\]\n]{0,500})\]\(([^)\s]{1,2000})\)/g, (_, alt, url) => (alt || url));
  s = s.replace(/\[([^\]\n]{1,500})\]\(([^)\s]{1,2000})\)/g, '$1 ($2)');
  // 粗體/斜體/刪除線標記
  s = s.replace(/\*\*\*([^*]+)\*\*\*/g, '$1');
  s = s.replace(/\*\*([^*]+)\*\*/g, '$1');
  // 單個 * 的斜體有兩個判定條件，缺一就會被當成普通符號吃掉：
  //   ① 不能跨行（`[^*]+` 會吞換行，把行首 `* ` 列表項和乘法式當成一對標記）；
  //   ② 開標記後、閉標記前都不能是空白（Markdown 的強調分隔符本來就不允許空格貼邊），
  //      否則 "2 * 3 * 4" 這種乘法式會被整段刪掉。
  s = s.replace(/\*(?!\s)([^*\n]*?[^\s*])\*/g, '$1');
  s = s.replace(/~~([^~]+)~~/g, '$1');
  s = s.replace(/__([^_]+)__/g, '$1');
  // 標題符
  s = s.replace(/^#{1,6}\s+/gm, '');
  // 引用符
  s = s.replace(/^>\s?/gm, '');
  // 列表符
  s = s.replace(/^\s*[-*+]\s+/gm, '• ');
  s = s.replace(/^\s*\d+\.\s+/gm, (m) => m.trim() + ' ');
  // 表格：按行保留文本
  s = s.split('\n').filter((line) => !/^\s*\|?[\s:|-]+\|?\s*$/.test(line) || line.includes('|') === false || /\S/.test(line.replace(/[\s:|-]/g, ''))).join('\n');
  s = s.replace(/^\s*\|/gm, '').replace(/\|\s*$/gm, '');
  // 摺疊的連續空行
  s = s.replace(/\n{3,}/g, '\n\n');
  return s.trim();
}

/** 按 QQ 單條消息長度上限切分（群消息一般 ≤ 4500 字，留餘量）。 */
export function splitForQQ(text, max = 4000) {
  const safeMax = Number.isFinite(max) && max >= 1 ? Math.floor(max) : 4000;
  const parts = [];
  let rest = text;
  while (rest.length > safeMax) {
    let cut = rest.lastIndexOf('\n', safeMax - 1);
    let eat = 0;
    if (cut <= 0) {
      cut = safeMax; // 硬切
    } else {
      eat = 1; // 換行符保留給前一段，避免拼接後丟換行
    }
    // 若切點正好落在代理對中間（emoji 等會被切成亂碼），把切點前移一個碼元
    const code = rest.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
    // 防止 max=1 且開頭是 emoji 代理對時零進度死循環：至少推進一個完整碼點。
    if (cut <= 0) {
      const first = rest.charCodeAt(0);
      const second = rest.charCodeAt(1);
      cut = (first >= 0xd800 && first <= 0xdbff && second >= 0xdc00 && second <= 0xdfff) ? 2 : 1;
      eat = 0;
    }
    parts.push(rest.slice(0, cut + eat));
    rest = rest.slice(cut + eat);
  }
  if (rest.length > 0) parts.push(rest);
  return parts;
}

/**
 * 截斷到最多 `max` 個字符，**絕不切開代理對**。
 *
 * 為什麼不直接用 `text.slice(0, max)`：`String.prototype.slice` 按 UTF-16 **碼元**切，
 * 而 QQ 裡常見的 emoji / 生僻字佔**兩個**碼元。切點正好落在中間時會留下一個孤立高代理
 * ——它不是一個合法字符，寫進 JSON、日誌、提示詞後一律渲染成替換符（�）。
 * 橋接裡"截斷給人看"的地方很多（記憶、旁觀窗口、消息詳情、角色卡），全部中招。
 *
 * 語義：上限按**碼點**算（對純 BMP 文本與 slice 完全一致；對含 emoji 的文本只多留不切壞）。
 * 判據與同文件的 splitForQQ、以及 src/forward.js 的預覽截斷保持一致。
 * `max` 非有限數時返回空串 —— 與 `slice(0, NaN)` 的既有行為一致，不做靜默放寬。
 */
export function truncateText(value, max) {
  const s = String(value ?? '');
  const limit = Number.isFinite(Number(max)) ? Math.max(0, Math.floor(Number(max))) : 0;
  if (limit === 0) return '';
  if (s.length <= limit) return s;
  let cut = limit;
  const code = s.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) cut -= 1; // 切在高代理上：前移一個碼元
  if (cut <= 0) { // limit=1 且開頭就是代理對：至少保留一個完整碼點
    const first = s.charCodeAt(0);
    const second = s.charCodeAt(1);
    cut = (first >= 0xd800 && first <= 0xdbff && second >= 0xdc00 && second <= 0xdfff) ? 2 : 1;
  }
  return s.slice(0, cut);
}

/**
 * {@link truncateText} 的尾部版本：保留**最後** `max` 個字符。
 *
 * 對應 `text.slice(-max)` —— 它同樣按碼元切，只是切點落在**低**代理上：
 * 結果開頭會多出一個孤立低代理，同樣是壞字符。判據鏡像處理。
 */
export function truncateTextTail(value, max) {
  const s = String(value ?? '');
  const limit = Number.isFinite(Number(max)) ? Math.max(0, Math.floor(Number(max))) : 0;
  if (limit === 0) return '';
  if (s.length <= limit) return s;
  let start = s.length - limit;
  const code = s.charCodeAt(start);
  if (code >= 0xdc00 && code <= 0xdfff) { // 切點在低代理上
    const before = s.charCodeAt(start - 1);
    // 前面是高代理 ⇒ 這對是一個完整字符，一起留下（寧可多一個碼元，也不留孤立代理）；
    // 否則是畸形輸入裡的孤兒低代理，丟掉它。
    start = (start > 0 && before >= 0xd800 && before <= 0xdbff) ? start - 1 : start + 1;
  }
  return s.slice(start);
}
