// 自測腳本：不依賴 SnowLuma / QQ，只驗證 DSH 側鏈路——
//   1. 連接 DSH Web API
//   2. 創建一個獨立測試會話（不會碰現有會話）
//   3. 通過 events.mux 訂閱事件流
//   4. session.prompt 注入一條消息
//   5. 等 agent 回覆（turn/end）並打印
// 用法：node src/self-test.js [baseUrl]
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { NodeApiClient, unwrap, createTurnCollector, discoverDshLaunchToken } from './dsh-client.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

// 自測會話的清理句柄（見 cleanupSelfTestSession）。
let selfTestApi = null;
let selfTestSessionId = null;

/**
 * 歸檔自測會話。本腳本刻意不指定 agentPreset —— 它必須在跑過 setup-dsh.mjs 之前
 * 也能用來診斷 DSH 鏈路；正因如此這個會話會帶上 DSH 默認 preset（含 bash/文件工具），
 * 更不能留在用戶的 DSH 裡累積。
 */
async function cleanupSelfTestSession() {
  if (!selfTestApi || !selfTestSessionId) return;
  const sid = selfTestSessionId;
  selfTestSessionId = null;
  try {
    await selfTestApi.workspace.archiveSession({ sessionId: sid });
    console.log('🧹 已歸檔自測會話:', sid);
  } catch (error) {
    console.log('⚠️ 自測會話歸檔失敗（可在 DSH 裡手動刪除）:', sid, error?.message ?? error);
  }
}

async function main() {
  const baseUrl = process.argv[2] ?? 'http://127.0.0.1:3080';
  let auth;
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
    auth = {
      token: cfg.dsh?.authToken || discoverDshLaunchToken(),
      header: cfg.dsh?.authHeader,
      prefix: cfg.dsh?.authPrefix
    };
  } catch {}
  const api = new NodeApiClient(baseUrl, undefined, auth);
  selfTestApi = api;
  const promptText = process.argv[3] ?? '只回復兩個字：收到';

  const desc = unwrap(await api.settings.describe({}), 'settings.describe');
  console.log('✅ DSH 連接成功:', JSON.stringify(desc).slice(0, 200));

  // 獨立測試會話，cwd 用**系統臨時目錄**（不是倉庫的 state/）：
  // state/ 被 scripts/harden-state-acl.mjs 收緊了 ACL（去掉繼承 ACE，只留當前用戶 /
  // SYSTEM / Administrators），DSH 沙箱的能力 SID 不在 ACL 裡 ⇒ 在沙箱內跑自檢
  // 會直接 EPERM 建目錄。自檢是一次性探針，產物本來也不該落進倉庫狀態目錄。
  const cwd = path.join(os.tmpdir(), 'qq-bridge-self-test');
  fs.mkdirSync(cwd, { recursive: true });
  const created = unwrap(await api.sessions.create({ cwd }), 'session.create');
  const sessionId = created.sessionId;
  selfTestSessionId = sessionId;
  console.log('✅ 測試會話已創建:', sessionId);

  // 先訂閱事件流（在 prompt 之前），再注入消息。
  // 必須等 WebSocket 真正 open 後再 prompt，否則 turn 事件可能在連接建立前產生而被漏掉。
  const collector = createTurnCollector();
  let resolveOpened;
  let openTimer;
  const opened = new Promise((resolve, reject) => {
    openTimer = setTimeout(() => reject(new Error('等待 WebSocket open 超時（10s）')), 10_000);
    resolveOpened = () => { clearTimeout(openTimer); resolve(); };
  });
  const stream = api.events.mux({}, undefined, () => resolveOpened());
  const done = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('等待回覆超時（60s）')), 60_000);
    (async () => {
      for await (const envelope of stream) {
        const frame = envelope.payload;
        if (frame.type === 'session/event' && frame.sessionId === sessionId) {
          const ended = collector.push(frame.event);
          if (ended) {
            clearTimeout(timer);
            resolve(ended);
            return;
          }
        }
        if (frame.type === 'stream/error') {
          clearTimeout(timer);
          reject(new Error('事件流錯誤: ' + JSON.stringify(frame.error)));
          return;
        }
      }
    })().catch((error) => { clearTimeout(timer); reject(error); });
  });
  await opened;
  // 新版 DSH 需要顯式 follow 該會話，事件才會通過 remote.mux 推過來。
  stream.follow(sessionId);

  const accepted = unwrap(await api.sessions.prompt({ sessionId, mode: 'queue', content: [{ type: 'text', text: promptText }] }), 'session.prompt');
  console.log('✅ prompt 已接受:', JSON.stringify(accepted));

  const ended = await done;
  console.log('✅ 回合結束 reason =', ended.reason.kind);
  console.log('🤖 agent 回覆:');
  console.log(ended.text || '（無文本）');
  await cleanupSelfTestSession();
  console.log('🎉 自測通過 —— DSH 側鏈路可用');
  process.exit(0);
}

main().catch(async (error) => {
  console.error('❌ 自測失敗:', error?.message ?? error);
  await cleanupSelfTestSession();
  process.exit(1);
});
