// 事件流重連回歸測試：DSH 重啟 / WS 斷開後，**已有會話必須被重新 follow**。
//
// 背景（真實缺陷，已修）：舊實現把「待 follow 隊列」放在每次連接裡，只在 handleOpen
// 排空一次。DSH 重啟或任何 WS 中斷會重建 generator，隊列已空 → 一個會話都不 follow，
// 而 session 事件只由 session/follow 邏輯流推送（$events 的 allowlist 不含
// session/event）。後果：prompt 被接受、ackMessage 也發了，然後**永遠沒有回覆**，
// 且沒有任何報錯——QQ 上表現為「新人能聊、老會話集體失聯」。
//
// 本測試用假 WebSocket 精確控制 open/close，不需要真實 DSH、不發任何網絡請求。
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const frames = [];
const sockets = [];

class FakeWebSocket {
  static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
  constructor(url, opts) {
    this.url = String(url);
    this.opts = opts;
    this.readyState = FakeWebSocket.CONNECTING;
    this._listeners = new Map();
    sockets.push(this);
  }
  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(fn);
  }
  send(data) { frames.push({ socket: this, frame: JSON.parse(data) }); }
  close() { this.readyState = FakeWebSocket.CLOSED; this._emit('close', {}); }
  _emit(type, ev) { for (const fn of this._listeners.get(type) ?? []) fn(ev); }
  simulateOpen() { this.readyState = FakeWebSocket.OPEN; this._emit('open', {}); }
}
globalThis.WebSocket = FakeWebSocket;

const { NodeApiClient } = await import(pathToFileURL(path.join(ROOT, 'src/dsh-client.js')).href);
const client = new NodeApiClient('http://127.0.0.1:3080', undefined, {});
// 不走真實鑑權：本測試只關心 follow 的重放行為。
client.ensureAuth = async () => { client.cookie = 'test-cookie'; };

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const startStream = () => {
  const stream = client.events.mux({}, undefined, () => {});
  const it = stream[Symbol.asyncIterator]();
  (async () => { try { for await (const _ of it) { /* drain */ } } catch { /* ignore */ } })();
  return stream;
};
const followsOn = (socket) => frames
  .filter((f) => f.socket === socket && f.frame.endpoint === 'session/follow')
  .map((f) => f.frame.payload.args.request.address.sessionId);

let failed = 0;
const check = (label, cond, extra = '') => {
  console.log(`${cond ? '✅' : '❌'} ${label}${extra ? ' — ' + extra : ''}`);
  if (!cond) failed += 1;
};

// 連接 1：follow 一個已有會話
const s1 = startStream();
await tick();
sockets[0].simulateOpen();
await tick();
s1.follow('session-AAA');
await tick();
check('首連即 follow 目標會話', followsOn(sockets[0]).includes('session-AAA'), `[${followsOn(sockets[0]).join(', ')}]`);
check('$events 附加流已打開', frames.some((f) => f.socket === sockets[0] && f.frame.endpoint === '$events'));

// 模擬 DSH 重啟 / WS 斷開
sockets[0].close();
await tick(60);

// 連接 2：重連（bridge.js 的 for(;;) 會重建 generator）
startStream();
await tick();
sockets[1].simulateOpen();
await tick(60);
check('重連後重放了已有會話的 follow', followsOn(sockets[1]).includes('session-AAA'), `[${followsOn(sockets[1]).join(', ')}]`);

console.log(failed === 0 ? '\n✅ 事件流重連回歸測試通過' : `\n❌ ${failed} 項失敗`);
process.exit(failed === 0 ? 0 : 1);
