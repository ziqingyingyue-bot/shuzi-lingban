// 二代“對面沒說完 / 結束前等待”邏輯測試。
// 驗證：
// 1. looksLikeUnfinished 能識別常見“話說一半”的結尾；
// 2. 已說完的句子不會被誤判；
// 3. 配置允許 5~10 分鐘的長等待（maxMs >= 600000）；
// 4. 提供了可用的催話短句。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  looksLikeUnfinished,
  UNFINISHED_PROMPT_REPLIES,
  END_ROUND_WAIT_MIN_MS,
  END_ROUND_WAIT_MAX_MS
} from '../src/v2-wait.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

let failed = 0;
function assert(cond, label) {
  if (cond) {
    console.log(`✅ ${label}`);
  } else {
    console.error(`❌ ${label}`);
    failed = 1;
  }
}

// 1. 未說完特徵
const unfinishedCases = [
  '你知道',
  '等一下',
  '我跟你講',
  '但是',
  '所以說',
  '然後',
  '那個',
  '就是',
  '我想說',
  '對了',
  '等我',
  '等等',
  '我看看',
  '還有',
  '再說',
  '主要是',
  '回頭說',
  '待會',
  '再說吧',
  '你聽我說，'
];
for (const text of unfinishedCases) {
  assert(looksLikeUnfinished(text) === true, `未說完判定 true: ${JSON.stringify(text)}`);
}

// 2. 已說完/普通消息不應誤判
const finishedCases = [
  '',
  '好的',
  '今天好累',
  'B站搜貓踩奶視頻 解壓一絕',
  '那去看跳傘第一視角視頻',
  '你再說一遍試試',
  '？',
  '哦牛批',
  '這麼刺激',
  '你說完了。'
];
for (const text of finishedCases) {
  assert(looksLikeUnfinished(text) === false, `已說完/普通判定 false: ${JSON.stringify(text)}`);
}

// 3. 配置允許長等待
try {
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.example.json'), 'utf8'));
  const maxMs = Number(cfg.socialV2?.wait?.maxMs) || 0;
  assert(maxMs >= END_ROUND_WAIT_MAX_MS, `wait.maxMs=${maxMs} >= 600000`);
} catch (error) {
  console.error('❌ 讀取 config.example.json 失敗:', error.message);
  failed = 1;
}

// 4. 催話短句
assert(Array.isArray(UNFINISHED_PROMPT_REPLIES) && UNFINISHED_PROMPT_REPLIES.length > 0, '提供催話短句');
assert(END_ROUND_WAIT_MIN_MS >= 5 * 60 * 1000 && END_ROUND_WAIT_MAX_MS >= END_ROUND_WAIT_MIN_MS, '結束前等待 5~10 分鐘常量正確');

if (failed) {
  console.error('\n❌ 測試失敗');
  process.exit(1);
}
console.log('\n🎉 二代等待/結束回合邏輯測試通過');
