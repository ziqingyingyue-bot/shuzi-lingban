// 表情庫同步的「WS 掛掉」兜底迴歸（2026-10-18）。
//
// 真實故障：`fetch_custom_face_detail` 原來只走 SnowLuma 的 WS action。WS 重連窗口裡
// 同步必然失敗 —— 日誌實測 33 次同步 16 次失敗（≈48%，全是 WS closed），
// 表現就是"收藏表情時有時無"，以及 qq_get_sticker_image 報「找不到表情」。
// 而同一個網關的 HTTP 口一直可用（onebotSend / fetch_ptt_text 都在用）。
//
// 本文件驗證：WS 正常時走 WS（不多打一次 HTTP）；WS 失敗時自動改走 HTTP，且結果標 via=http。
import assert from 'node:assert/strict';
import { bridgeHarness } from './audit-bridge-harness.mjs';

let failures = 0;
let tests = 0;
async function test(name, run) {
  tests++;
  try { await run(); console.log('PASS', name); }
  catch (error) { failures++; console.error('FAIL', name, '—', error?.stack ?? error); }
}

// 一個只用來"演 WS 掛掉"的客戶端：除了被橋接訂閱的事件方法，request 一律拋錯。
class WsDownBot {
  onPrivateMessage() {}
  onGroupMessage() {}
  onNotice() {}
  onEvent() {}
  onEventError() {}
  async request() { throw new Error('SnowLuma WebSocket closed before opening'); }
  async getImage() { return null; }
  async fetchFaceEntity() { return null; }
  async sendPrivateMessage() {}
  async sendGroupMessage() {}
  async connect() {}
  close() {}
}

// 一個"WS 正常"的客戶端：返回合法的收藏表情數組。
class WsUpBot extends WsDownBot {
  async request(action) {
    if (action === 'fetch_custom_face_detail') {
      return { status: 'ok', retcode: 0, data: [{ emoji_id: 'ws-fixture-sticker', resId: 'ws-fixture-sticker', url: 'https://public.invalid/ws-sticker', md5: '11223344556677889900AABBCCDDEEFF', desc: 'WS 表情' }] };
    }
    return { status: 'ok', retcode: 0, data: {} };
  }
}

const httpCalls = (h) => h.calls.http.filter((c) => String(c.url).endsWith('/fetch_custom_face_detail'));

await test('WS 正常時走 WS，不額外打 HTTP', async () => {
  const h = await bridgeHarness({ globals: { SnowLumaWebSocketClient: WsUpBot } });
  try {
    h.setMode('reserved2');
    const synced = await h.syncStickerLibrary(true);
    assert.ok(synced, '同步應當成功');
    assert.equal(synced.via, 'ws');
    assert.equal(synced.entries.length, 1);
    assert.equal(synced.entries[0].id, 'ws-fixture-sticker');
    assert.equal(httpCalls(h).length, 0, 'WS 成功時不該再打 HTTP（不增加正常路徑延遲）');
  } finally { await h.close(); }
});

await test('WS 掛了自動改走 OneBot HTTP，結果標 via=http', async () => {
  const h = await bridgeHarness({ globals: { SnowLumaWebSocketClient: WsDownBot } });
  try {
    h.setMode('reserved2');
    const synced = await h.syncStickerLibrary(true);
    assert.ok(synced, 'WS 失敗時必須有兜底，而不是整條鏈路失敗');
    assert.equal(synced.via, 'http');
    assert.equal(synced.entries.length, 1);
    assert.equal(synced.entries[0].id, 'http-fixture-sticker');
    assert.equal(synced.entries[0].desc, 'HTTP 兜底表情');
    const calls = httpCalls(h);
    assert.equal(calls.length, 1, '應當只打一次 HTTP');
    assert.deepEqual(calls[0].body, { count: 100 }, '要帶上與 WS 路徑相同的參數');
  } finally { await h.close(); }
});

await test('HTTP 兜底也失敗時仍然返回 null（不炸、不清空本地庫）', async () => {
  const h = await bridgeHarness({
    globals: {
      SnowLumaWebSocketClient: WsDownBot,
      // 覆蓋 harness 的通用 fetch：模擬 HTTP 口也連不上
      fetch: async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:3000'); }
    }
  });
  try {
    h.setMode('reserved2');
    const synced = await h.syncStickerLibrary(true);
    assert.equal(synced, null, '兩條路都失敗時按原約定返回 null（調用方用緩存）');
  } finally { await h.close(); }
});

await test('HTTP 返回的不是數組時不合並（防拿壞數據清空表情庫）', async () => {
  const h = await bridgeHarness({
    globals: {
      SnowLumaWebSocketClient: WsDownBot,
      // 覆蓋 harness 的通用 fetch：讓 HTTP 兜底返回一個對象而不是數組
      fetch: async (url) => ({
        ok: true,
        status: 200,
        json: async () => ({ status: 'ok', retcode: 0, data: { not: 'an array' } })
      })
    }
  });
  try {
    h.setMode('reserved2');
    const synced = await h.syncStickerLibrary(true);
    assert.equal(synced, null);
  } finally { await h.close(); }
});

console.log(`\n${failures ? 'FAILED' : 'ALL PASS'}  tests=${tests} failures=${failures}`);
if (failures) process.exit(1);
