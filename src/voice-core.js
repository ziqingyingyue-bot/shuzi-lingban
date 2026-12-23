// 語音發送的共享內核：獨立工具（上級 voice-tool/ 的 voice-cli.mjs / voice-gui.mjs）與橋接都用同一套規則。
//
// 這裡的函數是**純工具**（無全局副作用、不讀 config 單例），調用方把配置傳進來：
//   - voice-cli.mjs / voice-gui.mjs（在 ../voice-tool/）：直連 SnowLuma，
//     經 `../qq-bridge/src/voice-core.js` 引本文件（唯一實現，不復制）；配置讀 voice-tool/config.json
//   - src/bridge.js：自己管白名單/限流/審計，但音頻解析與 ffprobe 探測複用這裡
//
// 關鍵設計：ffprobe 結果**寫臨時文件**而不是走 stdout 管道。
// 在受限沙箱（DSH workspace-write / 只讀模式）裡 spawn 一個 stdio:pipe 的子進程會直接
// EPERM，而"繼承 stdio + 寫文件"是允許的。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

/** 網關能直接吃進去的音頻擴展名（SnowLuma 會自動轉 SILK）。 */
export const AUDIO_EXTS = [
  '.mp3', '.wav', '.ogg', '.oga', '.opus', '.m4a', '.aac', '.flac',
  '.amr', '.silk', '.slk', '.wma', '.spx'
];

/** 已經是 QQ 原生 SILK 的擴展名：跳過探測。 */
const SILK_EXTS = new Set(['.silk', '.slk']);

export const DEFAULT_MAX_BYTES = 20 * 1024 * 1024;
export const DEFAULT_MAX_SECONDS = 300;

export function isAudioFile(file) {
  return AUDIO_EXTS.includes(path.extname(String(file)).toLowerCase());
}

export function formatBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
  return `${(v / 1024 / 1024).toFixed(2)} MB`;
}

export function formatDuration(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return m > 0 ? `${m}分${String(r).padStart(2, '0')}秒` : `${r}秒`;
}

/** 遞歸列出語音庫裡的音頻（按相對路徑排序，結果穩定）。 */
export function listAudioFiles(dir, { maxDepth = 4 } = {}) {
  const out = [];
  const walk = (cur, depth) => {
    if (depth > maxDepth) return;
    let entries = [];
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const full = path.join(cur, e.name);
      if (e.isDirectory()) walk(full, depth + 1);
      else if (e.isFile() && isAudioFile(e.name)) out.push(full);
    }
  };
  walk(path.resolve(dir), 0);
  return out.sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'));
}

/**
 * 解析「音頻來源」為用戶實際想指的那個文件。
 *
 * 順序：絕對路徑/file:// → 相對 cwd → 語音庫同名路徑 → 補擴展名 → 語音庫 basename 模糊匹配。
 * 返回 { path, via, candidates }（找不到時 path=null，candidates 是模糊候選）。
 */
export function resolveAudioSource(input, { voiceDir = null, cwd = process.cwd() } = {}) {
  const raw = String(input ?? '').trim();
  if (!raw) return { path: null, via: 'empty', candidates: [] };
  const stat = (p) => { try { return fs.statSync(p); } catch { return null; } };

  const cands = [];
  const add = (p, via) => {
    if (!p) return;
    const abs = path.resolve(p);
    if (!cands.some((c) => c.path === abs)) cands.push({ path: abs, via });
  };

  if (/^file:\/\//i.test(raw)) {
    try {
      const u = new URL(raw);
      let p = decodeURIComponent(u.pathname);
      if (/^\/[A-Za-z]:/.test(p)) p = p.slice(1);
      add(p, 'file-url');
    } catch {}
  } else if (path.isAbsolute(raw) || raw.startsWith('~')) {
    add(raw.startsWith('~') ? path.join(process.env.USERPROFILE ?? process.env.HOME ?? '', raw.slice(1)) : raw, 'absolute');
  } else {
    add(path.resolve(cwd, raw), 'cwd');
  }
  const dir = voiceDir ? path.resolve(voiceDir) : null;
  if (dir && !path.isAbsolute(raw) && !/^file:\/\//i.test(raw)) add(path.join(dir, raw), 'voice-dir');

  for (const c of cands) {
    const st = stat(c.path);
    if (st?.isFile()) return { path: c.path, via: c.via, candidates: [], size: st.size };
  }
  if (!path.extname(raw)) {
    for (const c of cands) {
      for (const ext of AUDIO_EXTS) {
        const st = stat(c.path + ext);
        if (st?.isFile()) return { path: c.path + ext, via: `${c.via}+ext`, candidates: [], size: st.size };
      }
    }
  }
  const fuzzy = [];
  if (dir) {
    const want = path.basename(raw).toLowerCase();
    const wantNoExt = want.replace(/\.[^.]+$/, '');
    for (const f of listAudioFiles(dir)) {
      const base = path.basename(f).toLowerCase();
      if (base === want || base.replace(/\.[^.]+$/, '') === wantNoExt) fuzzy.push({ path: f, via: 'voice-dir-fuzzy' });
    }
  }
  return { path: null, via: 'not-found', candidates: fuzzy };
}

/**
 * 安全解析「語音庫內的相對路徑」→ 絕對路徑（拒絕路徑穿越與符號鏈接逃逸）。
 * GUI 的上傳/刪除/播放接口都必須走這裡。
 */
export function safeJoinLibrary(voiceDir, relPath) {
  const root = path.resolve(voiceDir);
  const rel = String(relPath ?? '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!rel || rel.includes('\0')) return null;
  const abs = path.resolve(root, rel);
  const within = abs === root || abs.startsWith(root + path.sep);
  if (!within) return null;
  // 新文件也必須校驗已有的父目錄。realpath(abs) 的 ENOENT 不能作為放行依據：
  // 庫內 junction 指向庫外時，尚不存在的輸出文件同樣會 ENOENT。
  const resolveExistingParent = (file) => {
    const missing = [];
    let current = file;
    for (;;) {
      try { return path.join(fs.realpathSync(current), ...missing.reverse()); } catch (error) {
        if (error?.code !== 'ENOENT') return null;
        // dangling symlink 自身存在但目標不存在，不能當成普通的新文件路徑。
        try { fs.lstatSync(current); return null; } catch (statError) {
          if (statError?.code !== 'ENOENT') return null;
        }
        const parent = path.dirname(current);
        if (parent === current) return null;
        missing.push(path.basename(current));
        current = parent;
      }
    }
  };
  const realRoot = resolveExistingParent(root);
  const real = resolveExistingParent(abs);
  if (realRoot === null || real === null) return null;
  const relative = path.relative(realRoot, real);
  if (path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`)) return null;
  return real;
}

/**
 * ffprobe 探測（時長/編碼/sampleRate/channels）。
 * 結果寫臨時文件回傳，stdout/stderr 一律 ignore（受限沙箱下 pipe 會 EPERM）。
 */
export async function probeAudio(file, { ffprobePath = 'ffprobe', timeoutMs = 10000, tmpDir = null } = {}) {
  const dirs = [tmpDir, path.join(os.tmpdir(), 'voice-probe')].filter(Boolean);
  let dir = null;
  for (const d of dirs) {
    try { fs.mkdirSync(d, { recursive: true }); fs.accessSync(d, fs.constants.W_OK); dir = d; break; } catch {}
  }
  if (!dir) return { ok: false, reason: '沒有可寫的臨時目錄用於 ffprobe 輸出' };

  const outFile = path.join(dir, `p-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`);
  const run = () => new Promise((resolve) => {
    let child;
    try {
      child = spawn(ffprobePath, [
        '-v', 'error',
        '-show_entries', 'format=duration,format_name',
        '-show_entries', 'stream=codec_name,codec_type,sample_rate,channels',
        '-of', 'json', '-o', outFile, file
      ], { windowsHide: true, stdio: 'ignore' });
    } catch (error) {
      resolve({ code: -1, error: `ffprobe 啟動失敗：${error?.message ?? error}` });
      return;
    }
    const timer = setTimeout(() => { try { child.kill(); } catch {} resolve({ code: -2, error: 'ffprobe 超時' }); }, timeoutMs);
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, error: `ffprobe 不可用：${e.message}` }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code }); });
  });

  try {
    const res = await run();
    if (res.error) return { ok: false, reason: res.error };
    let raw = '';
    try { raw = fs.readFileSync(outFile, 'utf8'); }
    catch (error) { return { ok: false, reason: `ffprobe 未產出結果（退出碼 ${res.code}，${error?.message ?? error}）` }; }
    if (!raw.trim()) return { ok: false, reason: `ffprobe 結果為空（退出碼 ${res.code}）` };
    const j = JSON.parse(raw);
    const streams = Array.isArray(j.streams) ? j.streams : [];
    const audio = streams.find((s) => s.codec_type === 'audio');
    return {
      ok: true,
      duration: Number(j.format?.duration) || 0,
      formatName: j.format?.format_name ?? '',
      codec: audio?.codec_name ?? '',
      sampleRate: Number(audio?.sample_rate) || 0,
      channels: Number(audio?.channels) || 0
    };
  } catch (error) {
    return { ok: false, reason: `ffprobe 輸出解析失敗：${error?.message ?? error}` };
  } finally {
    try { fs.unlinkSync(outFile); } catch {}
  }
}

/** 校驗音頻是否適合當 QQ 語音發。返回 { ok, size, duration, codec, warnings[], error }。 */
export async function inspectAudio(file, {
  maxBytes = DEFAULT_MAX_BYTES,
  maxSeconds = DEFAULT_MAX_SECONDS,
  ffprobePath = process.env.FFPROBE_PATH || 'ffprobe'
} = {}) {
  const warnings = [];
  let st;
  try { st = fs.statSync(file); } catch (error) { return { ok: false, error: `文件不存在或不可讀：${error?.message ?? error}` }; }
  if (!st.isFile()) return { ok: false, error: '不是文件（目錄？）' };
  if (st.size === 0) return { ok: false, error: '文件為空' };
  if (st.size > maxBytes) return { ok: false, size: st.size, error: `文件過大（${formatBytes(st.size)} > 上限 ${formatBytes(maxBytes)}）` };
  if (!isAudioFile(file)) warnings.push(`擴展名 ${path.extname(file) || '(無)'} 不在常見音頻列表內，將交給網關自行識別`);

  if (SILK_EXTS.has(path.extname(file).toLowerCase())) {
    return { ok: true, size: st.size, duration: null, codec: 'silk', formatName: 'silk', warnings };
  }
  const p = await probeAudio(file, { ffprobePath });
  if (!p.ok) {
    warnings.push(`無法探測時長（${p.reason}）：將不做時長校驗，直接交給網關`);
    return { ok: true, size: st.size, duration: null, codec: '', formatName: '', warnings };
  }
  if (p.duration > maxSeconds) {
    return { ok: false, size: st.size, duration: p.duration, codec: p.codec, error: `時長 ${formatDuration(p.duration)} 超過上限 ${formatDuration(maxSeconds)}` };
  }
  if (p.duration > 60) warnings.push(`時長 ${formatDuration(p.duration)} 較長，QQ 會顯示為長語音`);
  if (!p.codec) warnings.push('沒找到音頻流，網關轉碼可能失敗');
  return {
    ok: true, size: st.size, duration: p.duration, codec: p.codec,
    formatName: p.formatName, sampleRate: p.sampleRate, channels: p.channels, warnings
  };
}

/** 人類可讀音頻摘要。 */
export function describeAudio(info) {
  const b = [];
  if (info?.duration) b.push(formatDuration(info.duration));
  if (info?.size) b.push(formatBytes(info.size));
  if (info?.codec) b.push(info.codec);
  if (info?.sampleRate) b.push(`${(info.sampleRate / 1000).toFixed(1)}kHz`);
  if (info?.channels) b.push(info.channels === 1 ? '單聲道' : `${info.channels}聲道`);
  return b.join(' · ') || '未知音頻';
}

/**
 * 目標 key 解析：group:123 / private:123。
 *
 * 號碼必須是**正整數**（不以 0 開頭）：QQ 號與群號都不可能是 0，
 * 放 `group:0` 過去只會讓一個必然失敗的請求走到網關。
 * 非零開頭同時也擋住了 `group:007` 這種寫法。
 */
export function parseTargetKey(key) {
  const m = /^(group|private):([1-9]\d*)$/.exec(String(key ?? '').trim());
  if (!m) return null;
  return { kind: m[1], id: m[2], key: `${m[1]}:${m[2]}` };
}

/** 上傳文件名淨化：去掉路徑、控制字符、Windows 保留字符，保留中文。 */
export function sanitizeUploadName(name) {
  let base = path.basename(String(name ?? '').replace(/\\/g, '/'));
  base = base.replace(/[\u0000-\u001f<>:"|?*]/g, '_').replace(/^\.+/, '').trim();
  if (!base) base = 'audio';
  if (!isAudioFile(base)) base += '.mp3';
  if (base.length > 120) {
    const ext = path.extname(base);
    base = base.slice(0, 120 - ext.length) + ext;
  }
  return base;
}

/** 在語音庫裡為 filename 找一個不衝突的名字（foo.mp3 → foo-2.mp3）。 */
export function uniqueLibraryPath(voiceDir, filename) {
  const root = path.resolve(voiceDir);
  const ext = path.extname(filename);
  const stem = path.basename(filename, ext);
  let candidate = path.join(root, filename);
  let n = 2;
  while (fs.existsSync(candidate)) {
    candidate = path.join(root, `${stem}-${n}${ext}`);
    n += 1;
    if (n > 999) throw new Error('同名文件太多，換個名字再傳');
  }
  return candidate;
}

// ── 音量調節 ────────────────────────────────────────────────────────────────
//
// 為什麼在**本地**做：SnowLuma 只接受「音頻文件」並自己轉 SILK，沒有音量參數
// （record 段只有 file/magic/url 之類，沒有增益字段）。所以音量必須在交給網關之前
// 用 ffmpeg 調好，再把處理後的文件當普通音頻發出去。
//
// 兩種模式：
//   · volume 倍數/分貝 —— volume=2.0 或 volume=3dB。直觀，可復現。
//   · loudnorm（智能音量）—— EBU R128 響度歸一，把整體響度拉到目標 LUFS。
//     對"錄音忽大忽小/整體太小"最有效；但它會**大幅改變動態**，不適合有音樂/音效的內容。
//     （曾經考慮 speechnorm，但它對非語音內容會過度抬升噪聲，故不作為默認智能模式。）

/** 音量倍數範圍（1.0 = 原樣）。QQ 語音常見需求是"調大"，所以上限給到 4 倍。 */
export const VOLUME_MIN = 0.1;
export const VOLUME_MAX = 4;
/** 智能音量（loudnorm）的目標響度，單位 LUFS。 */
export const LOUDNESS_TARGETS = { quiet: -20, normal: -16, loud: -13 };

/** 解析語音處理選項；返回 { volume, loudness }（兩者互斥，loudness 優先）。 */
export function resolveAudioProcessing({ volume = 1, normalize = false, loudness = 'normal' } = {}) {
  if (normalize === true) {
    // 允許兩種寫法：檔位名（quiet/normal/loud）或直接的 LUFS 數字。
    // 注意順序：**先判數字**再查檔位表 —— 否則 -18 這種數字會被當成"未知檔位"拒掉。
    if (typeof loudness === 'number') {
      if (!Number.isFinite(loudness) || loudness < -40 || loudness > -5) {
        throw new Error(`目標響度需在 -40 ~ -5 LUFS 之間，收到 ${loudness}`);
      }
      return { volume: 1, loudness, loudnessKey: String(loudness) };
    }
    const key = String(loudness ?? 'normal');
    if (!Object.hasOwn(LOUDNESS_TARGETS, key)) {
      throw new Error(`未知的響度檔位「${key}」（可選：${Object.keys(LOUDNESS_TARGETS).join(' / ')}，或直接給 -40~-5 的 LUFS 數字）`);
    }
    return { volume: 1, loudness: LOUDNESS_TARGETS[key], loudnessKey: key };
  }
  const v = Number(volume);
  if (!Number.isFinite(v)) throw new Error(`音量必須是數字，收到「${volume}」`);
  if (v < VOLUME_MIN || v > VOLUME_MAX) {
    throw new Error(`音量倍數需在 ${VOLUME_MIN}~${VOLUME_MAX} 之間（1.0 = 原樣），收到 ${v}`);
  }
  return { volume: v, loudness: null, loudnessKey: null };
}

/**
 * 定位 ffmpeg：顯式參數 → 環境變量 → PATH。
 *
 * 優先級按**實現**寫文檔：config.json 的 socialV2.voice.ffmpegPath 是"這臺機器上 ffmpeg 在哪"的
 * 顯式配置，比環境變量更具體，所以參數優先（舊註釋寫成"環境變量 → 參數"，與代碼相反，
 * 照著註釋去改代碼就會把用戶的顯式配置降級成環境變量兜底）。
 *
 * 只返回**確實存在**的文件路徑。兩個候選都沒 stat 成功時返回裸命令名 'ffmpeg'，交給 spawn 按 PATH
 * 解析；舊實現在這種情況下返回 `candidates[0]`，哪怕那個路徑根本不存在 —— 調用方於是拿到一句
 * 無信息量的"啟動失敗"，而不是 ENOENT 分支裡那句"請設置 FFMPEG_PATH 或在 config.json 裡指定"。
 */
export function resolveFfmpeg({ ffmpegPath = null, envVar = 'FFMPEG_PATH' } = {}) {
  const candidates = [ffmpegPath, process.env[envVar]].filter(Boolean);
  for (const c of candidates) {
    try {
      if (fs.statSync(c).isFile()) return c;
    } catch {}
  }
  // PATH 裡找（不真正執行，交給 spawn 時再報錯）；絕不再回退到不存在的候選路徑。
  return 'ffmpeg';
}

/**
 * 用 ffmpeg 調整音量/響度，產出**新文件**。
 * 返回 { path, converted, volume, loudness, mode, detail, applied }。
 * 調用方負責在用完後刪除 converted=true 的臨時文件。
 *
 * @param {string} file 輸入音頻
 * @param {object} opts
 *   volume    音量倍數（1 = 原樣）
 *   normalize 是否啟用 loudnorm 智能音量
 *   loudness  響度檔位 quiet/normal/loud 或直接給 LUFS 數字
 *   tmpDir    輸出目錄（默認系統臨時目錄下的 voice-processed）
 *   ffmpegPath 指定 ffmpeg 可執行文件
 */
export async function processAudioVolume(file, {
  volume = 1,
  normalize = false,
  loudness = 'normal',
  tmpDir = null,
  ffmpegPath = null,
  timeoutMs = 120000
} = {}) {
  // 參數校驗統一交給 resolveAudioProcessing（單一入口，避免兩處規則漂移）
  const plan = resolveAudioProcessing({ volume, normalize, loudness });

  // 原樣：不產生新文件，省一次轉碼
  if (!plan.loudness && Math.abs(plan.volume - 1) < 1e-9) {
    return { path: file, converted: false, applied: false, volume: 1, loudness: null, mode: 'original', detail: '原始音量' };
  }

  const ffmpeg = resolveFfmpeg({ ffmpegPath });
  const dir = tmpDir
    ? path.resolve(tmpDir)
    : path.join(os.tmpdir(), 'voice-processed');
  fs.mkdirSync(dir, { recursive: true });

  const ext = path.extname(file);
  // 輸出統一用 m4a/mp3 這類"確定有損但體積小"的容器沒必要：保留原擴展名，
  // 交給 ffmpeg 按擴展名挑編碼器（mp3→libmp3lame、wav→pcm、ogg→libvorbis…）。
  // 風險是某些擴展名可能沒有可用編碼器，所以兜底用 wav（無損、編碼器必然存在）。
  let outPath = path.join(dir, `vol-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}${ext || '.wav'}`);

  const filters = plan.loudness !== null
    ? [`loudnorm=I=${plan.loudness}:TP=-1.5:LRA=11`]
    : [`volume=${plan.volume}`];
  const args = ['-hide_banner', '-loglevel', 'error', '-y', '-i', file, '-af', filters.join(','), '-ac', '1', outPath];

  const run = () => new Promise((resolve) => {
    let child;
    try {
      child = spawn(ffmpeg, args, { windowsHide: true, stdio: 'ignore' });
    } catch (error) {
      resolve({ code: -1, error: `ffmpeg 啟動失敗：${error?.message ?? error}` });
      return;
    }
    const timer = setTimeout(() => { try { child.kill(); } catch {} resolve({ code: -2, error: 'ffmpeg 超時' }); }, timeoutMs);
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: -1, error: e.code === 'ENOENT' ? '找不到 ffmpeg（請設置 FFMPEG_PATH 或在 config.json 裡指定 socialV2.voice.ffmpegPath）' : `ffmpeg 不可用：${e.message}` });
    });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code }); });
  });

  let res = await run();
  // 原擴展名可能沒有可用編碼器（如 .amr/.silk 只讀）→ 退回 wav 再試一次
  if ((res.error || res.code !== 0 || !fs.existsSync(outPath)) && ext && ext.toLowerCase() !== '.wav') {
    const wavPath = outPath.replace(/\.[^.]+$/, '.wav');
    const wavArgs = ['-hide_banner', '-loglevel', 'error', '-y', '-i', file, '-af', filters.join(','), '-ac', '1', wavPath];
    res = await new Promise((resolve) => {
      let child;
      try {
        child = spawn(ffmpeg, wavArgs, { windowsHide: true, stdio: 'ignore' });
      } catch (error) {
        resolve({ code: -1, error: `ffmpeg 啟動失敗：${error?.message ?? error}` });
        return;
      }
      const timer = setTimeout(() => { try { child.kill(); } catch {} resolve({ code: -2, error: 'ffmpeg 超時' }); }, timeoutMs);
      child.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, error: `ffmpeg 不可用：${e.message}` }); });
      child.on('close', (code) => { clearTimeout(timer); resolve({ code }); });
    });
    if (!res.error && res.code === 0 && fs.existsSync(wavPath)) outPath = wavPath;
  }

  if (res.error) throw new Error(res.error);
  if (res.code !== 0 || !fs.existsSync(outPath)) {
    throw new Error(`ffmpeg 音量處理失敗（退出碼 ${res.code}）`);
  }
  const st = fs.statSync(outPath);
  if (st.size === 0) {
    try { fs.unlinkSync(outPath); } catch {}
    throw new Error('ffmpeg 輸出為空文件（源音頻可能損壞）');
  }

  const detail = plan.loudness !== null
    ? `智能音量（響度歸一 ${plan.loudness} LUFS）`
    // 提升與壓低必須分開說明。舊寫法 `plan.volume > 1 ? A : A` 兩個分支字面相同，把本來要表達的
    // "放大 / 衰減"區別寫沒了：操作者看到"音量 30%"時分不清是配置生效了還是根本沒生效，
    // 排查語音太輕/太響時會白白繞一圈。
    : (plan.volume > 1
      ? `音量提升至 ${Math.round(plan.volume * 100)}%`
      : `音量壓低至 ${Math.round(plan.volume * 100)}%`);
  return {
    path: outPath,
    converted: true,
    applied: true,
    volume: plan.volume,
    loudness: plan.loudness,
    mode: plan.loudness !== null ? 'loudnorm' : 'volume',
    detail,
    bytes: st.size
  };
}

/** 刪除臨時處理文件（失敗不拋）。 */
export function cleanupTemp(file, isTemp) {
  if (!isTemp) return;
  try { fs.unlinkSync(file); } catch {}
}
