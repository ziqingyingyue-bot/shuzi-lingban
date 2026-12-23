// md-to-plain 純函數迴歸測試（不依賴 SnowLuma / DSH / QQ）。
// 用法：node scripts/test-md-to-plain.mjs
import { mdToPlain, splitForQQ } from '../src/md-to-plain.js';

let failed = 0;
const assert = (name, cond, extra = '') => {
  if (!cond) failed += 1;
  console.log(`${cond ? '✅' : '❌'} ${name}${extra ? ' — ' + extra : ''}`);
};

// ── mdToPlain ────────────────────────────────────────────────────────────
assert('代碼塊去圍欄（含語言標註）', mdToPlain('a\n```js\nconsole.log(1)\n```\nb') === 'a\nconsole.log(1)\nb');
assert('行內代碼', mdToPlain('use `npm i` now') === 'use npm i now');
assert('鏈接保留文字+地址', mdToPlain('[docs](https://x.com/a)') === 'docs (https://x.com/a)');
assert('圖片保留替代文字', mdToPlain('![logo](https://x.com/l.png)') === 'logo');
assert('粗體/斜體/刪除線', mdToPlain('**bold** *it* ~~del~~') === 'bold it del');
assert('標題符', mdToPlain('# 標題\n## 二級') === '標題\n二級');
assert('引用符', mdToPlain('> 引用') === '引用');
assert('列表符', mdToPlain('- 甲\n- 乙\n1. 丙') === '• 甲\n• 乙\n1. 丙');

// ── splitForQQ ───────────────────────────────────────────────────────────
// 長 emoji 文本：不允許切斷代理對
const emoji = '😀'.repeat(3000);
const parts = splitForQQ(emoji, 4000);
assert('emoji 長文本被切分', parts.length > 1);
assert('emoji 無斷裂代理對', parts.every((p) => {
  for (let i = 0; i < p.length; i++) {
    const c = p.charCodeAt(i);
    if (c >= 0xD800 && c <= 0xDBFF) return i + 1 < p.length && p.charCodeAt(i + 1) >= 0xDC00 && p.charCodeAt(i + 1) <= 0xDFFF;
  }
  return true;
}));
assert('emoji 內容完整保留', parts.join('') === emoji);

// 長行文本：換行處切斷時換行符必須保留（拼接後與原文一致）
const lines = 'abc\n'.repeat(2000);
const parts2 = splitForQQ(lines, 4000);
assert('換行切分', parts2.length > 1);
assert('換行內容完整保留', parts2.join('') === lines);

// 混合內容
const mixed = ('第一行內容😀\n第二行內容🀄\n'.repeat(1000)) + '尾部';
assert('混合內容完整保留', splitForQQ(mixed, 4000).join('') === mixed);

// 短文本不切
assert('短文本不切分', splitForQQ('你好世界', 4000).length === 1);

if (failed > 0) {
  console.log(`\n❌ ${failed} 項失敗`);
  process.exit(1);
}
console.log('\n🎉 md-to-plain 全部通過');
