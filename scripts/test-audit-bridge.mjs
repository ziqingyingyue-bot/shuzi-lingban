import assert from 'node:assert/strict';
import { bridgeHarness } from './audit-bridge-harness.mjs';
import http from 'node:http';

let failures = 0;
async function test(name, run, options) {
  const h = await bridgeHarness(options);
  try { await run(h); console.log('PASS', name); }
  catch (error) { failures++; console.error('FAIL', name, error.message); }
  finally { await h.close(); }
}
await test('#153 startup accepts explicit none', async (h) => {
  assert.equal(h.cfg.dsh.reasoningEffort, 'none');
}, { config: { dsh: { reasoningEffort: 'none' } } });
for (const effort of ['xHigh', 'HIGH', 'Low', 'MAX']) {
  await test(`#153 startup preserves adapter-owned effort ${effort}`, async (h) => {
    assert.equal(h.cfg.dsh.reasoningEffort, effort);
  }, { config: { dsh: { reasoningEffort: effort } } });
}
await test('#153 omitted effort keeps the max default', async (h) => {
  assert.equal(h.cfg.dsh.reasoningEffort, 'max');
}, { config: { dsh: {} } });
await test('closed-agent session is not reused after switching to chat', async (h) => {
  h.setMode('closed-agent');
  const privileged = await h.ensureSession('private:123');
  h.setMode('chat');
  const restricted = await h.ensureSession('private:123');
  assert.notEqual(restricted, privileged);
  assert.equal(h.calls.created.at(-1).agentPreset, 'qq-chat');
  assert.ok(h.calls.cancelled.includes(privileged));
});
await test('unavailable preset catalogue fails closed for QQ and learner sessions', async (h) => {
  h.setPresets([]);
  assert.equal(h.resolvePresetName('missing', { strict: true }), '');
  await assert.rejects(h.ensureSession('group:456'));
  await assert.rejects(h.ensureSlangLearnerSession());
  assert.equal(h.calls.created.length, 0);
});
await test('session creation crossing a mode change never accepts stale permissions', async (h) => {
  h.setMode('closed-agent');
  let release;
  const original = h.api.sessions.create;
  h.api.sessions.create = async (params) => {
    const result = await original(params);
    await new Promise((resolve) => { release = resolve; });
    return result;
  };
  const pending = h.ensureSession('private:123');
  while (!release) await new Promise((resolve) => setImmediate(resolve));
  h.setMode('chat');
  release();
  await assert.rejects(pending);
  assert.equal(h.state.sessions['private:123'], undefined);
});
await test('queued send rechecks allowlist at actual transport time', async (h) => {
  const sending = h.sendToQQ('group:456', 'fixture');
  h.cfg.allow.groups = [];
  await sending;
  assert.equal(h.calls.sent.length, 0);
});
await test('old prompt completion cannot delete replacement queue after reset', async (h) => {
  const release = [];
  h.api.sessions.prompt = async () => {
    await new Promise((resolve) => release.push(resolve));
    return { result: { ok: true, value: {} } };
  };
  const first = h.deliverPrompt('group:456', 'first');
  while (release.length < 1) await new Promise((resolve) => setImmediate(resolve));
  h.drainPromptQueue('group:456', 'reset');
  const second = h.deliverPrompt('group:456', 'second');
  while (release.length < 2) await new Promise((resolve) => setImmediate(resolve));
  const replacement = h.promptQueues.get('group:456');
  release[0](); await first;
  assert.equal(h.promptQueues.get('group:456'), replacement);
  release[1](); await second;
});
await test('same-policy sessions are reused but legacy unlabelled sessions are replaced', async (h) => {
  const first = await h.ensureSession('private:123');
  assert.equal(await h.ensureSession('private:123'), first);
  delete h.state.sessionPolicies['private:123'];
  assert.notEqual(await h.ensureSession('private:123'), first);
});
await test('reset during model selection cannot return a detached session', async (h) => {
  h.api.sessions.selectModel = async () => {
    h.resetEpoch();
    return { result: { ok: true, value: { selected: {} } } };
  };
  await assert.rejects(h.ensureSession('private:123'));
  assert.equal(h.state.sessions['private:123'], undefined);
});
await test('malformed HTTP request targets return 400 without hanging', async (h) => {
  const server = h.startConsoleServer();
  if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
  try {
    const status = await new Promise((resolve, reject) => {
      const request = http.request({ host: '127.0.0.1', port: server.address().port, path: 'http://[', method: 'GET' }, (response) => {
        response.resume(); response.on('end', () => resolve(response.statusCode));
      });
      request.on('error', reject);
      request.setTimeout(1500, () => request.destroy(new Error('request hung')));
      request.end();
    });
    assert.equal(status, 400);
  } finally { await new Promise((resolve) => server.close(resolve)); }
});
{ // 控制臺重置路徑必須與 retireSession 一樣：清掉權限元數據並終止 DSH 側排隊的工作。
  const h = await bridgeHarness();
  const server = h.startConsoleServer();
  try {
    if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
    const sessionId = await h.ensureSession('private:123');
    assert.ok(h.state.sessionPolicies['private:123'], 'policy should exist before reset');
    h.calls.cancelled.length = 0;
    const status = await new Promise((resolve, reject) => {
      const request = http.request({ host: '127.0.0.1', port: server.address().port, path: '/api/session/reset?token=fixture-console-token', method: 'POST',
        headers: { 'content-type': 'application/json' } }, (response) => {
        response.resume();
        response.on('end', () => resolve(response.statusCode));
      });
      request.on('error', reject);
      request.setTimeout(3000, () => request.destroy(new Error('reset request hung')));
      request.end(JSON.stringify({ key: 'private:123' }));
    });
    assert.equal(status, 200);
    assert.equal(h.state.sessions['private:123'], undefined);
    assert.equal(h.state.sessionPolicies['private:123'], undefined, 'policy must not be orphaned by reset');
    assert.ok(h.calls.cancelled.includes(sessionId), 'reset must stop the retired DSH session');
    console.log('PASS console reset drops the session policy and stops the retired DSH session');
  } catch (error) { failures++; console.error('FAIL console reset cleanup:', error.message); }
  finally { await new Promise((resolve) => server.close(resolve)); await h.close(); }
}
{
  const image = Buffer.from('89504e470d0a1a0a00000000', 'hex');
  let body;
  const h = await bridgeHarness({ globals: {
    safeFetchBuffer: async () => ({ buffer: image }),
    validateFetchUrl: async () => { throw new Error('must fetch validated bytes instead of passing a URL'); },
    fetch: async (_url, init) => {
      body = JSON.parse(init.body);
      return { ok: true, json: async () => ({ status: 'ok', retcode: 0, data: { message_id: 1 } }) };
    },
  } });
  try {
    await h.sendStickerV2('group:456', 'fixture-sticker');
    assert.equal(body.message.find((part) => part.type === 'image').data.file, 'base64://' + image.toString('base64'));
    console.log('PASS sticker sending gives OneBot validated bytes, never a URL to refetch');
  } catch (error) { failures++; console.error('FAIL safe sticker sending:', error.message); }
  finally { await h.close(); }
}
// ── 語音發送（AI 通道）的安全邊界 ────────────────────────────────────────────
// 語音比文本更"重"（真的會說話、不可撤回），所以這裡逐條釘住它的閘門：
// 來源只能是語音庫、白名單必須命中、限流要生效、文件名審計要攔住本機路徑。
{
  const fs = await import('node:fs');
  const path = await import('node:path');
  // 默認出廠配置是 voice.enabled=false（AI 不能發語音）；這裡顯式打開，
  // 才能測"打開之後"的各項閘門。關閉時的行為單獨在下面釘一條。
  const voiceOn = { socialV2: { voice: { enabled: true } } };
  const h = await bridgeHarness({ config: voiceOn });
  try {
    // 語音庫 fixture：臨時 config 的 ROOT 之下，voice.dir 默認 'audio'
    const audioDir = path.join(h.temp, 'audio');
    fs.mkdirSync(audioDir, { recursive: true });
    fs.writeFileSync(path.join(audioDir, 'hello.mp3'), Buffer.alloc(1024, 1));
    // 庫外的文件（模擬"隨便一個本地文件"）
    const outside = path.join(h.temp, 'outside-secret.mp3');
    fs.writeFileSync(outside, Buffer.alloc(1024, 1));

    const names = h.voiceLibrary().map((v) => v.name);
    assert.ok(names.includes('hello.mp3'), '語音庫列出庫內音頻');
    assert.ok(!names.some((n) => n.includes(h.temp)), '語音庫不返回絕對路徑');

    // 1) AI 只能按語音庫名字取文件
    const okPath = h.resolveVoicePathForV2('hello');
    assert.equal(okPath.path, path.join(audioDir, 'hello.mp3'), 'AI 省略擴展名也能命中語音庫文件');

    // 2) 絕對路徑默認被拒（防 prompt injection 拿任意本地文件外發）
    assert.throws(() => h.resolveVoicePathForV2(outside), /語音庫|絕對路徑/, 'AI 傳庫外絕對路徑被拒');
    assert.throws(() => h.resolveVoicePathForV2('C:\\Windows\\Media\\Alarm01.wav'), /語音庫|絕對路徑/, 'AI 傳系統絕對路徑被拒');

    // 3) 遠程/內聯來源被拒（體積與來源都不可控）
    for (const bad of ['https://example.com/a.mp3', 'base64://AAAA', 'data:audio/mp3;base64,AAAA']) {
      assert.throws(() => h.resolveVoicePathForV2(bad), /不接受|只能/, `AI 傳 ${bad.split(':')[0]} 來源被拒`);
    }

    // 4) 真發一條（虛擬網關）：必須是 record 段、且 file 指向庫內文件
    const sent = await h.sendVoiceForV2('group:456', 'hello.mp3', { readback: false });
    const call = h.calls.http.find((c) => c.url.endsWith('/send_group_msg'));
    assert.ok(call, '語音走 send_group_msg');
    assert.equal(call.body.group_id, 456, '語音發給正確群');
    assert.equal(call.body.message.length, 1, '語音只發一個段');
    assert.equal(call.body.message[0].type, 'record', '段類型是 record');
    assert.equal(call.body.message[0].data.file, path.join(audioDir, 'hello.mp3'), 'record 段指向庫內絕對路徑');
    assert.equal(sent.messageId, 9001, '返回網關 message_id');
    assert.equal(sent.readback, null, '顯式關掉回讀時不調 fetch_ptt_text');

    // 5) 落地校驗：默認用 get_msg 回讀確認這條消息真的帶 record 段
    const h2 = await bridgeHarness({ config: voiceOn });
    try {
      const dir2 = path.join(h2.temp, 'audio');
      fs.mkdirSync(dir2, { recursive: true });
      fs.writeFileSync(path.join(dir2, 'hi.mp3'), Buffer.alloc(512, 1));
      const sent2 = await h2.sendVoiceForV2('group:456', 'hi.mp3');
      // 注意：這些對象來自 vm realm，deepEqual 會因原型不同而失敗 → 逐字段斷言
      assert.equal(sent2.verification?.confirmed, true, '默認回讀 get_msg 確認 record 段');
      assert.equal(sent2.verification?.duration, 3, '回讀到語音時長');
      // 校驗結果**不能**把源文件路徑回傳給 AI（私聊 get_msg 會把本機路徑塞進 record.url）
      assert.equal(sent2.verification?.file, undefined, '校驗結果不回傳文件路徑（防路徑洩露進模型上下文）');
      assert.ok(h2.calls.http.some((c) => c.url.endsWith('/get_msg')), '校驗走 get_msg');
      assert.equal(sent2.readback, null, '默認不索取轉寫（自己發的語音沒有轉寫）');
      // 關掉校驗時不發 get_msg
      const h2b = await bridgeHarness({ config: voiceOn });
      try {
        const dir2b = path.join(h2b.temp, 'audio');
        fs.mkdirSync(dir2b, { recursive: true });
        fs.writeFileSync(path.join(dir2b, 'hi.mp3'), Buffer.alloc(512, 1));
        const sent2b = await h2b.sendVoiceForV2('group:456', 'hi.mp3', { verify: false });
        assert.equal(sent2b.verification, null, 'verify=false 時不做回讀校驗');
        assert.ok(!h2b.calls.http.some((c) => c.url.endsWith('/get_msg')), 'verify=false 時不發 get_msg');
      } finally { await h2b.close(); }
    } finally { await h2.close(); }

    // 6) 文件名審計：含本機路徑特徵的名字不許外發。
    //    resolveVoicePathForV2 允許絕對路徑的"文件名形態"由 allowAbsolutePath 管；
    //    這裡直接喂一個**看起來就像本機路徑**的名字，驗證審計層會攔下來。
    await assert.rejects(
      () => h.sendVoiceForV2('group:456', 'C:\\Users\\somebody\\secret-voice.mp3', { readback: false }),
      /敏感信息|語音庫|絕對路徑/,
      '文件名含本機路徑特徵被審計/來源校驗攔截'
    );

    // 7) 限流：語音額度獨立計數，超限拒絕
    const h3 = await bridgeHarness({ config: { socialV2: { voice: { enabled: true, maxPerMinute: 1, maxPerHour: 2 } } } });
    try {
      const dir3 = path.join(h3.temp, 'audio');
      fs.mkdirSync(dir3, { recursive: true });
      fs.writeFileSync(path.join(dir3, 'a.mp3'), Buffer.alloc(512, 1));
      await h3.sendVoiceForV2('group:456', 'a.mp3', { readback: false });
      await assert.rejects(
        () => h3.sendVoiceForV2('group:456', 'a.mp3', { readback: false }),
        /頻率超限|每分鐘/,
        '同一分鐘內第二條語音被限流（每分鐘 1 條）'
      );
      // 額度只在發出後才記賬：參數錯誤不應吃掉配額
      const h4 = await bridgeHarness({ config: { socialV2: { voice: { enabled: true, maxPerMinute: 1, maxPerHour: 2 } } } });
      try {
        const dir4 = path.join(h4.temp, 'audio');
        fs.mkdirSync(dir4, { recursive: true });
        fs.writeFileSync(path.join(dir4, 'a.mp3'), Buffer.alloc(512, 1));
        await assert.rejects(() => h4.sendVoiceForV2('group:456', 'nope.mp3'), /找不到/, '不存在的音頻被拒');
        // 失敗沒有消耗額度 → 緊接著真發一條應當成功
        const ok2 = await h4.sendVoiceForV2('group:456', 'a.mp3', { readback: false });
        assert.equal(ok2.messageId, 9001, '失敗不吃額度：隨後發送成功');
      } finally { await h4.close(); }
    } finally { await h3.close(); }

    // 8) 語音功能總開關關閉時，**AI 通道**徹底拒絕
    const h5 = await bridgeHarness({ config: { socialV2: { voice: { enabled: false } } } });
    try {
      await assert.rejects(() => h5.sendVoiceForV2('group:456', 'a.mp3'), /已關閉/, 'voice.enabled=false 時 AI 通道拒絕發送');
    } finally { await h5.close(); }

    // 9) 但**操作者通道**不受這個開關影響：否則"默認不啟用"會變成"連手動試發都做不了"
    const h6 = await bridgeHarness({ config: { socialV2: { voice: { enabled: false } } } });
    try {
      const dir6 = path.join(h6.temp, 'audio');
      fs.mkdirSync(dir6, { recursive: true });
      fs.writeFileSync(path.join(dir6, 'a.mp3'), Buffer.alloc(512, 1));
      const sent6 = await h6.sendVoiceV2('group:456', path.join(dir6, 'a.mp3'), { guard: false, audit: true });
      assert.equal(sent6.messageId, 9001, 'voice.enabled=false 時操作者仍能發（AI 開關不該封死手動路徑）');
    } finally { await h6.close(); }

    // 10) 音量：倍數會傳給音頻處理，並原樣回報給調用方
    const h7 = await bridgeHarness({ config: voiceOn });
    try {
      const dir7 = path.join(h7.temp, 'audio');
      fs.mkdirSync(dir7, { recursive: true });
      fs.writeFileSync(path.join(dir7, 'a.mp3'), Buffer.alloc(512, 1));
      const loud = await h7.sendVoiceV2('group:456', path.join(dir7, 'a.mp3'), { guard: false, audit: true, audio: { volume: 2.5 } });
      assert.equal(loud.volume, 2.5, '音量倍數透傳到音頻處理');
      assert.equal(loud.audioMode, 'volume', 'mode 標為 volume');
      assert.match(loud.audioProcessing, /250%/, '處理說明含百分比');
      const normal = await h7.sendVoiceV2('group:456', path.join(dir7, 'a.mp3'), { guard: false, audit: true });
      assert.equal(normal.audioMode, 'original', '不傳音量時保持原樣（不轉碼）');
      assert.equal(normal.audioProcessing, '原始音量', '原樣時說明為"原始音量"');
      const smart = await h7.sendVoiceV2('group:456', path.join(dir7, 'a.mp3'), { guard: false, audit: true, audio: { normalize: true, loudness: 'loud' } });
      assert.equal(smart.audioMode, 'loudnorm', '智能音量 mode=loudnorm');
      assert.match(smart.audioProcessing, /-13/, '智能音量按檔位給出目標 LUFS');
      // 非法音量必須被攔下（而不是把奇怪的值丟給 ffmpeg）
      await assert.rejects(
        () => h7.sendVoiceForV2('group:456', 'a.mp3', { verify: false, audio: { volume: 99 } }),
        /0\.1~4/,
        '越界音量被拒'
      );
      await assert.rejects(
        () => h7.sendVoiceForV2('group:456', 'a.mp3', { verify: false, audio: { normalize: true, loudness: 'nope' } }),
        /未知的響度檔位/,
        '未知響度檔位被拒'
      );
    } finally { await h7.close(); }

    console.log('PASS voice sending enforces library-only source, whitelist, budget, name audit and volume');
  } catch (error) { failures++; console.error('FAIL voice sending guards:', error.message); }
  finally { await h.close(); }
}

// ── 語音路徑：allowAbsolutePath 不再放寬 AI 通道（任意本機音頻外發）────────────
// 審計發現：開關打開時 resolveVoicePathForV2 會把 AI 給的絕對路徑直接交給
// resolveAudioSource 解析，於是群友用提示注入就能讓 AI 把本機任意音頻（< 20MB）
// 發到群裡；而 inspectAudio 在 ffprobe 不可用時對任何文件都放行。
// 現在即使開了開關，絕對路徑也必須落在語音庫目錄之內。
{
  const fs = await import('node:fs');
  const path = await import('node:path');
  const h = await bridgeHarness({ config: { socialV2: { voice: { enabled: true, allowAbsolutePath: true, maxPerMinute: 50, maxPerHour: 50 } } } });
  try {
    const libraryDir = path.join(h.temp, 'audio');
    const outsideDir = path.join(h.temp, 'outside');
    fs.mkdirSync(libraryDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(libraryDir, 'inside.mp3'), Buffer.alloc(512, 1));
    const outsideFile = path.join(outsideDir, 'secret.mp3');
    fs.writeFileSync(outsideFile, Buffer.alloc(512, 2));

    // 庫外的絕對路徑必須被拒絕（即使 allowAbsolutePath=true）
    await assert.rejects(
      () => h.sendVoiceForV2('group:456', outsideFile, { readback: false }),
      /語音庫/,
      'allowAbsolutePath=true 時庫外絕對路徑仍必須被拒絕'
    );
    // 相對穿越同樣必須被拒絕
    await assert.rejects(
      () => h.sendVoiceForV2('group:456', path.join('..', 'outside', 'secret.mp3'), { readback: false }),
      /語音庫|\.\./,
      '相對路徑穿越必須被拒絕'
    );
    // 庫內的絕對路徑應當仍然可用（開關的合理用途）
    const inside = await h.sendVoiceForV2('group:456', path.join(libraryDir, 'inside.mp3'), { readback: false });
    assert.equal(inside.messageId, 9001, '庫內絕對路徑仍可發送');
    console.log('PASS voice absolute paths stay confined to the library even when allowAbsolutePath is on');
  } catch (error) { failures++; console.error('FAIL voice library confinement:', error.message); }
  finally { await h.close(); }
}

// agent token 默認拒絕：MCP 的 v2 工具同時攜帶 x-console-token 與 x-agent-token，
// 因此僅靠控制臺令牌擋不住 QQ 群裡的 AI。人格/提示詞/思考強度/白名單/重啟等管理端點
// 必須對 agent token 一律 403，否則 AI 能改寫自己的系統提示詞或給自己提權。
{
  const h = await bridgeHarness();
  const server = h.startConsoleServer();
  try {
    if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
    const port = server.address().port;
    const call = (path, method = 'GET', headers = {}, body) => new Promise((resolve, reject) => {
      const request = http.request(
        { host: '127.0.0.1', port, path, method, headers: { 'content-type': 'application/json', ...headers } },
        (response) => {
          let data = '';
          response.on('data', (chunk) => { data += chunk; });
          response.on('end', () => resolve({ status: response.statusCode, body: data }));
        },
      );
      request.on('error', reject);
      request.setTimeout(3000, () => request.destroy(new Error('request hung')));
      request.end(body === undefined ? undefined : JSON.stringify(body));
    });
    const adminOnly = { 'x-console-token': 'fixture-console-token' };
    const asAgent = { ...adminOnly, 'x-agent-token': 'fixture-agent-token' };
    const mustDeny = [
      ['GET', '/api/roles'], ['GET', '/api/roles/content?name=x'], ['GET', '/api/roles?x=1'],
      ['POST', '/api/roles/create'], ['POST', '/api/roles/update'],
      ['POST', '/api/roles/rename'], ['POST', '/api/roles/delete'],
      ['GET', '/api/preset/sim-prompt'], ['POST', '/api/preset/sim-prompt'],
      ['GET', '/api/preset/sim-prompt/backups'], ['POST', '/api/preset/sim-prompt/restore'],
      ['GET', '/api/dsh/model'], ['POST', '/api/dsh/effort'],
      ['GET', '/api/whitelist'], ['POST', '/api/whitelist'], ['POST', '/api/restart'],
      ['POST', '/api/console/token'], ['GET', '/api/role'], ['POST', '/api/role'],
    ];
    for (const [method, path] of mustDeny) {
      const res = await call(path, method, asAgent, method === 'POST' ? {} : undefined);
      assert.equal(res.status, 403, `${method} ${path} 必須對 agent token 拒絕，實際 HTTP ${res.status}`);
    }
    // 繞過嘗試：路徑穿越與重複斜槓在 URL 解析後仍需被拒
    for (const path of ['/api/roles/../roles', '/api//roles', '/api/./roles', '/api/roles/']) {
      const res = await call(path, 'GET', asAgent);
      assert.notEqual(res.status, 200, `${path} 不得繞過 agent token 限制（實際 HTTP ${res.status}）`);
    }
    // 允許面：AI 真正需要的只讀接口不應被誤傷
    const allowed = await call('/api/status', 'GET', asAgent);
    assert.equal(allowed.status, 200, '/api/status 應對 agent token 放行');
    // 同一批管理端點，管理員（僅控制臺令牌）應可正常訪問
    h.api.callUnary = async (method) => {
      assert.equal(method, 'session.modelCatalog');
      return { result: { ok: true, value: { groups: [{ id: 'deepseek-official', models: [{
        id: 'deepseek-flash', reasoning: { efforts: ['low', 'xHigh', 'HIGH', 'Low', 'MAX'].map(id => ({ id, name: id })), defaultEffort: 'xHigh' }
      }] }] } } };
    };
    const adminOk = await call('/api/dsh/model', 'GET', adminOnly);
    assert.equal(adminOk.status, 200, '管理員應能訪問 /api/dsh/model');
    const modelView = JSON.parse(adminOk.body);
    assert.deepEqual(modelView.options, ['low', 'xHigh', 'HIGH', 'Low', 'MAX', 'none'], '#153 保留適配器檔位並始終提供不下發選項');
    assert.equal(modelView.providerDefault, 'xHigh');
    h.api.callUnary = async () => ({ result: { ok: true, value: { groups: [{ id: 'deepseek-official', models: [{
      id: 'deepseek-flash', name: 'Model without reasoning controls'
    }] }] } } });
    const noEffortView = JSON.parse((await call('/api/dsh/model', 'GET', adminOnly)).body);
    assert.deepEqual(noEffortView.options, ['none'], '#153 模型無思考檔位時只提供不下發');
    assert.equal(noEffortView.catalogSource, 'dsh', '省略 reasoning 是目錄公佈的無思考能力，不能回退內置檔位');
    assert.equal(noEffortView.providerDefault, null);
    for (const effort of ['xHigh', 'HIGH', 'Low', 'MAX']) {
      const customSave = await call('/api/dsh/effort', 'POST', adminOnly, { reasoningEffort: effort });
      assert.equal(customSave.status, 200);
      assert.equal(h.cfg.dsh.reasoningEffort, effort);
      assert.equal(JSON.parse((await call('/api/dsh/model', 'GET', adminOnly)).body).reasoningEffort, effort);
    }
    const noneSave = await call('/api/dsh/effort', 'POST', adminOnly, { reasoningEffort: 'none' });
    assert.equal(noneSave.status, 200);
    assert.equal(h.cfg.dsh.reasoningEffort, 'none');
    assert.equal(JSON.parse((await call('/api/dsh/model', 'GET', adminOnly)).body).reasoningEffort, 'none');
    const invalidSave = await call('/api/dsh/effort', 'POST', adminOnly, { reasoningEffort: '' });
    assert.equal(invalidSave.status, 400);
    assert.equal(h.cfg.dsh.reasoningEffort, 'none', '無效配置不得覆蓋已保存值');
    console.log('PASS agent token cannot reach persona/prompt/effort/whitelist admin endpoints');
  } catch (error) { failures++; console.error('FAIL agent token admin isolation:', error.message); }
  finally { await new Promise((resolve) => server.close(resolve)); await h.close(); }
}
// ── 控制臺入口的傳輸層防護：Host 頭 + 令牌定長比較 + /api/authorize/read 鑑權 ──
// 這三條都是「審計發現 → 加固」的結果，釘住它們以防以後被無意改回去。
{
  const h = await bridgeHarness();
  const server = h.startConsoleServer();
  try {
    if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
    const port = server.address().port;
    const call = (path, method = 'GET', headers = {}, body) => new Promise((resolve, reject) => {
      const request = http.request(
        { host: '127.0.0.1', port, path, method, headers: { 'content-type': 'application/json', ...headers } },
        (response) => {
          let data = '';
          response.on('data', (chunk) => { data += chunk; });
          response.on('end', () => resolve({ status: response.statusCode, body: data }));
        },
      );
      request.on('error', reject);
      request.setTimeout(3000, () => request.destroy(new Error('request hung')));
      request.end(body === undefined ? undefined : JSON.stringify(body));
    });
    const admin = { 'x-console-token': 'fixture-console-token' };

    // ① DNS rebinding 硬化：非本機 Host 一律拒絕（即使帶著正確的控制臺令牌）。
    // 注意 Host 必須走 headers（Node 會用 options.host 覆蓋它，那樣測不到偽造 Host）。
    for (const host of ['evil.example.com:' + port, '127.0.0.1:1', 'localhost']) {
      const res = await call('/api/status', 'GET', { ...admin, host });
      assert.equal(res.status, 403, `Host=${host} 必須被拒絕，實際 HTTP ${res.status}`);
    }
    // 合法的三個 Host 都要放行（127.0.0.1 / localhost / [::1] 加實際端口）
    for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]) {
      const res = await call('/api/status', 'GET', { ...admin, host });
      assert.equal(res.status, 200, `Host=${host} 應被接受，實際 HTTP ${res.status}`);
    }

    // ② 令牌比較必須是定長：錯長度/錯內容的令牌都不得通過（不能因為"前綴對"就放行）。
    // 注意 Node 的 HTTP 客戶端會自動裁掉自定義頭的首尾空白，所以"帶尾空格"這一類
    // 必須用 ?token= 傳（控制臺本來就接受這種入口，它才是真實的攻擊面）。
    for (const token of ['fixture-console-token-x', 'fixture-console-toke', 'FIXTURE-CONSOLE-TOKEN', 'fixture-console-token ']) {
      const res = await call(`/api/status?token=${encodeURIComponent(token)}`, 'GET');
      assert.equal(res.status, 401, `令牌「${token}」不得通過鑑權，實際 HTTP ${res.status}`);
    }
    const noHeader = await call('/api/status', 'GET');
    assert.equal(noHeader.status, 401, '不帶令牌必須被拒絕');

    // ③ /api/authorize/read 不再接受空令牌（它曾對 agent 流量開放 ⇒ 成為免鑑權入口）。
    const noToken = await call('/api/authorize/read', 'POST', { ...admin, 'x-agent-token': 'x' }, { key: 'group:456' });
    assert.equal(noToken.status, 403, '空會話令牌必須被拒絕');
    console.log('PASS console rejects foreign Host headers, non-exact tokens and token-less authorize/read');
  } catch (error) { failures++; console.error('FAIL console transport guards:', error.message); }
  finally { await new Promise((resolve) => server.close(resolve)); await h.close(); }
}

if (failures) process.exitCode = 1;
