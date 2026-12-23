// 併發與邊界體檢：確認語音系統在「同時多個請求 / 異常輸入 / 重名 / 缺目錄」下不炸、不亂。
// 需要 GUI 服務已在運行（用 QQ_BRIDGE_TEST_LIVE=1 啟用；默認跳過，避免 CI 依賴外部進程）。
//
// 用法：
//   1) 另開一個窗口：node voice-gui.mjs --no-open --port 3215
//   2) $env:QQ_BRIDGE_TEST_LIVE="1"; node scripts/test-voice-concurrency.mjs --port 3215
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0;
let fail = 0;
const ok = (cond, name, extra = '') => {
  if (cond) { pass += 1; console.log(`  ✅ ${name}${extra ? ' — ' + extra : ''}`); }
  else { fail += 1; console.error(`  ❌ ${name}${extra ? ' — ' + extra : ''}`); }
};

// ── 離線部分：純函數邊界 ────────────────────────────────────────────────────
console.log('## 純函數邊界');
{
  const core = await import(new URL('../src/voice-core.js', import.meta.url).href);

  ok(core.listAudioFiles(path.join(ROOT, 'no-such-dir-xyz')).length === 0, '目錄不存在 → 返回空數組（不拋）');
  ok(core.describeAudio(null) === '未知音頻', 'describeAudio(null) 不炸');
  ok(core.describeAudio({}) === '未知音頻', 'describeAudio({}) 不炸');
  ok(core.formatDuration(0) === '0秒' && core.formatDuration(-5) === '0秒', '負時長被夾到 0');
  ok(core.formatBytes(0) === '0 B', 'formatBytes(0)');
  ok(core.parseTargetKey('group:0') === null, 'group:0 視為非法（QQ 號必須為正）');
  ok(core.parseTargetKey('GROUP:1') === null, '大寫 GROUP 不識別（大小寫敏感，避免歧義）');
  ok(core.sanitizeUploadName('') === 'audio.mp3', '空文件名 → audio.mp3');
  ok(core.sanitizeUploadName('a'.repeat(300)).length <= 120, '超長文件名被截斷到 ≤120');
  ok(core.sanitizeUploadName('a'.repeat(300)).endsWith('.mp3'), '截斷後仍帶擴展名');

  // 同名遞增不能無限循環
  const tmp = fs.mkdtempSync(path.join(process.env.TEMP || '/tmp', 'voice-uniq-'));
  fs.writeFileSync(path.join(tmp, 'x.mp3'), '1');
  ok(core.uniqueLibraryPath(tmp, 'x.mp3').endsWith('x-2.mp3'), '同名 → x-2.mp3');
  for (let i = 2; i <= 4; i++) fs.writeFileSync(path.join(tmp, `x-${i}.mp3`), '1');
  ok(core.uniqueLibraryPath(tmp, 'x.mp3').endsWith('x-5.mp3'), '連續同名 → x-5.mp3');
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ── 在線部分：併發與異常輸入 ────────────────────────────────────────────────
if (process.env.QQ_BRIDGE_TEST_LIVE !== '1') {
  console.log('\n## 併發/端點（跳過：設 QQ_BRIDGE_TEST_LIVE=1 且 GUI 已啟動）');
} else {
  const portArg = process.argv.find((a) => a.startsWith('--port='));
  const port = Number(portArg ? portArg.split('=')[1] : (process.env.VOICE_GUI_PORT || 3215));
  const base = `http://127.0.0.1:${port}`;
  // GUI 現在住在 voice-tool/，令牌地址文件寫在那邊；舊位置也兼容找一下。
  const tokenFiles = [
    path.resolve(ROOT, '..', 'voice-tool', 'state', 'voice-gui-url.txt'),
    path.join(ROOT, 'state', 'voice-gui-url.txt')
  ];
  let token = '';
  try {
    for (const f of tokenFiles) {
      const m = (fs.readFileSync(f, 'utf8').match(/[?&]t=([\w-]+)/) || [])[1];
      if (m) { token = m; break; }
    }
  } catch {}
  if (!token) {
    ok(false, `無法從 voice-tool/state/voice-gui-url.txt 取到令牌（GUI 是否在 ${port} 上運行？）`);
  } else {
    const headers = { 'x-voice-token': token, 'content-type': 'application/json' };
    const boot = await fetch(`${base}/api/bootstrap`, { headers }).then((r) => r.json());
    const voice = boot.library?.items?.find((v) => v.ok !== false);
    const group = boot.targets?.groups?.[0];

    console.log('\n## 併發 dry-run（10 個同時打）');
    {
      const t0 = Date.now();
      const results = await Promise.all(Array.from({ length: 10 }, () => fetch(`${base}/api/send`, {
        method: 'POST', headers,
        body: JSON.stringify({ name: voice.name, target: group.key, dryRun: true })
      }).then((r) => r.json()).catch((e) => ({ ok: false, error: e.message }))));
      const good = results.filter((r) => r.ok === true && r.dryRun === true).length;
      ok(good === 10, '10 個併發請求全部成功', `${good}/10，耗時 ${Date.now() - t0}ms`);
      ok(new Set(results.map((r) => r.detail)).size === 1, '併發結果一致（無串臺）');
    }

    console.log('\n## 異常輸入');
    const cases = [
      ['空 body', {}, 400],
      ['未知語音', { name: '不存在.mp3', target: group.key, dryRun: true }, 404],
      ['非法目標', { name: voice.name, target: 'group:abc', dryRun: true }, 400],
      ['缺目標', { name: voice.name, dryRun: true }, 400],
      ['穿越路徑', { name: '../../../config.json', target: group.key, dryRun: true }, 400],
      ['None 目標類型', { name: voice.name, target: 'channel:1', dryRun: true }, 400],
    ];
    for (const [label, body, expect] of cases) {
      const res = await fetch(`${base}/api/send`, { method: 'POST', headers, body: JSON.stringify(body) });
      const json = await res.json().catch(() => ({}));
      ok(res.status === expect || json.ok === false, `${label} 被拒`, `HTTP ${res.status}${json.error ? ' — ' + json.error : ''}`);
    }

    console.log('\n## 上傳邊界');
    {
      const r1 = await fetch(`${base}/api/upload?name=${encodeURIComponent('測試 空格+特殊#字符.mp3')}`, {
        method: 'POST', headers: { 'x-voice-token': token, 'content-type': 'application/octet-stream' },
        body: Buffer.alloc(600, 9)
      }).then((r) => r.json()).catch((e) => ({ ok: false, error: e.message }));
      ok(r1.ok === true, '特殊字符文件名可上傳', r1.saved ?? r1.error ?? '');
      if (r1.ok) {
        const readBack = await fetch(`${base}/api/audio?t=${encodeURIComponent(token)}&name=${encodeURIComponent(r1.saved)}`);
        ok(readBack.status === 200, '上傳後可按名字取回（特殊字符不破）', `HTTP ${readBack.status}`);
        await fetch(`${base}/api/delete`, { method: 'POST', headers, body: JSON.stringify({ name: r1.saved }) }).catch(() => {});
        // 刪除默認關閉 → 用文件系統清理（測試自己產生的文件）
        try { fs.unlinkSync(path.join(boot.library.dir, r1.saved)); } catch {}
      }
      const empty = await fetch(`${base}/api/upload?name=empty.mp3`, {
        method: 'POST', headers: { 'x-voice-token': token, 'content-type': 'application/octet-stream' }, body: Buffer.alloc(0)
      });
      ok(empty.status === 400, '空文件被拒', `HTTP ${empty.status}`);
      const tooBig = await fetch(`${base}/api/upload?name=big.mp3`, {
        method: 'POST', headers: { 'x-voice-token': token, 'content-type': 'application/octet-stream' },
        body: Buffer.alloc((boot.library?.limits?.maxBytes || 20 * 1024 * 1024) + 1024, 1)
      }).then((r) => r.status).catch(() => 0);
      ok(tooBig === 413 || tooBig === 400, '超過體積上限被拒', `HTTP ${tooBig}`);
    }

    console.log('\n## 未知接口與越權');
    {
      const notFound = await fetch(`${base}/api/nope`, { headers }).then((r) => r.status);
      ok(notFound === 404, '未知接口 404', `HTTP ${notFound}`);
      const noToken = await fetch(`${base}/api/send`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).then((r) => r.status);
      ok(noToken === 401, '無令牌 401', `HTTP ${noToken}`);
      const badToken = await fetch(`${base}/api/library`, { headers: { 'x-voice-token': 'x'.repeat(token.length) } }).then((r) => r.status);
      ok(badToken === 401, '錯誤令牌 401（長度相同也不放行）', `HTTP ${badToken}`);
    }
  }
}

console.log(`\n結果：${pass} 通過，${fail} 失敗`);
if (fail > 0) process.exit(1);
