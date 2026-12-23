#!/usr/bin/env node
// 快速把「準備好的音頻」當 QQ 語音發給指定群聊/私聊。
//
// 用法（在 qq-bridge 目錄下執行）：
//   node scripts/send-voice.mjs list                       # 有哪些群聊/私聊可發
//   node scripts/send-voice.mjs list-voice                 # 語音庫裡有哪些音頻
//   node scripts/send-voice.mjs send <音頻> <目標> [選項]   # 發一條語音
//   node scripts/send-voice.mjs check <音頻>               # 只探測音頻（不發送）
//   node scripts/send-voice.mjs status                     # 網關/橋接狀態
//
// 目標寫法：`群號` | `group:群號` | `private:QQ號` | `@暱稱/群名`（唯一匹配時）
//
// 設計：默認走 qq-bridge 的 /api/send/voice —— 白名單、限流、審計、發送鏈路都在橋接裡，
// 與 AI 用的工具完全同一條路徑（避免 CLI 成為繞過閘門的後門）。
// `--direct` 可繞過橋接直連 SnowLuma，僅用於橋接沒啟動時的應急排查。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  describeAudio, formatBytes, formatDuration, inspectAudio, listAudioFiles,
  parseTargetKey, resolveAudioSource
} from '../src/send-voice-lib.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CONFIG_PATH = path.join(ROOT, 'config.json');

// ── 參數解析 ────────────────────────────────────────────────────────────────
const argv = process.argv.slice(2);
const flags = new Map();
const positional = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--') { positional.push(...argv.slice(i + 1)); break; }
  if (a.startsWith('--')) {
    const [k, v] = a.slice(2).split('=');
    if (v !== undefined) flags.set(k, v);
    else if (argv[i + 1] && !argv[i + 1].startsWith('--')) { flags.set(k, argv[++i]); }
    else flags.set(k, true);
  } else if (a.startsWith('-') && a.length > 1) {
    const [k, v] = a.slice(1).split('=');
    flags.set(k, v ?? true);
  } else positional.push(a);
}

const has = (k) => flags.has(k);
const val = (k, d = undefined) => (flags.has(k) ? (flags.get(k) === true ? '' : String(flags.get(k))) : d);
const num = (k, d) => {
  if (!flags.has(k)) return d;
  const n = Number(flags.get(k));
  return Number.isFinite(n) ? n : d;
};

// ── 配置 ────────────────────────────────────────────────────────────────────
function loadConfig() {
  try {
    let text = fs.readFileSync(CONFIG_PATH, 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return JSON.parse(text);
  } catch {
    return {};
  }
}

const cfg = loadConfig();
const httpUrl = String(val('snowluma', cfg.snowluma?.httpUrl || 'http://127.0.0.1:3000')).replace(/\/+$/, '');
const accessToken = String(val('token', cfg.snowluma?.accessToken || ''));
const consolePort = Number(val('console-port', cfg.consolePort)) || 3100;
const consoleToken = String(
  val('console-token', cfg.consoleToken || process.env.QQ_CONSOLE_TOKEN || readConsoleTokenFile() || '')
).trim();
const voiceDir = path.resolve(val('voice-dir', cfg.voice?.dir ? path.resolve(ROOT, cfg.voice.dir) : path.join(ROOT, 'audio')));
const revealToken = has('reveal-token');
const quiet = has('q') || has('quiet');

function readConsoleTokenFile() {
  try {
    return fs.readFileSync(path.join(ROOT, 'state', 'console-token'), 'utf8').trim();
  } catch {
    return '';
  }
}

const maskToken = (t) => (t ? '(已配置)' : '(未配置)');
const out = (...a) => { if (!quiet) console.log(...a); };
const fail = (msg, code = 1) => { console.error(`❌ ${msg}`); process.exit(code); };

// ── OneBot 直連（用於 list/status/check 的只讀查詢；發送默認走橋接） ─────────
async function onebot(action, params = {}, { timeoutMs = 15000 } = {}) {
  const res = await fetch(`${httpUrl}/${action}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {})
    },
    body: JSON.stringify(params),
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (res.status === 426) {
    throw new Error(`HTTP 426：httpUrl 指向了 WebSocket 端口，請檢查 config.json 的 snowluma.httpUrl（當前 ${httpUrl}）`);
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = await res.json().catch(() => ({}));
  if (body.status !== 'ok' || body.retcode !== 0) {
    throw new Error(`OneBot ${action} 失敗: retcode=${body.retcode} ${body.wording ?? ''}`.trim());
  }
  return body.data;
}

async function bridgeApi(pathname, init = {}) {
  const headers = {
    'content-type': 'application/json',
    ...(consoleToken ? { 'x-console-token': consoleToken } : {}),
    ...(init.headers ?? {})
  };
  const res = await fetch(`http://127.0.0.1:${consolePort}${pathname}`, {
    ...init,
    headers,
    signal: AbortSignal.timeout(init.timeoutMs ?? 60000)
  });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = { raw: text }; }
  if (!res.ok) {
    const err = new Error(body?.error || `HTTP ${res.status}`);
    err.status = res.status;
    err.body = body;
    throw err;
  }
  return body;
}

// ── 目標表和解析 ────────────────────────────────────────────────────────────
function allowedSet() {
  const allow = cfg.allow ?? {};
  const deny = cfg.deny ?? {};
  return {
    groups: new Set((allow.groups ?? []).map(String)),
    private: new Set((allow.private ?? []).map(String)),
    denyGroups: new Set((deny.groups ?? []).map(String)),
    denyPrivate: new Set((deny.private ?? []).map(String)),
    allowAllWhenEmpty: cfg.allowAllWhenEmpty === true
  };
}

function isAllowedKey(key) {
  const t = parseTargetKey(key);
  if (!t) return false;
  const a = allowedSet();
  if (t.kind === 'group') {
    if (a.denyGroups.has(t.id)) return false;
    if (a.groups.size > 0) return a.groups.has(t.id);
    return a.allowAllWhenEmpty;
  }
  if (a.denyPrivate.has(t.id)) return false;
  if (a.private.size > 0) return a.private.has(t.id);
  return a.allowAllWhenEmpty;
}

async function fetchTargets() {
  const [groups, friends] = await Promise.all([
    onebot('get_group_list').catch((e) => ({ __error: e.message })),
    onebot('get_friend_list').catch((e) => ({ __error: e.message }))
  ]);
  const g = Array.isArray(groups) ? groups : [];
  const f = Array.isArray(friends) ? friends : [];
  return {
    groups: g.map((x) => ({ id: String(x.group_id), name: x.group_name || '', count: x.member_count ?? null })),
    friends: f.map((x) => ({ id: String(x.user_id), name: x.nickname || '', remark: x.remark || '' })),
    groupsError: groups?.__error ?? null,
    friendsError: friends?.__error ?? null
  };
}

/**
 * 把用戶輸入解析成目標 key。
 * 支持：123456 / group:123456 / private:123456 / @名字（在群名和好友暱稱/備註裡唯一匹配）
 */
async function resolveTarget(input) {
  const raw = String(input ?? '').trim();
  if (!raw) fail('缺少目標（群號 / group:群號 / private:QQ號 / @名字）');

  const direct = parseTargetKey(raw);
  if (direct) return direct;

  if (/^\d+$/.test(raw)) {
    // 純數字：優先當群號，群列表裡沒有則當 QQ 號
    const t = await fetchTargets();
    if (t.groups.some((g) => g.id === raw)) return { kind: 'group', id: raw, key: `group:${raw}` };
    if (t.friends.some((f) => f.id === raw)) return { kind: 'private', id: raw, key: `private:${raw}` };
    return { kind: 'group', id: raw, key: `group:${raw}`, unverified: true };
  }

  const want = raw.replace(/^@/, '').toLowerCase();
  const t = await fetchTargets();
  const hits = [];
  for (const g of t.groups) {
    if (g.name.toLowerCase().includes(want) || g.id.includes(want)) hits.push({ kind: 'group', id: g.id, key: `group:${g.id}`, name: g.name, label: `群 ${g.name}(${g.id})` });
  }
  for (const f of t.friends) {
    if (f.name.toLowerCase().includes(want) || f.remark.toLowerCase().includes(want) || f.id.includes(want)) {
      hits.push({ kind: 'private', id: f.id, key: `private:${f.id}`, name: f.remark || f.name, label: `私聊 ${f.remark ? `${f.remark}/` : ''}${f.name}(${f.id})` });
    }
  }
  if (hits.length === 0) fail(`找不到匹配「${raw}」的群聊或私聊（用 list 看可用目標）`);
  if (hits.length > 1) {
    console.error(`❌ 「${raw}」匹配到多個目標，請寫明確：`);
    for (const h of hits) console.error(`   - ${h.label}`);
    process.exit(1);
  }
  return hits[0];
}

// ── 子命令 ──────────────────────────────────────────────────────────────────
async function cmdList() {
  let t;
  try {
    t = await fetchTargets();
  } catch (error) {
    fail(`無法訪問 SnowLuma（${httpUrl}）：${error?.message ?? error}\n   請先啟動 SnowLuma（config.json 的 snowluma.launcherPath）。`);
  }
  const a = allowedSet();
  const mark = (kind, id) => {
    const allowed = isAllowedKey(`${kind}:${id}`);
    return allowed ? '✅ 可發' : '⛔ 白名單外';
  };
  console.log(`SnowLuma: ${httpUrl}`);
  console.log(`\n【群聊】${t.groups.length} 個`);
  if (t.groupsError) console.log(`  ⚠️ get_group_list 失敗：${t.groupsError}`);
  for (const g of t.groups) {
    console.log(`  group:${g.id.padEnd(12)} ${(g.name || '(無名)').padEnd(20)} ${g.count != null ? `${g.count}人` : ''}  ${mark('group', g.id)}`);
  }
  console.log(`\n【私聊/好友】${t.friends.length} 個`);
  if (t.friendsError) console.log(`  ⚠️ get_friend_list 失敗：${t.friendsError}`);
  for (const f of t.friends) {
    console.log(`  private:${f.id.padEnd(10)} ${(f.remark ? `${f.remark} / ` : '') + (f.name || '')}  ${mark('private', f.id)}`);
  }
  console.log(`\n白名單（config.json allow）：群 ${[...a.groups].join(', ') || '(空)'}；私聊 ${[...a.private].join(', ') || '(空)'}`);
  if (a.allowAllWhenEmpty) console.log('⚠️ allowAllWhenEmpty=true：白名單為空時全部放行');
  console.log(`\n發送示例：node scripts/send-voice.mjs send "<音頻文件>" ${t.groups[0] ? `group:${t.groups[0].id}` : 'private:<QQ號>'}`);
}

async function cmdListVoice() {
  if (!fs.existsSync(voiceDir)) {
    console.log(`語音庫目錄不存在：${voiceDir}`);
    console.log('（把音頻放進去，或用 --voice-dir 指定別的目錄；也可以 send 時直接給任意路徑）');
    return;
  }
  const files = listAudioFiles(voiceDir);
  console.log(`語音庫：${voiceDir}`);
  if (files.length === 0) {
    console.log('（目錄為空 —— 把 .mp3/.wav/.ogg/.m4a/.amr/.silk 等音頻放進來即可）');
    return;
  }
  console.log(`共 ${files.length} 個音頻：\n`);
  const probe = !has('no-probe');
  for (const f of files) {
    const rel = path.relative(voiceDir, f);
    if (!probe) {
      console.log(`  ${rel}  (${formatBytes(fs.statSync(f).size)})`);
      continue;
    }
    const info = await inspectAudio(f, { maxBytes: Infinity, maxSeconds: Infinity });
    console.log(`  ${rel.padEnd(34)} ${describeAudio({ size: info.size, duration: info.duration, codec: info.codec })}`);
  }
  console.log(`\n發送示例：node scripts/send-voice.mjs send "${path.relative(voiceDir, files[0])}" <目標>`);
}

async function cmdStatus() {
  console.log(`配置文件：${CONFIG_PATH}`);
  console.log(`  snowluma.httpUrl   = ${httpUrl}`);
  console.log(`  snowluma.accessToken = ${revealToken ? accessToken : maskToken(accessToken)}`);
  console.log(`  橋接控制臺         = http://127.0.0.1:${consolePort}`);
  console.log(`  consoleToken       = ${revealToken ? consoleToken : maskToken(consoleToken)}`);
  console.log(`  語音庫目錄         = ${voiceDir}`);
  try {
    const login = await onebot('get_login_info');
    console.log(`\n✅ SnowLuma 在線：${login.user_id} (${login.nickname ?? ''})`);
  } catch (error) {
    console.log(`\n❌ SnowLuma 不可達：${error?.message ?? error}`);
  }
  try {
    const st = await bridgeApi('/api/status');
    console.log(`✅ 橋接在線：mode=${st.mode ?? '?'} role=${st.role ?? '?'} dshReady=${st.dshReady ?? '?'} paused=${st.socialV2Paused ?? '?'}`);
  } catch (error) {
    console.log(`⚠️ 橋接不可達（http://127.0.0.1:${consolePort}）：${error?.message ?? error}`);
    console.log('   → 發送語音需要橋接在線（它負責白名單/限流/審計）。應急可用 --direct 直連網關（無閘門）。');
  }
}

async function cmdCheck() {
  const src = positional[1];
  if (!src) fail('用法：node scripts/send-voice.mjs check <音頻文件>');
  const r = resolveAudioSource(src, { voiceDir });
  if (!r.path) {
    const hint = r.candidates.length ? `\n   語音庫裡的近似匹配：${r.candidates.map((c) => path.relative(voiceDir, c.path)).join('、')}` : '';
    fail(`找不到音頻「${src}」${hint}`);
  }
  const info = await inspectAudio(r.path, {
    maxBytes: num('max-bytes', undefined) ?? undefined,
    maxSeconds: num('max-seconds', undefined) ?? undefined,
    ffprobePath: val('ffprobe', process.env.FFPROBE_PATH || 'ffprobe')
  });
  console.log(`音頻：${r.path}`);
  console.log(`  來源：${r.via}`);
  console.log(`  信息：${describeAudio(info)}`);
  if (info.formatName) console.log(`  容器：${info.formatName}`);
  for (const w of info.warnings ?? []) console.log(`  ⚠️ ${w}`);
  if (!info.ok) fail(info.error);
  if (has('transcode-test')) {
    console.log('\n正在讓 SnowLuma 把音頻轉成 SILK→mp3（驗證網關轉碼鏈路）…');
    const t0 = Date.now();
    try {
      const data = await onebot('get_record', { file: r.path, out_format: 'mp3' }, { timeoutMs: 120000 });
      const b64 = data?.base64 ?? '';
      console.log(`✅ 網關轉碼成功：${((b64.length * 3) / 4 / 1024).toFixed(1)} KB mp3，耗時 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    } catch (error) {
      console.log(`⚠️ 網關轉碼驗證失敗：${error?.message ?? error}`);
      console.log('   （get_record 主要面向「收到的語音」緩存；發送路徑仍可能正常，可用 send --dry-run 驗證）');
    }
  }
  console.log('\n✅ 音頻可用於發送');
}

async function cmdSend() {
  const src = positional[1];
  const targetInput = positional[2] ?? val('to', '');
  if (!src) fail('用法：node scripts/send-voice.mjs send <音頻文件> <目標> [--dry-run]');
  if (!targetInput) fail('缺少目標：群號 / group:群號 / private:QQ號 / @名字');

  const r = resolveAudioSource(src, { voiceDir });
  if (!r.path) {
    const hint = r.candidates.length ? `\n   語音庫裡的近似匹配：${r.candidates.map((c) => path.relative(voiceDir, c.path)).join('、')}` : '';
    fail(`找不到音頻「${src}」${hint}`);
  }
  const info = await inspectAudio(r.path, {
    maxBytes: num('max-bytes', undefined) ?? undefined,
    maxSeconds: num('max-seconds', undefined) ?? undefined
  });
  if (!info.ok) fail(info.error);

  const target = await resolveTarget(targetInput);
  const allowed = isAllowedKey(target.key);
  const dryRun = has('dry-run') || has('n');

  console.log('─'.repeat(60));
  console.log(`音頻  : ${r.path}`);
  console.log(`        ${describeAudio(info)}${info.formatName ? ` · ${info.formatName}` : ''}`);
  console.log(`目標  : ${target.kind === 'group' ? '群聊' : '私聊'} ${target.key}${target.unverified ? '（網關未確認該目標存在）' : ''}`);
  console.log(`白名單: ${allowed ? '✅ 命中' : '⛔ 未命中'}${has('force') ? '（--force 已指定，仍會被橋接拒絕）' : ''}`);
  for (const w of info.warnings ?? []) console.log(`⚠️  ${w}`);
  console.log('─'.repeat(60));

  if (dryRun) {
    // 走橋接的 dry-run：把「橋接會怎麼判」原樣跑一遍（白名單/限流/尺寸/時長），只是不落消息。
    // 橋接不可達時退回本地判斷，保證離線也能做參數檢查。
    if (!has('direct')) {
      try {
        const data = await bridgeApi('/api/voice/send', {
          method: 'POST',
          body: JSON.stringify({ target: target.key, file: r.path, dryRun: true })
        });
        console.log('DRY-RUN（經橋接校驗）：未發送。');
        if (data?.limits) {
          console.log(`  橋接上限：時長 ≤ ${formatDuration(data.limits.maxSeconds)} · 體積 ≤ ${formatBytes(data.limits.maxBytes)} · ${data.limits.maxPerMinute}/分鐘 · ${data.limits.maxPerHour}/小時`);
        }
        console.log(`  橋接解析：${data?.file ?? r.path}`);
        return;
      } catch (error) {
        if (error?.status === 404) {
          console.log('⚠️  橋接還沒有 /api/voice/send 端點（需重啟橋接）；以下為本地校驗結果。');
        } else {
          console.log(`⚠️  橋接校驗不可用（${error?.message ?? error}）；以下為本地校驗結果。`);
        }
      }
    }
    console.log('DRY-RUN：未發送。去掉 --dry-run 即真發。');
    return;
  }
  if (!allowed && !has('direct')) {
    fail(`目標 ${target.key} 不在白名單（config.json allow.groups/allow.private）。\n   要麼把目標加進白名單，要麼（僅排查用）加 --direct 繞過橋接直連網關。`);
  }

  const useDirect = has('direct');
  let result;
  if (useDirect) {
    console.log('⚠️  --direct：繞過橋接直連 SnowLuma（不做白名單/限流/審計）');
    const action = target.kind === 'private' ? 'send_private_msg' : 'send_group_msg';
    const params = target.kind === 'private'
      ? { user_id: Number(target.id), message: [{ type: 'record', data: { file: r.path } }] }
      : { group_id: Number(target.id), message: [{ type: 'record', data: { file: r.path } }] };
    const data = await onebot(action, params, { timeoutMs: 180000 });
    result = { ok: true, direct: true, messageId: data?.message_id ?? null };
  } else {
    try {
      result = await bridgeApi('/api/voice/send', {
        method: 'POST',
        body: JSON.stringify({
          target: target.key,
          file: r.path,
          dryRun: false,
          verify: !has('no-verify'),
          readback: has('transcript'),
          // 音量交給橋接處理（與前端面板、圖形界面同一條路徑）
          volume: has('volume') ? Number(val('volume')) : 1,
          normalize: has('normalize'),
          loudness: has('loudness') ? String(val('loudness')) : 'normal',
          source: 'cli'
        }),
        timeoutMs: 240000
      });
    } catch (error) {
      if (error?.status === 404) {
        fail('橋接還沒有 /api/voice/send 端點（需要重啟橋接加載新版本 bridge.js）。\n   臨時可用 --direct 直連網關發送。');
      }
      fail(`發送失敗：${error?.message ?? error}`);
    }
  }

  console.log(`✅ 已作為語音發出（messageId=${result?.messageId ?? '未知'}${result?.direct ? '，直連模式' : ''}）`);
  if (result?.detail) console.log(`   ${result.detail}`);
  if (result?.audioProcessing && result.audioProcessing !== '原始音量') {
    console.log(`   🔊 ${result.audioProcessing}`);
  }
  if (result && 'verified' in result) {
    console.log(result.verified
      ? `   ✅ 已回讀校驗：網關確認這條消息是語音段${result.recordFile ? `（${result.recordFile}）` : ''}`
      : '   ⚠️ 未能回讀校驗（消息應已發出，但沒讀回 record 段；可在 QQ 裡肉眼確認）');
  }
  if (result?.readback) console.log(`   轉寫：${result.readback}`);
}

function usage() {
  console.log(`把準備好的音頻當 QQ 語音發送（SnowLuma / OneBot）

用法：
  node scripts/send-voice.mjs list                       列出可發的群聊/私聊（含白名單狀態）
  node scripts/send-voice.mjs list-voice [--no-probe]    列出語音庫裡的音頻
  node scripts/send-voice.mjs check <音頻> [--transcode-test]
                                                         只探測音頻（時長/大小/編碼）
  node scripts/send-voice.mjs send <音頻> <目標> [選項]   發送語音
  node scripts/send-voice.mjs status                     網關 + 橋接 + 配置狀態

目標寫法：
  100005 / group:100005 / private:100010 / @群名或暱稱（唯一匹配）

send 選項：
  --dry-run        只解析不發送（走橋接的真實校驗路徑）
  --volume 2       音量倍數（0.1~4，1 = 原樣）；手機外放聽不清就調到 2~3
  --normalize      智能音量：按 EBU R128 把整體響度拉到目標（錄音忽大忽小時最有效）
  --loudness loud  智能音量檔位：quiet(-20) / normal(-16) / loud(-13)，默認 normal
  --no-verify      跳過發送後的回讀校驗（默認會 get_msg 回讀確認語音段真的落地）
  --transcript     額外索取 QQ 轉寫文本（只有"收到的"語音才有，自己發的一般為空）
  --voice-dir DIR  指定語音庫目錄（默認 config.voice.dir 或 <repo>/audio）
  --max-seconds N  時長上限（默認 300）
  --max-bytes N    體積上限（默認 20MiB）
  --direct         ⚠️ 繞過橋接直連 SnowLuma（無白名單/限流/審計，僅應急排查）
  --reveal-token   在 status 裡顯示完整令牌（默認打碼）
`);
}

// ── 入口 ────────────────────────────────────────────────────────────────────
const cmd = positional[0] || 'list';
try {
  switch (cmd) {
    case 'list': case 'ls': await cmdList(); break;
    case 'list-voice': case 'voices': await cmdListVoice(); break;
    case 'check': case 'probe': await cmdCheck(); break;
    case 'send': case 'voice': await cmdSend(); break;
    case 'status': await cmdStatus(); break;
    case 'help': case '-h': case '--help': usage(); break;
    default:
      console.error(`未知命令：${cmd}\n`);
      usage();
      process.exit(2);
  }
} catch (error) {
  fail(error?.stack && has('debug') ? error.stack : (error?.message ?? String(error)));
}
