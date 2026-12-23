// 媒體歸一化（體積 + 動圖抽幀）的離線迴歸。
//
// 背景（2026-10-18 審計，見 docs/audits/AUDIT_2026-10-18_MEDIA_AND_WATERMARK.md）：
//   1. DSH 的 MCP 圖片入口用正則校驗 base64，實測 base64 ≥ 4,474,880 字符（原始字節 ≈3.20 MiB）
//      必拋 RangeError: Maximum call stack size exceeded → 工具結果降級成
//      `[image unavailable: image/gif; Maximum call stack size exceeded; …]`。
//      而橋接的抓取上限默認 8 MiB ⇒ 3.2–8 MiB 的圖「橋接認為合法、DSH 必然拒絕」。
//   2. DSH 對 image/gif 一律歸一化成單幀（sharp 只解 page 0），模型永遠只看第一幀且不知道是動圖。
//
// 本文件驗證：格式/幀數探測、決策純函數、以及（有 ffmpeg 時）真實的抽幀拼圖與降採樣。
// 不訪問網絡；ffmpeg 缺失時只跑純函數部分並明確打印 SKIP。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  MEDIA_DEFAULTS,
  describeImage,
  normalizeImageForModel,
  planAnimation,
  planNormalization,
  sniffImage
} from '../src/media-normalize.js';
import { bridgeHarness } from './audit-bridge-harness.mjs';

let failures = 0;
let skipped = 0;
async function test(name, run) {
  try { await run(); console.log('PASS', name); }
  catch (error) {
    if (error?.skip) { skipped++; console.log('SKIP', name, '—', error.skip); return; }
    failures++; console.error('FAIL', name, '—', error?.stack ?? error);
  }
}
const skip = (why) => Object.assign(new Error(why), { skip: why });

// ── 固定夾具：手寫的最小 GIF（1 幀 / 2 幀），不依賴 ffmpeg ──────────────────
// 注意 GCE 是 8 字節：21 F9 04 [packed] [delay 2] [tindex] [00 終結符]。
// 少寫這個終結符會讓子塊鏈一路吞到下一個塊，解析結果變成「0 幀」—— 手工夾具最容易踩的坑。
const GIF_HEAD = '47494638396101000100800000ffffff000000'; // GIF89a + 1×1 + 2 色 GCT
const GIF_FRAME = '21f9040100000000' + '2c0000000001000100000202440100'; // GCE + 圖像描述符
const GIF_1 = Buffer.from(GIF_HEAD + GIF_FRAME + '3b', 'hex');
const GIF_2 = Buffer.from(GIF_HEAD + GIF_FRAME + GIF_FRAME + '3b', 'hex');
const PNG_1x1 = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6300010000050001', 'hex');
// 審計 harness 的 FakeBot.getImage 固定回這一張 1×1 PNG（用於斷言「原始字節沒被重編碼」）。
const FAKE_GATEWAY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+k3ioAAAAASUVORK5CYII=',
  'base64'
);

const hasFfmpeg = (() => {
  try { return spawnSync('ffmpeg', ['-v', 'error', '-version'], { stdio: 'ignore' }).status === 0; }
  catch { return false; }
})();

// ── 1. 格式/幀數探測（純函數） ─────────────────────────────────────────────
await test('sniffImage 認出 PNG 並讀取尺寸/透明通道', async () => {
  const info = sniffImage(PNG_1x1);
  assert.equal(info?.format, 'png');
  assert.equal(info.width, 1);
  assert.equal(info.height, 1);
  assert.equal(info.alpha, true);
  assert.equal(info.animated, false);
});

await test('sniffImage 數出 GIF 幀數（1 幀 / 2 幀）', async () => {
  assert.equal(sniffImage(GIF_1)?.frames, 1);
  assert.equal(sniffImage(GIF_1)?.animated, false);
  const two = sniffImage(GIF_2);
  assert.equal(two?.frames, 2, '兩幀 GIF 必須數成 2 幀');
  assert.equal(two?.animated, true, '兩幀 GIF 必須標記為動圖');
  assert.equal(two?.format, 'gif');
});

await test('sniffImage 對未知/垃圾字節返回 null（不瞎猜）', async () => {
  assert.equal(sniffImage(Buffer.from('this is not an image at all')), null);
  assert.equal(sniffImage(Buffer.alloc(0)), null);
  // 只有 SOI 沒有 SOF 的偽 JPEG：認不出尺寸 ⇒ null（調用方據此走「保守拒絕」分支）
  assert.equal(sniffImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0, 0, 0, 0, 0, 0, 0, 0])), null);
});

await test('describeImage 摘要含幀數（日誌與提示共用）', async () => {
  assert.match(describeImage(GIF_2), /動圖 2 幀/);
  assert.match(describeImage(PNG_1x1), /png 1×1/);
});

// ── 2. 決策純函數 ─────────────────────────────────────────────────────────
await test('planNormalization：小圖原樣放行（零額外延遲）', async () => {
  const info = { format: 'jpeg', width: 800, height: 600, frames: 1, durationMs: 0, animated: false, alpha: false };
  assert.equal(planNormalization(info, 120 * 1024, MEDIA_DEFAULTS), null);
});

await test('planNormalization：超字節或超長邊 ⇒ shrink', async () => {
  const small = { format: 'jpeg', width: 800, height: 600, frames: 1, durationMs: 0, animated: false, alpha: false };
  assert.equal(planNormalization(small, 2 * 1024 * 1024, MEDIA_DEFAULTS)?.action, 'shrink');
  const big = { format: 'jpeg', width: 4000, height: 3000, frames: 1, durationMs: 0, animated: false, alpha: false };
  assert.equal(planNormalization(big, 300 * 1024, MEDIA_DEFAULTS)?.action, 'shrink', '長邊超限也要壓');
});

await test('planNormalization：動圖 ⇒ animate（不論體積）', async () => {
  const info = { format: 'gif', width: 320, height: 300, frames: 48, durationMs: 4000, animated: true, alpha: true };
  assert.equal(planNormalization(info, 50 * 1024, MEDIA_DEFAULTS)?.action, 'animate');
});

await test('planNormalization：認不出格式且超大 ⇒ reject（不發註定被 DSH 丟掉的字節）', async () => {
  const plan = planNormalization(null, 4 * 1024 * 1024, MEDIA_DEFAULTS);
  assert.equal(plan?.action, 'reject');
});

await test('planNormalization：上限有硬頂（config 寫再大也壓到 DSH 炸棧線下沿）', async () => {
  const plan = planNormalization(null, 5 * 1024 * 1024, { maxModelBytes: 100 * 1024 * 1024 });
  assert.equal(plan?.action, 'reject');
  const huge = { format: 'jpeg', width: 9000, height: 9000, frames: 1, durationMs: 0, animated: false, alpha: false };
  assert.ok(planNormalization(huge, 9 * 1024 * 1024, { maxModelBytes: 100 * 1024 * 1024 }).maxBytes <= 3 * 1024 * 1024);
});

await test('planAnimation：48 幀/4s ⇒ 3×2、fps≈1.5', async () => {
  const layout = planAnimation({ frames: 48, durationMs: 4000 }, MEDIA_DEFAULTS);
  assert.equal(layout.cols, 3);
  assert.equal(layout.rows, 2);
  assert.equal(layout.sampleFrames, 6);
  assert.ok(Math.abs(layout.fps - 1.5) < 1e-6);
});

await test('planAnimation：幀數少於目標時全用（不填充垃圾格）', async () => {
  const layout = planAnimation({ frames: 3, durationMs: 300 }, MEDIA_DEFAULTS);
  assert.equal(layout.sampleFrames, 3);
  assert.equal(layout.cols * layout.rows, 3);
});

await test('planAnimation：時長未知時按每幀 100ms 估算（不會 fps=NaN）', async () => {
  const layout = planAnimation({ frames: 10, durationMs: 0 }, MEDIA_DEFAULTS);
  assert.ok(Number.isFinite(layout.fps) && layout.fps > 0, `fps=${layout.fps}`);
});

// ── 3. 主入口：不做多餘的活 ────────────────────────────────────────────────
await test('normalizeImageForModel：小 PNG 原樣返回（不 spawn ffmpeg、不改字節）', async () => {
  const out = await normalizeImageForModel(PNG_1x1, 'image/png', MEDIA_DEFAULTS);
  assert.equal(out.ok, true);
  assert.equal(out.buffer, PNG_1x1, '應當返回同一個 buffer 引用（零拷貝放行）');
  assert.equal(out.note, '');
});

await test('normalizeImageForModel：enabled=false 直接放行（應急開關）', async () => {
  const big = Buffer.concat([PNG_1x1, Buffer.alloc(2 * 1024 * 1024)]);
  const out = await normalizeImageForModel(big, 'image/png', { ...MEDIA_DEFAULTS, enabled: false });
  assert.equal(out.ok, true);
  assert.equal(out.buffer, big);
});

await test('normalizeImageForModel：壓不動的垃圾字節 ⇒ ok:false 且給出原因', async () => {
  const junk = Buffer.alloc(4 * 1024 * 1024, 0x41); // 認不出格式 + 超過上限
  const out = await normalizeImageForModel(junk, 'image/jpeg', MEDIA_DEFAULTS);
  assert.equal(out.ok, false);
  assert.match(out.error, /上限|壓不到/);
});

// ── 4. 真實 ffmpeg：抽幀拼圖 / 降採樣（沒裝 ffmpeg 就跳過） ─────────────────
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqb-media-test-'));
const ff = (args) => spawnSync('ffmpeg', ['-v', 'error', '-y', ...args], { stdio: 'ignore' });

await test('真實動圖 → 抽幀拼圖（單張 JPEG + 幀數說明）', async () => {
  if (!hasFfmpeg) throw skip('本機沒有 ffmpeg');
  const gif = path.join(tmp, 'anim.gif');
  const made = ff(['-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=10:duration=1', '-vf',
    'split[a][b];[a]palettegen[p];[b][p]paletteuse', gif]);
  if (made.status !== 0) throw skip('ffmpeg 生成夾具失敗');
  const src = fs.readFileSync(gif);
  const info = sniffImage(src);
  assert.ok(info.frames >= 8, `應當識別出多幀，實際 ${info.frames}`);

  const out = await normalizeImageForModel(src, 'image/gif', { ...MEDIA_DEFAULTS, tmpDir: tmp });
  assert.equal(out.ok, true, out.error);
  assert.equal(out.mimeType, 'image/jpeg', '拼圖必須是模型能吃的單幀 JPEG');
  assert.equal(sniffImage(out.buffer)?.frames, 1, '拼圖結果不能再是動圖');
  assert.match(out.note, /動圖 \d+ 幀/);
  assert.match(out.note, /網格/);
  const strip = sniffImage(out.buffer);
  assert.ok(strip.width > 160, `拼圖應當比單幀寬（${strip.width}）`);
  assert.ok(out.buffer.length <= MEDIA_DEFAULTS.maxModelBytes);
});

await test('真實大圖（3000×2000）→ 降採樣到長邊上限以內', async () => {
  if (!hasFfmpeg) throw skip('本機沒有 ffmpeg');
  const jpg = path.join(tmp, 'big.jpg');
  const made = ff(['-f', 'lavfi', '-i', 'testsrc2=size=3000x2000:rate=1:duration=1', '-frames:v', '1', '-q:v', '2', jpg]);
  if (made.status !== 0) throw skip('ffmpeg 生成夾具失敗');
  const src = fs.readFileSync(jpg);
  assert.ok(src.length > 200 * 1024, `夾具應當夠大（${src.length}）`);

  const out = await normalizeImageForModel(src, 'image/jpeg', { ...MEDIA_DEFAULTS, tmpDir: tmp });
  assert.equal(out.ok, true, out.error);
  assert.equal(out.mimeType, 'image/jpeg');
  const info = sniffImage(out.buffer);
  assert.ok(Math.max(info.width, info.height) <= MEDIA_DEFAULTS.maxLongEdge,
    `長邊應 ≤ ${MEDIA_DEFAULTS.maxLongEdge}，實際 ${info.width}×${info.height}`);
  assert.ok(out.buffer.length <= MEDIA_DEFAULTS.maxModelBytes);
  assert.match(out.note, /→/);
});

await test('抽幀失敗（ffmpeg 超時/不可用）也不崩：退回首幀 + 說明', async () => {
  // 注意：不能靠「把 ffmpegPath 指到不存在的文件」來模擬不可用 —— resolveFfmpeg 在候選路徑
  // 都不存在時會回退到 PATH 裡的 ffmpeg（這是語音功能就有的既定行為）。這裡用 1ms 硬超時
  // 讓調用必然失敗，驗證的是**失敗路徑的契約**：不拋異常、小圖按原樣提供、note 說清原因。
  const out = await normalizeImageForModel(GIF_2, 'image/gif', {
    ...MEDIA_DEFAULTS, tmpDir: tmp, timeoutMs: 1
  });
  assert.equal(out.ok, true);
  assert.equal(out.buffer, GIF_2, '壓不動時小圖按原樣提供（不阻斷對話）');
  assert.match(out.note, /只提供首幀/);
});

// ── 5. 橋接集成：出圖出口會歸一化，收藏表情仍拿原始字節 ────────────────────
await test('橋接 fetchMediaData 走歸一化，且拿得到 mimeType/data', async () => {
  const h = await bridgeHarness();
  try {
    const out = await h.fetchMediaData([{ kind: 'image', file: 'fixture.png' }]);
    assert.equal(out.length, 1);
    assert.equal(out[0].mimeType, 'image/png');
    assert.ok(out[0].data && out[0].data.length > 0);
  } finally { await h.close(); }
});

await test('橋接 resolveMediaList（一代內聯）同樣出圖', async () => {
  const h = await bridgeHarness();
  try {
    const parts = await h.resolveMediaList([{ kind: 'image', file: 'fixture.png' }]);
    const image = parts.find((p) => p.type === 'image');
    assert.ok(image, '應當產出一個 image part');
    assert.equal(image.mediaType, 'image/png');
  } finally { await h.close(); }
});

await test('fetchOneBotImage 仍返回**原始字節**（收藏表情不能被降採樣/拼圖）', async () => {
  const h = await bridgeHarness();
  try {
    const raw = await h.fetchOneBotImage({ kind: 'image', file: 'fixture.png' });
    assert.ok(raw?.buffer);
    // FakeBot.getImage 回的 1×1 PNG 原樣返回：字節完全一致即證明沒經過歸一化重編碼
    assert.equal(raw.buffer.length, FAKE_GATEWAY_PNG.length);
    assert.deepEqual(raw.buffer, FAKE_GATEWAY_PNG);
  } finally { await h.close(); }
});

fs.rmSync(tmp, { recursive: true, force: true });

console.log(`\n${failures ? 'FAILED' : 'ALL PASS'}  failures=${failures} skipped=${skipped}`);
if (failures) process.exit(1);
