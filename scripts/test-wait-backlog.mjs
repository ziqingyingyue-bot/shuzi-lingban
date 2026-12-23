// qq_wait_for_messages 的「漏消息窗口」迴歸（2026-10-18 修）。
//
// 真實故障：模型在思考/發消息那幾秒裡到達的消息，會落進等待窗口的縫裡 ——
//   舊實現按 `seq > 請求開始時的 lastUnreadSeq` 取 newMessages，於是這些消息
//   ① 本次不返回；② 下次請求的基線已經越過它們 ⇒ 永遠不會展示給模型；
//   ③ 又因為 readThroughSeq 是連續遊標，它們會把水位永久釘住。
// 實測會話末段：readThroughSeq 卡在 185，而模型已經看過 205；期間有人 @ 也沒進本回合。
//
// 本文件驗證修復後的契約：凡未進水位的一律補發、從最老的開始、被上限截斷時 partial=true。
import assert from 'node:assert/strict';
import http from 'node:http';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const KEY = 'group:456';
const seqs = (messages) => Array.from(messages, (m) => m.seq);
let failures = 0;
let tests = 0;

async function withBridge(run, config = {}) {
  const h = await bridgeHarness({ config: { socialV2: {
    wait: { minMs: 100, maxMs: 2000, minQuietAfterNewMs: 0 },
    // 沉睡前觀察是另一條閘門（qq_mark_read 會因此 400）；這裡要測的是水位，先關掉。
    wake: { preSleepWaitEnabled: false },
    proactive: { enabled: false },
    sticker: { enabled: false },
    ...config
  } } });
  h.setMode('reserved2');
  const st = h.getSocialV2State(KEY);
  const server = h.startConsoleServer();
  if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
  const request = (route, { body, token = st.agentToken, key = KEY, query = '' } = {}) => new Promise((resolve, reject) => {
    const headers = { 'x-console-token': 'fixture-console-token' };
    if (token) headers['x-agent-token'] = token;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const req = http.request({ hostname: '127.0.0.1', port: server.address().port,
      path: `${route.startsWith('/') ? route : `/api/socialV2/${route}`}?key=${encodeURIComponent(key)}${query}`,
      method: body === undefined ? 'GET' : 'POST', headers,
    }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode, data: JSON.parse(data) }); }
        catch (error) { reject(error); }
      });
    });
    req.on('error', reject);
    req.setTimeout(6000, () => req.destroy(new Error('fixture HTTP request timed out')));
    req.end(body === undefined ? undefined : JSON.stringify({ key, ...body }));
  });
  const append = (text) => {
    const cur = h.getSocialV2State(KEY);
    const seq = cur.lastUnreadSeq + 1;
    h.appendSocialV2Message(KEY, 'fixture-person', text, text, false, false, `fixture-${seq}`, [], '789');
    return seq;
  };
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  try { await run({ h, st, request, append, sleep }); }
  finally { await new Promise((resolve) => server.close(resolve)); await h.close(); }
}

async function test(name, run, config) {
  tests++;
  try { await run(); console.log('PASS', name); }
  catch (error) { failures++; console.error('FAIL', name, '—', error?.stack ?? error); }
}

// ── 1. 核心：思考期間到達的消息必須在下次等待裡補上 ─────────────────────────
await test('思考期間到達的消息不再漏：等待返回從水位起連續的一段', async () => {
  await withBridge(async ({ h, st, request, append, sleep }) => {
    append('第一條'); append('第二條');
    // 模型顯式讀了一次 → 水位 2
    const read = await request('unread');
    assert.equal(read.data.readThroughSeq, 2);

    // 模型在思考/發消息期間，群友又說了兩句（seq 3、4）—— 這兩條以前會永遠消失
    append('思考期間來的A'); append('思考期間來的B');

    // 模型開始等待，等待期間再來一句（seq 5）才觸發 arrived
    const waiting = request('wait', { body: { purpose: 'messages', timeoutMs: 800, quietMs: 0, minNewMessages: 1 } });
    await sleep(60);
    append('等待期間來的C');
    const result = await waiting;

    assert.equal(result.status, 200);
    assert.equal(result.data.arrived, true);
    assert.deepEqual(seqs(result.data.newMessages), [3, 4, 5], '3/4（思考期間）必須和 5（等待期間）一起補發');
    assert.equal(result.data.readThroughSeq, 5, '水位必須一次推到最新，不能卡在 2');
    assert.equal(result.data.partial, undefined, '沒被截斷時不該帶 partial');
    // 收尾可以直接提交這個水位
    const marked = await request('mark-read', { body: { throughSeq: 5 } });
    assert.equal(marked.status, 200);
    assert.equal(marked.data.readThroughSeq, 5);
    assert.equal(st.unread.length, 0);
  });
});

// ── 2. 就是那個卡死場景：水位不能因為一條縫而永久停住 ──────────────────────
await test('反覆出現「思考期間到達」也不會把水位釘死', async () => {
  await withBridge(async ({ h, request, append, sleep }) => {
    append('a'); // seq 1
    let lastThrough = (await request('unread')).data.readThroughSeq;
    assert.equal(lastThrough, 1);
    for (let round = 1; round <= 3; round += 1) {
      append(`思考期-${round}`);
      const waiting = request('wait', { body: { purpose: 'messages', timeoutMs: 800, quietMs: 0, minNewMessages: 1 } });
      await sleep(50);
      append(`等待期-${round}`);
      const result = await waiting;
      const expectThrough = 1 + round * 2;
      assert.equal(result.data.readThroughSeq, expectThrough, `第 ${round} 輪水位應推進到 ${expectThrough}`);
      assert.ok(result.data.readThroughSeq > lastThrough, '水位必須單調前進');
      lastThrough = result.data.readThroughSeq;
    }
  });
});

// ── 3. reply 用途同樣不該漏 ─────────────────────────────────────────────────
await test('reply 用途也把未進水位的消息帶上（只是不算沉睡前觀察）', async () => {
  await withBridge(async ({ request, append }) => {
    append('第一條');
    await request('unread'); // 水位 1
    append('漏網之魚'); // seq 2 未進水位
    const result = await request('wait', { body: { purpose: 'reply', timeoutMs: 300, quietMs: 0 } });
    assert.equal(result.status, 200);
    assert.deepEqual(seqs(result.data.newMessages), [2]);
    assert.equal(result.data.purpose, 'reply');
    assert.equal(result.data.preSleepWaitSatisfied, false, 'reply 用途絕不授予沉睡前觀察');
  });
});

// ── 4. 上限與 partial：一次別倒太多，但不能跳著給 ──────────────────────────
await test('積壓超過上限時從最老開始給，並標記 partial', async () => {
  // 說明：unread 緩衝默認只留 30 條，被擠掉的老消息會被水位「跳過」（既有設計：
  // 擠掉的等於不會再展示）。所以要讓補發真的觸到上限，得先把緩衝開大。
  await withBridge(async ({ h, st, request, append, sleep }) => {
    h.cfg.socialV2.context.unreadLimit = 60;
    append('已讀的一條');
    await request('unread'); // 水位 1
    for (let i = 0; i < 60; i += 1) append(`積壓-${i}`); // seq 2..61
    const waiting = request('wait', { body: { purpose: 'messages', timeoutMs: 800, quietMs: 0, minNewMessages: 1 } });
    await sleep(60);
    append('觸發的最後一條'); // seq 62
    const result = await waiting;
    const seqList = seqs(result.data.newMessages);
    assert.equal(result.data.partial, true, '被截斷必須顯式標記');
    assert.equal(seqList.length, 50, '一次最多給 waitCap 條（min(50, max(12, unreadLimit))）');
    assert.ok(seqList[0] < 10, `必須從最老的那端開始給，實際起點 ${seqList[0]}`);
    for (let i = 1; i < seqList.length; i += 1) {
      assert.equal(seqList[i], seqList[i - 1] + 1, '必須是連續一段（水位是連續遊標，跳著給就卡住）');
    }
    assert.equal(result.data.readThroughSeq, seqList[seqList.length - 1], '水位只推進到已展示的最後一條');
    assert.ok(st.unread.length > 0, '沒展示完的必須還在未讀裡');
    // 續讀：afterSeq=readThroughSeq 接著往後拿
    const rest = await request('unread', { query: `&afterSeq=${result.data.readThroughSeq}` });
    assert.equal(rest.status, 200);
    assert.equal(rest.data.messages[0].seq, result.data.readThroughSeq + 1, '續讀要從水位之後開始');
    assert.ok(rest.data.readThroughSeq > result.data.readThroughSeq, '續讀後水位繼續前進');
  });
});

// ── 5. 收尾閘門的狀態直接告訴模型（別讓它靠猜，更別用短等待去湊）─────────────
await test('短等待不算沉睡前觀察：canSleepNow=false 且 hint 給出正確的 timeoutMs', async () => {
  await withBridge(async ({ request }) => {
    // 沉睡前觀察默認要 180s；這裡故意用 300ms 的短等待去"湊"，閘門不該認
    const result = await request('wait', { body: { purpose: 'messages', timeoutMs: 300, quietMs: 0, minNewMessages: 1 } });
    assert.equal(result.status, 200);
    assert.equal(result.data.canSleepNow, false, '剛發過消息不可能立刻放行');
    assert.equal(result.data.countsAsObservation, false, 'timeoutMs < 觀察窗口 ⇒ 不算觀察');
    assert.match(result.data.hint, /qq_wait_for_messages\(timeoutMs=180000\)/, '必須給出該發的準確參數');
    assert.match(result.data.hint, /不達標/, '要點明本次不達標');
    assert.match(result.data.hint, /還需約 \d+ 秒/, '要給出還差多少秒');
  }, { wake: { preSleepWaitEnabled: true, preSleepWaitMs: 180000 } });
});

await test('閘門放行時明確說「可以直接收尾」', async () => {
  await withBridge(async ({ request, append, sleep }) => {
    append('一句話');
    await sleep(260); // 觀察窗口配成 200ms，安靜夠了
    const result = await request('wait', { body: { purpose: 'messages', timeoutMs: 200, quietMs: 0, minNewMessages: 1 } });
    assert.equal(result.status, 200);
    assert.equal(result.data.canSleepNow, true, `安靜滿窗口後應放行：${JSON.stringify(result.data.hint)}`);
    assert.match(result.data.hint, /可以直接收尾/);
    assert.doesNotMatch(result.data.hint, /還不能收尾/);
  }, { wake: { preSleepWaitEnabled: true, preSleepWaitMs: 200 } });
});

await test('purpose=reply 不帶收尾閘門字段（免得誤導首答前就去睡）', async () => {
  await withBridge(async ({ request, append }) => {
    append('在嗎');
    const result = await request('wait', { body: { purpose: 'reply', timeoutMs: 200, quietMs: 0 } });
    assert.equal(result.status, 200);
    assert.equal(result.data.canSleepNow, undefined);
    assert.equal(result.data.countsAsObservation, undefined);
    assert.equal(result.data.hint, undefined);
    assert.equal(result.data.preSleepWaitRemainingMs, undefined);
  }, { wake: { preSleepWaitEnabled: true, preSleepWaitMs: 180000 } });
});

console.log(`\n${failures ? 'FAILED' : 'ALL PASS'}  tests=${tests} failures=${failures}`);
if (failures) process.exit(1);
