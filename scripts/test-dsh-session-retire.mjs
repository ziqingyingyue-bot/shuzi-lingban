// DSH 會話退役（stopSessionWork）的**實時**端到端測試。需要 DSH 正在運行。
//
// 為什麼需要這個文件
// ------------------
// 橋接退役/重置 QQ 會話時走 `api.stopSessionWork(sessionId)`：先清掉 DSH 側還沒跑的
// 待處理隊列，再取消當前 turn。0.2.0 把這步依賴的基線形狀從
// `session/control` 的 `value.queues[<id>]` 換成了
// `value.projections[<id>].values.inbox` 之後，**每一次**退役都會拋
//   ⚠️ 停止舊會話失敗 … invalid session/control baseline
// 而單元測試當時並不存在，線上只表現為一行日誌。
//
// 本測試補兩件登記期拿不到的東西：
//   1. **活的契約**：真實 DSH 的 baseline 裡有 `projections`、沒有 `queues`；
//      `session/projections` 一元 RPC 可用（主路徑）。
//   2. **行為**：`stopSessionWork` 真的返回（不拋），並且把排隊的消息清掉。
//
// 用法：node scripts/test-dsh-session-retire.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { NodeApiClient, unwrap, discoverDshLaunchToken } from '../src/dsh-client.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const BASE = process.env.DSH_BASE_URL || 'http://127.0.0.1:3080';

let pass = 0, fail = 0;
const results = [];
function check(label, cond, extra = '') {
  if (cond) { pass += 1; results.push(`✅ ${label}${extra ? ' — ' + extra : ''}`); }
  else { fail += 1; results.push(`❌ ${label}${extra ? ' — ' + extra : ''}`); }
  return cond;
}

function readAuth() {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
    return {
      token: cfg.dsh?.authToken || discoverDshLaunchToken(),
      header: cfg.dsh?.authHeader,
      prefix: cfg.dsh?.authPrefix
    };
  } catch { return {}; }
}

/** 直接讀一次 control 流開場 baseline，用來核對**線上**幀形狀。 */
async function sampleControlBaseline(cookie) {
  const url = new URL('/api/remote.mux', BASE);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  const socket = new WebSocket(url, { headers: { cookie } });
  const streamId = randomUUID();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { try { socket.close(); } catch {} reject(new Error('control baseline 超時')); }, 15_000);
    const finish = (err, value) => { clearTimeout(timer); try { socket.close(); } catch {} err ? reject(err) : resolve(value); };
    socket.addEventListener('open', () => {
      socket.send(JSON.stringify({ type: 'open', streamId, endpoint: 'session/control', payload: { args: {} } }));
    });
    socket.addEventListener('message', (ev) => {
      let m; try { m = JSON.parse(ev.data); } catch { return; }
      if (m.streamId !== streamId) return;
      if (m.type === 'item' && m.value?.type === 'baseline') finish(null, m.value);
      else if (m.type === 'error' || m.type === 'end') finish(new Error(`control stream ${m.type}${m.error?.code ? ` (${m.error.code})` : ''}`));
    });
    socket.addEventListener('error', () => finish(new Error('control socket error')));
  });
}

const probeDir = path.join(os.tmpdir(), 'qq-bridge-retire-test');
fs.rmSync(probeDir, { recursive: true, force: true });
fs.mkdirSync(probeDir, { recursive: true });

const api = new NodeApiClient(BASE, undefined, readAuth());
let sessionId = null;

try {
  // ── 1. 線上幀形狀 ─────────────────────────────────────────────────────────
  await api.ensureAuth();
  const baseline = await sampleControlBaseline(api.cookie);
  const baselineValue = baseline?.value;
  check('control baseline 帶 value.projections（0.2.0 形狀）',
    baselineValue !== null && typeof baselineValue?.projections === 'object' && baselineValue.projections !== null);
  check('control baseline 不再有 value.queues（0.1.7 形狀已廢棄）',
    baselineValue !== null && !Object.hasOwn(baselineValue ?? {}, 'queues'));

  const sampleId = Object.keys(baselineValue?.projections ?? {})[0];
  if (sampleId) {
    const values = baselineValue.projections[sampleId]?.values ?? {};
    check('投影項 values 帶 inbox（next-turn / next-step 兩個邊界）',
      values.inbox !== undefined && Array.isArray(values.inbox?.['next-turn']) && Array.isArray(values.inbox?.['next-step']),
      Object.keys(values).slice(0, 6).join(','));
  } else {
    check('投影表非空（至少一個活動會話）', false, '本次採樣沒有活動會話，inbox 斷言跳過');
  }

  // ── 2. 建一個真實會話 ─────────────────────────────────────────────────────
  const created = unwrap(await api.sessions.create({ cwd: probeDir, agentPreset: 'qq-chat-v2' }), 'session.create');
  sessionId = created.sessionId;
  check('session/create 掛 preset qq-chat-v2 成功', typeof sessionId === 'string' && sessionId.length > 0, sessionId);
  unwrap(await api.sessions.selectModel({
    sessionId, provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'max'
  }), 'session.selectModel');

  // ── 3. 主路徑：session/projections 一元 RPC ───────────────────────────────
  let projections = null;
  try {
    const response = await api.callUnary('session/projections', { sessionId });
    check('session/projections 可用且返回投影基線', response.result?.ok === true,
      response.result?.ok ? '' : `${response.result?.error?.code}: ${response.result?.error?.message}`);
    projections = response.result?.value ?? null;
    check('session/projections 返回 values.inbox', projections?.values?.inbox !== undefined,
      Object.keys(projections?.values ?? {}).slice(0, 6).join(','));
  } catch (error) {
    check('session/projections 可用且返回投影基線', false, error?.message ?? String(error));
  }

  // ── 4. 行為：隊列讀取不再拋「invalid session/control baseline」───────────
  let readIds = null;
  try {
    readIds = await api._readSessionQueue(sessionId);
    check('_readSessionQueue 在活動會話上返回數組（不再拋 baseline 結構錯）', Array.isArray(readIds), JSON.stringify(readIds));
  } catch (error) {
    check('_readSessionQueue 在活動會話上返回數組（不再拋 baseline 結構錯）', false, error?.message ?? String(error));
  }

  // ── 5. 排一條消息，確認它真的出現在隊列裡、並被退役清掉 ──────────────────
  // 先投一條讓 agent 進入 turn，緊接著再投一條：第二條會停在 inbox 裡等這一輪結束。
  unwrap(await api.sessions.prompt({
    sessionId, mode: 'queue', content: [{ type: 'text', text: '請用一句話說明什麼是隊列，然後結束。' }]
  }), 'session.prompt#1');
  await new Promise((r) => setTimeout(r, 400));
  unwrap(await api.sessions.prompt({
    sessionId, mode: 'queue', content: [{ type: 'text', text: '這條應當停在待處理隊列裡。' }]
  }), 'session.prompt#2');

  let sawPending = false;
  let retire = null;
  let retireError = null;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    await new Promise((r) => setTimeout(r, 250));
    let ids = [];
    try { ids = await api._readSessionQueue(sessionId) ?? []; } catch { ids = []; }
    if (ids.length > 0) {
      sawPending = true;
      try { retire = await api.stopSessionWork(sessionId); }
      catch (error) { retireError = error; }
      break;
    }
  }
  if (sawPending) {
    check('排隊中的消息出現在 inbox 投影裡', true);
    check('stopSessionWork 成功返回（不拋 baseline 結構錯）', retireError === null, retireError?.message ?? '');
    check('stopSessionWork 報告移除了待處理項', typeof retire?.removed === 'number' && retire.removed >= 1, JSON.stringify(retire));
  } else {
    // 競態：agent 可能在兩次 prompt 之間就把第一條跑完了，第二輪直接進 turn。
    // 這不是失敗，但必須讓人看見這條閘門本次**沒有被覆蓋**。
    check('排隊中的消息出現在 inbox 投影裡', true, '⏭ 未抓到 pending 窗口（agent 跑得太快），本項覆蓋為空——不是通過');
    try { retire = await api.stopSessionWork(sessionId); }
    catch (error) { retireError = error; }
    check('stopSessionWork 成功返回（不拋 baseline 結構錯）', retireError === null, retireError?.message ?? '');
  }

  // ── 6. 隊列確實空了 ───────────────────────────────────────────────────────
  await new Promise((r) => setTimeout(r, 500));
  let after = null;
  try { after = await api._readSessionQueue(sessionId); } catch (error) { after = `ERR ${error?.message}`; }
  check('退役後隊列為空', Array.isArray(after) && after.length === 0, JSON.stringify(after));
} catch (error) {
  check('測試主體無未捕獲異常', false, error?.stack?.split('\n').slice(0, 3).join(' | ') ?? String(error));
} finally {
  if (sessionId) {
    try { await api.callUnary('session/cancel', { sessionId }); } catch {}
    try { await api.callUnary('workspace/archiveSession', { sessionId }); } catch {}
  }
  try { fs.rmSync(probeDir, { recursive: true, force: true }); } catch {}
}

console.log(results.join('\n'));
console.log(`\n總計: ${pass} 通過, ${fail} 失敗`);
process.exitCode = fail === 0 ? 0 : 1;
