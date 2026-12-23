// 合併轉發消息能力自檢腳本：
// 1. sanitizeForwardId 清洗規則
// 2. extractForwardIds 從 OneBot 消息段提取 forward id
// 3. formatForwardResponse / nodeText 格式化合並轉發內容（含截斷）
// 4. 配置裡 getForwardMsg 默認開啟
// 5. 顯式 QQ_BRIDGE_TEST_LIVE=1 時，校驗實機端點的安全拒絕邏輯
// 運行：node scripts/test-forward.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  sanitizeForwardId,
  extractForwardIds,
  formatForwardResponse,
  nodeText
} from '../src/forward.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

let passed = 0;
let failed = 0;

function check(name, cond, extra = '') {
  if (cond) {
    passed += 1;
    console.log(`✅ ${name}${extra ? ' — ' + extra : ''}`);
  } else {
    failed += 1;
    console.error(`❌ ${name}${extra ? ' — ' + extra : ''}`);
  }
}

// 1. sanitizeForwardId
check('sanitizeForwardId 接受普通 id', sanitizeForwardId('abc_123-456') === 'abc_123-456');
check('sanitizeForwardId 接受常見符號', sanitizeForwardId('a/b:c=d+e@f.g') === 'a/b:c=d+e@f.g');
check('sanitizeForwardId 拒絕空白/控制字符', sanitizeForwardId('abc def') === '' && sanitizeForwardId('a\tb') === '');
check('sanitizeForwardId 拒絕超長 id', sanitizeForwardId('x'.repeat(300)) === '');
check('sanitizeForwardId 拒絕空值', sanitizeForwardId('') === '' && sanitizeForwardId(null) === '');

// 2. extractForwardIds
const segments = [
  { type: 'text', data: { text: '看這個' } },
  { type: 'forward', data: { id: 'fwd_001' } },
  { type: 'forward', data: { res_id: 'fwd_002' } },
  { type: 'forward', data: { id: 'fwd_001' } },
  { type: 'forward', data: { id: 'bad id' } }
];
const ids = extractForwardIds(segments);
check('extractForwardIds 提取並去重', JSON.stringify(ids) === JSON.stringify(['fwd_001', 'fwd_002']), JSON.stringify(ids));
check('extractForwardIds 忽略非法 id', !ids.includes('bad id'));
check('extractForwardIds 非數組返回空', JSON.stringify(extractForwardIds(null)) === '[]');

// 3. formatForwardResponse / nodeText
const data = {
  messages: [
    { sender: { nickname: '張三', user_id: 10001 }, time: 100006, message: [{ type: 'text', data: { text: '第一句' } }, { type: 'image', data: { url: 'https://example.com/a.jpg' } }, { type: 'forward', data: { id: 'nested_001' } }] },
    { sender: '李四', time: 100007, message: '第二句' },
    { sender: { card: '王五', user_id: 10003 }, time: 100008, content: [{ type: 'at', data: { qq: 10001 } }, { type: 'text', data: { text: ' 你好' } }] }
  ]
};
const fmt = formatForwardResponse(data);
check('formatForwardResponse.total=3', fmt.total === 3 && fmt.messages.length === 3);
check('formatForwardResponse 提取 sender/text', fmt.messages[0].sender === '張三' && fmt.messages[0].text === '第一句[圖片][轉發]');
check('formatForwardResponse 兼容字符串 message', fmt.messages[1].sender === '李四' && fmt.messages[1].text === '第二句');
check('nodeText 兼容 content 數組', nodeText(data.messages[2]) === '@10001 你好');
check('formatForwardResponse 暴露圖片 media', fmt.messages[0].media.length === 1 && fmt.messages[0].media[0].url === 'https://example.com/a.jpg');
check('formatForwardResponse 暴露嵌套 forward id', JSON.stringify(fmt.messages[0].nestedForwardIds) === JSON.stringify(['nested_001']));
check('formatForwardResponse 暴露 messageId/messageSeq', fmt.messages[1].messageId === null && fmt.messages[1].messageSeq === null);

const truncated = formatForwardResponse(data, { maxMessages: 2, maxCharsPerMessage: 1 });
check('formatForwardResponse 截斷 total/truncated', truncated.total === 3 && truncated.truncated === true && truncated.messages.length === 2);
check('formatForwardResponse 單條截斷', truncated.messages[0].text.length <= 1);
check('formatForwardResponse textTruncated 標記', truncated.textTruncated === true);

const empty = formatForwardResponse({ messages: [] });
check('formatForwardResponse 空 messages', empty.total === 0 && empty.truncated === false && empty.messages.length === 0);

const senderFallback = formatForwardResponse({ messages: [{ sender: { nickname: '', card: '王五', user_id: 10003 }, message: 'x' }] });
check('sender 空 nickname 回退到 card', senderFallback.messages[0].sender === '王五');

const nodeData = { messages: [{ type: 'node', data: { name: '張三', uin: '10001', time: 100006, content: [{ type: 'text', data: { text: '你好' } }] } }] };
const fmtNode = formatForwardResponse(nodeData);
check('formatForwardResponse 兼容標準 node.data 結構', fmtNode.messages[0].sender === '張三' && fmtNode.messages[0].text === '你好' && fmtNode.messages[0].userId === '10001' && fmtNode.messages[0].time === 100006);

check('nodeText 清洗 CQ 字符串', nodeText({ message: '[CQ:image,file=x]' }) === '[媒體]');

// 4. 配置默認開關
try {
  const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.example.json'), 'utf8'));
  check('config.socialV2.tools.getForwardMsg 默認開啟', config.socialV2?.tools?.getForwardMsg !== false);
  check('config.socialV2.tools.sendPoke 默認開啟', config.socialV2?.tools?.sendPoke !== false);
  check('config.socialV2.wake.recommendedPoke 默認開啟', config.socialV2?.wake?.recommendedPoke !== false);
} catch (error) {
  check('config.example.json 可讀', false, error?.message);
}

// 5. 橋接端點安全拒絕（可選，橋接運行且狀態存在時）
const consoleTokenFile = path.join(ROOT, 'state', 'console-token');
const socialV2File = path.join(ROOT, 'state', 'social-v2.json');
if (process.env.QQ_BRIDGE_TEST_LIVE === '1' && fs.existsSync(consoleTokenFile) && fs.existsSync(socialV2File)) {
  try {
    const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
    const social = JSON.parse(fs.readFileSync(socialV2File, 'utf8'));
    // 只挑**當前白名單內**的會話來探活：以前盲取 conversations[0]，群被移出白名單後
    // 端點會先撞「當前模式不允許讀取該會話」(403)，永遠到不了「未見過的 forward id」(404) 那條斷言，
    // 於是這個測試會因為操作者改配置而紅，與實際安全行為無關。
    const allowGroups = new Set((config.allow?.groups ?? []).map(String));
    const allowPrivate = new Set((config.allow?.private ?? []).map(String));
    const isAllowedKey = (k) => {
      const m = /^(group|private):(\d+)$/.exec(String(k));
      if (!m) return false;
      return (m[1] === 'group' ? allowGroups : allowPrivate).has(m[2]);
    };
    const conv = social?.conversations
      ? (Object.entries(social.conversations).find(([k]) => isAllowedKey(k)) ?? null)
      : null;
    const consoleToken = fs.readFileSync(consoleTokenFile, 'utf8').trim();
    if (conv) {
      const [key, st] = conv;
      const agentToken = st?.agentToken;
      const urlBase = `http://127.0.0.1:${config.consolePort || 3100}/api/socialV2/forward-message`;
      const authHeaders = { 'x-console-token': consoleToken };
      if (agentToken) {
        // 未帶 agent token 應被拒絕（reserved2）
        const resNoToken = await fetch(`${urlBase}?key=${encodeURIComponent(key)}&id=abc`, { headers: authHeaders, signal: AbortSignal.timeout(5000) });
        const bodyNoToken = await resNoToken.json().catch(() => ({}));
        check('橋接端點：無 agent token 被拒絕', resNoToken.status === 403 && /agent token/.test(bodyNoToken.error || ''), `HTTP ${resNoToken.status} ${bodyNoToken.error || ''}`);
        // 攜帶 token 但 id 不在當前會話可見範圍，應被拒絕
        const resUnknown = await fetch(`${urlBase}?key=${encodeURIComponent(key)}&id=not_seen_in_session`, {
          headers: { ...authHeaders, 'x-agent-token': agentToken },
          signal: AbortSignal.timeout(5000)
        });
        const bodyUnknown = await resUnknown.json().catch(() => ({}));
        check('橋接端點：未見過的 forward id 被拒絕', resUnknown.status === 404 && /不在當前會話可見範圍/.test(bodyUnknown.error || ''), `HTTP ${resUnknown.status} ${bodyUnknown.error || ''}`);
      } else {
        console.log('⚠️ 跳過橋接端點檢查：沒有可用 agentToken');
      }
    }
  } catch (error) {
    console.log(`⚠️ 橋接端點檢查跳過：${error?.message ?? error}`);
  }
} else {
  console.log('⚠️ 跳過實機橋接端點檢查：需顯式 QQ_BRIDGE_TEST_LIVE=1 且提供運行狀態');
}

console.log(`\n結果：${passed} 通過，${failed} 失敗`);
process.exitCode = failed > 0 ? 1 : 0;
