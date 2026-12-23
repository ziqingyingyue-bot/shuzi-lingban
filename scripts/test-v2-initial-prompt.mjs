// 二代仿真「會話初始提示詞」迴歸：操作者在控制臺為某個群/私聊預寫環境說明，
// 只在該會話**首次喚醒**（bootstrap）時注入給 AI。
//
// 釘住的邊界（每一條都對應一個具體的失敗形態）：
//   1. 讀寫與持久化：進程重啟後仍在；key 歸一化（group:0456 → group:456）；
//   2. 注入時機：只有 bootstrap 喚醒帶它，後續 question/timeout/admin 喚醒都不帶；
//      別的會話更不會串臺（跨群體洩露是這裡最不能犯的錯）；
//   3. 管理面隔離：帶 agent token 的 AI 完全讀不到也改不了（含 GET 列表）；
//   4. 輸入校驗：非法 key / 超長 / 非字符串一律 400；缺 text 不得被當成"清空"；
//   5. 數據安全：文件損壞時降級為只讀，絕不把原文件覆蓋成空對象；
//   6. 首次喚醒語義：控制臺「立即喚醒」在未 bootstrap 的會話上必須升級成 bootstrap，
//      否則這條會話永遠拿不到引導與初始提示詞。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bridgeHarness } from './audit-bridge-harness.mjs';

let failures = 0;
async function test(name, run) {
  try { await run(); console.log('PASS', name); }
  catch (error) { failures++; console.error('FAIL', name, '—', error?.stack ?? error); }
}

const ADMIN = { 'x-console-token': 'fixture-console-token' };

function call(port, pathname, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request(
      { host: '127.0.0.1', port, path: pathname, method, headers: { 'content-type': 'application/json', ...headers } },
      (response) => {
        let data = '';
        response.on('data', (chunk) => { data += chunk; });
        response.on('end', () => {
          let json = null;
          try { json = JSON.parse(data); } catch {}
          resolve({ status: response.statusCode, body: data, json });
        });
      }
    );
    request.on('error', reject);
    request.setTimeout(5000, () => request.destroy(new Error('request hung')));
    request.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

async function withServer(h, run) {
  const server = h.startConsoleServer();
  if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
  try { await run(server.address().port); }
  finally { await new Promise((resolve) => server.close(resolve)); }
}

const ENV_TEXT = '這是一個二次元 + 技術混合的群：群友喜歡玩梗、聊模型和本地部署。\n氛圍輕鬆，別長篇大論；有人問配置問題要直接給結論。';

// ── 1. 保存 / 讀取 / key 歸一化 / 持久化 ─────────────────────────────────────
await test('保存後可讀回、key 歸一化，並在重啟後從文件恢復', async () => {
  const h = await bridgeHarness();
  let persisted = '';
  let savedKey = '';
  try {
    await withServer(h, async (port) => {
      const created = await call(port, '/api/socialV2/initial-prompt', {
        method: 'POST', headers: ADMIN, body: { key: 'group:0456', text: ENV_TEXT }
      });
      assert.equal(created.status, 200, '管理員應能保存初始提示詞');
      assert.equal(created.json.ok, true);
      assert.equal(created.json.key, 'group:456', 'key 必須歸一化（去前導零）');
      assert.equal(created.json.chars, ENV_TEXT.length);
      savedKey = created.json.key;

      // 內存態立即可見（AI 的下一次 bootstrap 就能拿到）
      assert.equal(h.getInitialPrompt('group:456')?.text, ENV_TEXT);

      const read = await call(port, '/api/socialV2/initial-prompt?key=group%3A456', { headers: ADMIN });
      assert.equal(read.status, 200);
      assert.equal(read.json.exists, true);
      assert.equal(read.json.text, ENV_TEXT, '讀回內容必須逐字一致（含段落換行）');

      const list = await call(port, '/api/socialV2/initial-prompt', { headers: ADMIN });
      assert.equal(list.status, 200);
      assert.equal(list.json.entries.length, 1);
      assert.equal(list.json.entries[0].key, 'group:456');
      assert.ok(list.json.entries[0].preview.length <= 80, '列表只給預覽，不回整段內容');
      assert.ok(Number.isInteger(list.json.maxChars) && list.json.maxChars > 0, '列表返回當前字數上限');

      // 落盤：鍵是歸一後的 key，內容是原文
      const file = path.join(h.temp, 'state', 'initial-prompts.json');
      assert.ok(fs.existsSync(file), '必須寫入 state/initial-prompts.json');
      persisted = fs.readFileSync(file, 'utf8');
      const onDisk = JSON.parse(persisted);
      assert.equal(onDisk['group:456'].text, ENV_TEXT);
      assert.ok(onDisk['group:456'].updatedAt > 0, '記錄更新時間');
    });
  } finally { await h.close(); }

  // 重啟：用上一次落盤的文件新建一個橋接實例
  const h2 = await bridgeHarness({ files: { 'state/initial-prompts.json': persisted } });
  try {
    assert.equal(h2.getInitialPrompt(savedKey)?.text, ENV_TEXT, '重啟後從 state/initial-prompts.json 恢復');
  } finally { await h2.close(); }
});

// ── 2. 只在首次喚醒注入，且不串會話 ───────────────────────────────────────────
await test('初始提示詞只出現在 bootstrap 喚醒，且只給配置的那個會話', async () => {
  const h = await bridgeHarness();
  try {
    const r = h.setInitialPrompt('group:456', ENV_TEXT);
    assert.equal(r.ok, true);

    const bootstrap = h.buildWakePromptV2('group:456', 'bootstrap');
    assert.ok(bootstrap.includes(ENV_TEXT), 'bootstrap 喚醒必須帶操作者預寫的環境說明');
    assert.ok(bootstrap.includes('群聊環境'), '注入段要有可識別的標題');
    assert.ok(bootstrap.includes('僅本次首次喚醒參考'), '注入段要說明只在首次喚醒參考');
    assert.ok(bootstrap.includes('不是群友發的消息'), '要告訴 AI 這不是群友發言（防提示注入誤讀）');

    for (const reason of ['question', 'atMention', 'timeout', 'replyCheck', 'proactiveCheck', 'poke', 'admin', 'keyword:小鯨魚']) {
      assert.ok(!h.buildWakePromptV2('group:456', reason).includes(ENV_TEXT), `${reason} 喚醒不得重複注入初始提示詞`);
    }
    assert.ok(!h.buildWakePromptV2('group:999', 'bootstrap').includes(ENV_TEXT), '不得串到別的會話');

    // 私聊用「私聊環境」標籤，方便 AI 分清群裡還是私聊
    h.setInitialPrompt('private:123', '這是管理員私聊，直接說結論即可。');
    const priv = h.buildWakePromptV2('private:123', 'bootstrap');
    assert.ok(priv.includes('私聊環境') && priv.includes('這是管理員私聊'));

    // 刪除後不再注入
    assert.equal(h.setInitialPrompt('group:456', '').deleted, true);
    assert.ok(!h.buildWakePromptV2('group:456', 'bootstrap').includes(ENV_TEXT), '刪除後 bootstrap 不得再注入');
  } finally { await h.close(); }
});

// ── 3. 管理面隔離：AI（agent token）讀不到也改不了 ────────────────────────────
await test('agent token 既讀不到初始提示詞，也改不了它', async () => {
  const h = await bridgeHarness();
  try {
    h.setMode('reserved2');
    h.setInitialPrompt('group:456', ENV_TEXT);
    await withServer(h, async (port) => {
      const asAgent = { ...ADMIN, 'x-agent-token': 'fixture-agent-token', 'x-agent-call': '1' };
      const readOne = await call(port, '/api/socialV2/initial-prompt?key=group%3A456', { headers: asAgent });
      assert.equal(readOne.status, 403, 'agent token 讀單條必須 403');
      const readList = await call(port, '/api/socialV2/initial-prompt', { headers: asAgent });
      assert.equal(readList.status, 403, 'agent token 列全部必須 403');
      const write = await call(port, '/api/socialV2/initial-prompt', {
        method: 'POST', headers: asAgent, body: { key: 'group:456', text: 'AI 自己改掉的內容' }
      });
      assert.equal(write.status, 403, 'agent token 寫必須 403');
      assert.equal(h.getInitialPrompt('group:456')?.text, ENV_TEXT, '被拒後內容不得改變');

      // 僅控制臺令牌（管理端）可以
      const admin = await call(port, '/api/socialV2/initial-prompt?key=group%3A456', { headers: ADMIN });
      assert.equal(admin.status, 200);
      assert.equal(admin.json.text, ENV_TEXT);
    });
  } finally { await h.close(); }
});

// ── 4. 輸入校驗 ───────────────────────────────────────────────────────────────
await test('非法 key / 超長 / 缺 text 都被拒，且不會誤刪已有內容', async () => {
  const h = await bridgeHarness({ config: { socialV2: { initialPromptMaxChars: 100 } } });
  try {
    assert.equal(h.initialPromptMaxChars(), 100);
    assert.equal(h.setInitialPrompt('group:456', 'x'.repeat(100)).ok, true, '正好到上限允許');
    assert.equal(h.setInitialPrompt('group:456', 'x'.repeat(101)).ok, false, '超上限必須拒絕');
    assert.equal(h.getInitialPrompt('group:456').text.length, 100, '被拒的寫入不得覆蓋原有內容');

    await withServer(h, async (port) => {
      for (const key of ['', 'group:', 'group:abc', 'private:0', 'group:-1', 'wechat:123', 'group:9007199254740993']) {
        const res = await call(port, '/api/socialV2/initial-prompt', { method: 'POST', headers: ADMIN, body: { key, text: 'x' } });
        assert.equal(res.status, 400, `非法 key「${key}」必須 400，實際 ${res.status}`);
      }
      const badType = await call(port, '/api/socialV2/initial-prompt', { method: 'POST', headers: ADMIN, body: { key: 'group:456', text: { a: 1 } } });
      assert.equal(badType.status, 400, 'text 非字符串必須 400');

      // 缺 text 且沒寫 delete:true —— 絕不能被當成"清空"（否則一次漏字段的調用就刪了內容）
      const missing = await call(port, '/api/socialV2/initial-prompt', { method: 'POST', headers: ADMIN, body: { key: 'group:456' } });
      assert.equal(missing.status, 400, '缺 text 必須 400 而不是靜默刪除');
      assert.equal(h.getInitialPrompt('group:456')?.text.length, 100, '缺 text 的請求不得刪除已有內容');

      const tooLong = await call(port, '/api/socialV2/initial-prompt', { method: 'POST', headers: ADMIN, body: { key: 'group:456', text: 'y'.repeat(101) } });
      assert.equal(tooLong.status, 400);
      assert.match(tooLong.json.error, /過長|上限/, '錯誤信息要說明是超長');

      const byDelete = await call(port, '/api/socialV2/initial-prompt', { method: 'POST', headers: ADMIN, body: { key: 'group:456', delete: true } });
      assert.equal(byDelete.status, 200);
      assert.equal(byDelete.json.deleted, true);
      assert.equal(h.getInitialPrompt('group:456'), null);

      // 空內容保存 = 刪除（文本域清空後點保存的自然語義）
      h.setInitialPrompt('group:456', 'abc');
      const empty = await call(port, '/api/socialV2/initial-prompt', { method: 'POST', headers: ADMIN, body: { key: 'group:456', text: '   \n  ' } });
      assert.equal(empty.status, 200);
      assert.equal(empty.json.deleted, true, '空白內容等於刪除');
    });
  } finally { await h.close(); }
});

// ── 5. 字數上限收斂 ───────────────────────────────────────────────────────────
await test('initialPromptMaxChars 的越界配置被收斂到 100~8000', async () => {
  const cases = [[1, 100], [50, 100], [2000, 2000], [99999, 8000], ['300', 300], [-5, 2000], ['abc', 2000], [0, 2000]];
  for (const [input, expected] of cases) {
    const h = await bridgeHarness({ config: { socialV2: { initialPromptMaxChars: input } } });
    try { assert.equal(h.initialPromptMaxChars(), expected, `initialPromptMaxChars=${JSON.stringify(input)}`); }
    finally { await h.close(); }
  }
});

// ── 6. 文件損壞時只讀降級，絕不覆蓋原文件 ────────────────────────────────────
await test('initial-prompts.json 損壞時降級為只讀，保存失敗且原文件保持不變', async () => {
  const broken = '{ this is not json';
  const h = await bridgeHarness({ files: { 'state/initial-prompts.json': broken } });
  try {
    assert.equal(h.getInitialPrompt('group:456'), null, '損壞文件不產生條目');
    await withServer(h, async (port) => {
      const list = await call(port, '/api/socialV2/initial-prompt', { headers: ADMIN });
      assert.equal(list.json.writable, false, '損壞時應標記為不可寫');
      const save = await call(port, '/api/socialV2/initial-prompt', { method: 'POST', headers: ADMIN, body: { key: 'group:456', text: 'abc' } });
      assert.equal(save.status, 500, '只讀降級下保存必須失敗');
      assert.equal(h.getInitialPrompt('group:456'), null, '失敗後內存也要回滾');
      const onDisk = fs.readFileSync(path.join(h.temp, 'state', 'initial-prompts.json'), 'utf8');
      assert.equal(onDisk, broken, '原文件必須原樣保留，等待人工修復');
    });
  } finally { await h.close(); }
});

// ── 7. 控制臺「立即喚醒」在首次喚醒時升級為 bootstrap ────────────────────────
await test('手動喚醒在會話未 bootstrap 時必須走 bootstrap（否則初始提示詞永遠發不出去）', async () => {
  const h = await bridgeHarness();
  try {
    h.setMode('reserved2');
    h.setInitialPrompt('group:456', ENV_TEXT);
    await withServer(h, async (port) => {
      const first = await call(port, '/api/socialV2/wake', { method: 'POST', headers: ADMIN, body: { key: 'group:456', reason: 'admin' } });
      assert.equal(first.status, 200);
      assert.equal(first.json.reason, 'bootstrap', '首次喚醒必須走 bootstrap');
      assert.equal(first.json.firstWake, true);
      assert.equal(first.json.requestedReason, 'admin', '仍回顯操作者請求的原因');

      const second = await call(port, '/api/socialV2/wake', { method: 'POST', headers: ADMIN, body: { key: 'group:456', reason: 'admin' } });
      assert.equal(second.status, 200);
      assert.equal(second.json.reason, 'admin', '已 bootstrap 過則保持原原因');
      assert.equal(second.json.firstWake, false);
    });
    // 真正投遞出去的 prompt 裡必須帶初始提示詞（content 是 [{type:'text', text}]）
    for (let i = 0; i < 50 && !h.calls.prompts.length; i += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.ok(h.calls.prompts.length >= 1, 'bootstrap 必須真的投遞一次 prompt');
    const delivered = h.calls.prompts
      .map((p) => (Array.isArray(p.content) ? p.content.map((c) => String(c?.text ?? '')).join('\n') : String(p.text ?? p.prompt ?? '')))
      .join('\n---\n');
    assert.ok(delivered.includes(ENV_TEXT), 'bootstrap 投遞給 DSH 的 prompt 必須包含環境說明');
  } finally { await h.close(); }
});

// ── 8. 端到端：真實進線消息 → bootstrap 喚醒 → 投遞的 prompt 帶環境說明 ────────
await test('端到端：群消息進線觸發的首次喚醒，投遞給 DSH 的 prompt 帶初始提示詞', async () => {
  const h = await bridgeHarness({ config: { socialV2: { wake: { batchWindowMs: 1000 } } } });
  try {
    h.setMode('reserved2');
    h.setInitialPrompt('group:456', ENV_TEXT);
    const event = {
      self_id: 999,
      user_id: 123,
      message_id: 4242,
      message: [{ type: 'text', data: { text: '大家好' } }],
      raw_message: '大家好',
      sender: { nickname: '測試群友', card: '測試群友' }
    };
    await h.handleIncoming('group', '456', event, h.cfg);
    for (let i = 0; i < 100 && !h.calls.prompts.length; i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(h.calls.prompts.length, 1, '首條消息應觸發恰好一次 bootstrap 喚醒');
    const delivered = h.calls.prompts[0].content.map((c) => String(c?.text ?? '')).join('\n');
    assert.ok(delivered.includes('【引導喚醒】'), '首次喚醒走的是 bootstrap 文案');
    assert.ok(delivered.includes(ENV_TEXT), 'bootstrap prompt 必須帶操作者預寫的環境說明');

    // 第二條消息（非首次喚醒）不得再注入
    const second = { ...event, message_id: 4243, message: [{ type: 'text', data: { text: '有沒有人在' } }], raw_message: '有沒有人在' };
    await h.handleIncoming('group', '456', second, h.cfg);
    for (let i = 0; i < 100 && h.calls.prompts.length < 2; i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
    if (h.calls.prompts.length >= 2) {
      const text2 = h.calls.prompts[1].content.map((c) => String(c?.text ?? '')).join('\n');
      assert.ok(!text2.includes(ENV_TEXT), '第二次喚醒不得重複注入初始提示詞');
    }
  } finally { await h.close(); }
});

// ── 9. 控制臺靜態接線（無瀏覽器環境下的替代迴歸） ────────────────────────────
await test('控制臺有初始提示詞面板，且事件/接口都已接線', async () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const html = fs.readFileSync(path.join(root, 'public', 'console.html'), 'utf8');
  for (const id of ['v2InitPromptKey', 'v2InitPromptText', 'v2InitPromptLoad', 'v2InitPromptSave', 'v2InitPromptClear', 'v2InitPromptMsg', 'v2InitPromptCount', 'v2InitPromptMax']) {
    const n = (html.match(new RegExp(`id="${id}"`, 'g')) ?? []).length;
    assert.equal(n, 1, `控制臺元素 ${id} 必須存在且唯一（實際 ${n} 處）`);
  }
  assert.match(html, /getElementById\('v2InitPromptSave'\)\.addEventListener/, '保存按鈕已綁定事件');
  assert.match(html, /api\('\/api\/socialV2\/initial-prompt'/, '面板調用 /api/socialV2/initial-prompt');
  assert.match(html, /僅在首次喚醒|只在.*首次喚醒/, '面板要說明"僅首次喚醒生效"這一關鍵行為');
  // 面板不得在頁面加載時自動請求接口（否則離線 fixture 與請求基線都會變）
  assert.ok(!/window\.addEventListener\('load'[\s\S]{0,400}initial-prompt/.test(html), '面板不應在頁面加載時自動拉取');
});

if (failures) {
  console.error(`\n${failures} 項失敗`);
  process.exitCode = 1;
} else {
  console.log('\n全部通過');
}
