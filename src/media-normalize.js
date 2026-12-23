// 媒體歸一化：把「QQ 給我們的原始圖片」壓成「DSH 與模型真能吃下的形狀」。
//
// ── 為什麼需要這一層（2026-10-18 審計結論，見 docs/audits/AUDIT_2026-10-18_MEDIA_AND_WATERMARK.md）
//
// ① 體積懸崖：DSH 的 MCP 圖片入口會用正則校驗 base64
//    （dsh-mcp-client 的 CANONICAL_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:…)?$/）。
//    這條正則在長輸入上會壓爆 V8 的 regexp 回溯棧，實測：
//        base64 ≥ 4,474,880 字符（原始字節 ≥ 3.20 MiB）→ RangeError: Maximum call stack size exceeded
//    而 DSH 把這個異常原樣降級成 `[image unavailable: image/gif; Maximum call stack size exceeded; …]`
//    —— 模型只看到一行錯誤，圖一個字節都沒進上下文。
//    橋接側的抓取上限（socialV2.media.maxBytes，默認 8 MiB）遠在這條線之上，
//    於是「3.2–8 MiB 的圖」就成了「橋接認為合法、DSH 必然拒絕」的死區。
//
// ② 動圖變單幀：DSH 的 canPassThroughNormalization() 顯式排除 image/gif，
//    一律交給 sharp 歸一化，而 sharp 默認只解 page 0 —— 一張 48 幀、4.8 MB 的動圖，
//    模型最終只看到「第 1 幀壓成的 12 KB 靜態 JPEG」，而且上下文裡沒有任何「這是動圖」的提示。
//    模型於是只能瞎猜（實測會話裡它連著兩次給出的解釋都是錯的）。
//
// ── 本模塊的取捨
//
// · **只動餵給模型的那一份**。收集表情（add_custom_face）必須用原始字節，
//   所以歸一化只接在 fetchMediaData / resolveMediaList / sticker-image 這些「給模型看」的出口，
//   不去改 fetchOneBotImage / fetchFaceMedia 的返回值。
// · **動圖抽幀拼圖**而不是發多張圖：一條消息 5 張圖 = 5 次 DSH admission + 5 份 token，
//   而 3×2 拼圖信息密度更高、只算一張圖（實測 4.83 MB / 200 幀 → 92 KB / 269 ms）。
// · **能不動就不動**：小圖（≤ maxModelBytes 且長邊夠小）原樣放行，零延遲。
// · **ffmpeg 缺失也不硬塞**：超線又壓不動的，寧可回一句「太大，看不了」，也不發註定被 DSH 丟掉
//   的字節（那樣模型只會看到一行看不懂的錯誤）。
//
// 依賴：只用 node 內置 + voice-core 的 resolveFfmpeg（ffmpeg 定位的唯一實現）。
// 子進程一律 `stdio: 'ignore'` + 寫文件：受限沙箱裡 pipe 會 EPERM（見 voice-core.js 開頭的說明）。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { resolveFfmpeg } from './voice-core.js';

/** 默認值集中一處，bridge.js 只做 config 覆蓋（見 modelMediaLimits）。 */
export const MEDIA_DEFAULTS = Object.freeze({
  // 交給 DSH 的單張圖片原始字節上限。DSH 的炸棧線是 ≈3.20 MiB，
  // 這裡取 1 MiB：留 3 倍餘量，順帶把 token 成本壓一個數量級（1 MiB 圖 ≈ 1.33 MB base64）。
  maxModelBytes: 1024 * 1024,
  // 長邊上限：手機直出 4000×3000 縮到 1280 後約 150–250 KB，肉眼描述完全夠用。
  maxLongEdge: 1280,
  // 動圖抽幾幀：6 幀正好 3×2，超過 9 幀拼圖會小到看不清單幀。
  gifFrames: 6,
  // 每一格的目標寬度（px）：240 一格，3×2 拼圖約 736×492，實測 92 KB。
  gifTile: 240,
  // 單張 ffmpeg 調用的硬超時。實測 200 幀 GIF 拼圖 269 ms、4K 重編碼 < 1 s，25 s 是兜底。
  timeoutMs: 25000
});

/** 硬上限：不管 config 怎麼寫，都不允許超過 DSH 的實測炸棧線下沿。 */
const HARD_MAX_MODEL_BYTES = Math.floor(3.0 * 1024 * 1024);

// ── 格式探測（純函數，可單測） ────────────────────────────────────────────

const clampInt = (value, min, max, fallback) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
};

/** GIF 子塊鏈跳過：每個子塊首字節是長度，0 結束。返回新遊標（越界返回 -1）。 */
function skipGifSubBlocks(buf, pos) {
  let p = pos;
  let guard = 0;
  while (p < buf.length) {
    const size = buf[p];
    p += 1;
    if (size === 0) return p;
    p += size;
    if (++guard > 1_000_000) return -1;
  }
  return -1;
}

/**
 * 解析 GIF 的幀數與總時長（以及是否有透明幀）。
 *
 * 為什麼不直接問 ffprobe：a) ffmpeg 可能沒裝，而「這是動圖，N 幀」這句話就算沒 ffmpeg
 * 也要能告訴模型；b) 每次看圖都 spawn 一次 ffprobe 是白花的時間（這裡純內存解析）。
 * GIF 的塊結構很實在：0x2C = 圖像描述符（一幀），0x21 0xF9 = 圖形控制擴展（帶 delay）。
 */
function parseGif(buf) {
  if (buf.length < 13) return null;
  const width = buf.readUInt16LE(6);
  const height = buf.readUInt16LE(8);
  const packed = buf[10];
  let pos = 13;
  if (packed & 0x80) pos += 3 * (2 << (packed & 0x07)); // 全局顏色表
  let frames = 0;
  let durationCs = 0;
  let alpha = false;
  let delayCs = 0;
  let guard = 0;
  while (pos >= 0 && pos < buf.length) {
    if (++guard > 5_000_000) break;
    const block = buf[pos];
    pos += 1;
    if (block === 0x3b) break; // trailer
    if (block === 0x21) {
      if (pos >= buf.length) break;
      const label = buf[pos];
      pos += 1;
      if (label === 0xf9 && pos + 4 <= buf.length) {
        // 塊長(1) 打包位(1) delay(2) 透明色索引(1) 終結符(1)
        const size = buf[pos];
        if (size >= 4 && pos + 4 < buf.length) {
          const gcePacked = buf[pos + 1];
          delayCs = buf.readUInt16LE(pos + 2);
          if (gcePacked & 0x01) alpha = true;
        }
      }
      pos = skipGifSubBlocks(buf, pos);
      continue;
    }
    if (block === 0x2c) {
      if (pos + 9 > buf.length) break;
      const descPacked = buf[pos + 8];
      pos += 9;
      if (descPacked & 0x80) pos += 3 * (2 << (descPacked & 0x07)); // 局部顏色表
      pos += 1; // LZW 最小碼長
      pos = skipGifSubBlocks(buf, pos);
      frames += 1;
      durationCs += delayCs || 0;
      delayCs = 0;
      continue;
    }
    break; // 解析不了就別硬猜
  }
  return {
    width,
    height,
    frames: Math.max(1, frames),
    durationMs: durationCs > 0 ? durationCs * 10 : 0,
    alpha
  };
}

/** WebP：解析尺寸，並識別動圖（ANIM 塊 / ANMF 幀塊）。 */
function parseWebp(buf) {
  if (buf.length < 30) return null;
  const fourcc = buf.toString('ascii', 12, 16);
  let width = 0;
  let height = 0;
  if (fourcc === 'VP8X') {
    width = 1 + buf[24] + (buf[25] << 8) + (buf[26] << 16);
    height = 1 + buf[27] + (buf[28] << 8) + (buf[29] << 16);
  } else if (fourcc === 'VP8L') {
    const b = [buf[21], buf[22], buf[23], buf[24]];
    width = 1 + (((b[1] & 0x3f) << 8) | b[0]);
    height = 1 + (((b[3] & 0x0f) << 10) | (b[2] << 2) | ((b[1] & 0xc0) >> 6));
  } else if (fourcc === 'VP8 ') {
    width = buf.readUInt16LE(26) & 0x3fff;
    height = buf.readUInt16LE(28) & 0x3fff;
  } else {
    return null;
  }
  // 動圖：RIFF 裡出現 ANIM（動畫頭）與若干個 ANMF（幀）。只數塊頭，不解析負載。
  let frames = 0;
  let pos = 12;
  let guard = 0;
  while (pos + 8 <= buf.length && ++guard < 1_000_000) {
    const id = buf.toString('ascii', pos, pos + 4);
    const size = buf.readUInt32LE(pos + 4);
    if (id === 'ANMF') frames += 1;
    pos += 8 + size + (size & 1);
  }
  const alpha = fourcc === 'VP8X' ? (buf[20] & 0x10) !== 0 : true;
  return { width, height, frames: Math.max(1, frames), durationMs: 0, alpha };
}

function parsePng(buf) {
  if (buf.length < 26) return null;
  const colorType = buf[25];
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
    frames: 1,
    durationMs: 0,
    alpha: colorType === 4 || colorType === 6
  };
}

function parseJpeg(buf) {
  let offset = 2;
  while (offset + 9 < buf.length) {
    if (buf[offset] !== 0xff) { offset += 1; continue; }
    const marker = buf[offset + 1];
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) { offset += 2; continue; }
    const len = buf.readUInt16BE(offset + 2);
    if (len < 2) return null;
    // SOF0–SOF15（排除 DHT C4 / JPG C8 / DAC CC）
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { width: buf.readUInt16BE(offset + 7), height: buf.readUInt16BE(offset + 5), frames: 1, durationMs: 0, alpha: false };
    }
    offset += 2 + len;
  }
  return null;
}

/**
 * 從字節裡認出格式/尺寸/幀數。
 *
 * @returns null（認不出）或
 *   { format:'gif'|'png'|'jpeg'|'webp', width, height, frames, durationMs, animated, alpha }
 */
export function sniffImage(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  let format = null;
  let parsed = null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    format = 'png'; parsed = parsePng(buf);
  } else if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    format = 'jpeg'; parsed = parseJpeg(buf);
  } else if (buf.toString('ascii', 0, 6) === 'GIF87a' || buf.toString('ascii', 0, 6) === 'GIF89a') {
    format = 'gif'; parsed = parseGif(buf);
  } else if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    format = 'webp'; parsed = parseWebp(buf);
  }
  if (!parsed || !parsed.width || !parsed.height) return null;
  return {
    format,
    width: parsed.width,
    height: parsed.height,
    frames: Math.max(1, parsed.frames || 1),
    durationMs: parsed.durationMs || 0,
    animated: (parsed.frames || 1) > 1,
    alpha: !!parsed.alpha
  };
}

// ── 決策（純函數，可單測） ────────────────────────────────────────────────

/**
 * 要不要動這張圖？返回 null = 原樣放行。
 *
 * @param info sniffImage() 的結果（null 表示認不出 → 一律放行，交給下游）
 * @param bytes 原始字節數
 * @param limits 歸一化上限
 */
export function planNormalization(info, bytes, limits = {}) {
  const maxBytes = clampInt(limits.maxModelBytes, 64 * 1024, HARD_MAX_MODEL_BYTES, MEDIA_DEFAULTS.maxModelBytes);
  const maxLongEdge = clampInt(limits.maxLongEdge, 256, 2048, MEDIA_DEFAULTS.maxLongEdge);
  if (!info) {
    // 認不出的格式：能放就放（下游 mimeFromBuffer 會兜底），太大就拒絕——絕不硬塞。
    return bytes > maxBytes ? { action: 'reject', reason: `未知圖片格式且 ${bytes} 字節超過上限` } : null;
  }
  if (info.animated) {
    return { action: 'animate', maxBytes, maxLongEdge };
  }
  const longEdge = Math.max(info.width, info.height);
  if (bytes <= maxBytes && longEdge <= maxLongEdge) return null;
  return { action: 'shrink', maxBytes, maxLongEdge, bytes, longEdge };
}

/** 動圖拼圖佈局：幀數 → { cols, rows, fps, sampleFrames }。純函數。 */
export function planAnimation(info, limits = {}) {
  const wanted = clampInt(limits.gifFrames, 2, 12, MEDIA_DEFAULTS.gifFrames);
  const frames = Math.max(1, info?.frames || 1);
  // 幀比想要的多才有意思抽幀；幀本來就少就全用上（不重複填充沒信息量的格子）。
  const sample = Math.min(wanted, frames);
  // 佈局偏好：6→3×2、9→3×3、8→4×2（都填滿），其餘按接近正方形算。
  const layout = { 2: [2, 1], 3: [3, 1], 4: [2, 2], 5: [3, 2], 6: [3, 2], 7: [4, 2], 8: [4, 2], 9: [3, 3], 10: [5, 2], 11: [4, 3], 12: [4, 3] }[sample]
    ?? [Math.ceil(Math.sqrt(sample)), Math.ceil(sample / Math.ceil(Math.sqrt(sample)))];
  const [cols, rows] = layout;
  // fps 必須讓 ffmpeg 恰好產出 sample 幀；時長未知時按每幀 100 ms 估（QQ 表情的常見默認）。
  const durationMs = info?.durationMs > 0 ? info.durationMs : frames * 100;
  const seconds = Math.max(0.05, durationMs / 1000);
  const fps = Math.min(30, Math.max(0.05, Number((sample / seconds).toFixed(4))));
  return { cols, rows, fps, sampleFrames: sample, totalFrames: frames, durationMs };
}

// ── ffmpeg 調用 ──────────────────────────────────────────────────────────

/**
 * 跑一次 ffmpeg：輸入/輸出都走文件，stdio 全 ignore。
 *
 * 為什麼不用管道：受限沙箱裡 `spawn` + stdio:'pipe' 會直接 EPERM（voice-core.js 開頭有同樣記錄）。
 * 代價是拿不到 ffmpeg 的 stderr —— 所以調用方只報「退出碼 + 動作名」，不假裝能診斷具體原因。
 */
function runFfmpeg(ffmpeg, args, { timeoutMs = MEDIA_DEFAULTS.timeoutMs } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(ffmpeg, args, { windowsHide: true, stdio: 'ignore' });
    } catch (error) {
      resolve({ ok: false, error: `ffmpeg 啟動失敗：${error?.message ?? error}` });
      return;
    }
    let settled = false;
    const settle = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      settle({ ok: false, error: `ffmpeg 超時（${Math.round(timeoutMs / 1000)}s）` });
    }, timeoutMs);
    child.on('error', (error) => settle({
      ok: false,
      error: error?.code === 'ENOENT'
        ? '找不到 ffmpeg（設置 FFMPEG_PATH 或 config.json 的 socialV2.voice.ffmpegPath）'
        : `ffmpeg 不可用：${error?.message ?? error}`
    }));
    child.on('close', (code) => settle(code === 0 ? { ok: true } : { ok: false, error: `ffmpeg 退出碼 ${code}` }));
  });
}

function makeTempWorkspace(tmpDir) {
  const base = tmpDir ? path.resolve(tmpDir) : os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  return fs.mkdtempSync(path.join(base, 'qqb-media-'));
}

function cleanupWorkspace(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

/** 按擴展名挑輸出容器：有 alpha 用 PNG（保透明），否則 JPEG（體積小得多）。 */
function pickOutputExt(info) {
  return info?.alpha ? '.png' : '.jpg';
}

function readIfExists(file) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size === 0) return null;
    return fs.readFileSync(file);
  } catch { return null; }
}

// ── 主入口 ──────────────────────────────────────────────────────────────

/**
 * 把一張圖整理成「可以安全交給 DSH / 模型」的形態。
 *
 * @param buf       原始字節
 * @param mimeType  調用方已知的 MIME（可能與實際不符，以字節探測為準）
 * @param opts      { maxModelBytes, maxLongEdge, gifFrames, gifTile, enabled, ffmpegPath, tmpDir, label, timeoutMs }
 * @returns {Promise<{ok:boolean, buffer?:Buffer, mimeType?:string, note?:string, error?:string, skipped?:boolean}>}
 *   ok=false 只在「超大且壓不動」時出現；調用方應把它變成一句可讀的失敗原因，而不是發空圖。
 */
export async function normalizeImageForModel(buf, mimeType, opts = {}) {
  const bytes = Buffer.isBuffer(buf) ? buf.length : 0;
  if (!bytes) return { ok: false, error: '圖片字節為空' };
  if (opts.enabled === false) return { ok: true, buffer: buf, mimeType, note: '' };

  const info = sniffImage(buf);
  const plan = planNormalization(info, bytes, opts);
  if (!plan) {
    // 原樣放行：這是絕大多數情況（小圖），零額外延遲。
    return { ok: true, buffer: buf, mimeType: mimeType || (info ? `image/${info.format === 'jpeg' ? 'jpeg' : info.format}` : 'image/jpeg'), note: '' };
  }
  if (plan.action === 'reject') {
    return { ok: false, error: plan.reason, skipped: true };
  }

  const ffmpeg = resolveFfmpeg({ ffmpegPath: opts.ffmpegPath ?? null });
  const maxBytes = plan.maxBytes;
  const maxLongEdge = plan.maxLongEdge;

  const dir = makeTempWorkspace(opts.tmpDir);
  try {
    const inExt = info.format === 'jpeg' ? '.jpg' : `.${info.format}`;
    const inFile = path.join(dir, `in${inExt}`);
    fs.writeFileSync(inFile, buf);

    if (plan.action === 'animate') {
      const layout = planAnimation(info, opts);
      const tileWidth = clampInt(opts.gifTile, 64, 400, MEDIA_DEFAULTS.gifTile);
      const outFile = path.join(dir, 'strip.jpg');
      const vf = `fps=${layout.fps},scale=${tileWidth}:-1:flags=lanczos,` +
        `tile=${layout.cols}x${layout.rows}:padding=4:margin=4:color=white`;
      const run = await runFfmpeg(ffmpeg, [
        '-v', 'error', '-y', '-i', inFile,
        '-filter_complex', `[0:v]${vf}[out]`, '-map', '[out]',
        '-frames:v', '1', '-q:v', '4', outFile
      ], { timeoutMs: opts.timeoutMs });
      const out = run.ok ? readIfExists(outFile) : null;
      if (out && out.length <= maxBytes) {
        const seconds = (layout.durationMs / 1000).toFixed(1);
        return {
          ok: true,
          buffer: out,
          mimeType: 'image/jpeg',
          // 這段文字會原樣出現在工具結果裡（外面還會再包一層括號），所以**不要用嵌套括號**。
          note: `動圖 ${layout.totalFrames} 幀/${seconds}s，已抽 ${layout.sampleFrames} 幀拼成 ${layout.cols}×${layout.rows} 網格，行優先 左上→右下；原圖 ${(bytes / 1024 / 1024).toFixed(2)}MB`
        };
      }
      // 拼圖失敗（沒 ffmpeg / 超時 / 還是太大）：退化到「能看多少算多少」。
      if (bytes <= maxBytes) {
        return {
          ok: true,
          buffer: buf,
          mimeType: mimeType || 'image/gif',
          note: `動圖 ${layout.totalFrames} 幀（抽幀拼圖失敗：${run.ok ? '輸出仍超限' : run.error}，只提供首幀）`
        };
      }
      return { ok: false, error: `動圖 ${(bytes / 1024 / 1024).toFixed(2)}MB 無法壓縮（${run.ok ? '輸出仍超限' : run.error}）` };
    }

    // action === 'shrink'：靜態圖降採樣 + 重編碼，最多試三輪（逐步縮小尺寸/降質量）。
    const outExt = pickOutputExt(info);
    let edge = maxLongEdge;
    let lastError = '';
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const scale = Math.min(1, edge / Math.max(info.width, info.height));
      const width = Math.max(2, Math.round(info.width * scale) & ~1);
      const height = Math.max(2, Math.round(info.height * scale) & ~1);
      const outFile = path.join(dir, `out-${attempt}${outExt}`);
      const args = ['-v', 'error', '-y', '-i', inFile, '-vf', `scale=${width}:${height}:flags=lanczos`];
      if (outExt === '.jpg') args.push('-q:v', String(3 + attempt * 3));
      args.push(outFile);
      const run = await runFfmpeg(ffmpeg, args, { timeoutMs: opts.timeoutMs });
      if (!run.ok) { lastError = run.error; }
      else {
        const out = readIfExists(outFile);
        if (out && out.length <= maxBytes) {
          return {
            ok: true,
            buffer: out,
            mimeType: outExt === '.jpg' ? 'image/jpeg' : 'image/png',
            note: `原圖 ${info.width}×${info.height} ${(bytes / 1024).toFixed(0)}KB → ${width}×${height} ${(out.length / 1024).toFixed(0)}KB`
          };
        }
        lastError = '壓縮後仍超限';
      }
      edge = Math.max(320, Math.round(edge * 0.7));
    }
    // 壓不動：小圖照發，大圖明確拒絕（絕不發註定被 DSH 丟掉的東西）。
    if (bytes <= maxBytes) return { ok: true, buffer: buf, mimeType, note: `壓縮失敗（${lastError}），按原圖提供` };
    return { ok: false, error: `${(bytes / 1024 / 1024).toFixed(2)}MB 壓不到 ${(maxBytes / 1024).toFixed(0)}KB 以內（${lastError}）` };
  } finally {
    cleanupWorkspace(dir);
  }
}

/** 供日誌/提示用的一句話摘要（不含 base64）。 */
export function describeImage(buf) {
  const info = sniffImage(buf);
  if (!info) return `未知格式 ${buf?.length ?? 0}B`;
  const parts = [`${info.format} ${info.width}×${info.height}`, `${(buf.length / 1024).toFixed(0)}KB`];
  if (info.animated) parts.push(`動圖 ${info.frames} 幀${info.durationMs ? `/${(info.durationMs / 1000).toFixed(1)}s` : ''}`);
  return parts.join(' ');
}
