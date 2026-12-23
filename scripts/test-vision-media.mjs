// 視覺/圖片鏈路自檢腳本：
// 1. 校驗配置默認模型為 DeepSeek-V4-Flash-Vision-Exp
// 2. 校驗 safe-fetch 的 SSRF 防護（本機地址應被拒絕）
// 3. 若橋接運行中，校驗 /api/images/message 端點可用（用二代 agent token）
// 運行：node scripts/test-vision-media.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { safeFetchBuffer } from '../src/safe-fetch.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function readJson(file) {
  let text = fs.readFileSync(file, 'utf8');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return JSON.parse(text);
}

const config = readJson(path.join(ROOT, 'config.json'));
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

// 1. 配置
// 多模態模型清單：DSH 0.1.5 的 llm-deepseek 裡聲明 inputModalities 含 image 的模型。
// deepseek-flash（DeepSeek-V41-Flash）是當前默認；deepseek-v4-flash-vision-exp 為歷史默認。
const MULTIMODAL_MODELS = ['deepseek-flash', 'deepseek-v4-flash-vision-exp'];
check('config.dsh.model 為多模態模型', MULTIMODAL_MODELS.includes(config.dsh?.model), `當前 ${config.dsh?.model}`);
check('config.dsh.reasoningEffort 為 max', config.dsh?.reasoningEffort === 'max', `當前 ${config.dsh?.reasoningEffort}`);
check('config.socialV2.tools.getImages 默認開啟', config.socialV2?.tools?.getImages !== false);

// 2. safe-fetch SSRF
try {
  await safeFetchBuffer('http://127.0.0.1/');
  check('safe-fetch 拒絕本機地址', false, '未拋出異常');
} catch (error) {
  check('safe-fetch 拒絕本機地址', /內網|本機|禁止/.test(String(error?.message ?? error)), error?.message);
}

// 3. 橋接端點（可選）
const consoleTokenFile = path.join(ROOT, 'state', 'console-token');
const socialV2File = path.join(ROOT, 'state', 'social-v2.json');
if (fs.existsSync(consoleTokenFile) && fs.existsSync(socialV2File)) {
  try {
    const consoleToken = fs.readFileSync(consoleTokenFile, 'utf8').trim();
    const social = JSON.parse(fs.readFileSync(socialV2File, 'utf8'));
    const conv = social?.conversations ? Object.entries(social.conversations)[0] : null;
    if (conv) {
      const [key, st] = conv;
      const agentToken = st?.agentToken;
      const messageId = st?.recentMessages?.find((m) => m && !m.isSelf)?.messageId || st?.recentMessages?.[0]?.messageId;
      if (agentToken && messageId) {
        const url = `http://127.0.0.1:${config.consolePort || 3100}/api/images/message?key=${encodeURIComponent(key)}&messageId=${encodeURIComponent(String(messageId))}`;
        const res = await fetch(url, { headers: { 'x-agent-token': agentToken, 'x-console-token': consoleToken }, signal: AbortSignal.timeout(10000) });
        const body = await res.json().catch(() => ({}));
        check('橋接 /api/images/message 端點可訪問', res.ok === true && body.ok === true, `HTTP ${res.status}`);
      } else {
        console.log('⚠️ 跳過橋接端點檢查：沒有可用 agentToken/messageId');
      }
    }
  } catch (error) {
    console.log(`⚠️ 橋接端點檢查跳過：${error?.message ?? error}`);
  }
} else {
  console.log('⚠️ 跳過橋接端點檢查：缺少 state/console-token 或 state/social-v2.json');
}

console.log(`\n結果：${passed} 通過，${failed} 失敗`);
process.exit(failed > 0 ? 1 : 0);
