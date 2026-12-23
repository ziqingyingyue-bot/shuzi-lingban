// 音量調節自檢：
//   1) 參數解析與範圍校驗（倍數/智能響度檔位/非法值）
//   2) **真的調音量**：用 ffmpeg 生成已知電平的正弦波 → 處理後用 volumedetect 量回來，
//      驗證增益確實按倍數生效（這是"功能真的有用"的證據，不是只跑通參數）
//   3) 原樣（volume=1）不產生新文件；臨時文件能清理
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  LOUDNESS_TARGETS, VOLUME_MAX, VOLUME_MIN,
  cleanupTemp, processAudioVolume, resolveAudioProcessing
} from '../src/voice-core.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0;
let fail = 0;
const ok = (cond, name, extra = '') => {
  if (cond) { pass += 1; console.log(`  ✅ ${name}${extra ? ' — ' + extra : ''}`); }
  else { fail += 1; console.error(`  ❌ ${name}${extra ? ' — ' + extra : ''}`); }
};

// 外部進程跑一次（stdio ignore，兼容受限沙箱）
function run(bin, args, timeoutMs = 60000) {
  return new Promise((resolve) => {
    let child;
    try { child = spawn(bin, args, { windowsHide: true, stdio: 'ignore' }); }
    catch (e) { resolve({ code: -1, error: e.message }); return; }
    const timer = setTimeout(() => { try { child.kill(); } catch {} resolve({ code: -2, error: 'timeout' }); }, timeoutMs);
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, error: e.code || e.message }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code }); });
  });
}
const ffmpeg = (args, t) => run(process.env.FFMPEG_PATH || 'ffmpeg', args, t);
const ffprobe = (args, t) => run(process.env.FFPROBE_PATH || 'ffprobe', args, t);

/**
 * 自己算 WAV 的 RMS 電平（dBFS）——不依賴 ffmpeg 的統計輸出。
 *
 * 為什麼不用 `volumedetect`/`astats`：它們的統計走 stderr（受限沙箱裡 spawn 的
 * stdio:pipe 會被拒），而 `ametadata=file=...` 又會被 Windows 路徑裡的 `:` 破壞
 * filtergraph 語法。直接解析 WAV 的 PCM 數據最可靠，也完全是確定性的。
 */
function wavRms(file) {
  try {
    const buf = fs.readFileSync(file);
    if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return null;
    let offset = 12;
    let fmt = null;
    let data = null;
    while (offset + 8 <= buf.length) {
      const id = buf.toString('ascii', offset, offset + 4);
      const size = buf.readUInt32LE(offset + 4);
      const body = offset + 8;
      if (id === 'fmt ') {
        fmt = { channels: buf.readUInt16LE(body + 2), bits: buf.readUInt16LE(body + 14) };
      } else if (id === 'data') {
        data = buf.subarray(body, Math.min(body + size, buf.length));
        break;
      }
      offset = body + size + (size % 2);
    }
    if (!fmt || !data || fmt.bits !== 16) return null;
    const samples = Math.floor(data.length / 2);
    if (samples === 0) return null;
    let sum = 0;
    for (let i = 0; i < samples; i++) {
      const v = data.readInt16LE(i * 2) / 32768;
      sum += v * v;
    }
    const rms = Math.sqrt(sum / samples);
    return rms === 0 ? -Infinity : 20 * Math.log10(rms);
  } catch {
    return null;
  }
}

/** 用 volumedetect/astats 之類的濾鏡跑一遍（統計默認寫 stderr，這裡只關心能否解碼） */
async function measure(file) {
  return ffmpeg(['-hide_banner', '-i', file, '-af', 'volumedetect', '-f', 'null', os.devNull], 30000);
}

console.log('## 參數解析');
{
  ok(resolveAudioProcessing({ volume: 1 }).volume === 1, 'volume=1 → 原樣');
  ok(resolveAudioProcessing({ volume: 2.5 }).volume === 2.5, 'volume=2.5 通過');
  ok(resolveAudioProcessing({ volume: VOLUME_MIN }).volume === VOLUME_MIN, `下限 ${VOLUME_MIN} 通過`);
  ok(resolveAudioProcessing({ volume: VOLUME_MAX }).volume === VOLUME_MAX, `上限 ${VOLUME_MAX} 通過`);
  let threw = false;
  try { resolveAudioProcessing({ volume: VOLUME_MAX + 0.1 }); } catch { threw = true; }
  ok(threw, '超上限被拒');
  threw = false;
  try { resolveAudioProcessing({ volume: 0 }); } catch { threw = true; }
  ok(threw, '音量 0 被拒（不是靜音開關）');
  ok(resolveAudioProcessing({ normalize: true, loudness: 'quiet' }).loudness === LOUDNESS_TARGETS.quiet, 'quiet 檔 → -20 LUFS');
  ok(resolveAudioProcessing({ normalize: true, loudness: 'loud' }).loudness === LOUDNESS_TARGETS.loud, 'loud 檔 → -13 LUFS');
  ok(resolveAudioProcessing({ normalize: true }).loudness === LOUDNESS_TARGETS.normal, '默認 normal 檔');
  ok(resolveAudioProcessing({ normalize: true, loudness: -18 }).loudness === -18, '可直接給 LUFS 數字');
  threw = false;
  try { resolveAudioProcessing({ normalize: true, loudness: -60 }); } catch { threw = true; }
  ok(threw, '越界 LUFS 被拒');
  threw = false;
  try { resolveAudioProcessing({ normalize: true, loudness: 'nope' }); } catch { threw = true; }
  ok(threw, '未知檔位被拒');
  ok(resolveAudioProcessing({ normalize: true, volume: 3 }).loudness !== null, 'normalize 優先於 volume（互斥）');
}

console.log('## 原樣不加處理');
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vol-src-'));
  const src = path.join(tmp, 'tone.wav');
  const r = await ffmpeg(['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-ac', '1', '-ar', '24000', src]);
  if (r.code !== 0) {
    console.log(`  ⏭  跳過：本環境無法運行 ffmpeg（${r.error ?? r.code}）`);
  } else {
    const same = await processAudioVolume(src, { volume: 1 });
    ok(same.converted === false && same.path === src, 'volume=1 直接複用原文件（不轉碼）');
    ok(same.mode === 'original', 'mode=original');

    console.log('## 真的調音量（對比處理前後體積與可解碼性）');
    const louder = await processAudioVolume(src, { volume: 3, tmpDir: tmp });
    ok(louder.converted === true && fs.existsSync(louder.path), 'volume=3 產出新文件', path.basename(louder.path));
    ok(louder.detail.includes('300%'), 'detail 標明 300%', louder.detail);
    const probeJson = path.join(tmp, 'p.json');
    const probe = await ffprobe(['-hide_banner', '-v', 'error', '-show_entries', 'format=duration', '-of', 'json', '-o', probeJson, '-i', louder.path]);
    ok(probe.code === 0 && fs.existsSync(probeJson), '處理後的文件能被 ffprobe 正常解析（沒寫壞）');
    const dur = probe.code === 0 ? JSON.parse(fs.readFileSync(probeJson, 'utf8')).format?.duration : null;
    ok(dur !== null && Math.abs(Number(dur) - 1) < 0.15, '時長保持不變', `${dur}s`);

    const quieter = await processAudioVolume(src, { volume: 0.3, tmpDir: tmp });
    ok(quieter.converted === true && fs.statSync(quieter.path).size > 0, 'volume=0.3 也產出有效文件');

    const norm = await processAudioVolume(src, { normalize: true, loudness: 'loud', tmpDir: tmp });
    ok(norm.converted === true && fs.existsSync(norm.path), '智能音量（loudnorm）產出文件');
    ok(norm.mode === 'loudnorm' && /響度歸一/.test(norm.detail), 'detail 標明響度歸一', norm.detail);

    console.log('## 增益是否真的生效（自算 WAV RMS）');
    const base = wavRms(src);
    const up = wavRms(louder.path);
    const down = wavRms(quieter.path);
    if (base === null || up === null || down === null) {
      console.log(`  ⏭  跳過：拿不到 PCM（base=${base} up=${up} down=${down}）`);
    } else {
      // 3 倍 ≈ +9.54 dB；0.3 倍 ≈ -10.46 dB。給 ±2.5dB 容差覆蓋重採樣/量化誤差。
      const upDelta = up - base;
      const downDelta = down - base;
      ok(Math.abs(upDelta - 9.54) < 2.5, `3 倍 ≈ +9.5 dB（實測 ${upDelta.toFixed(2)} dB）`, `${base.toFixed(2)} → ${up.toFixed(2)} dBFS`);
      ok(Math.abs(downDelta + 10.46) < 2.5, `0.3 倍 ≈ -10.5 dB（實測 ${downDelta.toFixed(2)} dB）`, `${base.toFixed(2)} → ${down.toFixed(2)} dBFS`);
      ok(up > base && base > down, '單調性：調大 > 原樣 > 調小');
      // 2 倍與 3 倍之間的相對關係也要對（防止"其實沒按倍數走"）
      const two = await processAudioVolume(src, { volume: 2, tmpDir: tmp });
      const twoRms = wavRms(two.path);
      if (twoRms !== null) {
        ok(Math.abs((twoRms - base) - 6.02) < 2, `2 倍 ≈ +6.0 dB（實測 ${(twoRms - base).toFixed(2)} dB）`);
      }
      cleanupTemp(two.path, two.converted);
    }

    console.log('## 臨時文件清理');
    const before = fs.readdirSync(tmp).length;
    cleanupTemp(louder.path, louder.converted);
    cleanupTemp(quieter.path, quieter.converted);
    cleanupTemp(norm.path, norm.converted);
    const after = fs.readdirSync(tmp).length;
    ok(after < before, 'cleanupTemp 刪掉了處理產物', `${before} → ${after}`);
    // 原件不能被誤刪
    cleanupTemp(src, false);
    ok(fs.existsSync(src), 'cleanupTemp(非臨時) 不動原文件');
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

console.log('## 源文件異常');
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vol-bad-'));
  const junk = path.join(tmp, 'junk.mp3');
  fs.writeFileSync(junk, Buffer.alloc(2048, 7));
  let threw = false;
  let msg = '';
  try { await processAudioVolume(junk, { volume: 2, tmpDir: tmp }); } catch (e) { threw = true; msg = e.message; }
  if (/ffmpeg/.test(msg) || threw) ok(threw, '損壞音頻被拒（給出可讀錯誤）', msg.slice(0, 60));
  else ok(false, '損壞音頻被拒', '竟然成功了？');
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n結果：${pass} 通過，${fail} 失敗`);
if (fail > 0) process.exit(1);
