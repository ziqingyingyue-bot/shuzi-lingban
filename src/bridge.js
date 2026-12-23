import { resolveInstalledPreset, synchronizePreset } from './preset-sync.js';
import { renderPatch } from '../scripts/build-agent-preset-patches.mjs';
// QQ ↔ DeepSeek Harness 橋接主程序。
//
// 鏈路：
//   QQ 消息 → SnowLuma (OneBot v11 WS) → 本進程 → DSH Web API session.prompt
//   DSH agent 回覆/提問/審批 → events.mux 事件流 → 本進程 → send_msg → QQ
//
// 用法：node src/bridge.js （先編輯 ../config.json）
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import yaml from 'js-yaml';
import { extractPresetPrefix, presetPromptBlockers, presetPromptWarnings, renderPresetPromptYaml } from './preset-prompt.js';
import { GEN1_ROLE_LINE_RE, parseRoleSections, roleCharStats, roleSectionReport, selectRoleText } from './role-card.js';
import { fileURLToPath } from 'node:url';
import { SnowLumaWebSocketClient, text } from '@snowluma/sdk';
import { NodeApiClient, unwrap, createTurnCollector, discoverDshLaunchToken } from './dsh-client.js';
import { discoverDshBaseUrl } from './dsh-endpoint.js';
import { mdToPlain, splitForQQ, truncateText, truncateTextTail } from './md-to-plain.js';
import { SENSITIVE_RE } from './sensitive.js';
import { looksLikeUnfinished } from './v2-wait.js';
import { compactModelMessage, describeAge, sanitizeUntrustedText } from './qq-model-view.js';
import { safeFetchBuffer, looksLikeImageBuffer } from './safe-fetch.js';
import { normalizeImageForModel } from './media-normalize.js';
import { AUDIO_EXTS, cleanupTemp, describeAudio, formatBytes, formatDuration, inspectAudio, listAudioFiles, parseTargetKey, processAudioVolume, resolveAudioProcessing, resolveAudioSource, safeJoinLibrary } from './send-voice-lib.js';
import { discoverSnowLumaConnection, persistSnowLumaEndpoint, persistToken } from './snowluma-conn.js';
import { hardenDir, manualDirCommand } from './state-acl.mjs';
import { extractForwardIds, forwardIdFromData, sanitizeForwardId, formatForwardResponse } from './forward.js';
import { resolvePriceTable } from './model-prices.js';
import { createTokenLedger } from './token-ledger.js';
import {
  loadSlang,
  saveSlang,
  upsertSlangEntry,
  buildSlangContext,
  buildExtractionPrompt,
  buildResearchPrompt,
  parseExtractionJson,
  parseResearchJson,
  createSlangEntry,
  mergeEvidence,
  normalizeSlangScope,
  slangScopeVisible,
  SLANG_STATUS,
  SLANG_MAX_ENTRIES
} from './slang-learner.js';
import {
  loadStickerStore,
  saveStickerStore,
  mergeStickerLibrary,
  findSticker,
  stickerForScope,
  formatStickerList,
  buildStickerContext,
  buildStickerStrategyHint,
  applyStickerNote,
  markStickerUsed
} from './sticker-lib.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const STATE_DIR = path.join(ROOT, 'state');
const STATE_FILE = path.join(STATE_DIR, 'sessions.json');
const ROLE_STATE_FILE = path.join(STATE_DIR, 'current-role.json');
const SLANG_FILE = path.join(STATE_DIR, 'slang.json');
const SLANG_SESSION_FILE = path.join(STATE_DIR, 'slang-session.json');
const SOCIAL_V2_FILE = path.join(STATE_DIR, 'social-v2.json');
// 操作者為每個會話預寫的「初始提示詞」（見 main() 裡的 initialPrompts）。
// 單獨一個文件：它屬於操作者配置，不能隨 social-v2.json 的會話狀態一起被重置清掉。
const INITIAL_PROMPTS_FILE = path.join(STATE_DIR, 'initial-prompts.json');
const STICKER_FILE = path.join(STATE_DIR, 'stickers.json');
const FEEDBACK_FILE = path.join(STATE_DIR, 'feedback.json');
const TOOL_LOG_FILE = path.join(STATE_DIR, 'tool-calls.jsonl');
const TOKEN_USAGE_FILE = path.join(STATE_DIR, 'token-usage.jsonl');
const ACTIVITY_LOG = path.join(STATE_DIR, 'qq-activity.log');
const BRIDGE_LOG = path.join(STATE_DIR, 'bridge.log');

/**
 * 模式拼寫的**唯一**歸一入口（輸入邊界）。
 *
 * `simulation` 是規範名（可作為 `closed-agent` / `simulation` 兩類用戶配置的輸入拼寫），
 * `chat` / `reserved` / `reserved2` 是歷史拼寫 —— 必須繼續被**接受**（線上橋接持久化的全局值
 * 就是 `reserved2`），但進程內部一律用歷史拼寫存儲與比較：`currentMode === 'reserved2'` 這類
 * 判斷遍佈發送閘門、定時器與 preset 解析，把規範名直接塞進 `currentMode` 會讓它們全部變成假。
 *
 * 舊寫法是 `VALID_MODES = ['chat','closed-agent','reserved','reserved2']`，控制臺那處還抄了
 * 一份同樣的字面量數組。後果是：在 DSH 設置或 `state/mode.json` 裡寫 `simulation` 會被**靜默
 * 忽略**，`currentMode` 保持上一次的值（進程剛起來時是 `chat`，即一代仿真 —— preset 與工具面
 * 都和二代不同，`v2ToolEnabled` 之類的閘門也不生效）。用戶以為切到了仿真，實際跑的是另一套，
 * 而且沒有任何日誌。規範名與歷史名必須在這裡收斂成同一個內部值。
 */
const MODE_INPUT_ALIASES = Object.freeze({
  chat: 'chat',
  reserved: 'reserved',
  reserved2: 'reserved2',
  simulation: 'reserved2',
  'closed-agent': 'closed-agent'
});
/** 內部合法模式集合（由別名錶派生，避免"兩份名單各自漂移"）。 */
const VALID_MODES = Object.freeze([...new Set(Object.values(MODE_INPUT_ALIASES))]);

/** 輸入側歸一：返回內部拼寫；無法識別返回 null，由調用方 fail-closed。 */
function normalizeModeInput(value) {
  if (typeof value !== 'string') return null;
  const key = value.trim();
  return Object.prototype.hasOwnProperty.call(MODE_INPUT_ALIASES, key) ? MODE_INPUT_ALIASES[key] : null;
}

/**
 * 從 DSH `settings.describe` 的一個命名空間裡讀某個鍵，**user 層優先、value 回退**。
 *
 * 為什麼不能只讀 `value`：DSH 0.2.0-rc.2 的 `settings/update` 寫入的是 user 層
 * （profile patch 的顯式 config），當次進程內 `describe().value`（取自插件 fiber 的
 * 運行配置）**不會更新**，要重啟 DSH 才變。控制臺切模式後 5 秒一次的 `refreshMode()`
 * 會讀回舊 `value`，把剛選的模式改回去（issue #22，實測復現）。
 * 寫哪讀哪：`user` 裡有顯式值就用它，否則回退 `value`（從沒寫過時 `user` 是空對象，
 * 老行為不變；DSH 以後修好熱更新也繼續正確）。
 */
function settingFromDshNamespace(ns, key) {
  if (!ns || typeof ns !== 'object') return undefined;
  for (const layer of [ns.user, ns.value]) {
    if (!layer || typeof layer !== 'object' || Array.isArray(layer)) continue;
    if (Object.prototype.hasOwnProperty.call(layer, key) && layer[key] !== undefined) return layer[key];
  }
  return undefined;
}

// 讀取 JSON 文件並容錯：Windows 下常見 UTF-8 BOM（\uFEFF）會令 JSON.parse 失敗。
// required=true 時文件缺失或解析失敗直接拋錯（用於啟動必需配置，fail-fast）。
function readJsonSafe(file, fallback, required = false) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return JSON.parse(text);
  } catch (error) {
    if (required) throw new Error(`配置文件讀取/解析失敗：${file}（${error?.message ?? error}）`);
    return fallback;
  }
}

/**
 * 讀取 config.json，並保證拿到一個**可安全改寫的普通對象**。
 *
 * 為什麼不是 `readJsonSafe(file, null, true) ?? {}`：控制臺這些端點都是
 * 「讀整份 config → 改一個字段 → 原子寫回」。JSON.parse 對字面量 `null` 是**成功**的，
 * 於是 `file` 可能是 null：`file.socialV2` 直接 TypeError（保存接口 500，且錯誤信息
 * 完全指不出"配置文件頂層是 null"）；而用 `?? {}` 兜底更糟 —— 回寫會把整份配置替換成
 * 只含本次提交字段的新對象，用戶的白名單、令牌、模式全被抹掉。
 * 所以：不是普通對象就拋錯，讓調用方的 try/catch 返回 500（與各端點註釋裡
 * "配置文件損壞時直接 500，絕不回寫" 的既有約定一致）。
 */
function readConfigObject(file) {
  const parsed = readJsonSafe(file, null, true);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const kind = parsed === null ? 'null' : Array.isArray(parsed) ? '數組' : typeof parsed;
    throw new Error(`config.json 頂層不是對象（實際是 ${kind}），已拒絕改寫以免覆蓋整份配置：${file}`);
  }
  return parsed;
}

/**
 * 原子替換：`fs.renameSync` 覆蓋一個「正被別人打開」的目標，在 Windows 上會拋 EPERM
 * （Defender / 編輯器 / 資源管理器預覽 / 雲同步都可能在這個窗口裡碰它）。
 * 實測本機可復現。這裡退避重試幾次；實在不行才拋，讓調用方決定怎麼提示。
 */
function renameWithRetry(from, to, attempts = 4) {
  let lastError;
  for (let i = 0; i < attempts; i += 1) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      lastError = error;
      if (error?.code !== 'EPERM' && error?.code !== 'EBUSY' && error?.code !== 'EACCES') throw error;
      // 同步忙等一小會兒：調用點大多在啟動/收尾路徑，不值得為它改成異步。
      try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40 * (i + 1)); } catch {}
    }
  }
  throw lastError;
}

// 原子寫 JSON 文件：先寫唯一臨時文件再 rename，避免進程中斷寫壞配置，也避免固定臨時名被併發/符號鏈接攻擊利用。
function atomicWriteJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    renameWithRetry(tmp, file);
  } catch (error) {
    // 失敗時別把隨機名臨時文件留在 state/ 裡當垃圾。
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
}

// 原子寫文本文件。
function atomicWriteText(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
    renameWithRetry(tmp, file);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
}

// 控制臺鑑權 token：未配置時自動生成並持久化到 state/console-token，避免默認無鑑權。
function loadOrCreateConsoleToken() {
  const tokenFile = path.join(STATE_DIR, 'console-token');
  try {
    const existing = fs.readFileSync(tokenFile, 'utf8').trim();
    if (existing) return existing;
  } catch {}
  const token = crypto.randomBytes(24).toString('hex');
  atomicWriteText(tokenFile, token);
  return token;
}

/**
 * 收緊 state/ 的訪問權限。
 *
 * **Windows 上 `mode: 0o600` 是空操作**（實測：chmod 之後 ACL 不變），文件繼承父目錄 ACL ——
 * 本機 state/console-token 實測為 `NT AUTHORITY\Authenticated Users:(M)`，也就是任何能登錄
 * 這臺機器的用戶都能讀走控制臺令牌、Snowluma accessToken、各會話 agentToken 和全部 QQ 聊天記錄。
 * 這裡用 icacls 切斷 state/ 的繼承鏈，只保留「當前用戶 + SYSTEM + Administrators」。
 *
 * ⚠️ 具體實現已抽到 `src/state-acl.mjs`（與 scripts/harden-state-acl.mjs 共用同一份）。
 * 這裡原本自帶一份**會破壞數據**的實現：
 *   · `icacls DIR /inheritance:r /grant:r "u:(OI)(CI)F" /T` —— (OI)(CI) 是目錄專用標誌，
 *     套到 /T 展開的文件上會失敗，而 /inheritance:r 已摘掉文件的繼承 ACE，淨結果是
 *     **子文件 DACL 被清空、連屬主都讀不了**（實測 state/ 下 50 個文件變空，橋接讀不到
 *     自己的控制臺令牌）；啟動日誌只報「未能收緊」，看不出已經造成破壞。
 *   · 回讀自檢用 `/\(I\)/` 掃全文，而 DSH 沙箱的 Low 完整性標籤行永遠帶 (I) ——
 *     於是「已收緊」被誤判成「未收緊」，**每次啟動都重跑一遍那個破壞性命令**。
 * 兩處邏輯各寫一份正是漂移的根源，故合併。失敗時不能只說"可能可讀"就完事，
 * 要給出一條**安全**的可複製命令，並把結果回報到控制臺（/api/security 的 stateDirHardened）。
 * 寧可明確報"沒做成"，也不要假裝已經安全。
 */
function hardenStateDirAcl() {
  const result = hardenDir(STATE_DIR);
  if (result.ok) {
    stateDirHardened = true;
    return;
  }
  stateDirHardened = false;
  if (process.platform !== 'win32') {
    log(`⚠️ 收緊 state/ 權限失敗（chmod 700）：${result.detail}`);
    return;
  }
  log('⚠️ 未能收緊 state/ 目錄權限：本機任何已登錄用戶都可能讀到控制臺令牌與 QQ 聊天記錄。');
  log(`   原因：${String(result.detail).slice(0, 300)}`);
  log('   改 ACL 需要管理員權限。請用**管理員身份**打開終端後執行下面這幾條命令（或在控制臺「訪問與安全」頁點按鈕）：');
  log(`   ${manualDirCommand(STATE_DIR)}`);
}

function readActivityTail(n) {
  try {
    const raw = fs.readFileSync(ACTIVITY_LOG, 'utf8');
    const lines = raw.split('\n').filter(Boolean);
    return lines.slice(-n).join('\n');
  } catch {
    return '';
  }
}

function listRoles() {
  try {
    return fs.readdirSync(path.join(ROOT, 'roles'))
      .filter((f) => f.endsWith('.md') && f !== 'README.md')
      .map((f) => f.slice(0, -3))
      .sort((a, b) => a.localeCompare(b, 'zh-CN'));
  } catch {
    return [];
  }
}

// ── 人格文件讀寫 ────────────────────────────────────────────────────────────
// 人格提示詞 = roles/<名稱>.md，由橋接在每條消息前注入（熱生效，無需重啟 DSH）。
const ROLES_DIR = path.join(ROOT, 'roles');
const ROLE_NAME_MAX = 40;
const ROLE_CONTENT_MAX_BYTES = 64 * 1024;
// 注入上限：**按模式篩完小節之後**再截斷，避免另一模式的專屬內容白白佔掉預算。
// 默認 8000（2026-10 起：小鯨魚卡補了形象/圈層/白飯-token/開發事件梗，6000 會把
// 末尾「你的樣子」整段截掉——截斷點落在卡尾而不是卡中，比調大預算更危險），
// 仍是每條約 6~8k token 的成本護欄；可用 config.json 的 role.maxInjectChars 調整
// （1000~20000）；啟動時由 applyRoleInjectLimit() 寫入。
const ROLE_INJECT_MAX_CHARS_DEFAULT = 8000;
let roleInjectMaxChars = ROLE_INJECT_MAX_CHARS_DEFAULT;
function applyRoleInjectLimit(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return ROLE_INJECT_MAX_CHARS_DEFAULT;
  return Math.min(20000, Math.max(1000, Math.round(n)));
}
const ROLE_RESERVED_NAMES = new Set(['README']);
// Windows 保留設備名：roles/CON.md 這類路徑會被系統當成設備而不是文件，
// 寫入會失敗甚至掛起，因此在人格名層面直接拒絕。
const WINDOWS_RESERVED_NAMES = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  ...Array.from({ length: 9 }, (_, i) => `COM${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `LPT${i + 1}`),
]);

function roleFilePath(name) {
  return path.join(ROLES_DIR, name + '.md');
}

function firstMeaningfulLine(content) {
  for (const line of String(content ?? '').split('\n')) {
    const t = line.replace(/^#+\s*/, '').replace(/^[-*]\s*/, '').trim();
    if (t) return t.slice(0, 80);
  }
  return '';
}

function roleWarnings(content, mode = 'v2') {
  const text = String(content ?? '');
  const warnings = [];
  const stats = roleCharStats(text);
  const injected = mode === 'v1' ? stats.v1 : stats.v2;
  if (injected > roleInjectMaxChars) {
    warnings.push(`超出注入上限：當前模式實際注入 ${injected} 字符，只有前 ${roleInjectMaxChars} 字符會進入提示詞（可在配置裡調 role.maxInjectChars）`);
  }
  // 只在「沒有用模式標記分開」的小節上提示兜底過濾，避免對已正確標記的卡片誤報。
  const untagged = parseRoleSections(text)
    .filter((section) => section.mode === 'all')
    .map((section) => section.lines.join('\n'))
    .join('\n');
  if (GEN1_ROLE_LINE_RE.test(untagged)) {
    warnings.push('未標記的小節裡含一代仿真專用指令（[SILENT] / 空格分句 / 自動轉發…），二代下這些行會被兜底過濾——建議把它們移到帶 〔一代〕 標記的小節裡');
  }
  if (/回覆示例/.test(untagged) && /[\u4e00-\u9fff]\s+[\u4e00-\u9fff]/.test(untagged)) {
    warnings.push('“回覆示例”節裡的中文空格會被自動改寫成逗號（二代不用空格分條），建議直接寫逗號，或把該節標記為 〔一代〕');
  }
  return warnings;
}

function roleSummaries() {
  return listRoles().map((name) => {
    const file = roleFilePath(name);
    try {
      const stat = fs.statSync(file);
      const content = fs.readFileSync(file, 'utf8');
      const stats = roleCharStats(content);
      return {
        name,
        bytes: stat.size,
        chars: content.length,
        lines: content.split('\n').length,
        mtime: stat.mtimeMs,
        excerpt: firstMeaningfulLine(content),
        // 兩種模式各自實際會注入多少（已按 〔一代〕/〔二代〕 標記篩過）
        injectedV1: Math.min(stats.v1, roleInjectMaxChars),
        injectedV2: Math.min(stats.v2, roleInjectMaxChars),
        charsV1: stats.v1,
        charsV2: stats.v2,
        hasModeTags: stats.v1Only > 0 || stats.v2Only > 0,
        truncated: stats.v1 > roleInjectMaxChars || stats.v2 > roleInjectMaxChars,
        warnings: roleWarnings(content).length,
      };
    } catch {
      return { name, bytes: 0, chars: 0, lines: 0, mtime: 0, excerpt: '', injectedV1: 0, injectedV2: 0, charsV1: 0, charsV2: 0, hasModeTags: false, truncated: false, warnings: 0 };
    }
  });
}

function validateRoleName(raw) {
  const name = sanitizeRoleName(raw);
  if (!name) throw new Error('人格名不能為空（僅限中文 / 字母 / 數字 / 橫線）');
  if (name.length > ROLE_NAME_MAX) throw new Error(`人格名過長（最多 ${ROLE_NAME_MAX} 字）`);
  if (ROLE_RESERVED_NAMES.has(name)) throw new Error(`「${name}」是保留名稱`);
  if (WINDOWS_RESERVED_NAMES.has(name.toUpperCase())) throw new Error(`「${name}」是系統保留名稱（Windows 設備名），請換一個`);
  return name;
}

function validateRoleContent(raw) {
  const content = String(raw ?? '').replace(/\r\n/g, '\n').trim();
  if (!content) throw new Error('人格內容不能為空');
  const bytes = Buffer.byteLength(content, 'utf8');
  if (bytes > ROLE_CONTENT_MAX_BYTES) {
    throw new Error(`人格內容過長（${(bytes / 1024).toFixed(1)} KB，上限 ${ROLE_CONTENT_MAX_BYTES / 1024} KB）`);
  }
  return content;
}

function readRoleContent(name) {
  return fs.readFileSync(roleFilePath(name), 'utf8');
}

function writeRoleContent(name, content) {
  fs.mkdirSync(ROLES_DIR, { recursive: true });
  atomicWriteText(roleFilePath(name), content + (content.endsWith('\n') ? '' : '\n'));
}

// ── 二代仿真預設提示詞（「仿真」層）────────────────────────────────────────
// 與「人格」層的邊界：
//   仿真提示詞 = 預設內置，規定 AI 怎麼調工具、怎麼參與群聊（行為與協議）
//   人格提示詞 = roles/<名稱>.md，規定 AI 是誰、什麼性格（人設與語氣）
// 仿真層改完需要重啟 DSH 才生效（preset 由 DSH 在會話創建時裝配）；
// 人格層由橋接按當前模式與注入節奏提供，保存後的下一次喚醒生效。
// 兩代仿真各自有獨立的預設提示詞：一代 qq-chat（空格分條 / [SILENT]），
// 二代 qq-chat-v2（一切皆工具）。控制臺可分別查看與修改。
const PRESET_NAMES = { v1: 'qq-chat', v2: 'qq-chat-v2' };
const PRESET_BACKUP_DIR = path.join(STATE_DIR, 'preset-backups');
const PRESET_BACKUP_KEEP = 10;

/**
 * 控制臺的 preset 參數校驗：只接受本項目這兩個預置名（缺省 = 二代）。
 *
 * 為什麼必須在拼路徑**之前**校驗：main() 裡的 resolvePresetName() 在「DSH preset 清單為空」
 * （DSH 還沒連上 / 正在啟動）時會把調用方給的字符串**原樣返回**。那四個 preset 控制臺路由
 * 都拿它去 path.join(ROOT, 'dsh', 'agent-presets', name, 'agent.cordis.yml')，
 * 於是 `preset=..\..\..\x` 會讀寫/備份 <x>/agent.cordis.yml，越出倉庫。
 * 返回 null 由調用方回 400。
 */
function knownPresetName(raw) {
  const name = String(raw ?? '').trim();
  if (!name) return PRESET_NAMES.v2;
  return Object.values(PRESET_NAMES).includes(name) ? name : null;
}

function presetSourceYaml(name) {
  return path.join(ROOT, 'dsh', 'agent-presets', name, 'agent.cordis.yml');
}

function dshHomeDir() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
}

function installedPresetYaml(name) {
  return resolveInstalledPreset(name, {home: dshHomeDir(), knownPresetName});
}

function syncInstalledPreset(name, target = installedPresetYaml(name)) {
  return synchronizePreset(name, target, {knownPresetName, sourceFor: presetSourceYaml, renderPatch, writeText: atomicWriteText});
}

// 這裡**沒有**模塊級的 resolvePresetName —— 曾經有一個，但它被 main() 內部同名函數完全遮蔽
// （函數聲明提升到 main 作用域，main 裡所有調用點都落到內部那個），是純死代碼。
// 而且它的語義是錯的：未知名字靜默回退到 qq-chat-v2，等於 fail-OPEN —— 一旦哪天有人把它
// "復活"成真正生效的實現，群聊會話就會在 preset 清單校驗失敗時照樣建起來。
// 真正在用的那個（main() 內，帶 strict 開關）在名字不可用時返回 '' 讓調用方拒絕建會話。
// 同理不再保留 PRESET_NAME_SET：它只服務於那個死函數，留著只會誘惑下一個人去用它。

function readPresetPromptText(name) {
  const file = presetSourceYaml(name);
  if (!fs.existsSync(file)) throw new Error(`找不到預設文件 ${path.relative(ROOT, file)}`);
  const text = fs.readFileSync(file, 'utf8');
  const prefix = extractPresetPrefix(text);
  if (prefix === null) throw new Error('預設裡找不到 persona.prefix（結構可能已變化）');
  return { text, prefix };
}

// 備份文件名帶上預設名：兩個預設的主文件名都叫 agent.cordis.yml，
// 不加前綴會讓「還原」列到另一個預設的備份。
function presetBackupPrefix(name) {
  return `${name}.${path.basename(presetSourceYaml(name))}`;
}

function backupPresetFile(name) {
  const file = presetSourceYaml(name);
  if (!fs.existsSync(file)) return null;
  fs.mkdirSync(PRESET_BACKUP_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dest = path.join(PRESET_BACKUP_DIR, `${presetBackupPrefix(name)}.${stamp}`);
  fs.copyFileSync(file, dest);
  const prefix = presetBackupPrefix(name) + '.';
  const backups = fs.readdirSync(PRESET_BACKUP_DIR).filter((f) => f.startsWith(prefix)).sort();
  for (const stale of backups.slice(0, Math.max(0, backups.length - PRESET_BACKUP_KEEP))) {
    try { fs.rmSync(path.join(PRESET_BACKUP_DIR, stale)); } catch {}
  }
  return dest;
}

function listPresetBackups(name) {
  try {
    const prefix = presetBackupPrefix(name) + '.';
    return fs.readdirSync(PRESET_BACKUP_DIR)
      .filter((f) => f.startsWith(prefix))
      .sort().reverse()
      .map((f) => ({ file: f, mtime: fs.statSync(path.join(PRESET_BACKUP_DIR, f)).mtimeMs }));
  } catch {
    return [];
  }
}

function presetStatus(name) {
  // 只回傳控制臺需要的信息：不回傳 DSH_HOME / 安裝副本的絕對路徑，減少無謂的信息暴露
  // （路徑已經寫在服務端日誌裡，排查時看日誌即可）。
  return {
    preset: name,
    label: name === PRESET_NAMES.v1 ? '一代仿真（reserved）' : '二代仿真（reserved2）',
    sourceFile: path.relative(ROOT, presetSourceYaml(name)),
    installed: fs.existsSync(installedPresetYaml(name)),
    requiresRestart: true,
  };
}

// 回覆審計：agent 回覆若命中以下特徵（本機路徑/憑據），硬性攔截不發送。
// 寧可誤攔，不可洩露。
// 社交模式“靜默標記”：模型輸出該標記時，橋接不把內容發到 QQ。
// 用於讓 AI 在“不想接話/潛水”時有合法沉默出口，而不是寫“（內心戲）”被當成消息發出去。
const SILENT_MARKER = '[SILENT]';
function isSilentMarker(text) {
  return /^\s*\[SILENT\]\s*$/i.test(String(text ?? '').trim());
}

// DSH MCP 發送類工具：一旦 AI 在回合裡調用過這些工具，說明消息已經由工具發出，
// 橋接應跳過該回合的自動轉發，避免“工具發一條 + 自動轉發一條”的重複。
const SEND_TOOL_RE = /^mcp__snowluma__qq_(send_group_message|send_private_message|reply|send_burst|send_message)$/;
function isSendToolName(name) {
  return SEND_TOOL_RE.test(String(name ?? ''));
}

// 分句規則提示：真人聊天不會主動用空格，因此空格被橋接當作“分條信號”。
// 中英文/數字之間的空格同樣會分條，所以不想分條就不要加空格。
const SPACE_SPLIT_HINT = '想分多條消息時用空格分隔；不想分條就不要加空格，用標點連接。注意：中英文/數字之間的空格也會被當作分條信號。';
// 群聊指向性提示：引用/回覆段表示“這句話是在對被引用的人說”，避免 AI 把群友之間的對話誤當成指向自己。
const DIRECTION_HINT = '注意：消息裡的 [引用 某人：...] 表示這句話是在回應被引用的人；引用的是你的消息才是在找你，引用別人時別默認是在找你。';

// 已知的二代 agent token 集合：日誌/活動/出站文本統一脫敏，防止令牌被模型洩露到 QQ。
const KNOWN_AGENT_TOKENS = new Set();

// 會話 → 該會話「當前代 + 上一代」agentToken 的索引（見 rememberAgentToken）。
//
// 為什麼必須有這份索引：retireSession() 每次輪換 token 都會把**新** token 塞進
// KNOWN_AGENT_TOKENS，而 reconcileSessionPolicies() 在**任何**策略變化（切模式、改白名單、
// preset 清單變動）時都會退役全部會話 —— 於是每切一次模式，每個會話就在集合裡永久多留一個
// token，且只有 /reset、/api/session/reset、/api/socialV2/reset 會刪。集合只增不減，而
// redactSensitiveText()（每寫一行日誌）和 redactKnownTokensOnly()/onebotSend()（每條出站消息）
// 都要先複製整個集合再線性掃，長期運行後這兩條熱路徑會被拖垮。
//
// 選擇「按會話替換」而不是硬性 LRU 上限：硬上限在會話多的時候會淘汰掉**仍然有效**的 token，
// 那等於把活令牌漏到 QQ，屬於削弱安全邊界。按會話記賬時集合大小 ≈ 會話數 × 2，且每個會話
// 一定保留當前代（活令牌必然可脫敏）與上一代（模型上下文裡最可能殘留的那一個）；會話被刪除
// 時用 forgetAgentToken() 整體摘除。第三代已經在兩次輪換之前，不可能還在上下文裡，直接丟棄。
const CONVERSATION_TOKENS = new Map();
const MAX_KNOWN_AGENT_TOKENS = 512;

/**
 * 記錄某會話的當前 agentToken：丟掉它兩代之前的舊 token，避免集合無界增長。
 * 另加一層上限兜底（防止異常路徑下會話 key 無界增多），淘汰順序是「先扔非活代」。
 */
function rememberAgentToken(key, token) {
  const tk = String(token ?? '');
  if (!tk) return;
  const prev = CONVERSATION_TOKENS.get(key);
  if (prev && prev[0] === tk) return;
  const next = prev ? [tk, prev[0]] : [tk];
  if (prev && prev[1]) KNOWN_AGENT_TOKENS.delete(prev[1]);
  CONVERSATION_TOKENS.set(key, next);
  KNOWN_AGENT_TOKENS.add(tk);
  if (KNOWN_AGENT_TOKENS.size > MAX_KNOWN_AGENT_TOKENS) {
    // 只淘汰已經不屬於任何會話**當前代**的 token（即更早的舊代）。
    // 當前代一個都不能丟：脫敏漏掉活令牌就是把令牌發到 QQ，比內存佔用嚴重得多。
    const live = new Set([...CONVERSATION_TOKENS.values()].map((pair) => pair[0]));
    for (const old of [...KNOWN_AGENT_TOKENS]) {
      if (KNOWN_AGENT_TOKENS.size <= MAX_KNOWN_AGENT_TOKENS) break;
      if (!live.has(old)) KNOWN_AGENT_TOKENS.delete(old);
    }
  }
}

/** 會話被徹底移除（重置/清空工作區/退訂）時，連同它的 token 一起從脫敏集合摘掉。 */
function forgetAgentToken(key) {
  const prev = CONVERSATION_TOKENS.get(key);
  if (!prev) return;
  for (const tk of prev) KNOWN_AGENT_TOKENS.delete(tk);
  CONVERSATION_TOKENS.delete(key);
}

// 讀取 DSH 模型能力的在途 Promise：withTimeout 只做 Promise.race，不會取消底層 RPC，
// 因此併發刷新會各自留下一個不可取消的請求。這裡做去重，同一時刻只發一個。
let modelCatalogInFlight = null;
// DSH 思考強度（reasoningEffort）熱切換代號。
// 控制臺改強度後遞增它，讓已在運行的會話在下一條消息重新 selectModel；
// 放在模塊級是為了不依賴 main() 內部聲明的執行順序（避免 TDZ）。
let modelSelectionEpoch = 0;
// 目錄不可用時的 DeepSeek 兜底檔位。DSH 的檔位 id 由適配器定義，其他模型可返回不同取值。
const REASONING_EFFORT_OPTIONS = ['low', 'high', 'max'];
const REASONING_EFFORT_DEFAULT = 'max';
const REASONING_EFFORT_NONE = 'none';
function normalizeReasoningEffort(value) {
  const v = String(value ?? '').trim();
  if (!v || /\p{Cc}/u.test(v)) {
    throw new Error(`思考強度不能為空或包含控制字符；${REASONING_EFFORT_NONE} 表示不指定`);
  }
  // none 是橋接保留的哨兵；其餘檔位是適配器的精確 ID，不能改寫大小寫。
  if (v.toLowerCase() === REASONING_EFFORT_NONE) return REASONING_EFFORT_NONE;
  return v;
}

// 敏感文本脫敏：把 SENSITIVE_RE 命中的片段替換為 ***，供日誌/反饋/活動記錄寫入前使用。
// SENSITIVE_RE 未帶 g 標誌，這裡動態補 g 以替換所有命中片段。
//
// ── 為什麼還要片段匹配（不只是整串）────────────────────────────────────────
//
// 整串匹配（`raw.includes(token)`）只攔得住"一次性把整個 token 發出去"。模型只要把
// 同一個 token 拆成兩條消息、或者中間插一個字符，整串匹配就全部落空 —— 而拆條恰好是
// 這個橋接**鼓勵**的行為（SPACE_SPLIT_HINT：想分多條消息時用空格分隔）。於是：
//
//     qq_send_message({ messages: ['前半段 3f2a1b9c', '後半段 8d4e5f60'] })
//
// 兩條各自都不含完整 token，閘門放行，QQ 上拼起來就是完整令牌。
//
// 做法：拿每個已知 token 的**所有 12 字符窗口**去比對。12 是權衡值 —— 足夠長到不會
// 在日常聊天裡誤傷（隨機 12 字符 hex 段碰撞概率可忽略），又足夠短到拆條後每一段仍能命中。
// 窗口數 = token.length - 11，token 本身是 32 位 hex，即每個 token 最多 21 個窗口。
const TOKEN_FRAGMENT_WIDTH = 12;

/** 文本里是否出現任一已知 token 的任意 12 字符窗口。 */
function hasKnownTokenFragment(text) {
  const value = String(text ?? '');
  if (!value) return false;
  for (const token of KNOWN_AGENT_TOKENS) {
    if (!token || token.length < TOKEN_FRAGMENT_WIDTH) continue;
    for (let i = 0; i + TOKEN_FRAGMENT_WIDTH <= token.length; i += 1) {
      if (value.includes(token.slice(i, i + TOKEN_FRAGMENT_WIDTH))) return true;
    }
  }
  return false;
}

function redactSensitiveText(text) {
  let raw = String(text ?? '');
  try {
    const flags = SENSITIVE_RE.flags.includes('g') ? SENSITIVE_RE.flags : SENSITIVE_RE.flags + 'g';
    raw = raw.replace(new RegExp(SENSITIVE_RE.source, flags), '***');
  } catch {}
  for (const token of KNOWN_AGENT_TOKENS) {
    if (token && raw.includes(token)) raw = raw.split(token).join('***');
  }
  return raw;
}

// 防止底層網關把文本中的 [CQ: 當作 CQ 碼解析：替換為全角冒號。
function escapeCqText(text) {
  return String(text ?? '').replace(/\[CQ:/gi, '[CQ：');
}

// 兼容模型把單條消息序列化成 JSON 字符串的情況，例如 "\"你好\"" → "你好"。
function unquoteJsonString(value) {
  if (typeof value !== 'string') return value;
  const t = value.trim();
  if (t.startsWith('"')) {
    try {
      const parsed = JSON.parse(t);
      if (typeof parsed === 'string') return parsed;
    } catch {}
  }
  return value;
}

// QQ 活動日誌：每次收發都追加一行，供 WebUI 側 agent 彙報 QQ 動態。
const appendActivityLog = createCappedLogger(ACTIVITY_LOG, 500);
function appendActivity(line) {
  // 本地時間：此前用 toISOString() 寫的是 UTC，日誌時間與本地時間差 8 小時，排查時對不上。
  appendActivityLog(`[${localClock()}] ${redactSensitiveText(String(line).replace(/[\r\n]+/g, ' '))}\n`);
}

// 讀取角色/模式狀態：{"role": "傲嬌助手", "mode": "active"|"silent"}
function readRoleState() {
  return readJsonSafe(ROLE_STATE_FILE, { role: null, mode: 'active' });
}
function writeRoleState(role, mode) {
  atomicWriteJson(ROLE_STATE_FILE, { role: role ?? null, mode: mode ?? 'active' });
}
function sanitizeRoleName(name) {
  return String(name ?? '').replace(/[^\w\u4e00-\u9fff-]/g, '');
}

// 管理員 QQ（ownerQQ）規範化：空值=未設置；必須是正整數 QQ 號。
function normalizeOwnerQQ(value) {
  if (value === undefined || value === null) return null;
  const s = String(value).trim();
  if (!s) return null;
  if (!/^\d+$/.test(s)) throw new Error('ownerQQ 必須是 QQ 號（正整數）');
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error('ownerQQ 必須是 QQ 號（正整數）');
  return n;
}

// 白名單/黑名單值規範化：只接受字符串或數字數組，非數組按空列表處理（fail-closed 語義由調用方決定）。
function normalizeIdList(value) {
  if (!Array.isArray(value)) return [];
  return value.map((v) => String(v).trim()).filter((v) => /^\d+$/.test(v));
}

function ignoredSender(id, cfg) {
  const sender = String(id ?? '');
  if (!sender || sender === String(cfg.ownerQQ ?? '')) return false;
  return Array.isArray(cfg.ignore?.sendQQ) && cfg.ignore.sendQQ.includes(sender);
}

// ── 配置 ────────────────────────────────────────────────────────────────────
function loadConfig() {
  const p = path.join(ROOT, 'config.json');
  const file = readJsonSafe(p, null, true);
  if (!file || typeof file !== 'object' || Array.isArray(file)) throw new Error(`配置格式錯誤：${p}`);
  const cfg = {
    dsh: {
      baseUrl: 'http://127.0.0.1:3080',
      provider: 'deepseek-official',
      // 多模態模型：DeepSeek-V41-Flash（DSH 模型目錄裡 inputModalities 含 image）。
      // 舊默認 deepseek-v4-flash-vision-exp 已被取代；config.json 未配置時用此兜底。
      model: 'deepseek-flash',
      reasoningEffort: 'max',
      // 兼容新版 DSH 的 API 鑑權：如果 DSH 升級後要求非瀏覽器客戶端帶 token，
      // 在這裡配置 token；默認走 Authorization: Bearer <token>。
      authToken: '',
      authHeader: 'authorization',
      authPrefix: 'Bearer',
      // 是否允許把 DSH launch token 發往非迴環地址（默認 false：那是進程啟動憑據）
      allowRemote: false,
      autoDiscoverPort: true,
      ...(file.dsh ?? {})
    },
    snowluma: { wsUrl: 'ws://127.0.0.1:3001', accessToken: '', ...(file.snowluma ?? {}) },
    // 空 => 每個會話在 state/agents/<key> 下建獨立工作目錄
    sessionCwd: file.sessionCwd ?? '',
    agentPreset: file.agentPreset ?? 'qq-chat',
    workspaceTitle: file.workspaceTitle ?? 'QQ 聊天',
    ownerQQ: normalizeOwnerQQ(file.ownerQQ),
    allow: {
      private: normalizeIdList(file.allow?.private ?? file.allow?.privates ?? []),
      groups: normalizeIdList(file.allow?.groups ?? file.allow?.group ?? [])
    },
    deny: {
      private: normalizeIdList(file.deny?.private ?? file.deny?.privates ?? []),
      groups: normalizeIdList(file.deny?.groups ?? file.deny?.group ?? [])
    },
    ignore: { sendQQ: normalizeIdList(file.ignore?.sendQQ ?? file.ignore?.senders ?? []) },
    // 私聊/群聊均未配置白名單時是否放行所有（true 時啟動會打警告）
    allowAllWhenEmpty: file.allowAllWhenEmpty === true,
    ackMessage: file.ackMessage ?? '🤔 收到，正在思考…',
    sendDelayMs: file.sendDelayMs ?? 300,
    questionTimeoutMs: file.questionTimeoutMs ?? 5 * 60 * 1000,
    consolePort: file.consolePort ?? 3100,
    consoleToken: file.consoleToken ?? '',
    // 價目表覆蓋項（可選）。留空即用 src/model-prices.js 的官方默認價。
    pricing: file.pricing ?? null,
    security: {
      interceptNotify: true,
      ...(file.security ?? {})
    },
    slang: {
      enabled: true,
      extractMinMessages: 10,
      extractCooldownMs: 5 * 60 * 1000,
      inferenceThresholds: [2, 4, 8],
      injectMax: 8,
      learnerPreset: 'qq-chat',
      workspaceTitle: 'QQ 黑話學習',
      autoResearch: true,
      ...(file.slang ?? {})
    },
    social: {
      enabled: true,
      // 啟動階段（觀望）
      triggerProbability: 0.1,        // 普通消息觸發進入活躍的概率
      contextWindow: 20,              // 觸發/活躍回覆時附帶的上下文條數
      // 活躍階段（對話進行中）
      activeCheckMinMs: 10 * 1000,    // 活躍期檢測間隔範圍（當前控制臺保存值）
      activeCheckMaxMs: 30 * 1000,
      activeReplyDelayMinMs: 2 * 1000, // 活躍期回覆延遲範圍（當前控制臺保存值）
      activeReplyDelayMaxMs: 8 * 1000,
      // 活躍超時主動退出（防止活躍群中一直保持活躍）
      activeDurationEnabled: true,     // 總開關：是否啟用“活躍超過時長後主動收尾退場”
      activeDurationMinMs: 15 * 60 * 1000, // 活躍狀態最長持續時間下限（進入活躍那一刻起算，分鐘）
      activeDurationMaxMs: 30 * 60 * 1000, // 活躍狀態最長持續時間上限（分鐘）
      // 冷場處理
      idleWindowMs: 6 * 60 * 1000,    // 活躍期多久沒人說話算冷場
      idleRetryProbability: 0.25,     // 冷場時 AI 繼續說一句（試探群友意願）的概率
      idleRetryWaitMs: 2 * 60 * 1000, // 試探後等待回應的窗口，仍無人說話則 100% 回觀望
      // 二期：觀望階段主動開話題（第三種觸發）
      proactiveEnabled: true,         // 總開關
      proactiveIdleThresholdMs: 30 * 60 * 1000, // 群安靜多久才進入可判定狀態
      proactiveCheckMinMs: 45 * 60 * 1000,      // 判定間隔範圍
      proactiveCheckMaxMs: 90 * 60 * 1000,
      proactiveProbability: 0.2,      // 每次判定的成功概率（小概率開口）
      // 選擇性沉默/退讓
      skipProbability: 0.15,          // 普通閒聊沉默概率（當前控制臺保存值）
      surrenderProbability: 0,        // 已棄用：橋接不再直接生成退讓短句（避免割裂），保留字段兼容舊配置
      // 摘要與展示
      maxReplyChars: 500,             // 單條 QQ 消息安全長度上限（防 AI 出 bug；分句交給 AI 用空格控制）
      mustReplyKeywords: ['deepseek', '小鯨魚', '大肥魚', '鯨魚', 'd指導', '在嗎'],
      // 真人式多消息分條發送：按空格分句，AI 用空格表示“這裡要分成下一條”
      burstEnabled: true,             // 總開關：是否允許按空格拆成多條 QQ 消息
      burstIntervalMinMs: 1000,       // 條間隨機間隔下限（毫秒）
      burstIntervalMaxMs: 3000,       // 條間隨機間隔上限（毫秒）
      longGapProbability: 0.1,        // 長間隔概率（當前控制臺保存值）
      longGapMinMs: 2500,             // 長間隔下限（當前控制臺保存值）
      longGapMaxMs: 5000,             // 長間隔上限（當前控制臺保存值）
      ...(file.social ?? {})
    },
    socialV2: {
      enabled: true,
      autoReplyCheckMs: 30000,
      agentPreset: 'qq-chat-v2',
      provideRecommendations: true,
      tools: {
        getPrompt: true,
        getUnread: true,
        getRecent: true,
        socialState: true,
        sendGroup: true,
        sendPrivate: true,
        reply: true,
        sendBurst: true,
        sendMessage: true,
        waitMessages: true,
        feedback: true,
        getMyRecent: true,
        getMessageDetail: true,
        getActiveMembers: true,
        setWakeConfig: true,
        markRead: true,
        memory: true,
        getImages: true,
        getForwardMsg: true,
        sendPoke: true,
        listStickers: true,
        getStickerImage: true,
        sendSticker: true,
        setStickerRemark: false,
        stickerNote: true,
        collectSticker: true,
        getSelfImage: true
      },
      wake: {
        defaultMode: 'diving',
        preSleepWaitEnabled: true,      // 沉睡前強制觀察窗口開關：防止 AI 聊兩句就潛水
        preSleepWaitMs: 300000,          // 默認沉睡前至少等待/觀察 5 分鐘（後臺可調）
        recommendedDefaultInfinite: true, // 默認下一次喚醒是否無限期（true=永久潛水等條件；false=有限時長）
        sleepMinMs: 60000,
        sleepMaxMs: 0,
        recommendedSleepMinMs: 300000,
        recommendedSleepMaxMs: 7200000,
        recommendedProbability: 0.05,
        recommendedKeywords: ['小鯨魚', 'DeepSeek', 'deepseek', 'DS', 'D老師', 'd老師', 'D指導', 'd指導', 'D師傅', 'd師傅', '深度求索', '大肥魚', '鯨魚', 'DeepSeek V3', 'DeepSeek R1', 'R1'],
        recommendedAtMention: true,
        recommendedNameMention: true,
        recommendedQuestion: true,
        recommendedPoke: true,
        recommendedHint: '如果你要潛水，推薦先調用 qq_wait_for_messages(timeoutMs=300000) 完成一次沉睡前觀察：5 分鐘內沒人說話就可以設置下一次喚醒並沉睡；若期間有人發新消息，先查看 newMessages，判斷不需要你參與可直接沉睡，若參與了則下次想睡需再等觀察窗口。潛水時長推薦 5~120 分鐘，普通消息概率 0.05；@/名字/關鍵詞/提問喚醒建議保持開啟。需要等特定某人/某幾人時，可額外設置 triggers.speakerIds。',
        batchWindowMs: 8000,
        maxWakePerMinute: 1,
        maxWakePerHour: 12,
        noActionLimit: 3,
        maxWakeConfigReminders: 2
      },
      send: {
        burstEnabled: true,
        burstMaxMessages: 8,
        burstIntervalMinMs: 1000,
        burstIntervalMaxMs: 3000,
        longGapProbability: 0.2,
        longGapMinMs: 5000,
        longGapMaxMs: 10000,
        maxSendPerMinute: 8,
        maxSendPerHour: 60,
        maxMessageChars: 500,
        maxGapMs: 10000,
        gapBaseMs: 800,
        gapPerCharMs: 20,
        recommendedHint: '普通閒聊建議一次 1~3 條，條間 1~3 秒；講故事/回憶可以 5~10 秒間隔；不要連續刷屏。'
      },
      wait: {
        defaultMs: 30000,
        minMs: 5000,
        maxMs: 600000,
        defaultQuietMs: 8000,
        minQuietAfterNewMs: 10000   // 收到新消息後至少再等這麼久（默認 10 秒），防止搶話
      },
      sticker: {
        enabled: true,             // 表情包體系總開關
        syncTtlMs: 60000,          // QQ 收藏表情刷新緩存 TTL（毫秒）
        maxListCount: 100,         // qq_list_stickers 單次最大返回數
        includeInPrompt: true,     // 是否在 qq_get_prompt / 喚醒提示裡附帶表情摘要與策略
        promptMaxStickers: 8,      // 提示裡最多列出的常用表情數
        collect: {
          enabled: true,           // AI 收藏他人表情總開關
          maxPerMinute: 2,         // 每分鐘最多收藏次數
          maxPerHour: 10,          // 每小時最多收藏次數
          maxRemarkChars: 20       // 收藏時備註最大長度
        }
      },
      proactive: {
        enabled: true,
        checkIntervalMinMs: 30 * 60 * 1000,
        checkIntervalMaxMs: 90 * 60 * 1000,
        idleThresholdMs: 15 * 60 * 1000,
        probability: 0.3
      },
      feedback: {
        maxLength: 500,
        notifyOwnerOnError: false
      },
      context: {
        recentLimit: 100,
        unreadLimit: 30,
        contextWindow: 20,
        inlineWakeMessages: true,
        wakeMessageLimit: 12,
        wakeRecentLimit: 4,
        wakeMaxChars: 6000
      },
      // 操作者在控制臺為單個會話預寫的「初始提示詞」的字數上限（只在首次喚醒時注入一次）。
      // 它不是安全邊界，只是防止誤粘貼一篇長文把首次喚醒的 prompt 撐爆。
      initialPromptMaxChars: 2000,
      // 圖片/表情（含動圖）的數量與體積上限。QQ 的動圖表情常見 1~4MB，
      // 舊的 4MB 單條總上限會誤傷；這裡默認 8MB，仍受 DSH 的 20MB/64MP 限制約束。
      media: {
        maxBytes: 8 * 1024 * 1024,
        maxPixels: 64_000_000,
        maxCount: 5
      },
      ...(file.socialV2 ?? {})
    }
  };

  // socialV2.tools 需要與默認值深度合併：舊 config.json 若缺少新增工具開關，
  // 不能因為外層 spread 覆蓋而丟失默認開關。
  cfg.socialV2.tools = {
    getPrompt: true,
    getUnread: true,
    getRecent: true,
    socialState: true,
    sendGroup: true,
    sendPrivate: true,
    reply: true,
    sendBurst: true,
    sendMessage: true,
    waitMessages: true,
    feedback: true,
    getMyRecent: true,
    getMessageDetail: true,
    getActiveMembers: true,
    setWakeConfig: true,
    markRead: true,
    memory: true,
    slangQuery: true,
    slangSubmit: true,
    getImages: true,
    getForwardMsg: true,
    sendPoke: true,
    listStickers: true,
    getStickerImage: true,
    sendSticker: true,
    setStickerRemark: false,
    stickerNote: true,
    collectSticker: true,
    getSelfImage: true,
    sendVoice: false,
    ...(cfg.socialV2.tools ?? {})
  };

  // socialV2.voice：語音發送（把準備好的音頻文件當 QQ 語音發出去）。
  // dir 為相對倉庫根目錄的語音庫路徑；AI 的 qq_send_voice 默認只能從這個目錄取文件，
  // 絕對路徑需要顯式開 allowAbsolutePath（默認關，避免 prompt injection 讀到任意本地文件）。
  //
  // 默認**關閉**（enabled/sendVoice 均為 false）：語音是"開口說話"的強表達，且需要你先準備好
  // 語音庫內容。沒放音頻就讓 AI 發語音只會得到一串錯誤。把音頻放進 audio/ 後，
  // 在控制臺「二代仿真 → 語音庫與語音發送」裡打開開關即可。
  cfg.socialV2.voice = {
    enabled: false,
    dir: 'audio',
    maxSeconds: 300,
    maxBytes: 20 * 1024 * 1024,
    maxPerMinute: 2,
    maxPerHour: 10,
    allowAbsolutePath: false,
    // 音量：默認倍數（1 = 原樣）+ 智能音量檔位 + ffmpeg 位置（空 = 走 PATH）。
    // SnowLuma 的 record 段沒有增益字段，所以音量必須在本地先調好再發。
    defaultVolume: 1,
    loudness: 'normal',
    ffmpegPath: '',
    autoReadback: true,
    ...(cfg.socialV2?.voice ?? {})
  };

  // socialV2.sticker.collect 也需要深度合併，避免舊配置缺失 collect 子項時丟默認值。
  cfg.socialV2.sticker = {
    enabled: true,
    syncTtlMs: 60000,
    maxListCount: 100,
    includeInPrompt: true,
    promptMaxStickers: 8,
    collect: {
      enabled: true,
      maxPerMinute: 2,
      maxPerHour: 10,
      maxRemarkChars: 20,
      ...((cfg.socialV2?.sticker?.collect) ?? {})
    },
    ...(cfg.socialV2?.sticker ?? {}),
    collect: {
      enabled: true,
      maxPerMinute: 2,
      maxPerHour: 10,
      maxRemarkChars: 20,
      ...((cfg.socialV2?.sticker?.collect) ?? {})
    }
  };

  // socialV2.media：圖片/表情的數量與體積上限。舊配置沒有這一段，必須深度合併出默認值，
  // 否則 `{...defaults, ...file.socialV2}` 裡缺失的 media 會取到 undefined（等於無上限判斷）。
  cfg.socialV2.media = {
    maxBytes: 8 * 1024 * 1024,
    maxPixels: 64_000_000,
    maxCount: 5,
    ...((cfg.socialV2?.media && typeof cfg.socialV2.media === 'object' && !Array.isArray(cfg.socialV2.media)) ? cfg.socialV2.media : {})
  };

  // socialV2.initialPromptMaxChars：會話「初始提示詞」的字數上限。config.json 是用戶可編輯的，
  // 手工寫進字符串/負數/超大值時要收斂到安全區間，否則要麼保存接口永遠報"過長"，要麼等於沒上限。
  {
    const raw = Number(cfg.socialV2?.initialPromptMaxChars);
    cfg.socialV2.initialPromptMaxChars = Number.isFinite(raw) && raw > 0
      ? Math.min(8000, Math.max(100, Math.round(raw)))
      : 2000;
  }

  // DSH 0.1.7 起 launch token 是**每進程現生成的 32 字節隨機數，只存在內存裡**，
  // 不落盤、不可推導；只有啟動器把 `dsh web` 的 stdout 重定向到文件時才能從日誌讀到。
  // 所以這裡發現的 token 只是兜底，主路徑是客戶端用 ~/.dsh 裡持久化的簽名密鑰
  // 離線鑄造會話 Cookie（見 dsh-client 的 mintBrowserSessionCookie）。
  // authTokenExplicit 記錄「token 是用戶填的還是這裡猜的」，客戶端據此排優先級。
  cfg.dsh.authTokenExplicit = Boolean(cfg.dsh.authToken);
  if (!cfg.dsh.authToken) cfg.dsh.authToken = discoverDshLaunchToken();

  // 思考強度可能被手工改成非法值（config.json 是用戶可編輯的）。DeepSeek 適配器對非法值
  // 會硬拒絕，若直接透傳會讓每個會話的 selectModel 每次都失敗；這裡統一規範化並告警。
  try {
    cfg.dsh.reasoningEffort = normalizeReasoningEffort(cfg.dsh.reasoningEffort ?? REASONING_EFFORT_DEFAULT);
  } catch (error) {
    log(`⚠️ config.json 的 dsh.reasoningEffort「${cfg.dsh.reasoningEffort}」非法，已回退 ${REASONING_EFFORT_DEFAULT}（${error?.message ?? error}）`);
    cfg.dsh.reasoningEffort = REASONING_EFFORT_DEFAULT;
  }

  // 人格卡注入上限（字符）。歷史硬編碼 6000，現在可配：每條約 4~6k token 的成本護欄。
  cfg.role = {
    maxInjectChars: ROLE_INJECT_MAX_CHARS_DEFAULT,
    // 每 N 次喚醒注入一次完整角色卡；其餘喚醒只給一行提醒（省 token）。
    // 0/1 = 每次都注入（舊行為）；默認 4。
    injectEveryNWakes: 4,
    // 同一次喚醒內 buildWakePromptV2 會跑兩次，這個窗口內的重複構建沿用上次判定（0 = 關閉去重）
    injectDedupeWindowMs: 8000,
    ...(file.role ?? {})
  };
  roleInjectMaxChars = applyRoleInjectLimit(cfg.role.maxInjectChars);
  if (roleInjectMaxChars !== cfg.role.maxInjectChars) {
    log(`人格注入上限已按範圍校正為 ${roleInjectMaxChars} 字符（配置值 ${cfg.role.maxInjectChars}，允許 1000~20000）`);
  }

  return cfg;
}

// ── 狀態持久化（QQ 會話 ↔ DSH 會話映射） ─────────────────────────────────────
let state = { sessions: {} };
// sessions.json 讀不動/讀壞時必須**大聲失敗**，不能靜默回落成空映射：
// 那會讓每個 QQ 會話都拿到一個全新的 DSH 會話（上下文全丟），而緊接著的
// saveState() 會把這份空映射原子寫回磁盤 —— 一次截斷/佔用/寫滿就變成永久丟失。
// 與表情庫、黑話庫一樣走「只讀不寫」降級：保留原文件，等人來處理。
let stateWritable = true;
function loadState() {
  let raw;
  try {
    raw = fs.readFileSync(STATE_FILE, 'utf8');
  } catch (error) {
    state = { sessions: {}, sessionPolicies: {} };
    if (error?.code !== 'ENOENT') {
      stateWritable = false;
      log(`⚠️ sessions.json 讀取失敗，已降級為「只讀不寫」（不會覆蓋原文件）：${error?.message ?? error}`);
    }
    return;
  }
  let loaded = null;
  if (raw.trim() !== '') {
    try {
      const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
      loaded = JSON.parse(text);
    } catch (error) {
      state = { sessions: {}, sessionPolicies: {} };
      stateWritable = false;
      log(`⚠️ sessions.json 內容損壞，已降級為「只讀不寫」（不會覆蓋原文件，請先備份再修復）：${error?.message ?? error}`);
      return;
    }
  }
  if (loaded && loaded.sessions && typeof loaded.sessions === 'object') state = loaded;
  else state = { sessions: {} };
  if (!state.sessionPolicies || typeof state.sessionPolicies !== 'object' || Array.isArray(state.sessionPolicies)) state.sessionPolicies = {};
}
function saveState() {
  // 統一走原子寫：固定 `.tmp` 名 + 無 mode 的手寫版本會在外部進程（殺軟/備份）
  // 佔住 sessions.json.tmp 時拋 EPERM，且寫出的文件權限與其它 state 文件不一致。
  if (!stateWritable) return; // 見 loadState：讀失敗/損壞時絕不回寫，避免把丟失變成永久
  atomicWriteJson(STATE_FILE, state);
}

// ── 單實例鎖 ─────────────────────────────────────────────────────────────────
// 防止多個橋接進程同時運行（雙實例會搶消息、互相覆蓋映射）。
// 鎖文件存 PID；啟動時若該 PID 仍存活則退出（exit 2 = 已有實例），
// 否則接管。進程退出/崩潰後鎖自動失效（PID 校驗）。
const LOCK_FILE = path.join(STATE_DIR, 'bridge.lock');

/**
 * 控制臺端口是否已被佔用 —— 用來判斷「是不是真的還有一個橋接在跑」。
 *
 * 為什麼需要它：鎖文件只存了 PID，而 Windows 會回收 PID。`process.kill(pid, 0)` 成功
 * 只能證明「有進程佔著這個號」，EPERM 更是連這一點都證明不了（受保護進程）。
 * 但橋接一定綁定控制臺端口（綁不上會自己 exit 2），所以端口占用是一個可靠的判據。
 * 同步探測一次，只在啟動期的可疑分支裡跑，不影響正常運行。
 */
function consolePortInUse() {
  try {
    const cfg = readJsonSafe(path.join(ROOT, 'config.json'), {});
    const port = Number(cfg?.consolePort) || 3100;
    if (process.platform === 'win32') {
      const out = execFileSync('netstat', ['-ano', '-p', 'TCP'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
      return new RegExp(`[:.]${port}\\s+\\S+\\s+LISTENING`, 'i').test(out);
    }
    const out = execFileSync('sh', ['-c', 'ss -ltn 2>/dev/null || netstat -ltn 2>/dev/null || true'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
    return new RegExp(`[:.]${port}\\s`).test(out);
  } catch {
    // 探測不出來時保守認為「有人在跑」，寧可讓用戶手動刪鎖，也不要冒雙實例的風險。
    return true;
  }
}

function acquireLock() {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  // 原子創建鎖文件：把 PID 一次性寫入（flag 'wx'），避免“先建空文件再寫 PID”的窗口被第二個進程當作過期鎖偷走。
  const tryCreate = () => {
    try {
      fs.writeFileSync(LOCK_FILE, String(process.pid), { flag: 'wx', mode: 0o600 });
      return true;
    } catch (error) {
      if (error?.code === 'EEXIST') return false;
      throw error;
    }
  };
  if (tryCreate()) return;
  // 鎖文件已存在：檢查 PID 是否仍存活；內容為空視為過期鎖（僅兼容舊版本遺留），刪除後重試一次。
  let stale = false;
  try {
    const content = fs.readFileSync(LOCK_FILE, 'utf8').trim();
    if (!content) {
      stale = true;
    } else {
      const pid = Number(content);
      if (!Number.isInteger(pid) || pid <= 0) {
        stale = true;
      } else {
        try {
          process.kill(pid, 0);
          // 沒拋異常只說明「存在某個持有該 PID 的進程」，不能證明那就是橋接
          // （PID 被回收給別的程序時會誤判），所以再加一道端口探測。
          if (!consolePortInUse()) stale = true;
        } catch (error) {
          if (error.code === 'ESRCH') {
            stale = true;
          } else if (error.code === 'EPERM') {
            // EPERM = 該 PID 屬於受保護/系統進程（權限不足，無法發信號）。
            // 這**不能**證明橋接還在跑，但舊邏輯把它當成「已有實例」直接 exit(2)：
            // 一旦鎖文件裡的 PID 被系統回收給一個受保護進程，橋接就永久起不來，
            // 而且提示信息把人引向「已有實例在運行」這個錯誤方向。
            // 這裡改成按「疑似過期」處理，但要先確認控制臺端口沒有被佔用。
            if (consolePortInUse()) {
              console.error(`[bridge] 控制臺端口已被佔用，判定已有實例在運行（鎖文件 PID ${pid} 無權限探測）。`);
              process.exit(2);
            }
            console.error(`[bridge] 鎖文件 PID ${pid} 無權限探測（EPERM）且控制臺端口空閒，按過期鎖處理。`);
            stale = true;
          } else {
            console.error(`[bridge] 已有實例在運行（PID ${pid}，鎖文件 ${LOCK_FILE}）。若確認其已死，刪除該文件後重試。`);
            process.exit(2);
          }
        }
      }
    }
  } catch (readError) {
    console.error(`[bridge] 無法讀取鎖文件 ${LOCK_FILE}：${readError?.message ?? readError}`);
    process.exit(1);
  }
  if (stale) {
    console.error(`[bridge] 檢測到過期鎖文件（PID 不存在或為空），刪除後重試…`);
    try { fs.unlinkSync(LOCK_FILE); } catch {}
    if (tryCreate()) return;
  }
  console.error(`[bridge] 已有實例在運行（鎖文件 ${LOCK_FILE}）。若確認其已死，刪除該文件後重試。`);
  process.exit(2);
}
function releaseLock() {
  try {
    if (fs.existsSync(LOCK_FILE) && Number(fs.readFileSync(LOCK_FILE, 'utf8').trim()) === process.pid) {
      fs.unlinkSync(LOCK_FILE);
    }
  } catch {}
}

// ── 工具 ────────────────────────────────────────────────────────────────────
// 日誌同時輸出到 stdout 與 state/bridge.log（守護窗口不可見時也能排查）

/** 單條日誌的最大長度：一條異常巨大的錯誤對象不能把整個日誌文件變成 5MB。 */
const LOG_LINE_MAX = 1000;

/**
 * 帶行數上限的追加寫日誌。
 *
 * 為什麼不能「append 之後再讀回整個文件數行數」：那樣每寫一行都要同步讀一遍整個文件，
 * 到上限後還要整文件重寫一次。實測 bridge.log 到了 2000 行（約 200KB）時，
 * 單次 log() 要 17ms 左右，而每條 QQ 消息會打 2~4 條日誌 —— 每條消息白扔幾十毫秒的
 * 事件循環。這裡改成**內存計數器**：只在啟動時數一次，之後 O(1) 追加，
 * 到上限才輪轉，輪轉用 rename 到 `.1`（不是整文件重寫，也不會寫壞）。
 */
function createCappedLogger(file, maxLines) {
  let lines = -1; // -1 = 還沒數過
  return function append(text) {
    try {
      fs.mkdirSync(STATE_DIR, { recursive: true });
      if (lines < 0) {
        try {
          lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length;
        } catch {
          lines = 0;
        }
      }
      fs.appendFileSync(file, text, 'utf8');
      lines += 1;
      if (lines > maxLines) {
        // 輪轉：當前文件改名為 .1（覆蓋上一個備份），新文件從零開始。
        try {
          fs.renameSync(file, `${file}.1`);
        } catch {
          // 改名失敗（被佔用等）就退化成截斷，保證文件不會無限增長。
          fs.writeFileSync(file, '', 'utf8');
        }
        lines = 0;
      }
    } catch {}
  };
}

/** 本地時間 HH:MM:SS。此前用的是 toISOString()，寫進日誌的是 UTC，和本地時間差 8 小時。 */
function localClock(atMs = Date.now()) {
  const d = new Date(atMs);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

const appendBridgeLog = createCappedLogger(BRIDGE_LOG, 2000);

function log(...args) {
  let line;
  try {
    const body = args
      .map((a) => redactSensitiveText(typeof a === 'string' ? a : JSON.stringify(a)))
      .join(' ')
      .replace(/[\r\n]+/g, ' ');
    line = `${localClock()} [bridge] ${body.length > LOG_LINE_MAX ? `${body.slice(0, LOG_LINE_MAX)}…[截斷]` : body}`;
  } catch {
    line = `${localClock()} [bridge] (日誌參數無法序列化)`;
  }
  // console.log 必須自成一個 try：stdout 的讀者（守護窗口）消失時會拋 EPIPE，
  // 而 log() 是從 socket 事件回調裡被調用的 —— 一旦拋出就會變成未捕獲異常把進程帶走。
  try { console.log(line); } catch {}
  appendBridgeLog(`${line}\n`);
}
// 兜底：散落的 Promise 拒絕不應把整個橋接進程帶走 —— 否則 QQ 機器人會靜默離線。
// 記一條日誌後繼續運行；真正的致命錯誤仍由 Node 自身的 uncaughtException 處理。
process.on('unhandledRejection', (reason) => {
  try { log('未處理的 Promise 拒絕（已忽略，進程繼續）:', reason?.message ?? reason); } catch {}
});
// 配置文件、舊狀態和控制臺輸入都可能帶來極大值或非有限數。
// Node 會把溢出的 setTimeout 延遲改成 1ms；週期檢查因此可能退化成忙循環。
function boundedTimerDelay(value, fallback = 0, min = 0, max = 86400000) {
  const n = Number(value);
  return Math.min(max, Math.max(min, Math.round(Number.isFinite(n) ? n : fallback)));
}
// codeql[js/resource-exhaustion]: boundedTimerDelay 已將延遲限制為 0..86400000ms 的有限整數。
const sleep = (ms) => new Promise((r) => setTimeout(r, boundedTimerDelay(ms)));
const convKey = (kind, id) => `${kind}:${id}`;
const SEND_TIMEOUT_MS = 15000;
// DSH 控制類調用（停任務/歸檔會話）的超時。這些 await 以前是裸的：DSH 接受了連接但
// 不返回響應時，HTTP handler 永不返回，控制臺與群消息一起失去響應（issue #32）。
// 超時後走各自的 catch 記日誌，最壞情況只是「這一次重置沒做成」，而不是整體掛死。
const DSH_CONTROL_TIMEOUT_MS = 15000;
function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`操作超時(${ms}ms)：${label}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function segmentsToText(segments, options = {}) {
  const { resolveAtName, resolveReply, includeReply = true } = options ?? {};
  // 有些 OneBot 實現直接把純文本消息放在 message 字段裡（string）
  if (typeof segments === 'string') return segments.trim();
  const out = [];
  for (const seg of segments ?? []) {
    const d = seg?.data ?? {};
    switch (seg?.type) {
      case 'text': out.push(d.text ?? ''); break;
      case 'at': {
        if (d.qq === 'all') {
          out.push('@全體成員');
        } else {
          // 優先把 @ 對象解析成群名片/暱稱，解析不到再回退成 QQ 號
          let name = null;
          try { name = resolveAtName ? await resolveAtName(String(d.qq)) : null; } catch { name = null; }
          out.push(name ? `@${name}` : `@${d.qq}`);
        }
        break;
      }
      case 'face': out.push(`[表情${d.id ?? ''}]`); break;
      // 市場表情（mface）在部分網關實現裡出現：有 summary 就用它，別讓模型只看到 "[mface]"。
      case 'mface': out.push(`[表情${d.summary ? `:${d.summary}` : ''}]`); break;
      case 'image': out.push('[圖片]'); break;
      case 'record': out.push('[語音]'); break;
      case 'video': out.push('[視頻]'); break;
      case 'file': out.push(`[文件${d.name ?? ''}]`); break;
      case 'reply': {
        // 引用/回覆段：默認解析成「被引用人 + 原文」，讓 AI 能判斷這句話是對誰說的；
        // includeReply=false 時跳過該段，得到“當前消息自己的文字”（用於指令/指向性判斷）。
        if (!includeReply) break;
        let replyText = '';
        if (resolveReply) {
          try {
            const info = await resolveReply(String(d.id));
            if (info?.sender || info?.text) {
              const parts = [];
              if (info.sender) parts.push(info.sender);
              if (info.text) parts.push(info.text);
              replyText = `[引用 ${parts.join('：')}]`;
            }
          } catch {}
        }
        out.push(replyText || '[引用消息]');
        break;
      }
      case 'json': out.push('[卡片消息]'); break;
      // markdown：SnowLuma 1.14.9 的線上段落是 `{type:'markdown',data:{content}}`。
      // 上游 1.14.17+（commit 1934e4e7「include text alongside received markdown」）
      // 起還會帶上 `data.text`。兩個形狀都讀，這樣將來升級 SnowLuma 運行時不會退化成
      // 字面量 `[markdown]` 被餵給模型。SDK 的 KnownMessageSegment 聯合裡沒有 markdown，
      // 所以段類型是運行時多出來的 —— 這正是 default 分支原來會命中的情況。
      case 'markdown': out.push(String(d.text ?? d.content ?? '[Markdown]')); break;
      case 'forward': {
        const fid = forwardIdFromData(d);
        out.push(fid ? `[轉發消息 id=${fid}]` : '[轉發消息]');
        break;
      }
      default: out.push(`[${seg?.type ?? '未知'}]`); break;
    }
  }
  return out.join('').trim();
}

/**
 * 媒體摘要（QQ 表情的 `summary`）會進入模型上下文、也會被拼進「[表情:…]」這類單行標註。
 * 壓掉換行/控制字符並限長：否則一條群消息可以用摘要裡的換行偽造出新的提示詞段落。
 */
function sanitizeMediaSummary(value, max = 60) {
  const s = String(value ?? '').replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').trim();
  return s ? truncateText(s, max) : '';
}

// 從 OneBot 消息段中提取圖片/表情元數據（不下載字節，僅記錄定位信息）。
// 供一代自動內聯、二代按需工具、控制臺/日誌使用。
//
// 字段必須儘量保留：SnowLuma 收到的 QQ 表情包（收藏/市場表情）是 **image 段 +
// emoji_id/emoji_package_id/key/url**（實測：sub_type 可能是 0，靠 emoji_id 區分），
// 部分網關實現則用 mface 段。以前只留 file/url/subType/summary，emoji 字段被丟掉，
// 一旦 get_image 取不到（市場表情不在網關緩存裡），就再也沒有其它可用的兜底地址。
function extractMediaFromSegments(segments) {
  const media = [];
  for (const seg of segments ?? []) {
    if (!seg || typeof seg !== 'object') continue;
    const d = seg.data ?? {};
    const emojiFields = {
      emojiId: String(d.emoji_id ?? d.emojiId ?? ''),
      emojiPackageId: String(d.emoji_package_id ?? d.emojiPackageId ?? ''),
      emojiKey: String(d.key ?? '')
    };
    if (seg.type === 'image') {
      media.push({
        kind: 'image',
        file: String(d.file ?? ''),
        url: String(d.url ?? ''),
        // 線上段落字段是 snake_case 的 `sub_type`（SnowLuma 運行時源碼裡就這麼發）；
        // 而 SDK 的類型描述的是**內部元素**、拼作 `subType`。兩個都讀，別只認一個
        // —— 只讀 camelCase 的話這裡會永遠是空串，而且不會有任何報錯。
        subType: (d.sub_type ?? d.subType) != null ? String(d.sub_type ?? d.subType) : '',
        summary: sanitizeMediaSummary(d.summary),
        ...emojiFields
      });
    } else if (seg.type === 'mface') {
      // 市場表情（mface）：沒有 image 段可用，emoji_id/url 是唯一來源。
      media.push({
        kind: 'sticker',
        file: String(d.file ?? ''),
        url: String(d.url ?? ''),
        subType: '1',
        summary: sanitizeMediaSummary(d.summary),
        ...emojiFields
      });
    } else if (seg.type === 'face') {
      media.push({
        kind: 'face',
        faceId: String(d.id ?? ''),
        url: String(d.url ?? ''),
        summary: sanitizeMediaSummary(d.summary)
      });
    }
  }
  return media;
}

function allowed(kind, id, cfg) {
  // OneBot 事件裡的 id 可能是數字也可能是字符串（int64 序列化差異），統一轉字符串比較。
  // 配置字段兼容單數（group/private）與複數（groups/privates）兩種寫法。
  const s = String(id);
  const denyList = cfg.deny[kind] ?? cfg.deny[kind + 's'] ?? [];
  if (denyList.map(String).includes(s)) return false;
  const allowList = cfg.allow[kind] ?? cfg.allow[kind + 's'] ?? [];
  if (allowList.length > 0) return allowList.map(String).includes(s);
  return cfg.allowAllWhenEmpty;
}

// 二代會話 key 規範化：只接受 group:正整數 / private:正整數，並去掉前導零，避免同一會話出現多個別名。
function canonicalV2Key(key) {
  const m = /^(group|private):(\d+)$/.exec(String(key ?? '').trim());
  if (!m) return null;
  const id = Number(m[2]);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  return `${m[1]}:${id}`;
}

// ── 執行期會話綁定（SELF_KEY）──────────────────────────────────────────────
//
// 問題：DSH 的 MCP 橋只傳 name + arguments，協議裡沒有「這次調用來自哪個會話」的字段。
// 於是「帶 key 的 QQ 工具」只能按**模型給的 key** 去解析會話令牌 —— 模型（或被注入的
// 群友文本）把 key 換成別的群號，就能讀到那個群的會話狀態。而 qq-tool-restrict 的
// 執行期守衛只看工具名、不看參數，攔不住。
//
// 修法：橋接在建 DSH 會話時**預分配**一個把 QQ 會話 key 編碼進去的 sessionId
// （`qqb-<g|p>-<id>`）。DSH 的 Agent.id 就是 SessionId（dsh-agent-loop：
// `create(id, …)` 的註釋寫明 "shared agent/session identity"），因此 preset 裡的
// `qq-tool-restrict` 守衛可以從 `exec.agent.id` 解回可信的「我是誰」，再與模型給的
// key 比對。這個值模型看不到也改不了（host-apiproxy：`payload.sessionId ?? session-<uuid>`）。
//
// 為什麼帶隨機後綴：host-apiproxy 的 `session/create` 在**顯式**傳 sessionId 時會優先
// resume 已持久化的同 id 會話。固定 id 會帶來兩個真實故障：
//   · `/reset` 之後重建 → resume 舊會話，等於沒重置；
//   · 換模式/換 preset 之後重建 → `assertPresetUnchanged` 拋 agent-preset-conflict。
// 每次重建都換一個後綴，語義就與原來的隨機 id 完全一致，只是多了可解碼的會話身份。
const BOUND_SESSION_ID_RE = /^qqb-[gp]-\d+(?:-[a-f0-9]{32})?$/;

/** 把 QQ 會話 key 編碼成橋接預分配的 DSH sessionId；key 不合法時返回 ''。 */
function encodeSelfKey(key) {
  const canonical = canonicalV2Key(key);
  if (!canonical) return '';
  const [kind, id] = canonical.split(':');
  return `qqb-${kind === 'group' ? 'g' : 'p'}-${id}-${crypto.randomBytes(16).toString('hex')}`;
}

const APPROVE_WORDS = new Set(['通過', '同意', '允許', '批准', 'yes', 'y', 'approve', 'ok']);
const REJECT_WORDS = new Set(['拒絕', '不同意', '不允許', '駁回', 'no', 'n', 'reject', 'deny']);

// state/ 的 ACL 是否已收緊（hardenStateDirAcl 的結果；控制臺「訪問與安全」頁會顯示，
// 未收緊時給出可複製的提權命令）。null = 還沒跑/平臺不適用。
let stateDirHardened = null;

// ── 主流程 ──────────────────────────────────────────────────────────────────
async function main() {
  const cfg = loadConfig();
  fs.mkdirSync(STATE_DIR, { recursive: true });
  hardenStateDirAcl();
  acquireLock();
  loadState();

  // ── 群聊黑話/網絡用語學習（slang） ──────────────────────────────────────
  let slangEntries = [];
  // 讀失敗時（被佔用 / 權限 / JSON 損壞）必須**暫停寫入**：否則內存裡的空數組
  // 會在下一次 saveSlangStore() 時覆蓋掉磁盤上那份數據，學到的詞條全丟。
  let slangStoreWritable = true;
  try {
    slangEntries = loadSlang(SLANG_FILE, { onCorrupt: (message) => log(`⚠️ ${message}`) });
  } catch (error) {
    slangStoreWritable = false;
    log(`⚠️ 黑話庫加載失敗，已暫停寫入以免覆蓋磁盤數據（修好後重啟即可恢復）：${error?.message ?? error}`);
  }
  const slangWindows = new Map();       // key -> [{sender,text,time}]：待學習消息窗口
  const slangExtractionCooldowns = new Map(); // key -> timestamp
  const slangSubmitTimes = new Map();   // key -> [timestamp]：AI 提交黑話候選限頻（內存態）
  const feedbackTimes = new Map();      // key -> [timestamp]：AI 反饋限頻（內存態）
  const turnNoticeTimes = new Map();    // key -> 最近一次固定失敗通知，防止上游連續報錯刷屏
  const slangResearchingIds = new Set(); // 正在研究中的候選 id，防止重複排隊
  const learnerSessions = new Set();    // sessionId -> 學習會話（不映射 QQ，不發送）
  const learnerCollectors = new Map();  // sessionId -> turn collector
  const learnerWaiters = new Map();     // sessionId -> [{resolve,reject,timer}]
  let slangLearnerSessionId = null;
  let slangTaskChain = Promise.resolve();

  // ── 表情包體系（二代仿真）本地知識庫 ────────────────────────────────────
  // 庫文件損壞/讀不動時**不能當成空庫繼續**：下面任何一次 saveStickerStoreSafe 都會把
  // 「空庫」寫回去，把 AI 學到的 localNote/tags/usage 永久清零。讀失敗就顯式降級為
  // 「只讀不寫」，並留下醒目日誌（與 loadSlang 的 slangStoreWritable 同一套路）。
  let stickerEntries = [];
  let stickerStoreWritable = true;
  try {
    stickerEntries = loadStickerStore(STICKER_FILE);
  } catch (error) {
    stickerStoreWritable = false;
    log(`⚠️ 表情庫讀取失敗，已降級為「只讀不寫」（不會覆蓋原文件）：${error?.message ?? error}`);
  }
  let stickerSyncedAt = 0; // 上次從 SnowLuma 拉取收藏表情的時間戳（毫秒）
  let lastForcedAgentStickerSync = 0; // AI 強制刷新表情庫的最小間隔保護

  function stickerEnabled() {
    return cfg.socialV2?.sticker?.enabled !== false;
  }

  function saveStickerStoreSafe() {
    if (!stickerStoreWritable) return; // 讀失敗時絕不回寫，避免把「損壞」當成「空庫」落盤
    try { saveStickerStore(STICKER_FILE, stickerEntries); } catch (error) { log('保存表情庫失敗:', error?.message ?? error); }
  }

  // 從 SnowLuma OneBot 拉取 QQ 賬號收藏表情（fetch_custom_face_detail），併合並進本地庫。
  // ── 讀接口的 HTTP 兜底：WS 掛了不等於網關掛了 ──────────────────────────────
  //
  // 為什麼要有：`fetch_custom_face_detail` 原來只走 SnowLuma 的 WS action，於是
  // 「WS 正在重連」這段時間裡表情庫同步必然失敗。日誌實測 33 次同步裡 16 次失敗（≈48%），
  // 全是 `SnowLuma WebSocket closed before opening`；表現就是操作者說的
  // 「有時讀群友的表情包會失敗」——庫裡沒有新收藏 ⇒ qq_get_sticker_image 直接報「找不到表情」。
  //
  // 而**同一個網關的 HTTP 口一直是可用的**（onebotSend 發消息、fetch_ptt_text 轉寫都直接用它）。
  // 讀接口沒有理由單點依賴 WS。這裡只在 WS 失敗時兜底，不改變正常路徑的延遲。
  async function onebotHttpAction(action, params = {}, { timeoutMs = 15000 } = {}) {
    const httpUrl = String(cfg.snowluma?.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
    const res = await fetch(`${httpUrl}/${action}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(cfg.snowluma?.accessToken ? { authorization: `Bearer ${cfg.snowluma.accessToken}` } : {})
      },
      body: JSON.stringify(params ?? {}),
      signal: AbortSignal.timeout(timeoutMs)
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.status !== 'ok' || body.retcode !== 0) {
      const hint = res.status === 426 ? '（HTTP 426：snowluma.httpUrl 可能指向了 WebSocket 端口）' : '';
      throw new Error(`OneBot HTTP ${action} 失敗: ${body.wording || body.retcode || res.status}${hint}`);
    }
    return body;
  }

  // force=true 時忽略 TTL 強制刷新；失敗時返回 null（調用方決定是否使用緩存）。
  async function syncStickerLibrary(force = false) {
    if (cfg.socialV2?.sticker?.enabled === false) return null;
    const rawTtl = Number(cfg.socialV2?.sticker?.syncTtlMs);
    const ttl = Number.isFinite(rawTtl) ? Math.max(0, rawTtl) : 60000;
    const now = Date.now();
    if (!force && stickerSyncedAt && now - stickerSyncedAt < ttl) {
      return { entries: stickerEntries, syncedAt: stickerSyncedAt, fromCache: true };
    }
    try {
      const count = Math.min(500, Math.max(1, Number(cfg.socialV2?.sticker?.maxListCount) || 100));
      let response;
      let via = 'ws';
      try {
        response = await bot.request('fetch_custom_face_detail', { count });
        if (!response || response.status !== 'ok' || response.retcode !== 0) {
          throw new Error(`fetch_custom_face_detail 失敗: ${response?.wording || response?.retcode || 'unknown'}`);
        }
      } catch (wsError) {
        // WS 失敗 ⇒ 立刻用 HTTP 再問一次同一個 action（語義相同，token 可能不同但同一賬號）。
        log(`[sticker] WS 同步不可用（${wsError?.message ?? wsError}），改走 OneBot HTTP 兜底`);
        response = await onebotHttpAction('fetch_custom_face_detail', { count });
        via = 'http';
      }
      // 只有拿到合法數組才允許合併；data 缺失/異常時不能拿空數組清空本地 QQ 表情庫。
      if (!Array.isArray(response.data)) {
        throw new Error('fetch_custom_face_detail 返回 data 不是數組，已放棄同步');
      }
      const fetched = response.data;
      stickerEntries = mergeStickerLibrary(stickerEntries, fetched, { complete: fetched.length < count });
      stickerSyncedAt = Date.now();
      saveStickerStoreSafe();
      log(`[sticker] 已同步 QQ 收藏表情 ${fetched.length} 個（本地庫 ${stickerEntries.length} 條，via ${via}）`);
      return { entries: stickerEntries, syncedAt: stickerSyncedAt, fromCache: false, via };
    } catch (error) {
      log(`[sticker] 同步收藏表情失敗: ${error?.message ?? error}`);
      return null;
    }
  }

  // 返回給 AI 的表情列表（帶本地認知）。
  async function listStickersForV2(query = '', count = 48, force = false) {
    const synced = await syncStickerLibrary(force);
    const entries = synced?.entries ?? stickerEntries;
    return formatStickerList(entries, query, count);
  }

  // 取單個表情的圖片字節（多模態用）。
  async function getStickerImageData(stickerId) {
    const synced = await syncStickerLibrary(false);
    const entry = findSticker(synced?.entries ?? stickerEntries, stickerId);
    if (!entry) {
      // 本地沒有時，嘗試強制刷新一次再找（收藏可能在會話過程中新增）
      const forced = await syncStickerLibrary(true);
      const entry2 = findSticker(forced?.entries ?? stickerEntries, stickerId);
      if (!entry2) throw new Error(`找不到表情 ${stickerId}，請先用 qq_list_stickers 獲取有效 id`);
      return entry2;
    }
    return entry;
  }

  // ── 語音發送（把準備好的音頻當 QQ 語音條發出） ──────────────────────────────
  //
  // 鏈路：本地音頻文件 → SnowLuma 的 record 段 → 網關自帶 SILK 編碼 → QQ 語音條。
  // 網關側事實（v1.14.9 源碼確認）：record 段的 file 接受本地路徑 / file:// / http(s):// / base64://，
  // 非 SILK 的音頻由網關的 native ffmpeg addon 自動轉成 NT SILK，所以這裡不做預轉碼。
  //
  // 兩條通道，閘門不同（與 /api/send/* 的既有分層一致）：
  //   - agent=true ：QQ 群裡的 AI 調用。必須帶有效 agent token，且只能發它自己那個會話。
  //   - agent=false：操作者（CLI / 控制臺，憑 consoleToken）。跳過會話/模式閘門，
  //                  但仍強制白名單 + 語音限流 + 敏感詞審計。
  // 語音發送時間戳（scopeKey → number[]）：與文本發送分開計數，語音額度獨立。
  const voiceSendTimes = new Map();

  /**
   * 出站語音的內容審計：與文本一致，凡是「疑似敏感信息 / 含會話令牌」的**文件名**
   * 都不允許外發（語音的音頻內容本身無法審計，但文件名同樣會洩露路徑與項目信息）。
   */
  function assertOutboundAuditOk(key, subject) {
    const text = String(subject ?? '');
    const hasKnownToken = hasKnownTokenFragment(text);
    if (shouldAuditKey(key) && (SENSITIVE_RE.test(text) || hasKnownToken)) {
      log(`⚠️ 語音發送被安全策略攔截 (${key})：${hasKnownToken ? '文件名含會話令牌' : '文件名疑似含敏感信息'}`);
      appendActivity(`${key} [voice] 發送被攔截（文件名疑似敏感信息${hasKnownToken ? '/會話令牌' : ''}）`);
      throw new Error('音頻文件名疑似包含敏感信息（路徑/憑據/會話令牌），已阻止發送；請重命名後再發');
    }
  }

  function voiceCfg() {
    const v = cfg.socialV2?.voice ?? {};
    return {
      enabled: v.enabled !== false,
      dir: path.resolve(ROOT, String(v.dir ?? 'audio')),
      maxSeconds: Number(v.maxSeconds) > 0 ? Number(v.maxSeconds) : 300,
      maxBytes: Number(v.maxBytes) > 0 ? Number(v.maxBytes) : 20 * 1024 * 1024,
      maxPerMinute: Number(v.maxPerMinute) >= 0 ? Number(v.maxPerMinute) : 2,
      maxPerHour: Number(v.maxPerHour) >= 0 ? Number(v.maxPerHour) : 10,
      allowAbsolutePath: v.allowAbsolutePath === true,
      defaultVolume: Number(v.defaultVolume) > 0 ? Number(v.defaultVolume) : 1,
      loudness: v.loudness || 'normal',
      ffmpegPath: process.env.FFMPEG_PATH || v.ffmpegPath || null,
      autoReadback: v.autoReadback !== false
    };
  }

  function voiceLibrary() {
    const dir = voiceCfg().dir;
    const files = listAudioFiles(dir);
    return files.map((f) => {
      let stat = null;
      try { stat = fs.statSync(f); } catch {}
      return { name: path.relative(dir, f).split(path.sep).join('/'), bytes: stat?.size ?? 0, mtimeMs: stat?.mtimeMs ?? 0 };
    });
  }

  /**
   * 把「AI 給的語音引用」解析成可發送的本地絕對路徑。
   *
   * 安全邊界：**AI 只能從語音庫目錄裡取文件**（防 prompt injection 拿任意本地文件當語音外發）。
   *
   * 歷史坑（已修）：這裡曾經在 `socialV2.voice.allowAbsolutePath: true` 時直接把 AI 給的
   * 絕對路徑交給 resolveAudioSource 解析，於是「AI 傳 C:\Users\x\Music\任意.mp3」
   * 就能把本機任意音頻（< 20 MB）發到群裡 —— 而 inspectAudio 對「沒有音頻流」或
   * ffprobe 不可用的情況是放行的，等於把開關變成了任意文件外發通道。
   * 現在即使開了這個開關，也要求絕對路徑**必須落在語音庫目錄之內**；
   * 真要從庫外發文件請走操作者通道（resolveVoicePathForOperator / CLI）。
   */
  function voicePathInsideLibrary(vc, absPath) {
    const rel = path.relative(vc.dir, absPath);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
    if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) return null;
    return safeJoinLibrary(vc.dir, rel);
  }

  function resolveVoicePathForV2(input) {
    const vc = voiceCfg();
    const raw = String(input ?? '').trim();
    if (!raw) throw new Error('缺少音頻：給語音庫裡的文件名（可用 qq_list_voices 查看）');
    if (/^(base64:\/\/|data:|https?:\/\/)/i.test(raw)) {
      throw new Error('語音只接受語音庫裡的本地文件；不接受 base64://、data: 或 http(s):// 來源');
    }
    const isAbs = path.isAbsolute(raw) || /^file:\/\//i.test(raw) || raw.startsWith('~');

    let resolved = null;
    if (isAbs) {
      const r = resolveAudioSource(raw, {});
      const confined = r.path ? voicePathInsideLibrary(vc, r.path) : null;
      if (confined) {
        resolved = { path: confined, via: `${r.via}+library-confined` };
      } else {
        // 只報目錄名，不報絕對路徑：這條消息會經 MCP 工具錯誤回給模型，
        // 而模型面對的是不可信的群聊內容（prompt injection 可能誘導它複述本機路徑）。
        throw new Error(`語音只能從語音庫取文件（語音庫目錄：${path.basename(vc.dir)}）；即使是絕對路徑也必須位於語音庫之內（socialV2.voice.allowAbsolutePath 已不再放寬 AI 通道）。請把音頻放進語音庫，或用操作者通道（CLI / 控制臺）發送庫外文件。`);
      }
    } else {
      // ⚠️ 安全關鍵：相對路徑**只能**在語音庫內解析。
      //
      // 不能直接丟給 resolveAudioSource —— 它會**先用 process.cwd() 解析相對路徑**
      // （voice-core.js 的 cwd 分支），於是 AI 傳 `..\..\某個\本機文件.mp3` 就能讀庫外文件，
      // 把 allowAbsolutePath=false 這個閘門整個繞過去（實測可復現）。
      // 相對路徑一律先過 safeJoinLibrary（含 realpath 複核，擋 symlink 逃逸）。
      const joined = safeJoinLibrary(vc.dir, raw);
      if (joined && fs.existsSync(joined) && fs.statSync(joined).isFile()) {
        resolved = { path: joined, via: 'voice-dir-safe' };
      } else {
        // 允許省略擴展名：逐個補常見擴展名再在庫內試一次（仍然不越出語音庫）
        if (!path.extname(raw)) {
          for (const ext of AUDIO_EXTS) {
            const cand = safeJoinLibrary(vc.dir, `${raw}${ext}`);
            if (cand && fs.existsSync(cand) && fs.statSync(cand).isFile()) {
              resolved = { path: cand, via: 'voice-dir-safe+ext' };
              break;
            }
          }
        }
        if (!resolved) {
          // 庫內沒找到：檢查是不是"想讀庫外文件"（這條錯誤要說清楚，避免誤以為是名字寫錯）
          const looksLikeEscape = /(^|[\\/])\.\.([\\/]|$)/.test(raw) || path.isAbsolute(raw);
          if (looksLikeEscape) {
            throw new Error('語音只能從語音庫取文件：路徑裡出現了「..」或絕對路徑，已拒絕（防止讀到庫外的本機文件）');
          }
        }
      }
    }

    if (resolved) return { path: resolved.path, via: resolved.via, resolvedFrom: raw };

    // 模糊提示：只列庫內文件（絕不回顯庫外路徑）
    const library = voiceLibrary();
    const hint = library.length
      ? `語音庫裡現有：${library.slice(0, 12).map((x) => x.name).join('、')}${library.length > 12 ? ` 等 ${library.length} 個` : ''}`
      : `語音庫（${path.basename(vc.dir)}）目前是空的，先把音頻文件放進去`;
    // 按 basename 去擴展名做近似匹配（只用於提示）
    const want = path.basename(raw).toLowerCase();
    const wantNoExt = want.replace(/\.[^.]+$/, '');
    const fuzzyHits = library
      .filter((x) => {
        const base = path.basename(x.name).toLowerCase();
        return base === want || base.replace(/\.[^.]+$/, '') === wantNoExt;
      })
      .map((x) => x.name);
    const fuzzy = fuzzyHits.length ? `；近似匹配：${fuzzyHits.join('、')}` : '';
    throw new Error(`語音庫裡找不到「${raw}」${fuzzy}。${hint}`);
  }

  /**
   * 操作者通道（CLI）的路徑解析：允許絕對路徑（操作者本來就能讀本機文件），
   * 相對路徑先按「語音庫」解析，再按當前工作目錄解析 —— 這樣兩種直覺寫法都成立。
   * base64/http 來源仍然禁止：語音應來自本地文件，別讓 CLI 變成任意 URL 的外發口子。
   */
  function resolveVoicePathForOperator(input) {
    const vc = voiceCfg();
    const raw = String(input ?? '').trim();
    if (!raw) throw new Error('缺少音頻路徑');
    if (/^(base64:\/\/|data:|https?:\/\/)/i.test(raw)) {
      throw new Error('語音只接受本地文件；不接受 base64://、data: 或 http(s):// 來源');
    }
    const r = resolveAudioSource(raw, { voiceDir: vc.dir });
    if (r.path) return { path: r.path, via: r.via, resolvedFrom: raw };
    const fuzzy = r.candidates?.length ? `；語音庫近似匹配：${r.candidates.map((c) => path.basename(c.path)).join('、')}` : '';
    throw new Error(`找不到音頻「${raw}」${fuzzy}`);
  }

  /**
   * 語音發送限流：與文本發送分開計數，避免語音吃掉聊天額度（也避免聊天把語音額度耗光）。
   *
   * 只**檢查**不佔額度：額度在真正發出去之後才由 voiceBudgetCommit 記賬 ——
   * 這樣參數錯、被審計攔截、網關失敗都不會白白吃掉配額（否則連失敗幾次就被假 429 卡住）。
   */
  class VoiceRateLimitError extends Error {
    constructor(message) {
      super(message);
      this.statusCode = 429;
    }
  }

  function voiceBudgetCheck(scopeKey, cfgV) {
    const now = Date.now();
    const bucket = voiceSendTimes.get(scopeKey) ?? [];
    const inMinute = bucket.filter((t) => now - t < 60000);
    const inHour = bucket.filter((t) => now - t < 3600000);
    if (cfgV.maxPerMinute > 0 && inMinute.length + 1 > cfgV.maxPerMinute) {
      throw new VoiceRateLimitError(`語音發送頻率超限（每分鐘最多 ${cfgV.maxPerMinute} 條），請稍後再試`);
    }
    if (cfgV.maxPerHour > 0 && inHour.length + 1 > cfgV.maxPerHour) {
      throw new VoiceRateLimitError(`語音發送頻率超限（每小時最多 ${cfgV.maxPerHour} 條），請稍後再試`);
    }
  }

  /** 語音真正發出後記賬（順帶裁掉超過 1 小時的舊時間戳，避免數組無界增長）。 */
  function voiceBudgetCommit(scopeKey, at = Date.now()) {
    const bucket = (voiceSendTimes.get(scopeKey) ?? []).filter((t) => at - t < 3600000);
    bucket.push(at);
    voiceSendTimes.set(scopeKey, bucket);
  }

  /**
   * 底層發送：把音頻作為 record 段交給 SnowLuma。
   * guard=true（agent 通道）時，發送前必須通過 captureSendGuard —— 會話/模式/白名單任一變
   * 就放棄發送；guard=false（操作者通道）時不套會話閘門（操作者可能不在任何會話裡）。
   *
   * audio 可傳音量設置 { volume, normalize, loudness }：SnowLuma 的 record 段沒有增益字段，
   * 所以音量必須在本地用 ffmpeg 調好再發（臨時文件發完即刪）。
   */
  async function sendVoiceV2(key, filePath, { guard = false, audit = true, audio = null } = {}) {
    const assertSendAllowed = guard ? captureSendGuard(key, { ai: true }) : null;
    const vc = voiceCfg();
    // 注意：這裡**不檢查** vc.enabled —— 那是「AI 能不能發語音」的開關，判定放在
    // AI 路由（/api/socialV2/send-voice）與 sendVoiceForV2 裡。底層只管發，
    // 否則"默認不啟用"會連操作者通道（CLI / 控制臺面板 / 圖形界面）一起封死。
    if (audit) assertOutboundAuditOk(key, `[語音:${path.basename(filePath)}]`);
    let info;
    try {
      info = await inspectAudio(filePath, { maxBytes: vc.maxBytes, maxSeconds: vc.maxSeconds });
    } catch (error) {
      throw new Error(`音頻檢查失敗：${error?.message ?? error}`);
    }
    if (!info.ok) throw new Error(`音頻不可發送：${info.error}`);

    // 音量處理（默認原樣 → 不產生臨時文件）
    let processed;
    try {
      processed = await processAudioVolume(filePath, {
        volume: audio?.volume ?? vc.defaultVolume,
        normalize: audio?.normalize === true,
        loudness: audio?.loudness ?? vc.loudness,
        ffmpegPath: vc.ffmpegPath
      });
    } catch (error) {
      throw new Error(`音量處理失敗：${error?.message ?? error}`);
    }
    const sendPath = processed.path;

    const [kind, id] = key.split(':');
    const recordSegment = { type: 'record', data: { file: sendPath } };
    let resolveSend;
    let rejectSend;
    const sendPromise = new Promise((resolve, reject) => { resolveSend = resolve; rejectSend = reject; });
    // 必須是**局部**聲明：模塊級 `sendChain` 已由 #83 換成按會話 Map，漏寫 let 會在
    // ESM 嚴格模式下直接 ReferenceError（測試 VM 之前是非嚴格模式，隱式全局把這個問題蓋住了）。
    let sendChain = sendChainFor(key).then(async () => {
      try {
        if (assertSendAllowed) assertSendAllowed();
        // 語音條比圖片大、要過一次 SILK 轉碼，給 60s 預算（與文本/圖片共用**同一會話**的
        // 發送鏈，所以這條語音發完之前，本會話後面的文本會自然排隊，不會插隊到語音前面）。
        const httpUrl = String(cfg.snowluma?.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
        const action = kind === 'private' ? 'send_private_msg' : 'send_group_msg';
        const params = kind === 'private'
          ? { user_id: Number(id), message: [recordSegment] }
          : { group_id: Number(id), message: [recordSegment] };
        const res = await fetch(`${httpUrl}/${action}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(cfg.snowluma?.accessToken ? { authorization: `Bearer ${cfg.snowluma.accessToken}` } : {})
          },
          body: JSON.stringify(params),
          signal: AbortSignal.timeout(60000)
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok || body.status !== 'ok' || body.retcode !== 0) {
          const hint = res.status === 426 ? '（HTTP 426：snowluma.httpUrl 可能指向了 WebSocket 端口）' : '';
          throw new Error(`OneBot ${action} 失敗: ${body.wording || body.retcode || res.status}${hint}`);
        }
        resolveSend(body.data);
      } catch (error) {
        rejectSend(error);
      }
    });
    // 立刻登記鏈尾（而不是等發送完成）：否則這條語音在飛的時候，同會話的文本會以為沒有在跑的鏈、
    // 插到語音前面去 —— 「先文字後語音/表情」的順序就是這樣丟的。
    rememberSendChain(key, sendChain);
    try {
      const data = await sendPromise;
      return {
        messageId: data?.message_id ?? null,
        bytes: info.size,
        duration: info.duration ?? null,
        codec: info.codec ?? '',
        warnings: info.warnings ?? [],
        detail: describeAudio(info),
        // 音量處理信息：mode='original' 表示沒動過（沒產生臨時文件）
        audioProcessing: processed.detail,
        volume: processed.volume,
        loudness: processed.loudness,
        audioMode: processed.mode
      };
    } finally {
      // 音量處理產物是一次性的：發完（或失敗）就刪，別把 temp 撐大
      cleanupTemp(sendPath, processed.converted);
    }
  }

  /** 把「我發了條語音」寫進二代會話的 recentMessages，讓 AI 自己知道剛發過什麼。 */
  function recordVoiceSentV2(key, sent, label) {
    const st = getSocialV2State(key);
    const display = label || `[語音 ${sent.detail}]`;
    const entry = {
      messageId: sent.messageId ? String(sent.messageId) : null,
      sender: '我',
      text: truncateText(display, 200),
      plain: truncateText(display, 200),
      quoteTargetIsSelf: false,
      isOwner: false,
      ownerLabel: '',
      isSelf: true,
      at: Date.now()
    };
    st.recentMessages.push(entry);
    if (st.recentMessages.length > 200) st.recentMessages = st.recentMessages.slice(-200);
    st.lastAiReplyAt = entry.at;
    st.lastActionAt = entry.at;
    st.wakeConfig.noActionCount = 0;
    saveSocialV2State();
  }

  /**
   * 發完語音後的**落地驗證**：把這條消息從網關讀回來，確認它真的帶著 record 段。
   *
   * 為什麼不用 fetch_ptt_text 做這件事：那個動作依賴 QQ 側的語音轉寫結果，
   * 而**自己發出去的**語音根本不會產生轉寫（實測 retcode=100「消息中不包含語音」）。
   * 想讓 AI 確認「語音真的發出去了」，唯一可靠的證據是 get_msg 回讀到的 record 段。
   * 返回 { confirmed, file, duration } 或 null（讀不回來不影響"已發送"這個事實）。
   */
  async function verifyVoiceMessageSent(messageId) {
    if (!messageId) return null;
    try {
      const httpUrl = String(cfg.snowluma?.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
      const res = await fetch(`${httpUrl}/get_msg`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(cfg.snowluma?.accessToken ? { authorization: `Bearer ${cfg.snowluma.accessToken}` } : {})
        },
        body: JSON.stringify({ message_id: Number(messageId) }),
        signal: AbortSignal.timeout(30000)
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || body.status !== 'ok' || body.retcode !== 0) return null;
      const segments = Array.isArray(body.data?.message) ? body.data.message : [];
      const record = segments.find((s) => s?.type === 'record');
      if (!record) return null;
      // 注意：只回報「確認成功 + 時長」，**不回傳 file/url**。
      // 私聊消息裡 get_msg 會把源文件路徑塞進 url（如 D:\...\audio\xxx.mp3），
      // 回給 AI 就等於把本機路徑寫進模型上下文（也會被敏感信息審計攔）。
      return {
        confirmed: true,
        duration: record.data?.duration != null ? Number(record.data.duration) : null
      };
    } catch (error) {
      log(`[voice] 發送後回讀校驗失敗（不影響已發送）：${error?.message ?? error}`);
      return null;
    }
  }

  /**
   * AI 通道入口：解析引用 → 限流 → 發送 → 記賬 → 回讀校驗。
   * 返回 { messageId, detail, verified, readback }。
   */
  async function sendVoiceForV2(key, voiceRef, { label = '', verify = null, readback = false, audio = null } = {}) {
    const vc = voiceCfg();
    if (!vc.enabled) throw new Error('語音功能已關閉（socialV2.voice.enabled=false）');
    const resolved = resolveVoicePathForV2(voiceRef);
    // 音量參數校驗前置（AI 傳錯時給出可讀錯誤，而不是讓 ffmpeg 報奇怪的錯）
    if (audio) resolveAudioProcessing({ volume: audio.volume ?? vc.defaultVolume, normalize: audio.normalize === true, loudness: audio.loudness ?? vc.loudness });
    voiceBudgetCheck(key, vc);
    const sent = await sendVoiceV2(key, resolved.path, { guard: true, audit: true, audio });
    voiceBudgetCommit(key);
    recordVoiceSentV2(key, sent, label);
    log(`[voice] ${key} 已發送語音 ${path.basename(resolved.path)} (${sent.detail}, messageId=${sent.messageId ?? '?'})`);
    appendActivity(`${key} [voice] 發送語音 ${path.basename(resolved.path)} (${sent.detail})`);
    let readbackText = null;
    const wantReadback = readback === true;
    if (wantReadback && sent.messageId) {
      try {
        const httpUrl = String(cfg.snowluma?.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
        const res = await fetch(`${httpUrl}/fetch_ptt_text`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(cfg.snowluma?.accessToken ? { authorization: `Bearer ${cfg.snowluma.accessToken}` } : {})
          },
          body: JSON.stringify({ message_id: String(sent.messageId) }),
          signal: AbortSignal.timeout(30000)
        });
        const body = await res.json().catch(() => ({}));
        if (res.ok && body.status === 'ok' && body.retcode === 0) readbackText = body.data?.text ?? '';
      } catch (error) {
        log(`[voice] 語音轉寫回讀失敗（不影響已發送）：${error?.message ?? error}`);
      }
    }
    // 默認做「回讀到 record 段」的落地校驗；轉寫按需（自己發的語音通常沒有轉寫）。
    const wantVerify = verify === true || (verify !== false && vc.autoReadback);
    const verification = wantVerify ? await verifyVoiceMessageSent(sent.messageId) : null;
    return { ...sent, key, file: resolved.path, via: resolved.via, verification, readback: readbackText };
  }

  // 發送一個收藏表情（按 emoji_id/url/md5 解析，發圖片段）。
  async function sendStickerV2(key, stickerRef, options = {}) {
    const assertSendAllowed = captureSendGuard(key, { ai: true, explicitAllow: true });
    // 發送前強制同步一次，確保“剛新增的表情能立即用、剛刪除的表情不會繼續發”。
    const synced = await syncStickerLibrary(true);
    const entry = findSticker(synced?.entries ?? stickerEntries, stickerRef);
    if (!entry) throw new Error(`找不到表情 ${stickerRef}，請先用 qq_list_stickers 獲取有效 id`);
    const url = entry.url;
    if (!url) throw new Error(`表情 ${entry.id} 沒有可發送的圖片地址`);
    const [kind, id] = key.split(':');
    const segments = [];
    const replyToMessageId = options.replyToMessageId;
    const atUserId = options.atUserId;
    // 仿真常識：一條消息只能是一張表情，不能在同一氣泡裡附帶文字說明。
    // 想說的話請用 qq_send_message / qq_reply 作為單獨氣泡發送。
    if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '') {
      const rid = String(replyToMessageId).trim();
      if (!/^-?[1-9]\d*$/.test(rid)) throw new Error('replyToMessageId 必須是非零整數（消息 id 可能為負數）');
      segments.push({ type: 'reply', data: { id: rid } });
    }
    if (atUserId !== undefined && atUserId !== null && String(atUserId).trim() !== '') {
      const at = String(atUserId).trim();
      if (!/^\d+$/.test(at)) throw new Error('atUserId 必須是正整數 QQ 號，且不能為 all');
      segments.push({ type: 'at', data: { qq: at } });
    }
    // 在橋接內完成帶 DNS 固定、逐跳校驗和大小限制的下載；不能把 URL 交給網關重新抓取。
    let image;
    try {
      image = await safeFetchBuffer(url, MAX_MEDIA_BYTES, { allowPorts: MEDIA_FETCH_ALLOW_PORTS });
    } catch (error) {
      throw new Error(`表情 ${entry.id} 的圖片下載失敗（QQ CDN 網絡異常或地址已失效）：${error?.message ?? error}`);
    }
    segments.push({ type: 'image', data: { file: 'base64://' + image.buffer.toString('base64') } });
    const action = kind === 'private' ? 'send_private_msg' : 'send_group_msg';
    const params = kind === 'private' ? { user_id: Number(id), message: segments } : { group_id: Number(id), message: segments };
    const httpUrl = String(cfg.snowluma?.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
    // 與文本發送共用**同一會話**的發送鏈，保證“先文字後表情”的真人順序不被併發工具調用打亂。
    let sendResolve;
    let sendReject;
    const sendResult = new Promise((resolve, reject) => {
      sendResolve = resolve;
      sendReject = reject;
    });
    // 同語音：必須局部聲明，否則嚴格模式下 ReferenceError（見上方註釋）。
    let sendChain = sendChainFor(key).then(async () => {
      try {
        // 真人發表情前通常會有短暫停頓，避免“文字剛發完表情立刻跟上”的機械感。
        await sleep(randInt(800, 2000));
        assertSendAllowed();
        const res = await fetch(`${httpUrl}/${action}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(cfg.snowluma?.accessToken ? { authorization: `Bearer ${cfg.snowluma.accessToken}` } : {})
          },
          body: JSON.stringify(params),
          signal: AbortSignal.timeout(15000)
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok || body.status !== 'ok' || body.retcode !== 0) {
          const hint = res.status === 426 ? '（HTTP 426：snowluma.httpUrl 可能指向了 WebSocket 端口，請檢查 config.json 的 snowluma.httpUrl 是否為 OneBot HTTP API 地址）' : '';
          throw new Error(`OneBot ${action} 失敗: ${body.wording || body.retcode || res.status}${hint}`);
        }
        sendResolve(body.data);
      } catch (error) {
        sendReject(error);
      }
    });
    rememberSendChain(key, sendChain);
    const data = await sendResult;
    // 更新本地使用統計
    const updated = markStickerUsed(stickerEntries, entry.id, 'sticker');
    stickerEntries = updated.entries;
    saveStickerStoreSafe();
    return { entry: stickerForScope(updated.entry, key), messageId: data?.message_id ?? null };
  }

  // 更新本地 AI 認知（含義/標籤/用法）。
  function applyStickerNoteV2(stickerId, note, tags, usage, currentKey = '') {
    const patch = {};
    if (note !== undefined && note !== null) patch.note = String(note);
    if (tags !== undefined && tags !== null) patch.tags = Array.isArray(tags) ? tags.map(String) : String(tags).split(/[,，\s]+/);
    if (usage !== undefined && usage !== null) patch.usage = String(usage);
    // 備註歸屬到寫它的那個會話：備註內容常帶群號/人名/話題，不該出現在別的會話的提示詞裡。
    // 控制臺（無會話上下文）寫下的備註保持全局。
    if (currentKey) {
      const scope = canonicalV2Key(currentKey);
      // key 不合法時保持原歸屬；退回 'global' 等於把私有備註廣播給所有會話（fail-open）。
      if (scope) patch.noteScope = scope;
    }
    const updated = applyStickerNote(stickerEntries, stickerId, patch);
    if (!updated.entry) return null;
    stickerEntries = updated.entries;
    saveStickerStoreSafe();
    return updated.entry;
  }

  // 修改 QQ 賬號裡的收藏表情備註（modify_custom_face），並同步本地 desc。
  async function setStickerRemarkV2(stickerId, remark) {
    const synced = await syncStickerLibrary(false);
    const entry = findSticker(synced?.entries ?? stickerEntries, stickerId);
    if (!entry) throw new Error(`找不到表情 ${stickerId}，請先用 qq_list_stickers 獲取有效 id`);
    const cleanRemark = String(remark ?? '').trim().slice(0, 50);
    const response = await bot.request('modify_custom_face', { emoji_id: entry.id, desc: cleanRemark });
    if (!response || response.status !== 'ok' || response.retcode !== 0) {
      throw new Error(`modify_custom_face 失敗: ${response?.wording || response?.retcode || 'unknown'}`);
    }
    const updated = applyStickerNote(stickerEntries, entry.id, {});
    // 直接改 desc（保留本地認知）
    const idx = (updated.entries || []).findIndex((e) => e.id === entry.id);
    if (idx >= 0) {
      updated.entries[idx] = { ...updated.entries[idx], desc: cleanRemark, updatedAt: new Date().toISOString() };
    }
    stickerEntries = updated.entries;
    saveStickerStoreSafe();
    return stickerEntries.find((e) => e.id === entry.id) || null;
  }

  // 收藏聊天裡的一張表情（add_custom_face），並按 AI 看到的含義寫簡短備註（modify_custom_face）。
  async function collectStickerV2(key, messageRef, remark) {
    const assertSendAllowed = captureSendGuard(key, { ai: true });
    const st = getSocialV2State(key);
    const found = (st.recentMessages || []).find((m) => m && (String(m.seq) === String(messageRef) || (m.messageId && String(m.messageId) === String(messageRef))));
    if (!found) throw new Error('找不到這條消息，請確認 messageId/seq 有效且屬於當前會話');
    if (found.isSelf) throw new Error('不能收藏自己發的表情，只能收藏群友發的');
    const mediaList = Array.isArray(found.media) ? found.media : [];
    if (!mediaList.length) throw new Error('這條消息沒有可收藏的圖片/表情');
    const media = mediaList[0];
    let file = '';
    if (media?.kind === 'image') {
      // 優先取圖片字節轉 base64，避免 SnowLuma 直接下載聊天圖片 URL 失敗（帶簽名/防盜鏈）。
      // 嚴禁把消息裡的原始 media.url / media.file 直接交給 OneBot 去下載：那會繞過 SSRF/本地文件防護。
      const img = await fetchOneBotImage(media);
      if (img?.buffer) {
        file = 'base64://' + img.buffer.toString('base64');
      } else {
        throw new Error('無法安全獲取該圖片字節，已拒絕收藏');
      }
    } else if (media?.kind === 'face') {
      const face = await fetchFaceMedia(media);
      if (face?.buffer) file = 'base64://' + face.buffer.toString('base64');
    }
    if (!file) throw new Error('無法獲取該表情的圖片源');
    assertSendAllowed();
    const addRes = await bot.request('add_custom_face', { file });
    if (!addRes || addRes.status !== 'ok' || addRes.retcode !== 0) {
      throw new Error(`add_custom_face 失敗: ${addRes?.wording || addRes?.retcode || 'unknown'}`);
    }
    const emojiId = String(addRes.data?.emoji_id || '');
    if (!emojiId) throw new Error('add_custom_face 未返回 emoji_id');
    const maxRemarkChars = Math.max(1, Number(cfg.socialV2?.sticker?.collect?.maxRemarkChars) || 20);
    const cleanRemark = String(remark ?? '').trim().slice(0, maxRemarkChars);
    if (cleanRemark) {
      assertSendAllowed();
      const modRes = await bot.request('modify_custom_face', { emoji_id: emojiId, desc: cleanRemark });
      if (!modRes || modRes.status !== 'ok' || modRes.retcode !== 0) {
        log(`[sticker] 收藏成功但備註失敗 ${emojiId}: ${modRes?.wording || modRes?.retcode || 'unknown'}`);
      }
    }
    // 強制刷新本地庫，讓剛收藏的表情立即可用。
    const synced = await syncStickerLibrary(true);
    const entry = findSticker(synced?.entries ?? stickerEntries, emojiId);
    return { emojiId, entry: stickerForScope(entry, key), remark: cleanRemark };
  }

  function saveSlangStore() {
    if (!slangStoreWritable) {
      log('⚠️ 黑話庫處於只讀降級狀態（啟動時加載失敗），本次改動不落盤');
      return;
    }
    try {
      const result = saveSlang(SLANG_FILE, slangEntries);
      if (result?.dropped > 0) {
        slangEntries = result.entries;
        log(`黑話庫超過 ${SLANG_MAX_ENTRIES} 條上限，已按「已確認優先」丟棄 ${result.dropped} 條最不活躍的詞條`);
      }
    } catch (error) { log('保存黑話庫失敗:', error?.message ?? error); }
  }

  function queueSlangTask(fn) {
    slangTaskChain = slangTaskChain.then(fn).catch((error) => log('黑話學習任務異常:', error?.message ?? error));
    return slangTaskChain;
  }

  async function ensureSlangLearnerSession(scope = 'global') {
    const learnerScope = normalizeSlangScope(scope);
    const preset = resolvePresetName(cfg.slang?.learnerPreset || cfg.agentPreset, { strict: true });
    if (!preset) throw new Error('黑話學習缺少已驗證的安全 preset，拒絕創建或複用會話');
    const saved = readJsonSafe(SLANG_SESSION_FILE, null);
    // 舊記錄沒有 preset 元數據，無法證明其權限，必須重新創建。
    if (saved?.preset !== preset || saved?.scope !== learnerScope) {
      const oldId = slangLearnerSessionId || saved?.sessionId;
      invalidateSlangLearnerSession();
      if (oldId) {
        if (!learnerWaiters.has(oldId) && !learnerCollectors.has(oldId)) api.events.forget?.(String(oldId));
        stopRetiredSessionWork(String(oldId), 'slang');
      }
    }
    if (slangLearnerSessionId) {
      learnerSessions.add(slangLearnerSessionId);
      api.events.follow(slangLearnerSessionId);
      return slangLearnerSessionId;
    }
    if (saved?.sessionId && saved.preset === preset && saved.scope === learnerScope) {
      slangLearnerSessionId = String(saved.sessionId);
      learnerSessions.add(slangLearnerSessionId);
      api.events.follow(slangLearnerSessionId);
      await ensureChatModel(slangLearnerSessionId);
      return slangLearnerSessionId;
    }
    const dir = path.join(STATE_DIR, 'slang-agent');
    fs.mkdirSync(dir, { recursive: true });
    const wsValue = unwrap(await api.workspace.create({ path: dir }), 'slang workspace.create');
    const workspaceTitle = cfg.slang?.workspaceTitle || 'QQ 黑話學習';
    if (wsValue.created && workspaceTitle) {
      try { await api.workspace.rename({ workspaceId: wsValue.workspace.workspaceId, title: workspaceTitle }); } catch {}
    }
    const params = { workspaceId: wsValue.workspace.workspaceId };
    params.agentPreset = preset;
    const value = unwrap(await api.sessions.create(params), 'slang session.create');
    slangLearnerSessionId = value.sessionId;
    learnerSessions.add(slangLearnerSessionId);
    api.events.follow(slangLearnerSessionId);
    await ensureChatModel(slangLearnerSessionId);
    fs.mkdirSync(STATE_DIR, { recursive: true });
    atomicWriteJson(SLANG_SESSION_FILE, { sessionId: slangLearnerSessionId, preset, scope: learnerScope });
    log(`黑話學習會話已創建：${slangLearnerSessionId}`);
    return slangLearnerSessionId;
  }

  function invalidateSlangLearnerSession() {
    // 如果在途任務仍在使用舊會話，先保留 learnerSessions 以便事件繼續被消費；
    // 沒有等待/收集中的舊會話才從集合移除。
    const oldId = slangLearnerSessionId;
    slangLearnerSessionId = null;
    if (oldId && !learnerWaiters.has(oldId) && !learnerCollectors.has(oldId)) {
      learnerSessions.delete(oldId);
      api.events.forget?.(oldId);
      modelAppliedSessions.delete(oldId);
    }
    try { fs.unlinkSync(SLANG_SESSION_FILE); } catch {}
  }

  function waitLearnerTurn(sessionId, timeoutMs = 120000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const arr = learnerWaiters.get(sessionId) ?? [];
        const idx = arr.findIndex((w) => w.timer === timer);
        if (idx >= 0) arr.splice(idx, 1);
        if (arr.length === 0) learnerWaiters.delete(sessionId);
        reject(new Error(`等待學習會話 turn 超時(${timeoutMs}ms)`));
      }, timeoutMs);
      const waiter = { resolve, reject, timer };
      const arr = learnerWaiters.get(sessionId) ?? [];
      arr.push(waiter);
      learnerWaiters.set(sessionId, arr);
    });
  }

  async function runSlangExtraction(key) {
    if (cfg.slang?.enabled === false) return;
    if (!dshReady) return;
    const messages = slangWindows.get(key) ?? [];
    const min = Math.max(1, Number(cfg.slang?.extractMinMessages ?? 10));
    if (messages.length < min) return;

    let sessionId;
    try {
      sessionId = await ensureSlangLearnerSession(key);
    } catch (error) {
      log(`黑話學習會話創建失敗 (${key}):`, error?.message ?? error);
      return;
    }

    const promptText = buildExtractionPrompt(messages);
    try {
      const accepted = await api.sessions.prompt({ sessionId, mode: 'queue', content: [{ type: 'text', text: promptText }] });
      if (!accepted.result.ok) {
        log(`黑話提取被拒 (${key}): ${accepted.result.error.code}: ${accepted.result.error.message}`);
        return;
      }
      const output = await waitLearnerTurn(sessionId);
      const items = parseExtractionJson(output);
      if (!items.length) {
        log(`黑話提取：${key} 未發現候選`);
        const win = slangWindows.get(key) ?? [];
        slangWindows.set(key, win.slice(messages.length));
        return;
      }
      let added = 0;
      let updated = 0;
      const researchCandidates = [];
      const thresholds = Array.isArray(cfg.slang?.inferenceThresholds) ? cfg.slang.inferenceThresholds.map(Number).filter(Boolean) : [2, 4, 8];
      const seenContents = new Set();
      for (const item of items) {
        if (seenContents.has(item.content)) continue;
        seenContents.add(item.content);
        const idx = Number(item.source_id) - 1;
        const src = Number.isInteger(idx) && idx >= 0 && idx < messages.length ? messages[idx] : null;
        const evidence = src ? [{ key, sender: src.sender, text: src.text, time: src.time }] : [];
        const result = upsertSlangEntry(slangEntries, item.content, { evidence, countIncrement: 1, scope: canonicalV2Key(key) || 'global' });
        if (result.created) added += 1; else updated += 1;
        if (result.entry && result.entry.status === SLANG_STATUS.CANDIDATE && thresholds.includes(result.entry.count) && result.entry.count > result.entry.lastInferenceCount) {
          researchCandidates.push(result.entry);
        }
      }
      const win = slangWindows.get(key) ?? [];
      slangWindows.set(key, win.slice(messages.length));
      saveSlangStore();
      log(`黑話提取：${key} 新增 ${added} 條，更新 ${updated} 條`);
      if (researchCandidates.length && cfg.slang?.autoResearch !== false) {
        queueSlangTask(() => runSlangResearch(researchCandidates));
      }
    } catch (error) {
      if (/會話|session|not found|404/i.test(String(error?.message ?? error))) {
        invalidateSlangLearnerSession();
      }
      log(`黑話提取失敗 (${key}):`, error?.message ?? error);
    }
  }

  async function runSlangResearch(candidates) {
    if (!candidates || !candidates.length) return;
    if (cfg.slang?.enabled === false) return;
    if (!dshReady) return;
    // Keep evidence and model history inside one conversation boundary, even when
    // the console requests research for candidates from several conversations.
    const batches = new Map();
    for (const entry of candidates) {
      if (!entry) continue;
      const scope = normalizeSlangScope(entry.scope);
      if (!batches.has(scope)) batches.set(scope, []);
      batches.get(scope).push(entry);
    }
    if (batches.size > 1) {
      for (const batch of batches.values()) await runSlangResearch(batch);
      return;
    }
    // 過濾掉已經在研究隊列裡的候選，避免同一批被重複排隊研究。
    const targets = candidates.filter((e) => e && !slangResearchingIds.has(e.id));
    if (!targets.length) return;
    for (const e of targets) slangResearchingIds.add(e.id);
    let sessionId;
    try {
      sessionId = await ensureSlangLearnerSession(targets[0].scope);
    } catch (error) {
      for (const e of targets) slangResearchingIds.delete(e.id);
      log('黑話研究會話創建失敗:', error?.message ?? error);
      return;
    }
    const promptText = buildResearchPrompt(targets);
    try {
      const accepted = await api.sessions.prompt({ sessionId, mode: 'queue', content: [{ type: 'text', text: promptText }] });
      if (!accepted.result.ok) {
        log(`黑話研究被拒: ${accepted.result.error.code}: ${accepted.result.error.message}`);
        return;
      }
      const output = await waitLearnerTurn(sessionId);
      const results = parseResearchJson(output);
      for (const r of results) {
        const target = targets.find((e) => e.content === r.content);
        const entry = target && slangEntries.find((e) => e.id === target.id
          && normalizeSlangScope(e.scope) === normalizeSlangScope(target.scope));
        if (!entry) continue;
        // 只有明確確認（confirmed: true）的結果才寫入解釋字段；
        // 不確定/未確認的結果保留原狀，允許後續再次研究。
        if (r.confirmed !== true) {
          log(`黑話研究：${r.content} 未確認，保留候選待後續研究`);
          continue;
        }
        if (r.meaning) entry.meaning = r.meaning;
        if (r.usage) entry.usage = r.usage;
        if (r.example) entry.example = r.example;
        if (r.risk) entry.risk = r.risk;
        if (Array.isArray(r.sources) && r.sources.length) entry.sources = r.sources.map((s) => String(s ?? '').trim()).filter(Boolean).slice(0, 10);
        entry.lastInferenceCount = entry.count;
        entry.updatedAt = new Date().toISOString();
      }
      saveSlangStore();
      log(`黑話研究：已更新 ${results.length} 條候選解釋`);
    } catch (error) {
      if (/會話|session|not found|404/i.test(String(error?.message ?? error))) {
        invalidateSlangLearnerSession();
      }
      log('黑話研究失敗:', error?.message ?? error);
    } finally {
      for (const e of targets) slangResearchingIds.delete(e.id);
    }
  }

  function maybeQueueSlangExtraction(key) {
    if (cfg.slang?.enabled === false) return;
    if (!dshReady) return;
    const cooldown = Number(cfg.slang?.extractCooldownMs ?? 300000);
    const last = slangExtractionCooldowns.get(key) ?? 0;
    if (Date.now() - last < cooldown) return;
    const messages = slangWindows.get(key) ?? [];
    const min = Math.max(1, Number(cfg.slang?.extractMinMessages ?? 10));
    if (messages.length < min) return;
    slangExtractionCooldowns.set(key, Date.now());
    queueSlangTask(() => runSlangExtraction(key));
  }

  // 黑話學習素材入口：群聊普通消息進入滾動窗口（命令/角色控制語不學；
  // 只學當前消息自己的文字，不學引用原文）。一代/二代共用。
  function feedSlangWindow(key, sender, plainContent) {
    if (cfg.slang?.enabled === false) return;
    if (!key || !plainContent || typeof plainContent !== 'string') return;
    const text = plainContent.trim();
    if (!text || text.startsWith('/')) return;
    if (/進入角色扮演|退出角色扮演|切換角色|設置角色|改角色|換角色|關閉角色扮演|開啟角色扮演/.test(text)) return;
    if (!slangWindows.has(key)) slangWindows.set(key, []);
    const win = slangWindows.get(key);
    win.push({ sender: String(sender || '未知'), text: truncateText(text, 200), time: Date.now() });
    if (win.length > 80) win.splice(0, win.length - 80);
    maybeQueueSlangExtraction(key);
  }

  // AI 提交黑話候選的限頻：防止單個會話在短時間內刷大量候選。
  function allowSlangSubmit(key) {
    const now = Date.now();
    const arr = (slangSubmitTimes.get(key) ?? []).filter((t) => now - t < 60 * 60 * 1000);
    const recentMinute = arr.filter((t) => now - t < 60 * 1000).length;
    const MAX_PER_MINUTE = 2;
    const MAX_PER_HOUR = 10;
    if (recentMinute >= MAX_PER_MINUTE || arr.length >= MAX_PER_HOUR) return false;
    arr.push(now);
    slangSubmitTimes.set(key, arr);
    return true;
  }

  // 返回給 AI 的“公開黑話條目”（只含安全展示字段，不洩露內部字段）。
  //
  // 刻意**不含 evidence**：證據行的形狀是 `{ key, sender, text, time }`，
  // 其中 text 是提交該詞條的那個會話裡的消息片段、key 是那個會話的名字。
  // 黑話庫是全群共享的，帶上 evidence 就等於讓 A 群的 AI 讀到 B 群的會話名和原話。
  // 控制臺要證據走 `GET /api/slang`（原始條目，含 evidence，僅控制臺可達）。
  function publicSlangEntry(e) {
    return {
      id: e?.id ?? '',
      content: e?.content ?? '',
      meaning: e?.meaning ?? '',
      usage: e?.usage ?? '',
      example: e?.example ?? '',
      risk: e?.risk ?? '',
      status: e?.status ?? SLANG_STATUS.CANDIDATE,
      source: e?.source ?? 'ai',
      count: Number(e?.count) || 0,
      updatedAt: e?.updatedAt ?? ''
    };
  }

  // 已確認黑話的公開列表（按出現次數排序，最多 injectMax 條）。
  function confirmedSlangListV2(currentKey) {
    const max = Math.max(1, Math.min(30, Number(cfg.slang?.injectMax) || 8));
    return slangEntries
      .filter((e) => e.status === SLANG_STATUS.CONFIRMED && e.content && e.meaning && slangScopeVisible(e.scope, currentKey))
      .sort((a, b) => (Number(b.count) || 0) - (Number(a.count) || 0))
      .slice(0, max)
      .map(publicSlangEntry);
  }

  function withSlangContext(promptText, currentKey = '') {
    const now = new Date();
    const timeLine = `【當前時間】${now.toLocaleString('zh-CN', { hour12: false })}（${Intl.DateTimeFormat().resolvedOptions().timeZone}）`;
    const parts = [timeLine];
    if (currentMode === 'closed-agent' && currentKey === `private:${String(cfg.ownerQQ ?? '')}`) {
      const st = getSocialV2State(currentKey);
      parts.push(`【私聊媒體工具】key="${currentKey}"；【會話令牌】${st.agentToken}。查看或發送收藏表情時必須帶上此 key 和 token；僅限當前管理員私聊。`);
    }
    if (cfg.slang?.enabled !== false) {
      const block = buildSlangContext(slangEntries, cfg.slang?.injectMax ?? 8, currentKey);
      if (block) parts.push(block);
    }
    return parts.join('\n\n') + '\n\n' + promptText;
  }

  if (!cfg.allow.private.length && !cfg.allow.groups.length && cfg.allowAllWhenEmpty) {
    log('⚠️  白名單為空且 allowAllWhenEmpty=true：將轉發所有私聊/群聊消息給 agent');
  } else if (!cfg.allow.private.length && !cfg.allow.groups.length) {
    // 否則這是一個「靜默無響應」陷阱：消息全被丟棄，用戶只看到 QQ 上毫無反應。
    log(`⚠️  白名單為空且 allowAllWhenEmpty=false：不會響應任何 QQ 消息。請在 config.json 填 allow.private / allow.groups，或在控制臺 http://127.0.0.1:${cfg.consolePort} 填寫白名單`);
  }
  // 未配置管理員 QQ 時，一串功能會「靜默失靈」：審批永遠無法被回答（agent 一直等到超時）、
  // 管理命令全部被拒、封閉 agent 模式實際不可達。這裡在啟動日誌裡說清楚，避免排查時誤判。
  if (!cfg.ownerQQ) {
    log('⚠️  未配置 ownerQQ：審批/管理命令/封閉 agent 模式將全部不可用。請在 config.json 或控制臺「訪問與安全」頁填寫管理員 QQ');
  }
  if (cfg.socialV2?.voice?.allowAbsolutePath === true) {
    // 該開關曾經允許 AI 發送語音庫之外的任意本機音頻文件（prompt injection 可用來外發文件）。
    // 現在無論開關如何，AI 通道都只接受語音庫內的文件；這裡提示它已經不再放寬邊界。
    log('ℹ️  socialV2.voice.allowAbsolutePath=true 已不再放寬 AI 通道：AI 發的語音始終只允許來自語音庫（庫外文件請用語音工具/CLI 發送）');
  }

  // DSH 側
  const api = new NodeApiClient(cfg.dsh.baseUrl, undefined, {
    token: cfg.dsh.authToken,
    // true=用戶在 config.json 裡顯式填的；false=從日誌猜的。猜來的不優先於離線鑄造。
    tokenExplicit: cfg.dsh.authTokenExplicit === true,
    header: cfg.dsh.authHeader,
    prefix: cfg.dsh.authPrefix,
    // 默認只允許把 launch token 交給迴環地址；遠程 DSH 需要顯式 opt-in（見 dsh-client.ensureAuth）。
    allowRemote: cfg.dsh.allowRemote === true
  });
  // DSH 的模型目錄 RPC：0.1.5 是 `session/modelCatalog`。**不能走基類門面**
  // `api.sessions.modelCatalog` —— 橋接釘住的 `@deepseek-ai/dsh-host-apiproxy@0.1.1-rc.2`
  // 的 sessions 門面里根本沒有這個方法（只有 `models` → 已下線的 `session/models`），
  // 調用會拋 “api.sessions.modelCatalog is not a function”，讓思考強度檔位靜默退回內置清單。
  // 這裡直接用橋接自己覆寫的 callUnary（它本來就是為「不依賴舊版客戶端域方法」而存在的），
  // 並保留一次 `session/models` 回落以兼容更老的 DSH。
  const modelCatalogErrorLogged = new Set();
  async function fetchModelCatalog() {
    try {
      return await api.callUnary('session.modelCatalog', {});
    } catch (error) {
      const message = String(error?.message ?? error);
      if (!/not.?found|unknown|unsupported|404|invalid server-response/i.test(message)) throw error;
      return api.callUnary('session.models', {});
    }
  }
  const collectors = new Map(); // sessionId -> turn collector
  const sendToolSucceededSessions = new Set(); // sessionId：當前 turn 內 MCP 發送類工具至少成功一次
  const v2TurnStartAt = new Map(); // sessionId -> timestamp：reserved2 turn 開始時間，用於判斷是否“無行動”
  const turnTimeoutTimers = new Map(); // sessionId -> timer：回合超時自動取消（socialV2.turnTimeoutMs）
  const toolCallNames = new Map(); // sessionId -> Map<callId, toolName>：用於結果日誌關聯工具名
  const pendingSendToolCalls = new Map(); // sessionId -> Set<callId>：等待 tool/result 的發送類調用
  // reserved2 防“忘記設置喚醒條件”：key -> 當前是否等待 AI 處理喚醒回合 / 本回合已更新喚醒配置 / 連續未設置次數
  const pendingWakeKeys = new Set();
  // key -> 開始等待的時間戳（帶租約）：正在執行 qq_wait_for_messages 長輪詢的會話，防止同一會話併發掛起。
  // 存時間戳而不是單純放進 Set，是因為 handler 中間任何異常都會跳過 finishWait ——
  // 那樣這個 key 會被永遠 429 掉（DSH 的 fetch 不會主動斷開連接，req 'close' 也不會觸發）。
  const activeWaits = new Map();
  /**
   * 單次等待的租約上限：正常等待最長 = timeout 預算 + 靜默窗口 + 5s 餘量，
   * 這裡給足餘量；超過就認為上一次是異常退出留下的殘留，允許新的等待接管。
   */
  const ACTIVE_WAIT_LEASE_MS = 15 * 60 * 1000;
  /**
   * 回合判忙租約：只要 `turn/start` 的結束信號（turn/end）丟了，會話就會**永久**判忙，
   * 之後所有喚醒只進 pendingWakeReasons、QQ 上表現為「它不理我了」，只能重啟（issue #11/#23/#26/#19）。
   * 正常回合 1~3 分鐘，最長工具調用（DSH 的 toolCallTimeoutMs）≈12 分鐘，15 分鐘足以覆蓋任何
   * **還活著**的回合。過期只是不再判忙：collector 本身保留，真回覆照常 flush，只是允許新喚醒排隊。
   */
  const TURN_BUSY_LEASE_MS = 15 * 60 * 1000;
  // 快照裡恢復出來的「斷線時仍在跑」的回合只保留一小段寬限：它的 turn/end 若真會到，
  // 幾十秒內就到；等不到說明那回合已經死了（DSH 重啟/工具長掛）。繼續按滿租約判忙會讓
  // 會話在每次橋接重啟後卡 15 分鐘，所有 @ 只能排隊 —— 那才是真正的延遲來源（#93）。
  const RESTORED_TURN_GRACE_MS = 45 * 1000;
  const turnLeaseNoted = new Set(); // 租約過期的日誌去重（每個 session 只記一次）
  const pendingWakeLeaseTimers = new Map(); // key -> timeout：防止 accepted 但無 turn/end 的喚醒把 key 永久標記為 busy
  const wakeConfigUpdatedKeys = new Set();
  const markReadCalledKeys = new Set();
  const wakeConfigMissCount = new Map();
  const reverse = new Map(); // sessionId -> conv key
  for (const [key, sessionId] of Object.entries(state.sessions)) reverse.set(sessionId, key);
  // 持久化會話要等當前模式/preset 校驗後才 follow；activate 會恢復其待辦任務。
  const sessionPromises = new Map(); // key -> create promise（防併發重複創建）
  const promptQueues = new Map(); // key -> { queue: [], running: false }：每個 QQ 會話串行投遞 DSH prompt，保證 turn 順序

  // ── 斷線窗口內完成回合的補發遊標 ────────────────────────────────────────────
  //
  // 事件流斷開時 pumpMux 的 finally 會清空 collectors；重連快照只恢復「有 turn/start、
  // 沒有 turn/end」的回合（rebuildInFlightCollector）。如果一個回合在斷線窗口內已經跑完，
  // 快照裡雖然有完整回覆，但不會再有一條 live `turn/end` 來觸發發送 —— 這條回覆會永久
  // 靜默丟失（chat / closed-agent 下表現為「DSH 明明答了，QQ 沒收到」）。
  //
  // 這裡把「最近一次已交付的事件序號」和「已開始但未結束的 turn」持久化到 state/：
  //   · DSH 的 SessionEvent 自帶單調遞增的 `seq`，用它當水位比 turn id 可靠 ——
  //     快照窗口截斷後仍能判斷「窗口裡的回合是不是在遊標之後」；
  //   · live turn/end 在任何發送分支之前推進 deliveredSeq —— 已投遞的回合不會被重放；
  //   · 舊版遊標/無 seq 事件退回 turn id 錨點，保證升級與測試夾具仍可用。
  // 遊標按 sessionId 存；會話退役/重置時清理，文件只保留當前仍有映射的會話。
  const DELIVERY_CURSOR_FILE = path.join(STATE_DIR, 'delivery-cursors.json');
  const deliveryCursors = new Map(); // sessionId -> { deliveredTurn, deliveredSeq, inflightTurn, inflightSeq }
  // 啟動早期 mux 快照可能先於 refreshMode 到達；此時 currentMode 還是初始值 'chat'，
  // 不能拿它判斷是否補發（實際可能是 reserved2，補發會把內部文本當普通回覆發出去）。
  const pendingDeliveryReplays = new Map(); // sessionId -> records[]
  const deliveryLocks = new Map(); // sessionId -> Promise：同一會話的快照補發串行，避免併發重複

  const eventSeq = (value) => {
    if (value === null || value === undefined || value === '') return -1;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : -1;
  };

  /** 同一會話的補發任務排成一條鏈：後到的快照等前一個補發結束，讀到的是已推進的遊標。 */
  function runWithDeliveryLock(sessionId, task) {
    const previous = deliveryLocks.get(sessionId) ?? Promise.resolve();
    const run = previous.catch(() => {}).then(task);
    let tail;
    tail = run.catch(() => {}).finally(() => {
      if (deliveryLocks.get(sessionId) === tail) deliveryLocks.delete(sessionId);
    });
    deliveryLocks.set(sessionId, tail);
    return run;
  }

  function loadDeliveryCursors() {
    const raw = readJsonSafe(DELIVERY_CURSOR_FILE, null);
    const sessions = raw?.sessions;
    if (!sessions || typeof sessions !== 'object' || Array.isArray(sessions)) return;
    for (const [sessionId, value] of Object.entries(sessions)) {
      if (!sessionId || !value || typeof value !== 'object') continue;
      const deliveredTurn = typeof value.deliveredTurn === 'string' ? value.deliveredTurn : '';
      const inflightTurn = typeof value.inflightTurn === 'string' ? value.inflightTurn : '';
      const deliveredSeq = eventSeq(value.deliveredSeq);
      const inflightSeq = eventSeq(value.inflightSeq);
      if (deliveredTurn || inflightTurn || deliveredSeq >= 0 || inflightSeq >= 0) {
        deliveryCursors.set(sessionId, { deliveredTurn, deliveredSeq, inflightTurn, inflightSeq });
      }
    }
  }

  function saveDeliveryCursors() {
    const sessions = {};
    for (const [sessionId, value] of deliveryCursors) {
      if (!reverse.has(sessionId)) continue;
      if (!value?.deliveredTurn && !value?.inflightTurn && !(value?.deliveredSeq >= 0) && !(value?.inflightSeq >= 0)) continue;
      sessions[sessionId] = {
        ...(value.deliveredTurn ? { deliveredTurn: value.deliveredTurn } : {}),
        ...(value.deliveredSeq >= 0 ? { deliveredSeq: value.deliveredSeq } : {}),
        ...(value.inflightTurn ? { inflightTurn: value.inflightTurn } : {}),
        ...(value.inflightSeq >= 0 ? { inflightSeq: value.inflightSeq } : {})
      };
    }
    try {
      atomicWriteJson(DELIVERY_CURSOR_FILE, { version: 1, sessions });
    } catch (error) {
      // 寫不進去只影響「極端時可能重複補發一次」，不能影響主鏈路。
      log(`交付遊標寫入失敗（重連補發可能重複一次）：${error?.message ?? error}`);
    }
  }

  function markTurnStarted(sessionId, turn, seq) {
    if (!sessionId || !turn) return;
    const value = String(turn);
    const seqValue = eventSeq(seq);
    const current = deliveryCursors.get(sessionId) ?? { deliveredTurn: '', deliveredSeq: -1, inflightTurn: '', inflightSeq: -1 };
    if (current.inflightTurn === value && current.inflightSeq === seqValue) return;
    current.inflightTurn = value;
    if (seqValue >= 0) current.inflightSeq = seqValue;
    deliveryCursors.set(sessionId, current);
    saveDeliveryCursors();
  }

  function markTurnDelivered(sessionId, turn, seq) {
    if (!sessionId || !turn) return;
    const value = String(turn);
    const seqValue = eventSeq(seq);
    const current = deliveryCursors.get(sessionId) ?? { deliveredTurn: '', deliveredSeq: -1, inflightTurn: '', inflightSeq: -1 };
    const currentSeq = eventSeq(current.deliveredSeq);
    const nextSeq = Math.max(currentSeq, seqValue);
    // 遲到補發（seq 更小）不能把 deliveredTurn 改回更舊的回合；水位只取 max。
    const advanceTurn = currentSeq < 0 || seqValue >= currentSeq;
    const changed = (advanceTurn && current.deliveredTurn !== value)
      || nextSeq !== currentSeq
      || (current.inflightTurn === value);
    if (!changed) return;
    if (advanceTurn) current.deliveredTurn = value;
    current.deliveredSeq = nextSeq;
    if (current.inflightTurn === value) current.inflightTurn = '';
    deliveryCursors.set(sessionId, current);
    saveDeliveryCursors();
  }

  function forgetDeliveryCursor(sessionId) {
    if (!sessionId || !deliveryCursors.delete(sessionId)) return;
    saveDeliveryCursors();
  }

  loadDeliveryCursors();

  /**
   * 從快照 records 重建「已完成回合」：按 turn/start → assistant/message → turn/end 摺疊，
   * 並記錄該回合裡是否成功調用過 QQ 發送類 MCP 工具（那種回合已由工具發出，不能再補發）。
   * 只認有 turn/end 的回合；開放回合交給 rebuildInFlightCollector。
   */
  function completedTurnsFromRecords(records) {
    if (!Array.isArray(records) || records.length === 0) return [];
    const turns = [];
    const callNames = new Map();
    let current = null;
    for (const entry of records) {
      const event = entry?.type === 'event' ? entry.event : entry;
      if (!event || typeof event !== 'object') continue;
      const seq = eventSeq(entry?.seq ?? event.seq);
      if (event.type === 'turn/start') {
        const turn = String(event.data?.turn ?? '');
        current = turn
          ? { turn, text: '', reasonKind: '', sendToolSucceeded: false, maxSeq: seq, endSeq: -1 }
          : null;
        if (current) turns.push(current);
        callNames.clear();
        continue;
      }
      if (!current) continue;
      if (seq >= 0) current.maxSeq = Math.max(current.maxSeq, seq);
      if (event.type === 'assistant/message') {
        if (String(event.data?.turn ?? '') !== current.turn) continue;
        for (const block of event.data?.message?.content ?? []) {
          if (block?.type === 'text' && typeof block.text === 'string') current.text += block.text;
        }
      } else if (event.type === 'tool/call') {
        const callId = event.data?.callId;
        if (callId != null) callNames.set(String(callId), String(event.data?.name ?? ''));
      } else if (event.type === 'tool/result') {
        const callId = event.data?.message?.source?.callId;
        const toolName = callId != null ? callNames.get(String(callId)) ?? '' : '';
        const resultBlock = event.data?.message?.content?.[0];
        const isError = event.data?.message?.isError === true || resultBlock?.isError === true;
        if (!isError && isSendToolName(toolName)) current.sendToolSucceeded = true;
        if (callId != null) callNames.delete(String(callId));
      } else if (event.type === 'turn/end') {
        if (String(event.data?.turn ?? '') !== current.turn) continue;
        current.reasonKind = String(event.data?.reason?.kind ?? '');
        current.endSeq = Math.max(current.maxSeq, seq);
        current = null;
        callNames.clear();
      }
    }
    return turns.filter((turn) => turn.reasonKind);
  }

  /**
   * 補發重連快照裡「斷線期間已經完成、但沒有走到 live turn/end」的回覆。
   * 只在 chat / closed-agent 啟用：reserved2 的文本由 AI 自己用工具發送，
   * reserved 代仿真有獨立的靜默/退場語義，不能把內部輸出當普通回覆補發。
   */
  async function replayCompletedTurns(sessionId, records) {
    if (currentMode !== 'chat' && currentMode !== 'closed-agent') return;
    const key = reverse.get(sessionId);
    if (!key || !isCurrentSession(key, sessionId)) return;
    const completed = completedTurnsFromRecords(records);
    if (completed.length === 0) return;

    const cursor = deliveryCursors.get(sessionId);
    const watermark = cursor && cursor.deliveredSeq >= 0 ? cursor.deliveredSeq : null;
    const hasAllSeqs = completed.every((turn) => turn.endSeq >= 0);
    let missed = null;
    if (watermark != null && hasAllSeqs) {
      // 首選 seq 水位：即使舊遊標已經掉出快照窗口，窗口內 endSeq > 水位的回合仍然是新的。
      missed = completed.filter((turn) => turn.endSeq > watermark);
    } else {
      // 舊版遊標（或事件沒有 seq）：退回 turn id 錨點。
      if (cursor?.deliveredTurn) {
        const index = completed.findIndex((turn) => turn.turn === cursor.deliveredTurn);
        if (index >= 0) missed = completed.slice(index + 1);
      }
      // 已交付錨點不在窗口內時，仍可用「已開始但未結束」的回合兜底（首輪崩潰/窗口截斷）。
      if (missed == null && (cursor?.inflightTurn || cursor?.inflightSeq >= 0)) {
        if (cursor.inflightTurn) {
          const index = completed.findIndex((turn) => turn.turn === cursor.inflightTurn);
          if (index >= 0) missed = completed.slice(index);
        }
        if (!missed && cursor.inflightSeq >= 0 && hasAllSeqs) {
          missed = completed.filter((turn) => turn.endSeq >= cursor.inflightSeq);
        }
      }
    }
    if (missed == null) {
      // 沒有任何錨點 = 升級前就存在、無法證明哪條還沒交付的歷史。絕不整窗重發；
      // 把遊標推進到窗口裡最後一個已完成回合，後續快照就不會反覆掃描這段歷史。
      if (!cursor?.deliveredTurn && watermark == null) {
        const last = completed[completed.length - 1];
        markTurnDelivered(sessionId, last.turn, last.endSeq);
        log(`重連快照：初始化 ${key} 的交付遊標（跳過窗口內 ${completed.length} 個歷史回合）`);
      }
      return;
    }

    for (const turn of missed) {
      if (turn.reasonKind !== 'completed' || !turn.text.trim()) {
        markTurnDelivered(sessionId, turn.turn, turn.endSeq);
        continue;
      }
      const plain = mdToPlain(turn.text);
      if (!plain.trim() || isSilentMarker(plain)) {
        if (isSilentMarker(plain)) log(`重連補發跳過 ${key} turn ${turn.turn}：模型選擇了靜默標記`);
        markTurnDelivered(sessionId, turn.turn, turn.endSeq);
        continue;
      }
      if (turn.sendToolSucceeded) {
        log(`重連補發跳過 ${key} turn ${turn.turn}：該回合已通過 MCP 發送工具發出`);
        markTurnDelivered(sessionId, turn.turn, turn.endSeq);
        continue;
      }
      if (shouldBlockSilentReply(key)) {
        log(`靜默模式，重連補發跳過在途回覆 (${key})`);
        markTurnDelivered(sessionId, turn.turn, turn.endSeq);
        continue;
      }
      if (shouldAuditKey(key) && (SENSITIVE_RE.test(plain) || hasKnownTokenFragment(plain))) {
        log(`⚠️ 斷線期間的回覆被安全策略攔截 (${key})，未補發`);
        appendActivity(`${key} 斷線期間 agent 回覆被攔截（疑似敏感信息/會話令牌）`);
        markTurnDelivered(sessionId, turn.turn, turn.endSeq);
        continue;
      }
      log(`重連補發斷線期間完成的回覆 (${key}, turn ${turn.turn}, seq ${turn.endSeq}, ${plain.length} 字)`);
      await sendToQQ(key, plain, { ai: true });
      if (!lastSendSucceeded(key)) {
        log(`重連補發發送失敗，保留遊標以便下次重連重試 (${key}, turn ${turn.turn})`);
        return;
      }
      appendActivity(`${key} 重連補發 agent 回覆：${plain.slice(0, 80)}${plain.length > 80 ? '…' : ''}`);
      markTurnDelivered(sessionId, turn.turn, turn.endSeq);
    }
  }

  async function handleSessionSnapshot(sessionId, snapshot) {
    recordSessionSnapshot(sessionId, snapshot);
    const records = snapshot?.records;
    if (!modeKnown) {
      // 模式尚未確定：先暫存，等 refreshMode() 給出真實模式後再判斷（見 replayDeferredDeliveries）。
      if (Array.isArray(records) && records.length > 0) pendingDeliveryReplays.set(sessionId, records);
      return;
    }
    try {
      await runWithDeliveryLock(sessionId, () => replayCompletedTurns(sessionId, records));
    } catch (error) {
      // 補發失敗不能把 DSH 事件流打斷（否則重連風暴會放大成持續掉線）。
      log(`重連補發快照失敗 ${sessionId}: ${error?.message ?? error}`);
    }
  }

  async function replayDeferredDeliveries() {
    if (!modeKnown || pendingDeliveryReplays.size === 0) return;
    const pending = [...pendingDeliveryReplays.entries()];
    pendingDeliveryReplays.clear();
    for (const [sessionId, records] of pending) {
      try {
        await runWithDeliveryLock(sessionId, () => replayCompletedTurns(sessionId, records));
      } catch (error) {
        log(`暫存快照補發失敗 ${sessionId}: ${error?.message ?? error}`);
      }
    }
  }

  // ── Token 用量賬本（控制臺「令牌與花費」） ───────────────────────────────
  // 權威總量取 DSH 的 tokenUsage 投影（整條會話日誌累計，含橋接啟動前的歷史），
  // 逐輪明細由 assistant/message 的 usage 摺疊而來；花費在讀取時按價目表折算。
  const priceTable = resolvePriceTable(cfg.pricing);
  const tokenLedger = createTokenLedger({
    file: TOKEN_USAGE_FILE,
    log: (...args) => log(...args),
    priceTable,
    // 會話 → QQ 會話歸屬：學習會話單獨記賬，其餘未知會話歸入「未歸屬」。
    resolveKey: (sessionId) => reverse.get(sessionId)
      ?? (learnerSessions.has(sessionId) || (slangLearnerSessionId && sessionId === slangLearnerSessionId)
        ? 'internal:黑話學習'
        : undefined)
  });

  /** sessionId -> 最近一次已知的實際模型。切換模型會讓單價差好幾倍，所以按會話記。 */
  const sessionModels = new Map();
  const nominalModel = () => cfg.dsh?.model || 'deepseek-flash';

  function rememberModel(sessionId, selection) {
    const model = selection?.model;
    if (typeof model === 'string' && model) {
      sessionModels.set(sessionId, { model, provider: selection?.provider });
    }
  }

  /** 攝入一條會話事件到 token 賬本；任何異常都不能影響 QQ 主鏈路。 */
  function recordSessionUsage(sessionId, event) {
    try {
      if (event?.type === 'model/selection') rememberModel(sessionId, event.data);
      const known = sessionModels.get(sessionId);
      tokenLedger.ingestEvent({
        sessionId,
        event,
        model: event?.data?.usage?.model ?? known?.model,
        provider: event?.data?.provider ?? known?.provider
      });
    } catch (error) {
      log('token 賬本：攝入事件失敗', error?.message ?? error);
    }
  }

  /**
   * 處理會話開場快照：
   * 1. `projections.tokenUsage` 是**整條會話日誌**的權威累計桶（含橋接啟動前的歷史）；
   * 2. `records` 是最近若干條歷史事件，用來回填「逐輪花費」。
   * 重連時該幀會重新下發，賬本內部按 (turn, step, retry) + seq 做冪等摺疊，不會翻倍。
   */
  function recordSessionSnapshot(sessionId, snapshot) {
    try {
      if (!snapshot) return;
      const selection = snapshot.projections?.values?.modelSelection;
      rememberModel(sessionId, selection?.lastUsed ?? selection?.pending ?? null);
      const known = sessionModels.get(sessionId);
      tokenLedger.ingestBaseline({
        sessionId,
        projection: snapshot.projections,
        at: Date.now(),
        model: known?.model ?? nominalModel(),
        provider: known?.provider ?? cfg.dsh?.provider
      });
      tokenLedger.ingestSnapshotRecords({ sessionId, records: snapshot.records });
      rebuildInFlightCollector(sessionId, snapshot.records);
    } catch (error) {
      log('token 賬本：處理會話快照失敗', error?.message ?? error);
    }
  }

  /**
   * 重連後重建「斷線時正在跑的那個回合」的 collector。
   *
   * 為什麼必須有這一步：`pumpMux` 的 finally 會在斷線時清空 `collectors`（否則重連後
   * 舊狀態會讓回覆重複累加）。而重連時 DSH **只**通過開場快照重放歷史 —— 快照被刻意
   * 排除在事件通道之外（否則歷史回合會被當成新回合重複發送）。於是斷線前發出的
   * `turn/start` 再也補不回來：重連後到達的 live `turn/end` 找不到對應回合，
   * `createTurnCollector.push()` 返回 null ⇒ **這一輪的回覆被靜默丟棄**（QQ 上沒消息、
   * 日誌裡沒記錄、token 卻照付）。
   *
   * 修法：只把「有 turn/start 但沒有 turn/end」的回合重放進 collector ——
   * 這些正是斷線那一刻仍在進行的回合。已結束的回合一律不喂，所以不會重複回覆。
   */
  function rebuildInFlightCollector(sessionId, records) {
    if (!Array.isArray(records) || !records.length) return;
    const eventOf = (entry) => (entry?.type === 'event' ? entry.event : entry);
    const open = new Set();
    for (const entry of records) {
      const event = eventOf(entry);
      if (event?.type === 'turn/start') open.add(event.data?.turn);
      else if (event?.type === 'turn/end') open.delete(event.data?.turn);
    }
    if (!open.size) return;
    const collector = createTurnCollector();
    let restored = 0;
    for (const entry of records) {
      const event = eventOf(entry);
      // 只回放未結束回合的文本來源：turn/start 建立回合，assistant/message 累積文本。
      if (event?.type !== 'turn/start' && event?.type !== 'assistant/message') continue;
      if (!open.has(event.data?.turn)) continue;
      collector.push(event);
      restored += 1;
    }
    if (!restored) return;
    collectors.set(sessionId, collector);
    // 恢復出來的回合也必須帶起始時間，否則租約對它無從生效 —— 這正是
    // 「DSH 重啟後忙標記永不復位」的那條路徑（issue #19）。不知道真實起點時按現在算：
    // 活著的回合會在 turn/end 清掉；真丟了的回合最多再忙一個租約期就自動解除。
    if (!v2TurnStartAt.has(sessionId)) {
      // 起點往前挪到「租約只剩 RESTORED_TURN_GRACE_MS」的位置：恢復出來的回合只再忙一小段。
      v2TurnStartAt.set(sessionId, Date.now() - (TURN_BUSY_LEASE_MS - RESTORED_TURN_GRACE_MS));
    }
    log(`重連後恢復了進行中的回合（${sessionId}，turn ${[...open].join(',')}）`);
  }

  // 喚醒“防卡死”租約：正常應在 turn/end 時刪除 pendingWakeKeys；若 DSH 接受了但一直沒回合結束，
  // 30 分鐘後強制解除 busy 標記，避免該會話永久無法被喚醒。
  function armPendingWakeLease(key) {
    const old = pendingWakeLeaseTimers.get(key);
    if (old) clearTimeout(old);
    const timer = setTimeout(() => {
      pendingWakeKeys.delete(key);
      pendingWakeLeaseTimers.delete(key);
    }, 30 * 60 * 1000);
    timer.unref?.();
    pendingWakeLeaseTimers.set(key, timer);
  }
  function disarmPendingWakeLease(key) {
    const old = pendingWakeLeaseTimers.get(key);
    if (old) clearTimeout(old);
    pendingWakeLeaseTimers.delete(key);
  }
  function clearAllPendingWakeLeases() {
    for (const t of pendingWakeLeaseTimers.values()) clearTimeout(t);
    pendingWakeLeaseTimers.clear();
  }

  // DSH 可用性探活 + 重啟容錯隊列：
  // DSH 重啟期間收到的 QQ 消息先入隊（不丟），DSH 恢復後按序補投。
  let dshReady = false;
  let dshCheckStarted = false;
  let snowlumaWatchStarted = false; // SnowLuma 上游健康探測只啟動一次（見 startSnowlumaWatch）
  let currentMode = 'chat'; // chat | closed-agent | reserved（仿真模式，由 DSH settings / state/mode.json 驅動）
  let lastMode = currentMode;
  // refreshMode() 是否已經給出過**真實**模式。啟動早期 currentMode 只是初始值 'chat'，
  // 不能拿它做「要不要補發 reserved2 內部文本」這類判斷。
  let modeKnown = false;
  // closed-agent 模式使用的 DSH agent preset：留空表示「用 DSH 自己聲明的默認 preset」。
  // 舊版本這裡硬編碼 'router-standard'，但 DSH 0.1.5 已移除該 preset，硬編碼會導致
  // 創建出的會話掛不上 preset，進而被 DSH 套上 standard（含本地工具）。
  let closedAgentPreset = '';
  // DSH 側真實的 preset 清單與默認 preset：舊版本這裡是硬編碼的 'router-standard'，
  // 但 DSH 0.1.5 已不存在該 preset，硬編碼會讓 closed-agent 模式永遠掛不上 preset。
  let dshPresetIds = [];        // 當前 DSH 可用的 preset id 列表（agentPresets/list）
  let dshDefaultPreset = '';    // DSH settings `agent-presets.default`，取不到時用列表裡的 isDefault
  const queued = new Map(); // key -> { promptText }[]
  const queuedHintAt = new Map(); // key -> timestamp（冷卻提示）
  const QUEUE_MAX = 50;
  const QUEUE_HINT_COOLDOWN_MS = 30_000;
  const queueRetries = new Map(); // key -> 連續補投失敗次數（用於退避/暫停恢復）

  // 「DSH 重啟中，消息已排隊」提示：按會話冷卻，避免恢復前後的多條消息各提示一次。
  const sendQueueHintOnce = async (key) => {
    const now = Date.now();
    if ((queuedHintAt.get(key) ?? 0) + QUEUE_HINT_COOLDOWN_MS < now) {
      queuedHintAt.set(key, now);
      await sendToQQ(key, '⏳ 系統服務重啟中，消息已排隊，恢復後自動處理。');
    }
  };

  // reset 競態導致 ensureSession 拋「會話創建期間已重置」時，把消息放回隊列稍後重試。
  // 已在隊列中的相同文本不重複入隊。
  const enqueueForRetry = (key, promptText, opts = {}) => {
    const items = queued.get(key) ?? [];
    if (!items.some((it) => it.promptText === promptText)) {
      if (items.length >= QUEUE_MAX) {
        items.shift();
        log(`隊列滿（${QUEUE_MAX}），丟棄最舊消息 (${key})`);
      }
      items.push({ promptText, farewell: !!opts.farewell, silent: !!opts.silent, media: opts.media ?? [], wakeReason: opts.wakeReason });
      queued.set(key, items);
    }
    queueRetries.delete(key); // 新消息入隊視為新的機會，重置退避計數
    setTimeout(() => { flushQueue(); }, 3000);
  };

  // 從 DSH settings 讀取橋接模式；命名空間未註冊時回退本地 state/mode.json
  async function refreshMode({ requireOnline = false } = {}) {
    try {
      const s = unwrap(await api.settings.describe({}), 'settings.describe');
      // DSH 的默認 preset（`agent-presets` 命名空間的 default）——closed-agent 的兜底值來源
      const presetNs = s.namespaces.find((n) => n.ns === 'agent-presets');
      const defaultPreset = settingFromDshNamespace(presetNs, 'default');
      if (typeof defaultPreset === 'string' && defaultPreset) {
        dshDefaultPreset = defaultPreset;
      }
      const ns = s.namespaces.find((n) => n.ns === 'qq-mode');
      // 規範化後再比較：`simulation` 也走這裡（見 MODE_INPUT_ALIASES）。
      // 讀取必須 user 層優先：DSH 0.2.0-rc.2 寫完 settings 後同進程內 value 不更新，
      // 只讀 value 會讓控制臺切的模式被 5 秒輪詢改回去（issue #22）。
      const fromDsh = normalizeModeInput(settingFromDshNamespace(ns, 'mode'));
      if (fromDsh) {
        currentMode = fromDsh;
        // DSH 設置頁也可配置管理員 QQ；**留空表示不覆蓋 config.json**
        // （見 plugins/qq-mode-console 的 schema 描述）。這裡必須顯式判斷空串：
        // normalizeOwnerQQ('') 返回 null，若照舊 `!== undefined` 就直接賦值，
        // 設置頁每次輪詢都會把 config.json 裡的 ownerQQ 抹成 null —— 而 5 秒一次的
        // refreshMode 會讓它「幾秒後必然發生」，後果是 closed-agent 誰都不放行、
        // 審批/提問永遠等不到管理員回答。
        const rawOwnerValue = settingFromDshNamespace(ns, 'ownerQQ');
        if (rawOwnerValue !== undefined) {
          const rawOwner = String(rawOwnerValue ?? '').trim();
          if (rawOwner) {
            try {
              cfg.ownerQQ = normalizeOwnerQQ(rawOwner);
            } catch (error) {
              log(`DSH settings ownerQQ 無效，已忽略: ${error?.message ?? error}`);
            }
          }
        }
        // DSH 的 qq-mode schema 只有 mode / ownerQQ 兩個字段，沒有 closedAgentPreset；
        // 該值仍以本地 state/mode.json 為準（用 typeof 判斷，允許用空串顯式清空），
        // 否則這裡提前 return 會讓控制臺的 preset 下拉變成永遠不生效的死設置。
        const localPreset = readJsonSafe(path.join(STATE_DIR, 'mode.json'), null);
        if (typeof localPreset?.closedAgentPreset === 'string') {
          closedAgentPreset = localPreset.closedAgentPreset;
        }
        modeKnown = true;
        return;
      }
    } catch (error) { if (requireOnline) throw error; }
    const local = readJsonSafe(path.join(STATE_DIR, 'mode.json'), null);
    const fromLocal = local ? normalizeModeInput(local.mode) : null;
    if (fromLocal) currentMode = fromLocal;
    if (typeof local?.closedAgentPreset === 'string' && local.closedAgentPreset) {
      closedAgentPreset = local.closedAgentPreset;
    }
    modeKnown = true;
  }

  /** 拉取 DSH 當前可用的 agent preset 清單（供控制臺下拉與 closed-agent 兜底使用）。 */
  async function refreshPresetList({ requireOnline = false } = {}) {
    try {
      const { presets: list } = unwrap(await api.agentPresets.list({}), 'agentPresets.list');
      if (requireOnline && list.length === 0) throw new Error('DSH preset 清單為空，暫不恢復會話');
      dshPresetIds = list.map((p) => String(p.id));
      if (!dshDefaultPreset) {
        const marked = list.find((p) => p.isDefault === true);
        if (marked) dshDefaultPreset = String(marked.id);
      }
    } catch (error) {
      if (requireOnline) throw error;
      log(`獲取 DSH preset 列表失敗：${error?.message ?? error}（會話將按配置的 preset 嘗試創建）`);
    }
  }

  /** 當前模式是否允許該會話進入 */
  function modeAllowed(key, kind, id, cfg, mode) {
    if (mode === 'closed-agent') {
      // 封閉 agent 模式：僅 owner 私聊
      return key === `private:${String(cfg.ownerQQ ?? '')}`;
    }
    // chat / reserved / reserved2（仿真模式，暫同 chat 白名單）
    return allowed(kind, id, cfg);
  }

  /**
   * 解析一個 preset 名。
   *
   * strict=false（closed-agent，僅 owner 私聊）：名字不可用時回退到 DSH 默認 preset ——
   *   那裡本來就用完整工具面，回退不構成提權。
   * strict=true（chat / reserved / reserved2，會話可能屬於 QQ 群）：名字不可用時返回 ''，
   *   表示「沒有可安全使用的 preset」，由調用方拒絕建會話（fail-closed）。
   *   **絕不能回退到 DSH 默認 preset（standard）**：standard 含 bash/文件讀寫等本地工具，
   *   一旦套在群聊會話上，群友即可驅動一個能操作本機的 agent（見 RULES.md「無本地工具」）。
   */
  function resolvePresetName(name, { strict = false } = {}) {
    const wanted = String(name ?? '').trim();
    if (!wanted) return strict ? '' : (dshDefaultPreset || '');
    // DSH 可能接受未知 preset 並套用默認值；清單未知時也必須 fail-closed。
    if (dshPresetIds.length === 0) return strict ? '' : wanted;
    if (dshPresetIds.includes(wanted)) return wanted;
    log(`⚠️ preset "${wanted}" 不在 DSH 可用清單（${dshPresetIds.join(', ')}）中`);
    if (strict) {
      log(`⛔ 群聊/仿真會話缺少 preset "${wanted}"，拒絕回退到 DSH 默認 preset（會把本地工具暴露給 QQ 群）；請運行 node scripts/setup-dsh.mjs 並重啟 DSH`);
      return '';
    }
    return dshDefaultPreset || '';
  }

  /** 當前模式下的會話預設；返回 undefined 表示「該模式下沒有可安全使用的 preset」 */
  function modePreset(key, mode, cfg) {
    if (mode === 'closed-agent') {
      const chosen = resolvePresetName(closedAgentPreset);
      if (!chosen) log('⚠️ 無法確定 closed-agent 的 preset（DSH preset 清單未知），將按 DSH 默認 preset 建會話');
      return chosen || undefined;
    }
    // 二代仿真模式優先使用 socialV2.agentPreset；未配置時回退到默認聊天預設。
    // 非 closed-agent 一律 strict：寧可建不出會話，也不給群聊套上帶本地工具的默認 preset。
    const wanted = mode === 'reserved2' ? (cfg.socialV2?.agentPreset || cfg.agentPreset) : cfg.agentPreset;
    return resolvePresetName(wanted, { strict: true }) || undefined;
  }

  /** 判斷一個會話 key 是否仍被當前模式/白名單允許（供喚醒調度與 HTTP 路由共用）。 */
  function isSessionAllowedInCurrentMode(key) {
    const m = /^(group|private):(\d+)$/.exec(key);
    if (!m) return false;
    return modeAllowed(key, m[1], Number(m[2]), cfg, currentMode);
  }

  function sessionPolicy(key) {
    return JSON.stringify([currentMode, modePreset(key, currentMode, cfg) ?? '', currentMode === 'closed-agent' ? cfg.ownerQQ : null]);
  }

  function isCurrentSession(key, sessionId) {
    return isSessionAllowedInCurrentMode(key) && state.sessions[key] === sessionId
      && state.sessionPolicies[key] === sessionPolicy(key);
  }

  /**
   * 讓 DSH 停下一個已經不再屬於橋接的會話：先清隊列再取消在途 turn，最後歸檔。
   * 拆出來是因為所有「撤銷映射」的路徑都必須做同樣的事（retireSession / session-reset /
   * workspace-reset / reset，以及控制臺的二代狀態重置）—— 少一處就會留下
   * 「DSH 還在燒 token、橋接已經收不到也發不出」的靜默黑洞。
   */
  function stopRetiredSessionWork(sessionId, key = '') {
    void (async () => {
      try { await withTimeout(api.stopSessionWork(sessionId), DSH_CONTROL_TIMEOUT_MS, 'stopSessionWork'); }
      catch (error) { log(`⚠️ 停止舊會話失敗 ${key}：${error?.message ?? error}；本地映射已撤銷，請在 DSH 檢查舊任務`); }
      try { await withTimeout(api.workspace.archiveSession({ sessionId }), DSH_CONTROL_TIMEOUT_MS, 'archiveSession'); }
      catch (error) { log(`歸檔失效會話失敗 ${key}: ${error?.message ?? error}`); }
    })();
  }

  /**
   * 清掉「按會話 key 記賬」的內存態。
   *
   * 為什麼單獨抽出來：這些 Map/Set 分散在文件各處，退役路徑（retireSession）、
   * 手動重置（/api/session/reset、/reset、workspace reset）、二代狀態重置
   * 各自只清了其中一部分 —— 於是「哪個 key 清哪個不清」完全靠人記。
   * 結果是有界但真實的慢性洩漏：被移出白名單的會話，其 lastSendFailed、
   * 限流時間戳會一直留在內存裡。所有撤銷會話映射的路徑都必須調用這裡。
   */
  function forgetConversationCaches(key) {
    lastSendFailed.delete(key);
    activeWaits.delete(key);
    queuedHintAt.delete(key);
    slangSubmitTimes.delete(key);
    feedbackTimes.delete(key);
    turnNoticeTimes.delete(key);
    wakeConfigMissCount.delete(key);
    wakeConfigUpdatedKeys.delete(key);
    markReadCalledKeys.delete(key);
  }

  function retireSession(key) {
    const sessionId = state.sessions[key];
    delete state.sessions[key];
    delete state.sessionPolicies[key];
    // 按 key 記賬的內存態在**有映射和無映射時都要清**：一條被移出白名單、
    // 但從未成功建過會話的 key 同樣會留下限流時間戳與失敗標記。
    forgetConversationCaches(key);
    if (!sessionId) return;
    reverse.delete(sessionId);
    forgetDeliveryCursor(sessionId);
    collectors.delete(sessionId);
    sessionModels.delete(sessionId);
    modelAppliedSessions.delete(sessionId);
    sendToolSucceededSessions.delete(sessionId);
    pendingSendToolCalls.delete(sessionId);
    v2TurnStartAt.delete(sessionId);
    turnLeaseNoted.delete(sessionId);
    toolCallNames.delete(sessionId);
    social.silentTurns.delete(sessionId);
    social.exitingSessions.delete(sessionId);
    // 退役的會話要退訂：否則 _desiredFollows 只增不減，每次重連都會為它重開一條
    // follow 流並重發一整份歷史快照（內存與重連延遲都隨會話數線性增長）。
    api.events.forget?.(sessionId);
    const entry = pending.get(key);
    if (entry) { clearTimeout(entry.timer); void cancelPendingEntry(entry).catch(() => {}); }
    pending.delete(key);
    clearSocialV2Timers(key);
    cancelSocialTimers(key);
    disarmPendingWakeLease(key);
    pendingWakeKeys.delete(key);
    const st = socialV2.conversations.get(key);
    if (st) {
      // 保留舊 token 在脫敏集合中，但撤銷它的調用權限。
      st.agentToken = crypto.randomBytes(24).toString('hex');
      rememberAgentToken(key, st.agentToken);
      st.bootstrapSent = false;
      st.modelSeenSeqs = new Set();
    }
    saveState();
    saveSocialV2State();
    stopRetiredSessionWork(sessionId, key);
    log(`會話權限已變化，停用舊映射 ${key} -> ${sessionId}`);
  }

  function reconcileSessionPolicies() {
    // DSH preset 清單未知時**絕不能**做退役判定。
    //
    // 為什麼：`sessionPolicy()` 包含 `modePreset()` 的結果，而 `modePreset()` 依賴
    // `dshPresetIds`（來自 DSH 的 `agentPresets/list`）。啟動瞬間或一次瞬時失敗時
    // 這個清單可能是空的，`resolvePresetName(strict)` 於是返回 ''，算出來的策略就變成
    // `["reserved2","",null]` —— 與已存的 `["reserved2","qq-chat-v2",null]` 不等，
    // 於是**所有** QQ 會話在這一個 tick 裡被集體退役：DSH 會話被停掉歸檔、agentToken 輪換、
    // 映射刪除，每個群的上下文全丟，日誌裡只有一句「會話權限已變化」。
    // 一次網絡抖動換來全體失憶，代價完全不成比例。清單為空時寧可不判定，等下一輪。
    if (dshPresetIds.length === 0) return;
    for (const [key, sessionId] of Object.entries(state.sessions)) {
      if (!isCurrentSession(key, sessionId)) retireSession(key);
    }
  }

  let flushingQueue = false;
  let flushQueueAgain = false;
  const flushQueue = async () => {
    // 尾沿重跑：單飛鎖只是「別併發跑」，不能把後來的請求直接丟掉。
    // 舊寫法在 flush 正在 await 時（一次失敗可能卡上 60 秒）把重試定時器的調用直接 return，
    // 於是**再也沒有人重新排一次 flush**，隊列裡的消息會一直躺到下次收到新消息為止。
    if (flushingQueue) { flushQueueAgain = true; return; }
    flushingQueue = true;
    try {
      const entries = [...queued.entries()];
      queued.clear();
      for (const [key, items] of entries) {
        let sent = 0;
        let failed = 0;
        for (let i = 0; i < items.length; i++) {
          const item = items[i];
          try {
            const [kind, idStr] = key.split(':');
            const id = Number(idStr);
            if (!modeAllowed(key, kind, id, cfg, currentMode)) {
              log(`補投跳過未授權會話 ${key}（當前模式 ${currentMode}）`);
              continue;
            }
            const result = await deliverPrompt(key, item.promptText, { farewell: item.farewell, silent: item.silent, media: item.media ?? [], wakeReason: item.wakeReason });
            if (!result.ok) {
              log(`補投失敗 ${key}: ${result.error || '未知錯誤'}`);
              failed += 1;
              const rest = items.slice(i);
              const existing = queued.get(key) ?? [];
              queued.set(key, rest.concat(existing));
              break;
            }
            queueRetries.delete(key);
            sent += 1;
          } catch (error) {
            log(`補投異常 ${key}: ${error?.message ?? error}`);
            failed += 1;
            // 當前項 + 剩餘項整體放回，避免丟失；舊消息優先
            const rest = items.slice(i);
            const existing = queued.get(key) ?? [];
            queued.set(key, rest.concat(existing));
            break;
          }
        }
        log(`已補投 ${key}: 成功 ${sent} 條，失敗 ${failed} 條`);
        if (failed > 0) {
          const retries = (queueRetries.get(key) ?? 0) + 1;
          queueRetries.set(key, retries);
          if (retries > 5) {
            log(`補投持續失敗，暫停快速重試，隊列保留 (${key})，60 秒後恢復一次`);
            setTimeout(() => {
              queueRetries.delete(key);
              flushQueue();
            }, 60000);
          } else {
            const delay = Math.min(3000 * Math.pow(2, retries - 1), 60000);
            setTimeout(() => { flushQueue(); }, delay);
          }
        }
      }
    } finally {
      flushingQueue = false;
      if (flushQueueAgain) {
        flushQueueAgain = false;
        // 隊列裡還有東西才繼續；用 setTimeout 讓出一次事件循環，避免同步遞歸。
        if (queued.size > 0) setTimeout(() => { flushQueue(); }, 200);
      }
    }
  };
  // DSH 端點自愈：桌面版（Electron）用 `--port 0` 啟動 Web 宿主，**每次啟動端口都變**
  // （實測 65292 / 55279 / 61981 / 50996），而 config.json 的 dsh.baseUrl 是固定值。
  // 不修這一條的話：用戶重啟一次 DSH，橋接就永遠停在「⚠️ DSH 不可用（重啟中？）」，
  // QQ 側表現為完全不回消息，日誌裡也不會出現任何 401（地址是死的，請求根本沒到 DSH）。
  // 只在探活**失敗**時觸發：成功路徑一個額外請求都不發。見 src/dsh-endpoint.js。
  const DSH_REDISCOVER_COOLDOWN_MS = 30 * 1000;
  let dshRediscoverAfter = 0;
  const rediscoverDshBase = async () => {
    if (cfg.dsh?.autoDiscoverPort === false) return false;
    if (Date.now() < dshRediscoverAfter) return false;
    dshRediscoverAfter = Date.now() + DSH_REDISCOVER_COOLDOWN_MS;
    const previous = api.resolveBase();
    let found = null;
    try {
      found = await discoverDshBaseUrl({ current: previous, log });
    } catch (error) {
      log('DSH 端點自愈異常:', error?.message ?? error);
      return false;
    }
    if (!found || found === previous) return false;
    api.rebind(found);
    log(`DSH 端點已自愈：${previous} → ${found}（桌面版每次啟動端口隨機）`);
    return true;
  };
  const checkDsh = async () => {
    let ok = false;
    try {
      await api.settings.describe({});
      ok = true;
    } catch {}
    // 配置裡的地址探不通時，先試著找出「真正在跑的那個 DSH」，再下不可用的結論。
    if (!ok && await rediscoverDshBase()) {
      try {
        await api.settings.describe({});
        ok = true;
      } catch {}
    }
    if (ok) {
      await refreshMode();
      // DSH 起來後拉一次 preset 清單；DSH 重啟（dshReady 由 false 變 true）時再拉一次。
      if (!dshReady || dshPresetIds.length === 0) {
        try { await refreshPresetList(); } catch {}
      }
      reconcileSessionPolicies();
      if (!dshReady) {
        dshReady = true;
        lastMode = currentMode;
        log(`DSH 已就緒（模式: ${currentMode}）`);
        if (currentMode === 'reserved2') {
          // 首次確定模式為 reserved2 後再恢復持久化的有限睡眠定時器，
          // 避免在 initial chat 模式下設置定時器導致 timeout 喚醒被模式守衛吞掉。
          for (const key of socialV2.conversations.keys()) {
            setupSleepTimerV2(key);
            scheduleProactiveCheckV2(key);
          }
          log('橋接模式已確定為 reserved2，恢復有限睡眠定時器');
        }
        try { await flushQueue(); } catch (error) { log('補投隊列異常:', error?.message ?? error); }
        // DSH 恢復後，把離線期間攢下的黑話學習窗口補觸發
        for (const key of [...slangWindows.keys()]) maybeQueueSlangExtraction(key);
      } else if (currentMode !== lastMode) {
        if (lastMode === 'reserved' && currentMode !== 'reserved') {
          cleanupSocialForModeChange();
          log('橋接模式已離開一代仿真模式，清理社交狀態');
        }
        if (lastMode === 'reserved2' && currentMode !== 'reserved2') {
          clearAllSocialV2Timers();
          drainAllPromptQueues('模式切換，已取消排隊中的投遞');
          log('橋接模式已離開二代仿真模式，清理 reserved2 定時器與排隊投遞');
        }
        if (currentMode === 'reserved2' && lastMode !== 'reserved2') {
          for (const key of socialV2.conversations.keys()) {
            setupSleepTimerV2(key);
            scheduleProactiveCheckV2(key);
          }
          log('橋接模式已進入二代仿真模式，重建有限睡眠定時器');
        }
        log(`橋接模式已切換為: ${currentMode}`);
        lastMode = currentMode;
      }
      // 啟動早期到達的快照在模式未知時只暫存；模式/會話策略確定後再決定是否補發。
      void replayDeferredDeliveries();
    } else if (dshReady) {
      dshReady = false;
      log('⚠️ DSH 不可用（重啟中？），QQ 消息將入隊等待');
    }
  };
  function startDshWatch() {
    if (dshCheckStarted) return;
    dshCheckStarted = true;
    checkDsh();
    setInterval(checkDsh, 5000);
  }

  // ── SnowLuma 上游健康：**連上了 ≠ 收得到** ──────────────────────────────────
  //
  // 為什麼必須有這一段（這是一個真實存在的、被誤診過的失敗形態）：
  // SnowLuma 用原生組件（`native/snowluma-win32-x64.{dll,node}`）掛進 QQ 客戶端進程
  // 才能拿到消息，它自己的日誌裡管這層叫 `[Hook]`。這層會退化：
  //     WARN [Hook] receive path stale: ... silentFor=136193ms; reporting good=false
  // 而 **SnowLuma 進程與它的 OneBot WebSocket 都還活著**。於是橋接這邊一切正常：
  // WebSocket 是通的、`bot.on('open')` 打過「SnowLuma 已連接」，控制臺沒有任何異常，
  // 但群裡一條消息都不來 —— 運維看到的現象是「接了但沒反應」，而**沒有任何證據指向
  // SnowLuma 的 hook**，於是被報成「qq-bridge 注入失敗」。
  //
  // 橋接本身**不可能**造成這種失敗：它沒有任何原生/注入面（依賴全純 JS，源碼裡
  // 沒有 .dll/.node/FFI/進程注入），也不啟動、不控制 SnowLuma 與 QQ。它能做、也應該做的
  // 是**把這個失敗變得可診斷**。
  //
  // 信號從哪來（**兩處都實測核對過 SnowLuma 1.14.9 的運行時源碼，別憑直覺改**）：
  //
  //   ① **心跳載荷裡的 `status.good`** —— 權威信號，且是免費的。
  //      SnowLuma 每 30s 由**自己的定時器無條件**發一個 heartbeat
  //      （`index.mjs` 的 `HEARTBEAT_INTERVAL = 3e4` / `startHeartbeat()`），
  //      載荷裡帶 `status: { online, good: online && bridge.receiveHealthy }`。
  //      `receiveHealthy` 是它**對「QQ → hook → 我」這條接收鏈路**的自評，
  //      靜默約 105s 就翻 false。所以：讀心跳裡的 good 就等於拿到了 hook 的健康度。
  //      ⚠️ 注意它**不經過** QQ 事件流水線 —— 心跳是本地生成的，所以"沒有事件包"
  //      **不能**用來判斷 hook 死活（見下方 ② 的措辭）。
  //
  //   ② `get_status` 的 `good`/`online` —— 與 ① 同源，用於①長期收不到時的兜底輪詢。
  //      ⚠️ **不要用 `get_login_info` 取 good**：它只返回 `{ user_id, nickname }`。
  //      取錯字段不會報錯（SDK 只校驗 status/retcode 信封，不校驗 data 載荷），
  //      good 會永遠停在 null —— 本文件第一版就是這麼寫的，等於權威信號整條是死代碼。
  //      `src/mcp-snowluma-safe.js` 的 snowluma_status 工具是對的取法（get_login_info
  //      拿暱稱 + get_status 拿 online/good），可對照。
  //
  //   ③ `bot_status`（賬號會話上下線）—— SnowLuma 1.14.17 起才有，老運行時永不觸發，
  //      所以只是加分項，不能作為唯一依據。
  //
  //   ④ 「距最近一個事件包的時長」—— 只能證明**SnowLuma 進程與 WS 鏈路還活著**，
  //      **不能**證明 hook 收得到 QQ 數據（心跳會一直來）。所以它只作為兜底提示，
  //      閾值取很寬，措辭必須留餘地。
  const SNOWLUMA_STATUS_POLL_MS = 60_000;
  const SNOWLUMA_SILENCE_WARN_MS = Math.max(60_000, Number(cfg.snowluma?.silenceWarnMs) || 10 * 60_000);
  const snowlumaHealth = {
    lastPacketAt: 0,      // 最近一個來自 SnowLuma 的事件包（含 meta/心跳）
    lastPacketKind: '',
    accountOnline: null,  // bot_status 的 online/offline（需要較新的 SnowLuma 運行時）
    good: null,           // 接收鏈路健康度：來自心跳 status.good / get_status.good
    goodSource: '',       // 'heartbeat' | 'get_status' —— 便於診斷"這條判斷從哪來"
    goodError: '',
    goodCheckedAt: 0,
    degraded: false,      // 當前是否處於"已告警"狀態（邊沿觸發，避免刷屏）
    reason: '',
  };

  /** 記錄一次"上游還活著"的證據。任何來自 SnowLuma 的事件包都算（含心跳）。 */
  function noteUpstreamPacket(kind) {
    snowlumaHealth.lastPacketAt = Date.now();
    snowlumaHealth.lastPacketKind = String(kind ?? '');
  }

  /** 記下一次接收鏈路健康度。@param good - boolean；非布爾值忽略。 */
  function noteReceiveHealth(good, source) {
    if (typeof good !== 'boolean') return;
    snowlumaHealth.good = good;
    snowlumaHealth.goodSource = source;
    snowlumaHealth.goodError = '';
    snowlumaHealth.goodCheckedAt = Date.now();
  }

  /** 供 /api/status 與控制臺使用的只讀快照。 */
  function snowlumaHealthSnapshot() {
    const now = Date.now();
    const agoMs = snowlumaHealth.lastPacketAt ? now - snowlumaHealth.lastPacketAt : null;
    const silent = snowlumaHealth.lastPacketAt > 0 && agoMs > SNOWLUMA_SILENCE_WARN_MS;
    // 只有 SnowLuma **明確自報** good=false 才算"確認壞了"（接收鏈路）。
    // 「靜默」只能說明連它的進程/WS 都沒動靜了 —— 那是**另一個**故障面，措辭必須分開。
    const confirmed = snowlumaHealth.good === false;
    let hint = null;
    if (confirmed) {
      hint = 'SnowLuma 自報接收鏈路異常（good=false）：它的 [Hook] 收不到 QQ 客戶端的數據，'
        + '消息進不來。這不是橋接的問題。請查看 SnowLuma 的 logs/snowluma-*.log 裡的 [Hook] 行'
        + '（receive path stale / process enumeration timed out），並考慮升級 SnowLuma。';
    } else if (silent) {
      hint = `已連接但 ${Math.round(agoMs / 60000)} 分鐘沒有收到任何事件包（連 30 秒一次的心跳都沒有）。`
        + '這說明 SnowLuma 的 OneBot 服務/進程本身可能已經卡住或不在了，而不只是收不到 QQ 數據；'
        + '請直接查看 SnowLuma 的 logs/snowluma-*.log。';
    }
    return {
      // 只讀 snowlumaHealth.connected（由 bot 的 open/close 維護），**不要**在這裡引用
      // `bot`：它在本閉包裡聲明得晚得多（`const`，TDZ），一旦有人把本函數提前調用就會
      // 拋 "Cannot access 'bot' before initialization"。
      connected: snowlumaHealth.connected,
      accountOnline: snowlumaHealth.accountOnline,
      good: snowlumaHealth.good,
      goodSource: snowlumaHealth.goodSource || null,
      goodError: snowlumaHealth.goodError || null,
      lastPacketAgoMs: agoMs,
      lastPacketKind: snowlumaHealth.lastPacketKind || null,
      silent,
      degraded: confirmed || silent,
      hint,
    };
  }

  /** 邊沿觸發地告警/恢復，避免每輪探測都刷一行日誌。 */
  function reportSnowlumaHealth() {
    const snap = snowlumaHealthSnapshot();
    if (snap.degraded && !snowlumaHealth.degraded) {
      snowlumaHealth.degraded = true;
      snowlumaHealth.reason = snap.hint ?? '';
      log(`⚠️ SnowLuma 上游不健康：${snap.hint}`);
      log('   這不是橋接的問題：橋接沒有任何原生/注入面，也不控制 SnowLuma 或 QQ。');
      log('   排查：SnowLuma 的 logs/snowluma-*.log 裡搜 [Hook]（看是否有 "receive path stale" 或 "process enumeration timed out"）。');
    } else if (!snap.degraded && snowlumaHealth.degraded) {
      snowlumaHealth.degraded = false;
      snowlumaHealth.reason = '';
      log('✅ SnowLuma 上游已恢復正常（good≠false 且事件包在流動）');
    }
  }

  /**
   * 問一次 SnowLuma 的 `get_status`：賬號在不在線、它自評的接收鏈路是否健康。
   *
   * ⚠️ 必須用 `get_status` —— `get_login_info` 只返回 `{ user_id, nickname }`，
   *    從它身上取 good 會永遠拿到 undefined（而且不會報錯，見上方長註釋）。
   *    這裡只是**兜底輪詢**：主路徑是每 30 秒一次的心跳（免費，見 onEvent）。
   */
  async function pollSnowlumaStatus() {
    const httpUrl = String(cfg.snowluma?.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
    try {
      const res = await fetch(`${httpUrl}/get_status`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(cfg.snowluma?.accessToken ? { authorization: `Bearer ${cfg.snowluma.accessToken}` } : {}),
        },
        body: '{}',
        signal: AbortSignal.timeout(8000),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || body.status !== 'ok') {
        snowlumaHealth.goodError = `HTTP ${res.status}${body?.wording ? ` ${body.wording}` : ''}`;
      } else {
        noteReceiveHealth(body.data?.good, 'get_status');
        if (typeof body.data?.online === 'boolean') snowlumaHealth.accountOnline = body.data.online;
      }
    } catch (error) {
      snowlumaHealth.goodError = error?.message ?? String(error);
    }
    snowlumaHealth.goodCheckedAt = Date.now();
    reportSnowlumaHealth();
  }

  function startSnowlumaWatch() {
    if (snowlumaWatchStarted) return;
    snowlumaWatchStarted = true;
    // 首次延後一點，避免與啟動時的連接/自愈搶時序
    setTimeout(() => { void pollSnowlumaStatus(); }, 5000);
    setInterval(() => { void pollSnowlumaStatus(); }, SNOWLUMA_STATUS_POLL_MS);
    // 邊沿告警的兜底心跳：主信號（心跳 status.good）到達時會立刻評估，這裡只防"心跳也沒了"
    setInterval(reportSnowlumaHealth, 30_000);
  }

  // ── 本地控制臺（獨立 Web 面板，不依賴 DSH WebUI） ───────────────────────────
  // 模式/角色/靜默狀態都存 state/*.json，橋接即時感知；此服務只讀寫這些文件。
  function v2ToolEnabled(flag) {
    return cfg.socialV2?.tools?.[flag] !== false;
  }

  function startConsoleServer() {
    const port = cfg.consolePort ?? 3100;
    // 控制臺鑑權：優先用 config.consoleToken，未配置則自動生成並持久化，不再默認無鑑權。
    // 使用 let 以便控制臺內手動修改令牌後熱更新。
    const configuredToken = String(cfg.consoleToken ?? '').trim();
    const tokenValid = configuredToken.length >= 16 && configuredToken.length <= 128 && /^[A-Za-z0-9_-]+$/.test(configuredToken);
    let consoleToken = tokenValid ? configuredToken : loadOrCreateConsoleToken();
    // 令牌必須非空才繼續。下面鑑權處原來的寫法是「令牌為空 ⇒ return true（放行）」，
    // 註釋寫著"啟動時已自動生成並持久化"—— 等於承認那一行不可達，可它是一條**失敗開放**的分支：
    // 一旦真的空了（寫盤異常被吞、以後新增"關閉鑑權"之類的配置），控制臺上那些
    // 改配置 / 發消息 / 讀聊天記錄的接口會變成完全免鑑權，而 Host 白名單只擋跨機訪問、
    // 擋不住本機進程。這裡改成失敗關閉：寧可啟動時報錯，也不要靜默開著一個無鑑權的管理 API。
    if (!consoleToken) throw new Error('控制臺令牌為空：拒絕以無鑑權方式啟動控制臺 API');
    if (!tokenValid && configuredToken) log(`控制臺 config.consoleToken 長度/字符不合法，已忽略並回退到自動生成令牌`);
    if (!configuredToken) log('控制臺未配置 consoleToken，已自動生成並保存到 state/console-token');
    // 二代會話級隔離：MCP 工具調用時若帶 x-agent-token，則必須匹配該會話的 agentToken。
    // 控制臺/管理端請求不帶此頭，仍走 consoleToken 管理通道。
    //
    // 定長比較：會話令牌同樣是憑據，`===` 會在首個不同字符處短路，本機進程理論上
    // 可用響應時延逐字節試探。與控制臺令牌（見下方 timingSafeEqual）保持一致。
    const tokenEq = (a, b) => {
      if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
      const x = Buffer.from(a, 'utf8');
      const y = Buffer.from(b, 'utf8');
      return x.length === y.length && crypto.timingSafeEqual(x, y);
    };
    const agentTokenOk = (key, token) => {
      const canonical = canonicalV2Key(key);
      const st = socialV2.conversations.get(canonical ?? key);
      return !!st && !!st.agentToken && tokenEq(token, st.agentToken);
    };
    /**
     * 令牌是否匹配**任意**一個活躍二代會話。
     *
     * 用途是集中式縱深防禦（見下方 x-agent-call 關卡）：各端點自己那套
     * `if (x-agent-token && !agentTokenOk(key, token))` 把關的是「這個令牌能不能動這個
     * 會話」；這裡把關的是「這到底是不是一次智能體調用」。兩層都需要，因為前者在
     * 端點漏寫時會整個失效。
     */
    const isLiveAgentToken = (token) => {
      if (typeof token !== 'string' || !token) return false;
      for (const st of socialV2.conversations.values()) {
        if (st?.agentToken && tokenEq(token, st.agentToken)) return true;
      }
      return false;
    };
    // 二代會話工具必須仍命中當前模式的白名單/准入；避免白名單移除後舊 agentToken 繼續讀狀態。
    const v2SessionAllowed = (key) => {
      if (!isSessionAllowedInCurrentMode(key)) return false;
      if (currentMode !== 'closed-agent') return true;
      const match = /^(group|private):(\d+)$/.exec(String(key));
      return !!match && allowed(match[1], match[2], cfg);
    };

    /**
     * 隱私分級：agent 調用時默認剝掉標識性字段（QQ 號、管理員身份）。
     *
     * 為什麼：`userId` / `isOwner` 是**標識性信息** —— 模型拿到之後既能把它們寫進別的
     * 會話，也能在群裡報出來；而 agent 真正用到的場景很窄（主要是 `atUserId` 點名，
     * 那可以用群名片對應）。默認不給，需要時由 `socialV2.privacy.exposeUserId = true`
     * 顯式打開；控制臺（非 agent 調用）不受影響 —— 操作者本來就能看到這些。
     *
     * 遞歸處理：這些字段可能出現在嵌套結構裡（members[].userId、消息詳情裡的 sender 等）。
     */
    const agentMemberView = (value, agentCall) => {
      if (!agentCall || cfg.socialV2?.privacy?.exposeUserId === true) return value;
      if (Array.isArray(value)) return value.map((item) => agentMemberView(item, true));
      if (!value || typeof value !== 'object') return value;
      return Object.fromEntries(
        Object.entries(value)
          .filter(([name]) => !['userId', 'user_id', 'isOwner'].includes(name))
          .map(([name, child]) => [name, agentMemberView(child, true)])
      );
    };

    const server = http.createServer(async (req, res) => {
      let url;
      try { url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`); }
      catch {
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8', 'Connection': 'close' });
        res.end(JSON.stringify({ ok: false, error: '無效的請求地址' }));
        return;
      }
      const SECURITY_HEADERS = {
        'X-Frame-Options': 'DENY',
        'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'",
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer'
      };
      const sendJson = (obj, status = 200, { safeError = false } = {}) => {
        // 內部異常只寫本機日誌；上游錯誤和文件系統錯誤可能含路徑、響應體或堆棧。
        if (status >= 500 && obj?.ok === false && !safeError) {
          log(`控制臺請求失敗 ${req.method} ${url.pathname}:`, obj.error);
          obj = {
            ok: false, error: '操作失敗，請查看本機 state/bridge.log 排查。',
            ...(obj.status ? { status: obj.status } : {})
          };
        }
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...SECURITY_HEADERS });
        res.end(JSON.stringify(obj, null, 2));
      };
      const readBody = () => new Promise((resolve, reject) => {
        const MAX_BODY_BYTES = 1_000_000;
        const chunks = [];
        let total = 0;
        let settled = false;
        let bodyTimer = null;
        const fail = (status, message) => {
          if (settled) return;
          settled = true;
          if (bodyTimer) clearTimeout(bodyTimer);
          const err = new Error(message);
          err.statusCode = status;
          reject(err);
        };
        const done = (val) => {
          if (settled) return;
          settled = true;
          if (bodyTimer) clearTimeout(bodyTimer);
          resolve(val);
        };
        // 提前按 Content-Length 拒絕超限請求體
        const declared = Number(req.headers['content-length']);
        if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
          fail(413, '請求體過大（超過 1MB）');
          return;
        }
        bodyTimer = setTimeout(() => fail(400, '請求體讀取超時'), 30000);
        req.on('data', (c) => {
          if (settled) return;
          const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
          total += buf.length;
          if (total > MAX_BODY_BYTES) {
            req.pause();
            fail(413, '請求體過大（超過 1MB）');
            return;
          }
          chunks.push(buf);
        });
        req.on('end', () => {
          if (settled) return;
          const data = Buffer.concat(chunks).toString('utf8');
          if (!data.trim()) { done({}); return; }
          let parsed;
          try { parsed = JSON.parse(data); } catch { fail(400, '請求體必須是合法 JSON'); return; }
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            fail(400, '請求體必須是 JSON 對象');
            return;
          }
          done(parsed);
        });
        // 請求體超限/連接異常時也要結束等待，避免 handler 懸掛
        req.on('error', () => fail(400, '請求體讀取失敗'));
        req.on('aborted', () => fail(400, '請求體讀取中斷'));
      });
      // 瀏覽器會自動請求 /favicon.ico，且**不帶控制臺令牌**。若讓它落到下面的鑑權分支，
      // 每次打開控制臺都會在 DevTools 裡留一條 401 噪音（離線預覽 fixture 早已用 204 處理，
      // 真實服務端此前與自己的 fixture 行為不一致）。這裡在任何鑑權之前直接 204 收掉。
      if (req.method === 'GET' && (url.pathname === '/favicon.ico' || url.pathname === '/apple-touch-icon.png')) {
        res.writeHead(204, SECURITY_HEADERS);
        res.end();
        return;
      }
      // Host 頭校驗（DNS rebinding 硬化）：控制臺只監聽 127.0.0.1，因此合法請求的 Host
      // 只可能是 127.0.0.1 / localhost / [::1] 加本端口。攻擊者用一個 TTL=0 的域名解析到
      // 127.0.0.1 時，瀏覽器會把 evil.com:3100 當作同源，Origin 校驗隨之失效；卡住 Host
      // 這一層後，這類請求在進入任何業務分支之前就被拒掉。
      // 反代/端口轉發場景會被一併拒絕——這是有意的（要遠程訪問請用 SSH 隧道並自行承擔）。
      const hostHeader = String(req.headers.host ?? '');
      // 用**實際綁定端口**而不是配置值：測試夾具用 consolePort: 0 讓系統分配端口，
      // 配置裡那個 0 不是請求裡的 Host 端口。請求必然發生在 listen 之後，所以這裡拿得到。
      const boundPort = server.address()?.port ?? port;
      const allowedHosts = [`127.0.0.1:${boundPort}`, `localhost:${boundPort}`, `[::1]:${boundPort}`];
      if (!allowedHosts.includes(hostHeader.toLowerCase())) {
        sendJson({ ok: false, error: `Host 頭不被允許（${hostHeader || '缺失'}）：控制臺只接受本機迴環訪問` }, 403);
        return;
      }
      // 控制臺鑑權：所有請求需帶 x-console-token 或 ?token=
      // 定長比較：`!==` 會在第一個不同的字符處短路，理論上可被本機進程用響應時延逐字節試探。
      // 令牌是 192 bit 隨機值且只監聽迴環，所以這是縱深防禦而非在野漏洞。
      const suppliedToken = String(url.searchParams.get('token') ?? req.headers['x-console-token'] ?? '');
      const tokenMatches = (() => {
        if (!consoleToken) return false; // 上面已拒絕空令牌；真出現也只許失敗關閉，絕不 return true
        const a = Buffer.from(suppliedToken, 'utf8');
        const b = Buffer.from(consoleToken, 'utf8');
        if (a.length !== b.length) return false;
        return crypto.timingSafeEqual(a, b);
      })();
      if (consoleToken && !tokenMatches) {
        if (req.method === 'GET' && url.pathname === '/') {
          res.writeHead(401, { 'content-type': 'text/html; charset=utf-8', ...SECURITY_HEADERS });
          res.end('<!doctype html><meta charset="utf-8"><title>需要令牌</title><script>const t=prompt(\'請輸入控制臺訪問令牌\');if(t)location.href=\'/?token=\'+encodeURIComponent(t);</script>');
        } else {
          sendJson({ ok: false, error: '未授權：請提供控制臺訪問令牌' }, 401);
        }
        return;
      }
      // 智能體調用隔離（集中關卡）。
      //
      // 背景：控制臺令牌是「管理端全權」，會話令牌是「只能動自己這個會話」。MCP 工具進程
      // 兩者都持有，所以「這次請求到底是智能體發的還是管理端發的」必須由請求自己聲明。
      // 各端點用 `if (x-agent-token && !agentTokenOk(...))` 做會話綁定校驗，但那個寫法在
      // **頭缺失時整條跳過** —— 而頭缺失恰恰是模型沒傳 token 時的自然結果
      // （舊版 mcp-snowluma-safe.js 用 `...(token ? {...} : {})` 直接省略了這個頭）。
      // 於是「漏傳令牌」不是被拒絕，而是**升級成控制臺全權**：典型的 confused deputy。
      //
      // 現在 MCP 端一律帶上 x-agent-call: 1；帶了令牌就必須命中某個活躍會話，
      // 端點自己漏寫校驗也不會退回管理端。
      //
      // 但「沒帶令牌」的智能體調用不能一律拒絕：closed-agent（管理員私聊）模式下模型
      // 本來就**沒有**會話令牌（令牌只在 reserved2 的喚醒提示裡下發），而 qq_send_group_message
      // / qq_list_groups 等工具必須在這個模式裡可用（工具描述寫的也是"closed-agent 模式不需要"）。
      // 這些端點各自按模式判定（/api/send/* 只在 closed-agent 放行；/api/images/* 在 reserved2
      // 強制要令牌；/api/status 對智能體調用只回最小對象），所以這裡把「無令牌智能體調用」
      // 限制到這條非 v2 會話面；整個 /api/socialV2/ 前綴一概不放——那裡的 token 校驗全是
      // `if (x-agent-token && …)`，放進來就等於退化成管理端全權（confused deputy）。
      if (req.headers['x-agent-call'] !== undefined) {
        const agentToken = req.headers['x-agent-token'];
        const hasToken = typeof agentToken === 'string' && agentToken !== '';
        if (hasToken && !isLiveAgentToken(agentToken)) {
          sendJson({ ok: false, error: '未授權：智能體調用攜帶的會話令牌無效' }, 403);
          return;
        }
        if (!hasToken) {
          const tokenlessAgentAllowed = url.pathname === '/api/status'
            || url.pathname.startsWith('/api/send/')
            || url.pathname.startsWith('/api/images/');
          if (!tokenlessAgentAllowed) {
            sendJson({ ok: false, error: '未授權：該接口的智能體調用必須攜帶有效的會話令牌' }, 403);
            return;
          }
        }
      }
      // CSRF 防護：所有寫操作必須是 application/json，且（若帶 Origin）必須來自本機頁面。
      // 默認未配 consoleToken 時，這可阻止任意網頁用表單/跨站請求觸發
      // /api/restart、/api/workspace/reset、/api/role 等破壞性接口。
      if (req.method !== 'GET') {
        const ctype = String(req.headers['content-type'] ?? '');
        if (!ctype.toLowerCase().includes('application/json')) {
          sendJson({ ok: false, error: '請求必須是 application/json' }, 415);
          return;
        }
        const origin = req.headers['origin'];
        if (origin) {
          let originHost = '';
          try { originHost = new URL(String(origin)).host; } catch {}
          if (![`127.0.0.1:${boundPort}`, `localhost:${boundPort}`, `[::1]:${boundPort}`].includes(originHost)) {
            sendJson({ ok: false, error: '跨站請求被拒絕' }, 403);
            return;
          }
        }
      }
      try {
        // 空 agent token 一律拒絕，防止 MCP 傳入空字符串時被當作“管理端/無 token”繞過校驗
        const closedAgentMedia = currentMode === 'closed-agent' && [
          '/api/socialV2/sticker-list', '/api/socialV2/sticker-image',
          '/api/socialV2/send-sticker', '/api/socialV2/self-image'
        ].includes(url.pathname);
        if (req.headers['x-agent-token'] === '') {
          sendJson({ ok: false, error: 'agent token 不能為空' }, 403);
          return;
        }
        // 暫停二代 AI 時，所有帶 agent token 的 v2 工具調用一律拒絕
        if (!closedAgentMedia && socialV2.paused && req.headers['x-agent-token'] && (url.pathname.startsWith('/api/socialV2/') || url.pathname.startsWith('/api/send/') || url.pathname.startsWith('/api/images/'))) {
          sendJson({ ok: false, error: 'AI 已暫停，當前不允許執行 v2 工具' }, 403);
          return;
        }
        // 二代模式總開關：關閉後 agent token 調用的 v2 工具全部拒絕（控制臺仍可管理）
        if (!closedAgentMedia && cfg.socialV2?.enabled === false && req.headers['x-agent-token'] && (url.pathname.startsWith('/api/socialV2/') || url.pathname.startsWith('/api/send/') || url.pathname.startsWith('/api/images/'))) {
          sendJson({ ok: false, error: '二代模式已關閉，當前不允許執行 v2 工具' }, 403);
          return;
        }
        // 模式隔離：帶 agent token 的 v2 接口只允許在 reserved2 模式下使用
        if (req.headers['x-agent-token'] && url.pathname.startsWith('/api/socialV2/') && currentMode !== 'reserved2' && !closedAgentMedia) {
          sendJson({ ok: false, error: '該接口僅 reserved2 模式可用' }, 403);
          return;
        }
        // 管理端專用 v2 接口：帶 agent token 的請求一律拒絕，防止 MCP 工具越權訪問控制臺功能
        // /api/socialV2/initial-prompt 也在這裡：它是操作者寫給 AI 的"環境背景"，
        // 讓 AI 自己讀/改等於把控制臺的管理輸入（以及未來可能寫入的其它群信息）交給會話主體。
        const adminOnlyV2Paths = ['/api/socialV2/config', '/api/socialV2/activity', '/api/socialV2/reset', '/api/socialV2/states', '/api/socialV2/wake', '/api/socialV2/initial-prompt'];
        if (req.headers['x-agent-token'] && (adminOnlyV2Paths.includes(url.pathname) || (url.pathname === '/api/socialV2/feedback' && req.method === 'GET') || (url.pathname === '/api/socialV2/tool-log' && req.method === 'GET'))) {
          sendJson({ ok: false, error: '該接口僅控制臺可用' }, 403);
          return;
        }
        // 表情庫管理接口只允許控制臺（帶 agent token 的 v2 工具一律拒絕，防止越權改庫）
        if (req.headers['x-agent-token'] && (url.pathname === '/api/stickers' || url.pathname.startsWith('/api/stickers/'))) {
          sendJson({ ok: false, error: '該接口僅控制臺可用' }, 403);
          return;
        }
        // agent token 默認拒絕：MCP 的 v2 工具同時攜帶 x-console-token 與 x-agent-token，
        // 因此僅靠控制臺令牌擋不住 AI。這裡改成白名單：只有 AI 真正需要的面放行，
        // 其餘（人格/提示詞/思考強度/白名單/重啟…）一律 403——避免以後新增管理端點時忘記拉黑。
        if (req.headers['x-agent-token']) {
          const agentAllowed = url.pathname === '/api/status'
            || url.pathname.startsWith('/api/socialV2/')
            || url.pathname.startsWith('/api/send/')
            || url.pathname.startsWith('/api/images/')
            || url.pathname === '/api/authorize/read';
          if (!agentAllowed) {
            sendJson({ ok: false, error: '該接口僅控制臺可用' }, 403);
            return;
          }
        }
        // 只讀降級：黑話庫/表情庫在啟動時加載失敗時，寫接口必須**明確失敗**。
        // 舊行為是 save 函數裡只打一行日誌就 return，而接口照樣回 {ok:true}：
        // 控制臺顯示"✅ 已保存"，實際只改在內存裡，重啟後全部消失。
        if (req.method !== 'GET') {
          const readonlyStore = (!slangStoreWritable && (url.pathname === '/api/slang'
            || url.pathname === '/api/slang/clear'
            || url.pathname === '/api/slang/extract'
            || url.pathname === '/api/slang/research'
            || url.pathname.startsWith('/api/slang/batch-')
            || url.pathname === '/api/socialV2/slang/submit')) ? '黑話庫'
            : (!stickerStoreWritable && (url.pathname === '/api/stickers/sync'
              || url.pathname === '/api/stickers/note'
              || url.pathname === '/api/stickers/remark'
              || url.pathname === '/api/socialV2/sticker-note'
              || url.pathname === '/api/socialV2/sticker-remark'
              || url.pathname === '/api/socialV2/collect-sticker')) ? '表情庫'
              : '';
          if (readonlyStore) {
            sendJson({ ok: false, error: `${readonlyStore}處於只讀降級狀態（啟動時加載失敗，未覆蓋原文件），本次修改不會落盤；請修復 state/ 下的對應文件後重啟橋接` }, 503, { safeError: true });
            return;
          }
        }
        if (req.method === 'GET' && url.pathname === '/') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', ...SECURITY_HEADERS });
          try {
            res.end(fs.readFileSync(path.join(ROOT, 'public', 'console.html'), 'utf8'));
          } catch {
            res.end('控制臺頁面缺失：qq-bridge/public/console.html');
          }
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/status') {
          const rs = readRoleState();
          // 帶 agent token 的調用來自 QQ 群裡的 AI：只能拿到它自己該知道的運行狀態。
          // activity 是**全局**收發摘要（含其它群的發言片段與告警），ownerQQ/白名單屬於管理信息，
          // 都不能給到會話級主體，否則 A 群的 AI 能讀到 B 群的內容。
          // 判定「是不是智能體調用」必須同時看 x-agent-call：無令牌的智能體調用
          // （舊只讀工具的模式探測）不帶 x-agent-token，但它同樣**絕不能**拿到管理端字段
          // —— ownerQQ / 白名單 / activity（含其它群的發言片段）是跨群管理信息。
          // 只認 token 會讓這類請求落到下面的完整對象上，等於把 A 群的 AI 變成管理端。
          if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
            sendJson({
              mode: currentMode,
              role: rs.role ?? null,
              roleMode: rs.mode ?? 'active',
              dshReady,
              socialV2Paused: socialV2.paused,
            });
            return;
          }
          sendJson({
            mode: currentMode,
            closedAgentPreset,
            role: rs.role ?? null,
            roleMode: rs.mode ?? 'active',
            dshReady,
            ownerQQ: cfg.ownerQQ ?? null,
            allowGroups: cfg.allow?.groups ?? [],
            allowPrivate: cfg.allow?.private ?? [],
            socialV2Paused: socialV2.paused,
            // 上游健康只給操作者看：它包含網關診斷信息（good/hint），
            // 屬於管理側觀測，不該進 QQ 會話裡那個受限的智能體視圖。
            snowluma: snowlumaHealthSnapshot(),
            activity: readActivityTail(100)
          });
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/presets') {
          let presets = [];
          try {
            const { presets: list } = unwrap(await api.agentPresets.list({}), 'agentPreset.list');
            presets = list.map((p) => ({ id: p.id, trust: p.trust ?? 'system' }));
          } catch {}
          sendJson({ presets });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/mode') {
          const body = await readBody();
          // 規範名與歷史名都接受，落盤的始終是內部拼寫（見 MODE_INPUT_ALIASES）。
          const requestedMode = normalizeModeInput(body.mode);
          if (!requestedMode) {
            sendJson({ ok: false, error: `mode 必須是 ${VALID_MODES.join(' / ')}（simulation 為 reserved2 的規範名）` }, 400);
            return;
          }
          const existing = readJsonSafe(path.join(STATE_DIR, 'mode.json'), {});
          const next = {
            mode: requestedMode,
            // 未顯式傳 preset 時保留原值；原值也沒有就留空（= 用 DSH 默認 preset）。
            ...(body.closedAgentPreset !== undefined
              ? { closedAgentPreset: String(body.closedAgentPreset ?? '') }
              : { closedAgentPreset: String(existing.closedAgentPreset ?? '') })
          };
          atomicWriteJson(path.join(STATE_DIR, 'mode.json'), next);
          // 用字符串判斷而非真值判斷：空串是「顯式清空 preset」，也要生效。
          closedAgentPreset = next.closedAgentPreset;
          // 寫穿到 DSH 設置。refreshMode() 每 5 秒跑一次且以 DSH 的值為準（插件的 base 保證
          // 該命名空間永遠有值），所以只寫本地 state/mode.json 會在下一次輪詢時被靜默回滾。
          // 寫穿的是**內部拼寫**（`simulation` 會寫成 `reserved2`）：DSH 裡那份值會被 refreshMode
          // 讀回來當 `currentMode` 用，存規範名會讓下游那些 `=== 'reserved2'` 判斷失效。
          let dshSynced = false;
          try {
            // unwrap() 在 result.ok 為 false 時直接拋錯，所以能執行到下一行即代表寫穿已成功
            // （不要在這裡再判斷 updated?.ok —— 解包後的值恆為真，那樣的分支是死代碼）。
            unwrap(await api.settings.update({ ns: 'qq-mode', patch: { mode: requestedMode } }), 'settings.update');
            dshSynced = true;
          } catch (error) {
            log(`控制臺：模式寫穿 DSH 設置失敗（${error?.message ?? error}）；本次僅寫本地，下次 DSH 輪詢會覆蓋回滾`);
          }
          // 下面這兩個判斷比較的是「模式真的變了嗎」。必須用歸一後的值：拿 `body.mode` 比，
          // 把 `simulation` 與 `reserved2` 當成兩種模式，會在模式其實沒變時清掉二代定時器與排隊投遞。
          if (currentMode === 'reserved' && requestedMode !== 'reserved') {
            cleanupSocialForModeChange();
            log('控制臺：模式離開一代仿真模式，清理社交狀態');
          }
          if (currentMode === 'reserved2' && requestedMode !== 'reserved2') {
            clearAllSocialV2Timers();
            drainAllPromptQueues('模式切換，已取消排隊中的投遞');
            log('控制臺：模式離開二代仿真模式，清理 reserved2 定時器與排隊投遞');
          }
          currentMode = requestedMode;
          lastMode = requestedMode;
          reconcileSessionPolicies();
          if (requestedMode === 'reserved2') {
            for (const key of socialV2.conversations.keys()) {
              setupSleepTimerV2(key);
              scheduleProactiveCheckV2(key);
            }
            log('控制臺：模式進入二代仿真模式，重建有限睡眠定時器');
          }
          log(`控制臺：模式已設置為 ${requestedMode}${next.closedAgentPreset ? `（closed-agent preset: ${next.closedAgentPreset}）` : ''}${dshSynced ? '' : ' [僅本地，DSH 未同步]'}`);
          sendJson({ ok: true, mode: requestedMode, closedAgentPreset: next.closedAgentPreset, dshSynced });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/role') {
          const body = await readBody();
          const rs = readRoleState();
          if (body.role && typeof body.role === 'string') {
            const name = sanitizeRoleName(body.role);
            if (!fs.existsSync(path.join(ROOT, 'roles', name + '.md'))) {
              sendJson({ ok: false, error: `角色「${name}」不存在（roles/${name}.md）` }, 400);
              return;
            }
            writeRoleState(name, rs.mode);
            log(`控制臺：角色已設置為 ${name}`);
            sendJson({ ok: true, role: name });
          } else {
            writeRoleState(null, rs.mode);
            log('控制臺：角色已清除');
            sendJson({ ok: true, role: null });
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/role-mode') {
          const body = await readBody();
          const rs = readRoleState();
          const mode = body.mode === 'silent' ? 'silent' : 'active';
          writeRoleState(rs.role, mode);
          log(`控制臺：靜默模式 ${mode === 'silent' ? '開啟' : '關閉'}`);
          sendJson({ ok: true, roleMode: mode });
          return;
        }
        // ── 人格管理 ──────────────────────────────────────────────────────────
        if (req.method === 'GET' && url.pathname === '/api/roles') {
          const rs = readRoleState();
          const summaries = roleSummaries();
          sendJson({
            // roles 保持「人格名字符串數組」的既有契約（scripts/test-console.mjs 等調用方依賴它）；
            // 富信息放在 summaries 裡，新老調用方互不影響。
            roles: summaries.map((role) => role.name),
            summaries,
            current: rs.role ?? null,
            limits: { nameMax: ROLE_NAME_MAX, contentMaxBytes: ROLE_CONTENT_MAX_BYTES, injectMaxChars: roleInjectMaxChars },
          });
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/roles/content') {
          let name;
          try { name = validateRoleName(url.searchParams.get('name')); } catch (error) { sendJson({ ok: false, error: error.message }, 400); return; }
          if (!fs.existsSync(roleFilePath(name))) { sendJson({ ok: false, error: `人格「${name}」不存在` }, 404); return; }
          const content = readRoleContent(name);
          sendJson({
            ok: true,
            name,
            content,
            chars: content.length,
            bytes: Buffer.byteLength(content, 'utf8'),
            warnings: roleWarnings(content),
            limits: { injectMaxChars: roleInjectMaxChars },
            stats: roleCharStats(content),
            // 每個小節在各模式下是否會被注入，供控制臺預覽「這條規則到底生不生效」
            sections: { v1: roleSectionReport(content, 'v1'), v2: roleSectionReport(content, 'v2') },
          });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/roles/limit') {
          const body = await readBody();
          const next = applyRoleInjectLimit(body.maxInjectChars);
          const configFile = path.join(ROOT, 'config.json');
          const file = readConfigObject(configFile);
          file.role = { ...(file.role ?? {}), maxInjectChars: next };
          atomicWriteJson(configFile, file);
          cfg.role = { ...(cfg.role ?? {}), maxInjectChars: next };
          roleInjectMaxChars = next;
          log(`控制臺：人格注入上限已設為 ${next} 字符（下一條消息生效）`);
          sendJson({ ok: true, maxInjectChars: next, limits: { injectMaxChars: next } });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/roles/create') {
          const body = await readBody();
          let name; let content;
          try { name = validateRoleName(body.name); content = validateRoleContent(body.content); }
          catch (error) { sendJson({ ok: false, error: error.message }, 400); return; }
          if (fs.existsSync(roleFilePath(name))) { sendJson({ ok: false, error: `人格「${name}」已存在` }, 400); return; }
          writeRoleContent(name, content);
          log(`控制臺：創建人格「${name}」（${content.length} 字符）`);
          sendJson({ ok: true, role: name, warnings: roleWarnings(content) });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/roles/update') {
          const body = await readBody();
          let name; let content;
          try { name = validateRoleName(body.name); content = validateRoleContent(body.content); }
          catch (error) { sendJson({ ok: false, error: error.message }, 400); return; }
          if (!fs.existsSync(roleFilePath(name))) { sendJson({ ok: false, error: `人格「${name}」不存在` }, 404); return; }
          writeRoleContent(name, content);
          log(`控制臺：更新人格「${name}」（${content.length} 字符）`);
          sendJson({ ok: true, role: name, chars: content.length, warnings: roleWarnings(content) });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/roles/rename') {
          const body = await readBody();
          let from; let to;
          try { from = validateRoleName(body.from); to = validateRoleName(body.to); }
          catch (error) { sendJson({ ok: false, error: error.message }, 400); return; }
          if (from === to) { sendJson({ ok: true, role: to, renamed: false }); return; }
          if (!fs.existsSync(roleFilePath(from))) { sendJson({ ok: false, error: `人格「${from}」不存在` }, 404); return; }
          if (fs.existsSync(roleFilePath(to))) { sendJson({ ok: false, error: `人格「${to}」已存在` }, 400); return; }
          fs.renameSync(roleFilePath(from), roleFilePath(to));
          const rs = readRoleState();
          const switched = rs.role === from;
          if (switched) writeRoleState(to, rs.mode);
          log(`控制臺：人格重命名「${from}」→「${to}」${switched ? '（當前啟用中，已跟隨切換）' : ''}`);
          sendJson({ ok: true, role: to, renamed: true, currentFollowed: switched });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/roles/delete') {
          const body = await readBody();
          let name;
          try { name = validateRoleName(body.name); } catch (error) { sendJson({ ok: false, error: error.message }, 400); return; }
          if (!fs.existsSync(roleFilePath(name))) { sendJson({ ok: false, error: `人格「${name}」不存在` }, 404); return; }
          fs.rmSync(roleFilePath(name));
          const rs = readRoleState();
          const cleared = rs.role === name;
          if (cleared) writeRoleState(null, rs.mode);
          log(`控制臺：刪除人格「${name}」${cleared ? '（該人格正在啟用，已同時清除當前人格）' : ''}`);
          sendJson({ ok: true, deleted: name, clearedCurrent: cleared });
          return;
        }

        // ── 仿真提示詞（一代 / 二代各自的預設內置提示詞）──────────────────────
        if (req.method === 'GET' && url.pathname === '/api/preset/sim-prompt') {
          const preset = knownPresetName(url.searchParams.get('preset'));
          if (!preset) { sendJson({ ok: false, error: `未知預設（只支持 ${Object.values(PRESET_NAMES).join(' / ')}）` }, 400); return; }
          try {
            const { prefix } = readPresetPromptText(preset);
            sendJson({
              ok: true,
              content: prefix,
              chars: prefix.length,
              bytes: Buffer.byteLength(prefix, 'utf8'),
              warnings: presetPromptWarnings(prefix),
              status: presetStatus(preset),
              presets: Object.values(PRESET_NAMES).map((n) => presetStatus(n)),
            });
          } catch (error) {
            sendJson({ ok: false, error: error?.message ?? '讀取預設失敗', status: presetStatus(preset) }, 500);
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/preset/sim-prompt') {
          const body = await readBody();
          const preset = knownPresetName(body.preset);
          if (!preset) { sendJson({ ok: false, error: `未知預設（只支持 ${Object.values(PRESET_NAMES).join(' / ')}）` }, 400); return; }
          let nextText;
          try {
            const { text, prefix } = readPresetPromptText(preset);
            // 內容沒變就不要寫：寫回會把摺疊塊規整成字面量塊（值不變但排版變化），
            // 讓一次"打開又保存"把整個提示詞塊變成全刪全加的 diff，失去可複審性。
            const normalized = String(body.content ?? '').replace(/\r\n/g, '\n').replace(/\n+$/, '');
            if (normalized === prefix) {
              const sync = syncInstalledPreset(preset);
              sendJson({ ok: true, unchanged: true, chars: prefix.length, warnings: presetPromptWarnings(prefix), synced: sync.synced, requiresRestart: sync.changed, status: presetStatus(preset) });
              return;
            }
            nextText = renderPresetPromptYaml(text, body.content, preset === PRESET_NAMES.v1 ? 'v1' : 'v2');
          } catch (error) {
            sendJson({ ok: false, error: error?.message ?? '校驗失敗' }, 400);
            return;
          }
          const warnings = presetPromptWarnings(body.content);
          let sourceBackup = null;
          try {
            sourceBackup = backupPresetFile(preset);
            atomicWriteText(presetSourceYaml(preset), nextText);
            // 同步到 DSH 實際讀取的安裝目錄。
            // 注意：安裝副本**不做倉庫內備份**——它的內容與剛寫好的源文件一致，
            // 備份它等於把含本機絕對路徑的快照塞進倉庫工作區，沒有額外價值。
            syncInstalledPreset(preset);
          } catch (error) {
            // 盡力回滾源文件，避免留下半截狀態
            if (sourceBackup && fs.existsSync(sourceBackup)) {
              try { fs.copyFileSync(sourceBackup, presetSourceYaml(preset)); } catch {}
            }
            sendJson({ ok: false, error: `寫入失敗：${error?.message ?? error}` }, 500);
            return;
          }
          log(`控制臺：${preset} 仿真提示詞已更新（${String(body.content ?? '').length} 字符）${warnings.length ? `，${warnings.length} 條警告` : ''}；需重啟 DSH 生效`);
          sendJson({
            ok: true,
            chars: String(body.content ?? '').length,
            warnings,
            synced: fs.existsSync(installedPresetYaml(preset)),
            requiresRestart: true,
            status: presetStatus(preset),
          });
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/preset/sim-prompt/backups') {
          const preset = knownPresetName(url.searchParams.get('preset'));
          if (!preset) { sendJson({ ok: false, error: `未知預設（只支持 ${Object.values(PRESET_NAMES).join(' / ')}）` }, 400); return; }
          try {
            sendJson({ ok: true, backups: listPresetBackups(preset) });
          } catch (error) {
            sendJson({ ok: false, error: error?.message ?? '讀取備份失敗' }, 500);
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/preset/sim-prompt/restore') {
          const body = await readBody();
          const preset = knownPresetName(body.preset);
          if (!preset) { sendJson({ ok: false, error: `未知預設（只支持 ${Object.values(PRESET_NAMES).join(' / ')}）` }, 400); return; }
          try {
            const requested = String(body.file ?? '').trim();
            const candidates = listPresetBackups(preset).map((b) => b.file);
            const target = requested || candidates[0];
            // 只允許還原本預設目錄下的備份文件，拒絕任何路徑穿越
            if (!target || !candidates.includes(target)) { sendJson({ ok: false, error: '沒有可用的備份' }, 400); return; }
            const backupPath = path.join(PRESET_BACKUP_DIR, target);
            const restored = fs.readFileSync(backupPath, 'utf8');
            const restoredPrefix = extractPresetPrefix(restored);
            if (restoredPrefix === null) { sendJson({ ok: false, error: '備份內容不是有效的預設文件' }, 400); return; }
            // 還原路徑必須與保存路徑同樣嚴格：舊備份可能來自安全基線加入之前，
            // 直接還原會把弱化版提示詞（缺「你沒有本地工具」等不變量）寫回去。
            // 不變量清單**按預設取**：一代本來就沒有「你沒有本地工具」這類工具面表述。
            const blockers = presetPromptBlockers(restoredPrefix, preset === PRESET_NAMES.v1 ? 'v1' : 'v2');
            if (blockers.length) {
              sendJson({ ok: false, error: `該備份不滿足當前的安全不變量，拒絕還原：${blockers.join('；')}` }, 400);
              return;
            }
            backupPresetFile(preset);
            atomicWriteText(presetSourceYaml(preset), restored);
            syncInstalledPreset(preset);
            log(`控制臺：${preset} 仿真提示詞已還原自備份 ${target}；需重啟 DSH 生效`);
            sendJson({ ok: true, restoredFrom: target, requiresRestart: true });
          } catch (error) {
            sendJson({ ok: false, error: error?.message ?? '還原失敗' }, 500);
          }
          return;
        }

        // ── 黑話庫管理 ──────────────────────────────────────────────────────
        if (req.method === 'GET' && url.pathname === '/api/slang') {
          const status = url.searchParams.get('status') || '';
          const list = status ? slangEntries.filter((e) => e.status === status) : slangEntries;
          sendJson({ entries: list, config: cfg.slang, writable: slangStoreWritable });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/slang') {
          const body = await readBody();
          const content = String(body.content ?? '').trim();
          if (!content) { sendJson({ ok: false, error: '黑話內容不能為空' }, 400); return; }
          if (slangEntries.some((e) => e.content === content && normalizeSlangScope(e.scope) === 'global')) { sendJson({ ok: false, error: `黑話「${content}」已存在` }, 400); return; }
          const entry = createSlangEntry({
            content,
            meaning: String(body.meaning ?? '').trim(),
            usage: String(body.usage ?? '').trim(),
            example: String(body.example ?? '').trim(),
            risk: String(body.risk ?? '').trim(),
            sources: Array.isArray(body.sources) ? body.sources.map(String).filter(Boolean) : [],
            status: body.status === SLANG_STATUS.CANDIDATE ? SLANG_STATUS.CANDIDATE : SLANG_STATUS.CONFIRMED,
            source: 'manual',
            evidence: Array.isArray(body.evidence) ? body.evidence : []
          });
          slangEntries.push(entry);
          saveSlangStore();
          log(`控制臺：新增黑話「${content}」`);
          sendJson({ ok: true, entry });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/slang/clear') {
          const body = await readBody();
          const status = String(body.status ?? '').trim();
          if (status && ![SLANG_STATUS.CANDIDATE, SLANG_STATUS.CONFIRMED, SLANG_STATUS.REJECTED].includes(status)) {
            sendJson({ ok: false, error: `無效的 status：${status}，僅支持 candidate/confirmed/rejected 或留空全部刪除` }, 400);
            return;
          }
          let removedCount = 0;
          if (status) {
            removedCount = slangEntries.filter((e) => e.status === status).length;
            slangEntries = slangEntries.filter((e) => e.status !== status);
          } else {
            removedCount = slangEntries.length;
            slangEntries = [];
            // 清空所有時同步清掉待提取窗口和冷卻，避免“刪了又回來”
            slangWindows.clear();
            slangExtractionCooldowns.clear();
            slangSubmitTimes.clear();
            slangResearchingIds.clear();
          }
          saveSlangStore();
          log(`控制臺：清空黑話 ${removedCount} 條${status ? `（${status}）` : ''}`);
          sendJson({ ok: true, removedCount });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/slang/batch-delete') {
          const body = await readBody();
          const ids = Array.isArray(body.ids) ? body.ids.map(String).filter(Boolean) : [];
          const status = String(body.status ?? '').trim();
          if (ids.length) {
            const idSet = new Set(ids);
            const before = slangEntries.length;
            slangEntries = slangEntries.filter((e) => !idSet.has(e.id));
            const removedCount = before - slangEntries.length;
            if (!removedCount) { sendJson({ ok: false, error: '沒有匹配到要刪除的黑話' }, 404); return; }
            saveSlangStore();
            log(`控制臺：批量刪除黑話 ${removedCount} 條`);
            sendJson({ ok: true, removedCount });
            return;
          }
          if (status && ![SLANG_STATUS.CANDIDATE, SLANG_STATUS.CONFIRMED, SLANG_STATUS.REJECTED].includes(status)) {
            sendJson({ ok: false, error: `無效的 status：${status}` }, 400);
            return;
          }
          if (!status) { sendJson({ ok: false, error: '請提供 ids 或 status' }, 400); return; }
          const removedCount = slangEntries.filter((e) => e.status === status).length;
          slangEntries = slangEntries.filter((e) => e.status !== status);
          saveSlangStore();
          log(`控制臺：批量刪除黑話 ${removedCount} 條（${status}）`);
          sendJson({ ok: true, removedCount });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/slang/batch-confirm') {
          const body = await readBody();
          const ids = Array.isArray(body.ids) ? body.ids.map(String).filter(Boolean) : [];
          if (!ids.length) { sendJson({ ok: false, error: '請選擇要確認的黑話' }, 400); return; }
          let confirmedCount = 0;
          let skippedCount = 0;
          const skipped = [];
          for (const id of ids) {
            const idx = slangEntries.findIndex((e) => e.id === id);
            if (idx < 0) { skippedCount++; skipped.push({ id, reason: '不存在' }); continue; }
            const entry = slangEntries[idx];
            if (entry.status !== SLANG_STATUS.CANDIDATE) { skippedCount++; skipped.push({ id, content: entry.content, reason: '不是候選' }); continue; }
            if (!entry.meaning || !String(entry.meaning).trim()) { skippedCount++; skipped.push({ id, content: entry.content, reason: '缺少含義' }); continue; }
            entry.status = SLANG_STATUS.CONFIRMED;
            entry.updatedAt = new Date().toISOString();
            confirmedCount++;
          }
          if (confirmedCount) saveSlangStore();
          log(`控制臺：批量確認黑話 ${confirmedCount} 條，跳過 ${skippedCount} 條`);
          sendJson({ ok: true, confirmedCount, skippedCount, skipped: skipped.slice(0, 20) });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/slang/batch-reject') {
          const body = await readBody();
          const ids = Array.isArray(body.ids) ? body.ids.map(String).filter(Boolean) : [];
          if (!ids.length) { sendJson({ ok: false, error: '請選擇要拒絕的黑話' }, 400); return; }
          let rejectedCount = 0;
          for (const id of ids) {
            const idx = slangEntries.findIndex((e) => e.id === id);
            if (idx < 0) continue;
            const entry = slangEntries[idx];
            if (entry.status === SLANG_STATUS.REJECTED) continue;
            entry.status = SLANG_STATUS.REJECTED;
            entry.updatedAt = new Date().toISOString();
            rejectedCount++;
          }
          if (rejectedCount) saveSlangStore();
          log(`控制臺：批量拒絕黑話 ${rejectedCount} 條`);
          sendJson({ ok: true, rejectedCount });
          return;
        }
        const slangMatch = url.pathname.match(/^\/api\/slang\/([^/]+)(?:\/(confirm|reject))?$/);
        if (req.method === 'PATCH' && slangMatch && !slangMatch[2]) {
          const id = slangMatch[1];
          const idx = slangEntries.findIndex((e) => e.id === id);
          if (idx < 0) { sendJson({ ok: false, error: '黑話不存在' }, 404); return; }
          const body = await readBody();
          const entry = { ...slangEntries[idx] };
          if (body.content !== undefined) entry.content = String(body.content ?? '').trim();
          if (body.content !== undefined && slangEntries.some((e) => e.id !== id && e.content === entry.content
              && normalizeSlangScope(e.scope) === normalizeSlangScope(entry.scope))) {
            sendJson({ ok: false, error: `黑話「${entry.content}」已存在` }, 400);
            return;
          }
          if (body.meaning !== undefined) entry.meaning = String(body.meaning ?? '').trim();
          if (body.usage !== undefined) entry.usage = String(body.usage ?? '').trim();
          if (body.example !== undefined) entry.example = String(body.example ?? '').trim();
          if (body.risk !== undefined) entry.risk = String(body.risk ?? '').trim();
          if (body.sources !== undefined) entry.sources = Array.isArray(body.sources) ? body.sources.map(String).filter(Boolean).slice(0, 10) : [];
          if (body.status !== undefined && [SLANG_STATUS.CANDIDATE, SLANG_STATUS.CONFIRMED, SLANG_STATUS.REJECTED].includes(body.status)) entry.status = body.status;
          if (!entry.content) { sendJson({ ok: false, error: '黑話內容不能為空' }, 400); return; }
          entry.updatedAt = new Date().toISOString();
          slangEntries[idx] = entry;
          saveSlangStore();
          log(`控制臺：更新黑話「${entry.content}」`);
          sendJson({ ok: true, entry });
          return;
        }
        if (req.method === 'POST' && slangMatch && slangMatch[2] === 'confirm') {
          const id = slangMatch[1];
          const idx = slangEntries.findIndex((e) => e.id === id);
          if (idx < 0) { sendJson({ ok: false, error: '黑話不存在' }, 404); return; }
          const body = await readBody();
          const entry = slangEntries[idx];
          if (body.meaning !== undefined) entry.meaning = String(body.meaning ?? '').trim();
          if (body.usage !== undefined) entry.usage = String(body.usage ?? '').trim();
          if (body.example !== undefined) entry.example = String(body.example ?? '').trim();
          if (body.risk !== undefined) entry.risk = String(body.risk ?? '').trim();
          if (body.sources !== undefined) entry.sources = Array.isArray(body.sources) ? body.sources.map(String).filter(Boolean).slice(0, 10) : [];
          if (!entry.meaning) {
            sendJson({ ok: false, error: '請先填寫含義再確認，否則不會注入 AI 上下文' }, 400);
            return;
          }
          entry.status = SLANG_STATUS.CONFIRMED;
          entry.updatedAt = new Date().toISOString();
          saveSlangStore();
          log(`控制臺：確認黑話「${entry.content}」`);
          sendJson({ ok: true, entry });
          return;
        }
        if (req.method === 'POST' && slangMatch && slangMatch[2] === 'reject') {
          const id = slangMatch[1];
          const idx = slangEntries.findIndex((e) => e.id === id);
          if (idx < 0) { sendJson({ ok: false, error: '黑話不存在' }, 404); return; }
          const entry = slangEntries[idx];
          entry.status = SLANG_STATUS.REJECTED;
          entry.updatedAt = new Date().toISOString();
          saveSlangStore();
          log(`控制臺：拒絕黑話「${entry.content}」`);
          sendJson({ ok: true, entry });
          return;
        }
        if (req.method === 'DELETE' && slangMatch && !slangMatch[2]) {
          const id = slangMatch[1];
          const idx = slangEntries.findIndex((e) => e.id === id);
          if (idx < 0) { sendJson({ ok: false, error: '黑話不存在' }, 404); return; }
          const [removed] = slangEntries.splice(idx, 1);
          saveSlangStore();
          log(`控制臺：刪除黑話「${removed.content}」`);
          sendJson({ ok: true, removed });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/slang/extract') {
          if (cfg.slang?.enabled === false) { sendJson({ ok: false, error: '黑話學習已關閉（slang.enabled=false）' }, 400); return; }
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          if (key && slangWindows.has(key)) {
            queueSlangTask(() => runSlangExtraction(key));
            sendJson({ ok: true, key });
          } else {
            const firstKey = slangWindows.keys().next().value;
            if (!firstKey) { sendJson({ ok: false, error: '當前沒有可學習消息窗口' }, 400); return; }
            queueSlangTask(() => runSlangExtraction(firstKey));
            sendJson({ ok: true, key: firstKey });
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/slang/research') {
          if (cfg.slang?.enabled === false) { sendJson({ ok: false, error: '黑話學習已關閉（slang.enabled=false）' }, 400); return; }
          const body = await readBody();
          const ids = Array.isArray(body.ids) ? body.ids.map(String) : [];
          const candidates = ids.length
            ? slangEntries.filter((e) => ids.includes(e.id) && e.status === SLANG_STATUS.CANDIDATE)
            : slangEntries.filter((e) => e.status === SLANG_STATUS.CANDIDATE);
          if (!candidates.length) { sendJson({ ok: false, error: '沒有可研究的候選黑話' }, 400); return; }
          queueSlangTask(() => runSlangResearch(candidates));
          sendJson({ ok: true, count: candidates.length });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/slang/config') {
          const body = await readBody();
          const oldPreset = cfg.slang?.learnerPreset;
          const oldWorkspaceTitle = cfg.slang?.workspaceTitle;
          const configFile = path.join(ROOT, 'config.json');
          const file = readConfigObject(configFile);
          const merged = { ...(file.slang ?? {}), ...body };
          if (typeof merged.enabled === 'boolean') merged.enabled = merged.enabled;
          else if (merged.enabled !== undefined) merged.enabled = merged.enabled === true;
          if (merged.extractMinMessages !== undefined) merged.extractMinMessages = Math.max(1, Math.round(Number(merged.extractMinMessages) || 1));
          if (merged.extractCooldownMs !== undefined) merged.extractCooldownMs = Math.max(0, Math.round(Number(merged.extractCooldownMs) || 0));
          if (merged.injectMax !== undefined) merged.injectMax = Math.min(30, Math.max(1, Math.round(Number(merged.injectMax) || 1)));
          if (merged.autoResearch !== undefined) merged.autoResearch = merged.autoResearch === true;
          if (merged.learnerPreset !== undefined) merged.learnerPreset = String(merged.learnerPreset ?? '').trim();
          if (merged.workspaceTitle !== undefined) merged.workspaceTitle = String(merged.workspaceTitle ?? '').trim() || 'QQ 黑話學習';
          if (body.inferenceThresholds !== undefined) {
            const raw = Array.isArray(body.inferenceThresholds)
              ? body.inferenceThresholds
              : String(body.inferenceThresholds).split(/[,，\s]+/);
            merged.inferenceThresholds = [...new Set(raw.map((n) => Math.max(1, Math.round(Number(n) || 1))))].sort((a, b) => a - b);
            if (!merged.inferenceThresholds.length) merged.inferenceThresholds = [2, 4, 8];
          }
          file.slang = merged;
          atomicWriteJson(configFile, file);
          cfg.slang = { ...cfg.slang, ...merged };
          if (body.learnerPreset !== undefined && String(body.learnerPreset ?? '').trim() !== String(oldPreset ?? '')) {
            invalidateSlangLearnerSession();
            log('黑話學習 preset 已變更，已重置學習會話');
          } else if (body.workspaceTitle !== undefined && String(body.workspaceTitle ?? '').trim() !== String(oldWorkspaceTitle ?? '')) {
            invalidateSlangLearnerSession();
            log('黑話學習工作區名已變更，已重置學習會話');
          }
          log('控制臺：黑話系統配置已更新');
          sendJson({ ok: true, config: cfg.slang });
          return;
        }
        // ── 會話查看 ──────────────────────────────────────────────────────────
        if (req.method === 'GET' && url.pathname === '/api/sessions') {
          const list = [];
          for (const [key, sessionId] of Object.entries(state.sessions)) {
            list.push({ key, sessionId, owner: key === `private:${String(cfg.ownerQQ ?? '')}` });
          }
          sendJson({ sessions: list });
          return;
        }
        // ── 掛起審批 / 提問 ───────────────────────────────────────────────────
        if (req.method === 'GET' && url.pathname === '/api/pending') {
          const list = [];
          for (const [key, p] of pending.entries()) {
            list.push({
              key,
              kind: p.kind,
              sessionId: p.sessionId,
              ...(p.kind === 'approval' ? { toolName: p.toolName, reason: p.reason, approvalId: p.approvalId } : {}),
              ...(p.kind === 'question' ? { questions: p.questions } : {})
            });
          }
          sendJson({ pending: list });
          return;
        }
        // ── 白名單可視化編輯（寫 config.json + 熱更新內存） ───────────────────
        if (req.method === 'GET' && url.pathname === '/api/whitelist') {
          sendJson({ allow: cfg.allow ?? { private: [], groups: [] }, deny: cfg.deny ?? { private: [], groups: [] }, ownerQQ: cfg.ownerQQ ?? null });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/whitelist') {
          const body = await readBody();
          const toNum = (arr) => Array.isArray(arr) ? [...new Set(arr.map((x) => Number(String(x).trim())).filter((n) => Number.isFinite(n)))] : undefined;
          const configFile = path.join(ROOT, 'config.json');
          // fail-fast：配置文件損壞時直接 500，絕不回寫，避免把整個配置清成只剩 allow/deny/ownerQQ
          const file = readConfigObject(configFile);
          const allow = {
            private: toNum(body.allow?.private) ?? (file.allow?.private ?? []),
            groups: toNum(body.allow?.groups) ?? (file.allow?.groups ?? [])
          };
          const deny = {
            private: toNum(body.deny?.private) ?? (file.deny?.private ?? []),
            groups: toNum(body.deny?.groups) ?? (file.deny?.groups ?? [])
          };
          // 管理員 QQ 可在控制臺輸入；空值=清除管理員（fail-closed），非法值拒絕寫入。
          let ownerQQ = cfg.ownerQQ ?? null;
          if (body.ownerQQ !== undefined) {
            try {
              ownerQQ = normalizeOwnerQQ(body.ownerQQ);
            } catch (error) {
              sendJson({ ok: false, error: error?.message ?? 'ownerQQ 無效' }, 400);
              return;
            }
          }
          file.allow = allow;
          file.deny = deny;
          file.ownerQQ = ownerQQ;
          atomicWriteJson(configFile, file);
          cfg.allow = { private: allow.private, groups: allow.groups };
          cfg.deny = { private: deny.private, groups: deny.groups };
          cfg.ownerQQ = ownerQQ;
          reconcileSessionPolicies();
          log(`控制臺：白名單已更新（群: ${allow.groups.join(',') || '無'}，私聊: ${allow.private.join(',') || '無'}，管理員: ${ownerQQ ?? '未設置'}）`);
          sendJson({ ok: true, allow, deny, ownerQQ });
          return;
        }

        // ── DSH 模型與思考強度 ───────────────────────────────────────────────
        if (req.method === 'GET' && url.pathname === '/api/dsh/model') {
          const provider = String(cfg.dsh?.provider || 'deepseek-official');
          const model = String(cfg.dsh?.model || 'deepseek-flash');
          // 檔位優先取 DSH 實際公佈的能力（DSH 換檔位詞彙或換 provider 時自動跟隨），失敗退回內置清單。
          let options = REASONING_EFFORT_OPTIONS.slice();
          let labels = {};
          let providerDefault = null;
          let catalogSource = 'fallback';
          try {
            if (!modelCatalogInFlight) {
              modelCatalogInFlight = withTimeout(fetchModelCatalog(), 3000, 'session/modelCatalog')
                .finally(() => { modelCatalogInFlight = null; });
            }
            const catalog = unwrap(await modelCatalogInFlight, 'session.modelCatalog');
            const group = (catalog?.groups ?? []).find((g) => g?.id === provider);
            const entry = (group?.models ?? []).find((m) => m?.id === model);
            const efforts = entry?.reasoning?.efforts;
            // DSH 對無思考能力的模型省略 reasoning；這仍是成功讀取到的能力，
            // 不能當作目錄失敗而虛構 low/high/max 檔位。
            if (entry && (entry.reasoning === undefined || Array.isArray(efforts))) {
              const valid = (efforts ?? []).filter((e) => typeof e?.id === 'string' && e.id.length > 0);
              options = valid.map((e) => e.id);
              labels = Object.fromEntries(valid.map((e) => [e.id, { name: e.name ?? '', description: e.description ?? '' }]));
              providerDefault = entry.reasoning?.defaultEffort ?? null;
              catalogSource = 'dsh';
            }
          } catch (error) {
            // 同一條失敗原因只記一次：控制臺每次刷新都會打這條接口，否則日誌會被刷爆。
            const reason = String(error?.message ?? error);
            if (!modelCatalogErrorLogged.has(reason)) {
              modelCatalogErrorLogged.add(reason);
              log(`讀取 DSH 模型能力失敗，思考強度暫用內置清單：${reason}`);
            }
          }
          options = [...new Set([...options, REASONING_EFFORT_NONE])];
          sendJson({
            provider,
            model,
            reasoningEffort: String(cfg.dsh?.reasoningEffort || REASONING_EFFORT_DEFAULT),
            options,
            labels,
            default: REASONING_EFFORT_DEFAULT,
            providerDefault,
            catalogSource,
            // selectModel 會同時寫會話級與 DSH 全局默認（~/.dsh/settings.yaml 的 agent-default-model），
            // 控制臺要把這點明確告訴管理員，避免「只想調 QQ 助手卻改了 Web GUI 新會話默認」的意外。
            globalSideEffect: true,
          });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/dsh/effort') {
          const body = await readBody();
          let effort;
          try { effort = normalizeReasoningEffort(body.reasoningEffort); }
          catch (error) { sendJson({ ok: false, error: error?.message ?? '思考強度無效' }, 400); return; }
          const configFile = path.join(ROOT, 'config.json');
          // fail-fast：配置損壞時直接 500，絕不回寫（與白名單接口同語義）
          const file = readConfigObject(configFile);
          file.dsh = { ...(file.dsh ?? {}), reasoningEffort: effort };
          atomicWriteJson(configFile, file);
          cfg.dsh = { ...(cfg.dsh ?? {}), reasoningEffort: effort };
          // 遞增代號：已在運行的會話在下一條消息會重新 selectModel（無需重啟橋接或 DSH）
          modelSelectionEpoch += 1;
          log(`控制臺：DSH 思考強度已設為 ${effort}（對已有會話於下一條消息生效）`);
          sendJson({ ok: true, reasoningEffort: effort });
          return;
        }

        // ── 安全攔截通知設置 ─────────────────────────────────────────────────
        if (req.method === 'GET' && url.pathname === '/api/security') {
          sendJson({
            security: cfg.security ?? { interceptNotify: true },
            // state/ 的 ACL 收緊結果：Windows 上改 ACL 需要管理員權限，未提權時會失敗。
            // 控制臺據此顯示警告與可複製的命令（而不是讓用戶以為已經安全）。
            // 命令必須取自 state-acl 的**安全**版本：把 (OI)(CI) 授權和 /T 混在一句裡
            // 會把子文件 DACL 清空，用戶照抄就會把自己的 state/ 弄壞。
            stateDir: {
              hardened: stateDirHardened,
              path: STATE_DIR,
              manualCommand: process.platform === 'win32'
                ? manualDirCommand(STATE_DIR)
                : `chmod 700 "${STATE_DIR}"`
            }
          });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/security') {
          const body = await readBody();
          // 支持從控制臺**重試**收緊 state/ 權限（用戶在管理員終端裡配好了權限/換了啟動方式後）。
          if (body.rehardenStateDir === true) {
            stateDirHardened = null;
            hardenStateDirAcl();
            sendJson({ ok: stateDirHardened === true, hardened: stateDirHardened, path: STATE_DIR });
            return;
          }
          const configFile = path.join(ROOT, 'config.json');
          const file = readConfigObject(configFile);
          const next = { ...(file.security ?? {}), ...body };
          if (typeof next.interceptNotify === 'boolean') next.interceptNotify = next.interceptNotify;
          else if (next.interceptNotify !== undefined) next.interceptNotify = Boolean(next.interceptNotify);
          file.security = next;
          atomicWriteJson(configFile, file);
          cfg.security = { ...(cfg.security ?? {}), ...next };
          log(`控制臺：安全攔截通知已更新（interceptNotify=${cfg.security.interceptNotify}）`);
          sendJson({ ok: true, security: cfg.security });
          return;
        }
        // ── 控制臺訪問令牌（可手動修改/生成隨機） ─────────────────────────────
        if (req.method === 'POST' && url.pathname === '/api/console/token') {
          const body = await readBody();
          let newToken = String(body.token ?? '').trim();
          const generated = !newToken;
          if (generated) {
            newToken = crypto.randomBytes(24).toString('hex');
          }
          if (newToken.length < 16) {
            sendJson({ ok: false, error: '控制臺訪問令牌至少需要 16 位；留空可生成隨機令牌' }, 400);
            return;
          }
          if (newToken.length > 128) {
            sendJson({ ok: false, error: '控制臺訪問令牌不能超過 128 位' }, 400);
            return;
          }
          if (!/^[A-Za-z0-9_-]+$/.test(newToken)) {
            sendJson({ ok: false, error: '控制臺訪問令牌只能包含字母、數字、下劃線或短橫線' }, 400);
            return;
          }
          const configFile = path.join(ROOT, 'config.json');
          const file = readConfigObject(configFile);
          // 手動令牌寫入 config.json（用戶可見、可再改）；隨機令牌寫入 state/console-token 並清空 config 中的手動值。
          file.consoleToken = generated ? '' : newToken;
          atomicWriteJson(configFile, file);
          cfg.consoleToken = generated ? '' : newToken;
          atomicWriteText(path.join(STATE_DIR, 'console-token'), newToken);
          consoleToken = newToken;
          log(`控制臺：訪問令牌已${generated ? '重新生成' : '手動修改'}（不記錄完整值）`);
          sendJson({ ok: true, token: newToken, generated });
          return;
        }
        // ── 測試發送消息（強制走白名單校驗） ───────────────────────────────────
        if (req.method === 'POST' && url.pathname === '/api/test-send') {
          const body = await readBody();
          const kind = body.kind === 'private' ? 'private' : 'group';
          const id = Number(body.id);
          const message = String(body.message ?? '').trim();
          if (!Number.isFinite(id) || id <= 0) { sendJson({ ok: false, error: '目標 id 無效' }, 400); return; }
          if (!message) { sendJson({ ok: false, error: '消息不能為空' }, 400); return; }
          if (SENSITIVE_RE.test(message)) { sendJson({ ok: false, error: '消息含敏感信息，已阻止發送' }, 403); return; }
          if (!allowed(kind, id, cfg)) { sendJson({ ok: false, error: `目標不在白名單內（${kind} ${id}），請先加入白名單` }, 403); return; }
          if (!modeAllowed(`${kind}:${id}`, kind, id, cfg, currentMode)) { sendJson({ ok: false, error: `當前模式（${currentMode}）不允許向 ${kind}:${id} 發送測試消息` }, 403); return; }
          try {
            const safeMessage = escapeCqText(redactKnownTokensOnly(message));
            const result = kind === 'private'
              ? await bot.sendPrivateMessage(id, text(safeMessage))
              : await bot.sendGroupMessage(id, text(safeMessage));
            log(`控制臺：測試發送 ${kind}:${id} 成功`);
            sendJson({ ok: true, kind, id, message_id: result?.message_id ?? result });
          } catch (error) {
            sendJson({ ok: false, error: `發送失敗: ${error?.message ?? error}` }, 500);
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/social/state') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          if (!key) { sendJson({ ok: false, error: 'key 不能為空' }, 400); return; }
          const phase = body.phase;
          if (phase === 'active') {
            // 手動進入活躍：相當於第四種觸發方式，之後按正常活躍流程跑
            enterActive(key);
            log(`控制臺：手動將 ${key} 設為活躍`);
            sendJson({ ok: true, key, phase: 'active' });
          } else if (phase === 'idle') {
            leaveActive(key);
            log(`控制臺：手動將 ${key} 設為觀望`);
            sendJson({ ok: true, key, phase: 'idle' });
          } else {
            sendJson({ ok: false, error: 'phase 必須是 active 或 idle' }, 400);
          }
          return;
        }
        // ── 仿真群友模式（社交引擎）配置 ──────────────────────────────────────
        if (req.method === 'GET' && url.pathname === '/api/social') {
          const stats = {};
          for (const [k, e] of social.pendingSummaries.entries()) stats[k] = e.items.length;
          const states = {};
          const keys = new Set([...social.states.keys(), ...social.recentMessages.keys()]);
          for (const k of keys) {
            const st = social.states.get(k);
            states[k] = { phase: st?.phase ?? 'idle' };
          }
          sendJson({ config: cfg.social, pendingSummaries: stats, states });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/social') {
          const body = await readBody();
          const configFile = path.join(ROOT, 'config.json');
          // fail-fast：配置文件損壞時直接 500，絕不回寫，避免把整個配置清成只剩 social
          const file = readConfigObject(configFile);
          const merged = { ...(file.social ?? {}), ...body };
          // 新分句邏輯不再使用舊字段：保存時統一清理，避免舊配置殘留
          for (const k of ['burstProbability', 'burstMaxMessages', 'followUpEnabled', 'followUpProbability', 'followUpDelayMinMs', 'followUpDelayMaxMs', 'followUpCooldownMs']) {
            delete merged[k];
          }
          for (const k of ['triggerProbability', 'activeCheckMinMs', 'activeCheckMaxMs', 'activeReplyDelayMinMs', 'activeReplyDelayMaxMs', 'activeDurationMinMs', 'activeDurationMaxMs', 'idleWindowMs', 'idleRetryProbability', 'idleRetryWaitMs', 'proactiveIdleThresholdMs', 'proactiveCheckMinMs', 'proactiveCheckMaxMs', 'proactiveProbability', 'maxReplyChars', 'contextWindow', 'burstIntervalMinMs', 'burstIntervalMaxMs', 'longGapMinMs', 'longGapMaxMs']) {
            if (merged[k] !== undefined) {
              const n = Number(merged[k]);
              if (Number.isFinite(n) && n >= 0) merged[k] = n;
            }
          }
          // 分條間隔 clamp 到非負
          for (const k of ['burstIntervalMinMs', 'burstIntervalMaxMs', 'longGapMinMs', 'longGapMaxMs']) {
            if (merged[k] !== undefined) merged[k] = Math.max(0, Number(merged[k]) || 0);
          }
          // 概率字段 clamp 到 0~1
          for (const k of ['triggerProbability', 'idleRetryProbability', 'proactiveProbability', 'skipProbability', 'surrenderProbability', 'longGapProbability']) {
            if (merged[k] !== undefined) merged[k] = Math.min(1, Math.max(0, Number(merged[k])));
          }
          // contextWindow 限制 1~100
          if (merged.contextWindow !== undefined) {
            merged.contextWindow = Math.min(100, Math.max(1, Math.round(Number(merged.contextWindow))));
          }
          // 布爾字段
          for (const k of ['activeDurationEnabled', 'proactiveEnabled', 'burstEnabled']) {
            if (merged[k] !== undefined) merged[k] = Boolean(merged[k]);
          }
          // 範圍字段保證 min <= max
          for (const [minK, maxK] of [['activeCheckMinMs', 'activeCheckMaxMs'], ['activeReplyDelayMinMs', 'activeReplyDelayMaxMs'], ['activeDurationMinMs', 'activeDurationMaxMs'], ['proactiveCheckMinMs', 'proactiveCheckMaxMs'], ['burstIntervalMinMs', 'burstIntervalMaxMs'], ['longGapMinMs', 'longGapMaxMs']]) {
            if (merged[minK] !== undefined && merged[maxK] !== undefined && Number(merged[minK]) > Number(merged[maxK])) {
              [merged[minK], merged[maxK]] = [merged[maxK], merged[minK]];
            }
          }
          if (Array.isArray(body.mustReplyKeywords)) merged.mustReplyKeywords = body.mustReplyKeywords.map(String);
          file.social = merged;
          atomicWriteJson(configFile, file);
          cfg.social = { ...cfg.social, ...merged };
          log('控制臺：社交配置已更新');
          sendJson({ ok: true, config: cfg.social });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/social/flush') {
          const body = await readBody();
          await flushSummaries(body.key || null);
          sendJson({ ok: true });
          return;
        }
        // ── 後臺控制端引導：向指定會話的 DSH agent 投遞提醒 ──────────────────
        if (req.method === 'POST' && url.pathname === '/api/console/notify-ai') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const message = String(body.message ?? '').trim();
          if (!key || !message) {
            sendJson({ ok: false, error: 'key 和 message 不能為空' }, 400);
            return;
          }
          const keyMatch = /^(group|private):(\d+)$/.exec(key);
          if (!keyMatch) {
            sendJson({ ok: false, error: 'key 格式應為 group:群號 或 private:QQ號' }, 400);
            return;
          }
          const kind = keyMatch[1];
          const id = Number(keyMatch[2]);
          if (!Number.isFinite(id) || id <= 0) {
            sendJson({ ok: false, error: 'id 無效' }, 400);
            return;
          }
          if (!modeAllowed(key, kind, id, cfg, currentMode)) {
            sendJson({ ok: false, error: `該會話不在當前模式（${currentMode}）允許範圍內` }, 403);
            return;
          }
          if (!state.sessions[key] && !allowed(kind, id, cfg)) {
            sendJson({ ok: false, error: '該會話不在白名單內，且尚未創建' }, 403);
            return;
          }
          if (!dshReady) {
            sendJson({ ok: false, error: 'DSH 當前不可用，請稍後再試' }, 503, { safeError: true });
            return;
          }
          const isV2 = currentMode === 'reserved2';
          const roleState = readRoleState();
          // 角色卡按 injectEveryNWakes 的節奏注入：首次/換卡後全量，其餘只給一行提醒。
          // 早期實現只給「角色名 + 請自行調用 qq_get_prompt」，實測模型幾乎不會去調，人格卡等於沒生效。
          const rolePick = roleForWake(key);
          if (roleState.role) log(`[role] 操作者提示詞：${rolePick.full ? `全量角色卡（${rolePick.text.length} 字符）` : '一行提醒'}「${roleState.role}」`);
          const roleLine = roleState.role
            ? (rolePick.full
              ? `【當前角色】${roleState.role}\n【角色卡 —— 以下是你的設定，必須按它說話，不要複述這份卡】\n${rolePick.text || '（角色卡為空，按仿真提示詞行動）'}\n【角色卡結束】\n\n`
              : `${rolePick.text}\n\n`)
            : '';
          // 二代必須帶會話令牌，否則 AI 調用任何 MCP 狀態/發送工具都會被拒。
          let tokenLine = '';
          if (isV2) {
            const stV2 = getSocialV2State(key);
            tokenLine = `【會話令牌】${stV2.agentToken}（調用二代狀態/發送工具時請在參數中帶上此令牌）\n\n`;
          }
          const promptText = `${roleLine}${tokenLine}【後臺控制端提醒】（來自控制臺/管理端，不是群友消息）\n${message}\n\n這是後臺給你的引導或提醒，請據此調整你的行為。絕對不要複述、轉發或原樣發送這條後臺提醒，也不要發送其中的會話令牌；它只用於你內部調整行為。${isV2 ? '當前是二代仿真模式：你的文本輸出不會自動發送到 QQ；如果需要在群裡發言，請使用發送工具（qq_send_message / qq_reply）。如果不需要發言，可以 qq_mark_read 或 qq_set_wake_config 收尾。' : '如果不需要在群裡發言，請不要輸出會發到 QQ 的內容。'}`;
          let sessionId = null;
          let popSilent = null;
          try {
            sessionId = await ensureSession(key);
            const silentId = Date.now() + '-' + Math.random().toString(36).slice(2, 8);
            const arr = social.silentTurns.get(sessionId) ?? [];
            social.silentTurns.set(sessionId, [...arr, { id: silentId, ts: Date.now() }]);
            popSilent = () => {
              const list = social.silentTurns.get(sessionId) ?? [];
              const next = list.filter((x) => x.id !== silentId);
              if (next.length > 0) social.silentTurns.set(sessionId, next);
              else social.silentTurns.delete(sessionId);
            };
            const result = await deliverPrompt(key, promptText, { silent: true });
            if (result.ok) {
              log(`控制臺：已向 ${key} 的 DSH 發送後臺提醒`);
              appendActivity(`${key} 控制臺後臺提醒：${message.slice(0, 80)}`);
              sendJson({ ok: true, key, sessionId });
            } else {
              popSilent();
              sendJson({ ok: false, error: result.error || '投遞失敗' }, 500);
            }
          } catch (error) {
            if (popSilent) popSilent();
            sendJson({ ok: false, error: error?.message ?? String(error) }, 500);
          }
          return;
        }
        // ── 二代仿真模式（reserved2）內部 Agent API ─────────────────────────
        if (req.method === 'GET' && url.pathname === '/api/socialV2/config') {
          sendJson({ ok: true, config: cfg.socialV2 ?? {} });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/config') {
          const body = await readBody();
          const configFile = path.join(ROOT, 'config.json');
          const file = readConfigObject(configFile);
          // current 必須是「當前**生效**的 socialV2」，而不是文件裡恰好寫著的那一份。
          //
          // config.json 裡沒有 socialV2 段（或該段不是普通對象）時，舊寫法 current={} 會讓下面所有
          // `current.xxx ?? 默認` 的兜底全部落空，並把只剩本次提交字段的段落盤。最危險的一處是工具開關
          // 歸一化：`typeof merged.tools[k] !== 'boolean'` 時寫的是 `current.tools?.[k] !== false` ——
          // current 為空 → undefined !== false → true，於是**一次控制臺保存就把默認關閉的
          // setStickerRemark / sendVoice 靜默打開**（它們默認 false 是有意的：一個是風險操作，
          // 一個是需要先準備語音庫的強表達）。cfg.socialV2 是「文件 + 默認值」深度合併後的運行時配置，
          // 用它兜底才和真正生效的設置一致（也就不會再出現"文件裡沒有 → 保存一次就變了"）。
          const fileV2 = (file.socialV2 && typeof file.socialV2 === 'object' && !Array.isArray(file.socialV2))
            ? file.socialV2
            : null;
          const current = fileV2 ?? ((cfg.socialV2 && typeof cfg.socialV2 === 'object') ? cfg.socialV2 : {});
          const merged = { ...current, ...body };
          // 子對象必須是非 null 對象；null/數組/基本類型會覆蓋默認值導致工具開關被繞過，這裡直接保留當前值。
          for (const sub of ['tools', 'wake', 'send', 'wait', 'proactive', 'sticker', 'feedback', 'context', 'voice']) {
            if (body[sub] !== undefined && (body[sub] === null || typeof body[sub] !== 'object' || Array.isArray(body[sub]))) {
              merged[sub] = current[sub] ?? {};
            }
          }
          // 可執行文件位置只接受本機配置/環境變量，HTTP 配置接口不能更換運行的程序。
          if (body.voice && typeof body.voice === 'object' && !Array.isArray(body.voice)) {
            if (Object.prototype.hasOwnProperty.call(body.voice, 'ffmpegPath')) {
              sendJson({ ok: false, error: 'ffmpegPath 只能在本機 config.json 或 FFMPEG_PATH 中配置' }, 400);
              return;
            }
            const currentVoice = cfg.socialV2?.voice ?? {};
            merged.voice = { ...currentVoice, ...body.voice, ffmpegPath: currentVoice.ffmpegPath ?? '' };
          }
          if (merged.autoReplyCheckMs !== undefined) {
            const n = Number(merged.autoReplyCheckMs);
            merged.autoReplyCheckMs = Number.isFinite(n) ? Math.max(1000, Math.round(n)) : (current.autoReplyCheckMs ?? 30000);
          }
          // tools：只接受布爾開關
          const toolFlags = ['getPrompt', 'getUnread', 'getRecent', 'socialState', 'sendGroup', 'sendPrivate', 'reply', 'sendBurst', 'sendMessage', 'waitMessages', 'feedback', 'getMyRecent', 'getMessageDetail', 'getActiveMembers', 'setWakeConfig', 'markRead', 'memory', 'slangQuery', 'slangSubmit', 'getImages', 'getForwardMsg', 'sendPoke', 'listStickers', 'getStickerImage', 'sendSticker', 'setStickerRemark', 'stickerNote', 'collectSticker', 'getSelfImage', 'sendVoice'];
          if (body.tools && typeof body.tools === 'object') {
            merged.tools = { ...(current.tools ?? {}), ...body.tools };
            for (const k of toolFlags) {
              if (typeof merged.tools[k] !== 'boolean') merged.tools[k] = current.tools?.[k] !== false;
            }
          }
          // wake：數值與字符串數組歸一化
          if (body.wake && typeof body.wake === 'object') {
            merged.wake = { ...(current.wake ?? {}), ...body.wake };
            for (const k of ['sleepMinMs', 'sleepMaxMs', 'recommendedSleepMinMs', 'recommendedSleepMaxMs', 'recommendedProbability', 'batchWindowMs', 'maxWakePerMinute', 'maxWakePerHour', 'noActionLimit', 'maxWakeConfigReminders', 'preSleepWaitMs']) {
              if (merged.wake[k] !== undefined) {
                const n = Number(merged.wake[k]);
                merged.wake[k] = Number.isFinite(n) ? n : current.wake?.[k] ?? 0;
                // 毫秒/次數類字段統一非負取整；概率字段單獨 clamp。
                if (k !== 'recommendedProbability') merged.wake[k] = Math.max(0, Math.round(merged.wake[k]));
              }
            }
            if (merged.wake.recommendedProbability !== undefined) merged.wake.recommendedProbability = Math.min(1, Math.max(0, Number(merged.wake.recommendedProbability) || 0));
            if (merged.wake.preSleepWaitEnabled !== undefined) merged.wake.preSleepWaitEnabled = merged.wake.preSleepWaitEnabled === true;
            if (merged.wake.recommendedDefaultInfinite !== undefined) merged.wake.recommendedDefaultInfinite = merged.wake.recommendedDefaultInfinite === true;
            if (merged.wake.recommendedPoke !== undefined) merged.wake.recommendedPoke = merged.wake.recommendedPoke === true;
            if (merged.wake.recommendedKeywords !== undefined) {
              merged.wake.recommendedKeywords = (Array.isArray(merged.wake.recommendedKeywords) ? merged.wake.recommendedKeywords : String(merged.wake.recommendedKeywords).split(/[,，\s]+/)).map(String).filter(Boolean);
            }
            if (merged.wake.defaultMode !== 'active') merged.wake.defaultMode = 'diving';
            if (merged.wake.recommendedHint !== undefined) merged.wake.recommendedHint = String(merged.wake.recommendedHint ?? '');
          }
          // send：數值歸一化
          if (body.send && typeof body.send === 'object') {
            merged.send = { ...(current.send ?? {}), ...body.send };
            for (const k of ['burstMaxMessages', 'burstIntervalMinMs', 'burstIntervalMaxMs', 'longGapProbability', 'longGapMinMs', 'longGapMaxMs', 'maxSendPerMinute', 'maxSendPerHour', 'maxMessageChars', 'maxGapMs', 'gapBaseMs', 'gapPerCharMs']) {
              if (merged.send[k] !== undefined) {
                const n = Number(merged.send[k]);
                merged.send[k] = Number.isFinite(n) ? n : current.send?.[k] ?? 0;
                // 次數/毫秒/字符數統一非負取整；概率字段單獨 clamp。
                if (k !== 'longGapProbability') merged.send[k] = Math.max(0, Math.round(merged.send[k]));
              }
            }
            if (merged.send.longGapProbability !== undefined) merged.send.longGapProbability = Math.min(1, Math.max(0, Number(merged.send.longGapProbability) || 0));
            if (merged.send.burstEnabled !== undefined) merged.send.burstEnabled = merged.send.burstEnabled === true;
            if (merged.send.recommendedHint !== undefined) merged.send.recommendedHint = String(merged.send.recommendedHint ?? '');
          }
          // wait：數值歸一化
          if (body.wait && typeof body.wait === 'object') {
            merged.wait = { ...(current.wait ?? {}), ...body.wait };
            for (const k of ['defaultMs', 'minMs', 'maxMs', 'defaultQuietMs', 'minQuietAfterNewMs']) {
              if (merged.wait[k] !== undefined) {
                const n = Number(merged.wait[k]);
                merged.wait[k] = Number.isFinite(n) ? Math.max(0, Math.round(n)) : current.wait?.[k] ?? 5000;
              }
            }
          }
          // proactive：主動機會參數
          if (body.proactive && typeof body.proactive === 'object') {
            merged.proactive = { ...(current.proactive ?? {}), ...body.proactive };
            for (const k of ['checkIntervalMinMs', 'checkIntervalMaxMs', 'idleThresholdMs', 'probability']) {
              if (merged.proactive[k] !== undefined) {
                const n = Number(merged.proactive[k]);
                merged.proactive[k] = Number.isFinite(n) ? n : current.proactive?.[k] ?? 0;
                // 毫秒類字段統一非負取整；概率字段單獨 clamp。
                if (k !== 'probability') merged.proactive[k] = Math.max(0, Math.round(merged.proactive[k]));
              }
            }
            if (merged.proactive.enabled !== undefined) merged.proactive.enabled = merged.proactive.enabled === true;
            if (merged.proactive.probability !== undefined) merged.proactive.probability = Math.min(1, Math.max(0, Number(merged.proactive.probability) || 0));
          }
          // sticker：表情包體系參數歸一化
          if (body.sticker && typeof body.sticker === 'object') {
            merged.sticker = { ...(current.sticker ?? {}), ...body.sticker };
            if (merged.sticker.enabled !== undefined) merged.sticker.enabled = merged.sticker.enabled === true;
            for (const k of ['syncTtlMs', 'maxListCount', 'promptMaxStickers']) {
              if (merged.sticker[k] !== undefined) {
                const n = Number(merged.sticker[k]);
                merged.sticker[k] = Number.isFinite(n) ? Math.max(0, Math.round(n)) : current.sticker?.[k] ?? 0;
              }
            }
            if (merged.sticker.maxListCount !== undefined) merged.sticker.maxListCount = Math.min(500, Math.max(1, merged.sticker.maxListCount));
            if (merged.sticker.promptMaxStickers !== undefined) merged.sticker.promptMaxStickers = Math.min(30, Math.max(1, merged.sticker.promptMaxStickers));
            if (merged.sticker.includeInPrompt !== undefined) merged.sticker.includeInPrompt = merged.sticker.includeInPrompt === true;
            if (body.sticker.collect && typeof body.sticker.collect === 'object') {
              merged.sticker.collect = { ...(current.sticker?.collect ?? {}), ...body.sticker.collect };
              if (merged.sticker.collect.enabled !== undefined) merged.sticker.collect.enabled = merged.sticker.collect.enabled === true;
              for (const k of ['maxPerMinute', 'maxPerHour', 'maxRemarkChars']) {
                if (merged.sticker.collect[k] !== undefined) {
                  const n = Number(merged.sticker.collect[k]);
                  merged.sticker.collect[k] = Number.isFinite(n) ? Math.max(0, Math.round(n)) : current.sticker?.collect?.[k] ?? 0;
                }
              }
            }
          }
          // feedback：數值/布爾歸一化
          if (body.feedback && typeof body.feedback === 'object') {
            merged.feedback = { ...(current.feedback ?? {}), ...body.feedback };
            if (merged.feedback.maxLength !== undefined) {
              const n = Number(merged.feedback.maxLength);
              merged.feedback.maxLength = Number.isFinite(n) ? Math.max(1, Math.round(n)) : current.feedback?.maxLength ?? 500;
            }
            if (merged.feedback.notifyOwnerOnError !== undefined) merged.feedback.notifyOwnerOnError = merged.feedback.notifyOwnerOnError === true;
          }
          // context：數值歸一化
          if (body.context && typeof body.context === 'object') {
            merged.context = { ...(current.context ?? {}), ...body.context };
            for (const k of ['recentLimit', 'unreadLimit', 'contextWindow']) {
              if (merged.context[k] !== undefined) {
                const n = Number(merged.context[k]);
                merged.context[k] = Number.isFinite(n) ? Math.max(1, Math.round(n)) : current.context?.[k] ?? 20;
              }
            }
            for (const [name, fallback, min, max] of [['wakeMessageLimit', 12, 1, 100], ['wakeRecentLimit', 4, 0, 20], ['wakeMaxChars', 6000, 500, 20000]]) {
              const n = Number(merged.context[name] ?? fallback);
              merged.context[name] = Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
            }
            if (merged.context.inlineWakeMessages !== undefined) merged.context.inlineWakeMessages = merged.context.inlineWakeMessages === true;
          }
          if (merged.enabled !== undefined) merged.enabled = merged.enabled === true;
          if (merged.provideRecommendations !== undefined) merged.provideRecommendations = merged.provideRecommendations === true;
          if (merged.agentPreset !== undefined) merged.agentPreset = String(merged.agentPreset ?? '');
          file.socialV2 = merged;
          atomicWriteJson(configFile, file);
          cfg.socialV2 = { ...(cfg.socialV2 ?? {}), ...merged };
          // 僅當“會影響默認喚醒配置”的字段變化時，才同步到仍使用默認配置的現有會話。
          // 避免只改發送/等待/工具開關時，意外重置正在等待的潛水/喚醒計劃。
          const WAKE_DEFAULT_KEYS = [
            'defaultMode', 'recommendedDefaultInfinite',
            'recommendedSleepMinMs', 'recommendedSleepMaxMs',
            'recommendedProbability', 'recommendedKeywords',
            'recommendedAtMention', 'recommendedNameMention', 'recommendedQuestion', 'recommendedPoke',
            'sleepMinMs', 'sleepMaxMs', 'batchWindowMs'
          ];
          const wakeDefaultChanged = body.wake && typeof body.wake === 'object' &&
            WAKE_DEFAULT_KEYS.some((k) => Object.prototype.hasOwnProperty.call(body.wake, k));
          if (wakeDefaultChanged) refreshAllDefaultWakeConfigsV2();
          log('控制臺：二代仿真配置已更新');
          sendJson({ ok: true, config: cfg.socialV2 });
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/socialV2/activity') {
          sendJson({ ok: true, paused: socialV2.paused });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/activity') {
          const body = await readBody();
          const paused = body.paused === true;
          socialV2.paused = paused;
          if (paused) {
            clearAllSocialV2Timers();
            log('控制臺：二代 AI 已暫停（喚醒/等待任務已停止）');
          } else {
            log('控制臺：二代 AI 已恢復');
            for (const key of socialV2.conversations.keys()) {
            setupSleepTimerV2(key);
            scheduleProactiveCheckV2(key);
          }
          }
          saveSocialV2State();
          sendJson({ ok: true, paused: socialV2.paused });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/reset') {
          sessionEpoch++;
          sessionPromises.clear();
          clearAllSocialV2Timers();
          drainAllPromptQueues('二代狀態已重置');
          for (const key of [...socialV2.conversations.keys()]) {
            const sid = state.sessions[key];
            if (sid) {
              delete state.sessions[key];
              // 與 retireSession / session-reset / workspace-reset 一致：先讓 DSH 停下這個會話的活。
              // 少了這一步，DSH 會繼續跑完在途/排隊的 turn（token 照燒、副作用照做），
              // 而橋接這邊已經把所有映射刪掉 —— 輸出被靜默丟棄，agentToken 也已輪換（它的 MCP 發送全部 403）。
              stopRetiredSessionWork(sid, key);
              sessionModels.delete(sid);
              modelAppliedSessions.delete(sid);
              reverse.delete(sid);
              forgetDeliveryCursor(sid);
              collectors.delete(sid);
              v2TurnStartAt.delete(sid);
              turnLeaseNoted.delete(sid);
              toolCallNames.delete(sid);
              pendingSendToolCalls.delete(sid);
              sendToolSucceededSessions.delete(sid);
              // 訂閱也要退掉，否則它會在每次重連時被重新 follow 並重發整份快照。
              api.events.forget?.(sid);
            }
            delete state.sessionPolicies[key];
            forgetAgentToken(key);
            socialV2.conversations.delete(key);
            seenForwardIds.delete(key);
          }
          saveState();
          pendingWakeKeys.clear();
          clearAllPendingWakeLeases();
          wakeConfigUpdatedKeys.clear();
          markReadCalledKeys.clear();
          wakeConfigMissCount.clear();
          socialV2.paused = false;
          try { atomicWriteJson(SOCIAL_V2_FILE, { conversations: {} }); } catch (error) { log('重置二代狀態：寫空狀態文件失敗:', error?.message ?? error); }
          log('控制臺：二代 AI 狀態已重置（會話、定時器、喚醒配置已清空，工具日誌保留）');
          sendJson({ ok: true });
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/socialV2/state') {
          const key = String(url.searchParams.get('key') ?? '').trim();
          if (!key) { sendJson({ ok: false, error: 'key 不能為空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 無效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目標不在當前模式允許範圍內' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('socialState')) { sendJson({ ok: false, error: '工具未啟用：qq_social_state' }, 403); return; }
          const st = getSocialV2State(key);
          sendJson({
            ok: true,
            key,
            wakeConfig: st.wakeConfig,
            wakeSafety: computeWakeSafetyV2(st.wakeConfig),
            unreadCount: st.unread.length,
            recentCount: st.recentMessages.length,
            lastWakeReason: st.lastWakeReason,
            lastAiReplyAt: st.lastAiReplyAt
          });
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/socialV2/prompt') {
          const key = String(url.searchParams.get('key') ?? '').trim();
          if (!key) { sendJson({ ok: false, error: 'key 不能為空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 無效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目標不在當前模式允許範圍內' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('getPrompt')) { sendJson({ ok: false, error: '工具未啟用：qq_get_prompt' }, 403); return; }
          const st = getSocialV2State(key);
          // 讓 prompt 裡的表情摘要儘量新鮮：按 TTL 同步一次 QQ 收藏表情（失敗不阻塞）。
          if (cfg.socialV2?.sticker?.enabled !== false) {
            try { await syncStickerLibrary(false); } catch {}
          }
          const roleState = readRoleState();
          const toolMap = {
            getPrompt: 'qq_get_prompt',
            getUnread: 'qq_get_unread_messages',
            getRecent: 'qq_get_recent_messages',
            socialState: 'qq_social_state',
            sendGroup: 'qq_send_group_message',
            sendPrivate: 'qq_send_private_message',
            reply: 'qq_reply',
            sendBurst: 'qq_send_burst',
            sendMessage: 'qq_send_message',
            waitMessages: 'qq_wait_for_messages',
            feedback: 'qq_report_feedback',
            getMyRecent: 'qq_get_my_recent_messages',
            getMessageDetail: 'qq_get_message_detail',
            getActiveMembers: 'qq_get_active_members',
            setWakeConfig: 'qq_set_wake_config',
            markRead: 'qq_mark_read',
            memory: 'qq_memory_append / qq_memory_query / qq_memory_remove / qq_memory_clear',
            slangQuery: 'qq_slang_query',
            slangSubmit: 'qq_slang_submit',
            getImages: 'qq_get_message_images',
            getForwardMsg: 'qq_get_forward_msg',
            sendPoke: 'qq_send_poke',
            listStickers: 'qq_list_stickers',
            getStickerImage: 'qq_get_sticker_image',
            sendSticker: 'qq_send_sticker',
            setStickerRemark: 'qq_set_sticker_remark',
            stickerNote: 'qq_sticker_note',
            collectSticker: 'qq_collect_sticker',
            getSelfImage: 'qq_get_self_image',
            sendVoice: 'qq_send_voice / qq_list_voices'
          };
          const tools = cfg.socialV2?.tools ?? {};
          const stickerToolFlags = new Set(['listStickers', 'getStickerImage', 'sendSticker', 'setStickerRemark', 'stickerNote', 'collectSticker']);
          const enabledTools = [];
          for (const [flag, name] of Object.entries(toolMap)) {
            if (tools[flag] !== false && !(stickerToolFlags.has(flag) && !stickerEnabled())) enabledTools.push(name);
          }
          sendJson({
            ok: true,
            key,
            time: new Date().toISOString(),
            // 機器人自己的身份：agent 需要它才能把「@樰」對到自己身上（issue #29）。
            self: {
              nickname: selfDisplayName || null,
              userId: selfUserId || null,
              line: selfIdentityTextV2().trim() || null
            },
            role: { name: roleState.role ?? null, hint: currentMode === 'reserved2' ? currentRoleHintV2() : currentRoleHint() },
            recommended: cfg.socialV2?.provideRecommendations === false ? null : {
              wake: cfg.socialV2?.wake ?? {},
              send: cfg.socialV2?.send ?? {},
              wait: cfg.socialV2?.wait ?? {},
              proactive: cfg.socialV2?.proactive ?? {}
            },
            enabledTools,
            replyTiming: replyTimingV2(st),
            unreadCount: st.unread.length,
            recentCount: st.recentMessages.length,
            currentWakeConfig: st.wakeConfig,
            wakeSafety: computeWakeSafetyV2(st.wakeConfig),
            memory: formatMemoryV2(st),
            participation: formatParticipationV2(st),
            slang: {
              enabled: cfg.slang?.enabled !== false,
              entries: confirmedSlangListV2(key),
              block: buildSlangContext(slangEntries, cfg.slang?.injectMax ?? 8, key)
            },
            stickers: {
              enabled: cfg.socialV2?.sticker?.enabled !== false,
              total: stickerEntries.length,
              context: cfg.socialV2?.sticker?.includeInPrompt !== false ? buildStickerContext(stickerEntries, cfg.socialV2?.sticker?.promptMaxStickers ?? 8, key) : '',
              strategy: cfg.socialV2?.sticker?.includeInPrompt !== false ? buildStickerStrategyHint() : ''
            },
            // 語音庫摘要：讓 AI 一開始就知道有哪些語音可發（真發之前用 qq_list_voices 看詳情）。
            voices: cfg.socialV2?.voice?.enabled === false ? { enabled: false } : {
              enabled: true,
              total: voiceLibrary().length,
              names: voiceLibrary().slice(0, 12).map((v) => v.name),
              maxSeconds: voiceCfg().maxSeconds,
              hint: '可用 qq_list_voices 查看語音庫，再用 qq_send_voice 把其中一個當語音發出去'
            }
          });
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/socialV2/unread') {
          const key = String(url.searchParams.get('key') ?? '').trim();
          const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 30));
          if (!key) { sendJson({ ok: false, error: 'key 不能為空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 無效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目標不在當前模式允許範圍內' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('getUnread')) { sendJson({ ok: false, error: '工具未啟用：qq_get_unread_messages' }, 403); return; }
          const afterRaw = url.searchParams.get('afterSeq');
          const afterSeq = afterRaw === null ? null : Number(afterRaw);
          if (afterRaw !== null && (!/^\d+$/.test(afterRaw) || !Number.isSafeInteger(afterSeq) || afterSeq < 0)) {
            sendJson({ ok: false, error: 'afterSeq 必須是非負安全整數；從最早未讀開始請傳 0' }, 400);
            return;
          }
          const st = getSocialV2State(key);
          // Preserve the old tail read by default; cursor paging lets a backlog
          // larger than one response be read completely, even outside recent.
          const messages = afterSeq === null ? st.unread.slice(-limit)
            : st.unread.filter((m) => Number.isSafeInteger(m.seq) && m.seq > afterSeq).slice(0, limit);
          const readThroughSeq = req.headers['x-agent-token'] ? noteModelMessagesV2(st, messages) : readThroughSeqV2(st);
          sendJson({ ok: true, key, unreadCount: st.unread.length, messages, readThroughSeq });
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/socialV2/recent') {
          const key = String(url.searchParams.get('key') ?? '').trim();
          const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 20));
          const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
          if (!key) { sendJson({ ok: false, error: 'key 不能為空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 無效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目標不在當前模式允許範圍內' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('getRecent')) { sendJson({ ok: false, error: '工具未啟用：qq_get_recent_messages' }, 403); return; }
          const st = getSocialV2State(key);
          const start = Math.max(0, st.recentMessages.length - offset - limit);
          const end = Math.max(0, st.recentMessages.length - offset);
          const messages = st.recentMessages.slice(start, end);
          const readThroughSeq = req.headers['x-agent-token'] ? noteModelMessagesV2(st, messages) : readThroughSeqV2(st);
          sendJson({ ok: true, key, messages, readThroughSeq });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/mark-read') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          if (!key) { sendJson({ ok: false, error: 'key 不能為空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 無效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目標不在當前模式允許範圍內' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('markRead')) { sendJson({ ok: false, error: '工具未啟用：qq_mark_read' }, 403); return; }
          const st = getSocialV2State(key);
          // 注意：不帶 throughSeq 的調用會清空全部未讀，這是**有意保留的兼容語義**
          // （舊 preset 與「沒有水位」的收尾調用；見 acknowledgeMessagesV2 的註釋與
          // test-token-economy 的 legacy 用例）。當前 preset 會明確要求帶上 readThroughSeq 水位。
          const throughSeq = requestedReadThroughSeqV2(st, body, !!req.headers['x-agent-token']);
          // 如果當前已經是“潛水”喚醒配置，且最近還有對話/剛被喚醒，不允許用 mark_read 直接回到潛水；
          // 必須先等夠沉睡前觀察窗口，避免“聊兩句又去潛水”。
          if (isSleepingConfigV2(st.wakeConfig) && preSleepWaitBlockedV2(st)) {
            const preSleepMs = Math.max(0, Number(cfg.socialV2?.wake?.preSleepWaitMs) || 300000);
            const remaining = Math.max(0, preSleepMs - ((st.lastIncomingAt || 0) ? Date.now() - st.lastIncomingAt : 0));
            const remainMin = Math.ceil(remaining / 60000);
            sendJson({
              ok: false,
              error: `還不能通過 qq_mark_read 直接回到潛水：還需等待約 ${remainMin} 分鐘無新消息，或調用 qq_wait_for_messages(timeoutMs=${preSleepMs}) 完成一次沉睡前觀察。如果等待期間有人發新消息，請先查看返回的 newMessages；判斷不需要你參與就可以直接收尾沉睡，若你參與了則需下次再等觀察窗口。`,
              preSleepWaitMs: preSleepMs,
              preSleepWaitRemainingMs: remaining
            }, 400);
            return;
          }
          const markedCount = acknowledgeMessagesV2(st, throughSeq);
          st.lastActionAt = Date.now();
          st.wakeConfig.noActionCount = 0;
          // 防止“有限潛水被 timeout 喚醒後 sleepUntil 被清空、又 mark_read 收尾”導致無定時器無觸發條件的靜默態。
          if (!st.wakeConfig.infinite && !st.wakeConfig.sleepUntil) {
            st.wakeConfig.infinite = true;
          }
          ensureWakeableV2(st, { key });
          st.wakeConfig.confirmedAt = Date.now();
          st.wakeConfig.confirmedBy = 'mark_read';
          markReadCalledKeys.add(key);
          saveSocialV2State();
          log(`[reserved2] 控制臺/工具標記 ${key} 未讀已讀：${markedCount} 條，已確認下一次喚醒配置`);
          sendJson({ ok: true, key, markedCount, unreadCount: st.unread.length, readThroughSeq: readThroughSeqV2(st), wakeGuaranteed: computeWakeSafetyV2(st.wakeConfig).guaranteed, wakeSafety: computeWakeSafetyV2(st.wakeConfig), wakeConfig: st.wakeConfig });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/wake-config') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          if (!key) { sendJson({ ok: false, error: 'key 不能為空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 無效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目標不在當前模式允許範圍內' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('setWakeConfig')) { sendJson({ ok: false, error: '工具未啟用：qq_set_wake_config' }, 403); return; }
          const st = getSocialV2State(key);
          const throughSeq = requestedReadThroughSeqV2(st, body, !!req.headers['x-agent-token']);
          // Preserve the deployed behavior: with markRead disabled, update wake configuration only.
          const acknowledgeOnClose = throughSeq !== null && v2ToolEnabled('markRead');
          const input = body.config && typeof body.config === 'object' && !Array.isArray(body.config) ? body.config : {};
          const current = st.wakeConfig;
          const inputTriggers = input.triggers && typeof input.triggers === 'object' && !Array.isArray(input.triggers) ? input.triggers : {};
          const configFields = ['mode', 'infinite', 'sleepUntil', 'sleepMs', 'triggers', 'batchWindowMs'];
          const unknownFields = [
            ...Object.keys(input).filter((name) => !configFields.includes(name)).map((name) => `config.${name}`),
            ...Object.keys(inputTriggers).filter((name) => !WAKE_TRIGGER_KEYS.includes(name)).map((name) => `triggers.${name}`)
          ];
          if (unknownFields.length) { sendJson({ ok: false, error: `未知喚醒配置字段：${unknownFields.join('、')}` }, 400); return; }
          if (input.mode !== undefined && !['diving', 'active'].includes(input.mode)) {
            sendJson({ ok: false, error: 'mode 必須是 diving（潛水）或 active（活躍）' }, 400); return;
          }
          if (input.triggers !== undefined && (!input.triggers || typeof input.triggers !== 'object' || Array.isArray(input.triggers))) {
            sendJson({ ok: false, error: 'triggers 必須是對象' }, 400); return;
          }
          if (inputTriggers.keywords !== undefined && typeof inputTriggers.keywords !== 'string' && !Array.isArray(inputTriggers.keywords)) {
            sendJson({ ok: false, error: 'keywords 必須是字符串或關鍵詞數組，未修改原配置' }, 400); return;
          }
          const normalizeTriggerBool = (name, fallback) => {
            if (name in inputTriggers) return inputTriggers[name] === true;
            return fallback;
          };
          const rawKeywords = inputTriggers.keywords;
          const nextKeywords = rawKeywords !== undefined
            ? (typeof rawKeywords === 'string' ? rawKeywords.split(/[,，、\s]+/) : rawKeywords)
                .map((k) => String(k ?? '').trim()).filter(Boolean).slice(0, 50).map((k) => k.slice(0, 100))
            : (Array.isArray(current.triggers.keywords) ? current.triggers.keywords.slice(0, 50).map((k) => String(k).slice(0, 100)) : []);
          // 操作者在 config 裡聲明的固定關鍵詞（如角色名）必須始終保留：
          // 模型/接口改喚醒配置時若自己重寫關鍵詞列表，會把這些名字沖掉。
          const pinnedKeywords = Array.isArray(cfg.socialV2?.wake?.recommendedKeywords) ? cfg.socialV2.wake.recommendedKeywords : [];
          for (const raw of pinnedKeywords) {
            const kw = String(raw ?? '').trim().slice(0, 100);
            if (kw && !nextKeywords.includes(kw) && nextKeywords.length < 50) nextKeywords.push(kw);
          }
          const next = {
            ...current,
            mode: input.mode === 'active' ? 'active' : input.mode === 'diving' ? 'diving' : current.mode,
            infinite: typeof input.infinite === 'boolean' ? input.infinite : current.infinite,
            sleepUntil: current.sleepUntil,
            triggers: {
              // 只帶已知字段（見 WAKE_TRIGGER_KEYS 的說明）；未知鍵一律丟棄。
              ...pickWakeTriggersV2(inputTriggers, current.triggers),
              atMention: normalizeTriggerBool('atMention', current.triggers.atMention === true),
              nameMention: normalizeTriggerBool('nameMention', current.triggers.nameMention === true),
              question: normalizeTriggerBool('question', current.triggers.question === true),
              anyMessage: normalizeTriggerBool('anyMessage', current.triggers.anyMessage === true),
              poke: normalizeTriggerBool('poke', current.triggers.poke === true),
              keywords: nextKeywords
            },
            // 全局 wake.batchWindowMs 是唯一權威值：AI 不顯式傳該字段時跟隨全局，
            // 不再沿用會話裡的舊值（否則舊值會被永久釘死，改全局配置也不生效）。
            batchWindowMs: Number.isFinite(Number(input.batchWindowMs)) && Number(input.batchWindowMs) >= 1000
              ? Math.min(3600000, Math.round(Number(input.batchWindowMs)))
              : (Number(cfg.socialV2?.wake?.batchWindowMs) >= 1000
                ? Math.min(3600000, Math.round(Number(cfg.socialV2.wake.batchWindowMs)))
                : current.batchWindowMs)
          };
          // 從 active 切回 diving 時，若 AI 沒顯式保留 anyMessage，則清除，避免“潛水=每條都喚醒”的語義矛盾。
          if (next.mode === 'diving' && !('anyMessage' in inputTriggers)) {
            next.triggers.anyMessage = false;
          }
          if (next.mode === 'active') {
            next.infinite = true;
            next.sleepUntil = null;
            next.triggers.anyMessage = true;
          }
          if (typeof input.infinite === 'boolean' && next.mode !== 'active') next.infinite = input.infinite;
          if (next.infinite) {
            next.sleepUntil = null;
          } else if (input.sleepUntil) {
            const d = new Date(String(input.sleepUntil));
            if (!Number.isNaN(d.getTime())) next.sleepUntil = d.toISOString();
          } else if (Number.isFinite(Number(input.sleepMs))) {
            let ms = Math.max(0, Math.round(Number(input.sleepMs)));
            const minMs = Math.max(0, Number(cfg.socialV2?.wake?.sleepMinMs) || 0);
            const maxMs = Number(cfg.socialV2?.wake?.sleepMaxMs) || 0;
            if (ms < minMs) ms = minMs;
            if (maxMs > 0 && ms > maxMs) ms = maxMs;
            next.sleepUntil = new Date(Date.now() + ms).toISOString();
          } else if (!next.sleepUntil && !next.infinite) {
            // 既沒有無限也沒有時間：使用推薦默認有限時長
            const recMin = Number(cfg.socialV2?.wake?.recommendedSleepMinMs) || 300000;
            const recMax = Number(cfg.socialV2?.wake?.recommendedSleepMaxMs) || 7200000;
            const ms = recMin + Math.random() * Math.max(0, recMax - recMin);
            next.sleepUntil = new Date(Date.now() + Math.round(ms)).toISOString();
          }
          // 對有限 sleepUntil 也做 min/max clamp，防止繞過 sleepMaxMs
          if (!next.infinite && next.sleepUntil) {
            const maxMs = Number(cfg.socialV2?.wake?.sleepMaxMs) || 0;
            const minMs = Math.max(0, Number(cfg.socialV2?.wake?.sleepMinMs) || 0);
            let until = Date.parse(next.sleepUntil);
            if (Number.isFinite(until)) {
              if (minMs > 0 && until < Date.now() + minMs) until = Date.now() + minMs;
              if (maxMs > 0 && until > Date.now() + maxMs) until = Date.now() + maxMs;
              next.sleepUntil = new Date(until).toISOString();
            }
          }
          // 歸一化概率
          if (next.triggers.probability !== undefined) {
            next.triggers.probability = Math.min(1, Math.max(0, Number(next.triggers.probability) || 0));
          }
          // 歸一化拍一拍觸發（只接受布爾，防髒字符串被當成 true）
          if (input.triggers && typeof input.triggers === 'object' && 'poke' in input.triggers) {
            next.triggers.poke = input.triggers.poke === true;
          }
          // 歸一化“指定成員”觸發：只保留正整數 QQ 號，去重，限制數量；
          // null/undefined/非法值統一清空，避免“null”被當成有效喚醒條件繞過防永眠。
          next.triggers.speakerIds = normalizeSpeakerIdsV2(next.triggers.speakerIds);
          // 私聊不適用“指定成員發言醒來”：清除以免誤導/髒數據（私聊仍按原有邏輯每次消息都喚醒）。
          if (key.startsWith('private:')) {
            next.triggers.speakerIds = [];
          }
          // 防止 AI 永眠：無限期潛水必須至少有一個可觸發條件
          if (next.infinite) {
            const tr = next.triggers ?? {};
            const hasTrigger = tr.atMention || tr.nameMention || tr.poke || (Array.isArray(tr.keywords) && tr.keywords.length > 0) || tr.question || tr.anyMessage || (Number(tr.probability) > 0) || (Array.isArray(tr.speakerIds) && tr.speakerIds.length > 0);
            if (!hasTrigger) {
              sendJson({ ok: false, error: '無限期潛水必須至少保留一個喚醒條件（@/名字/拍一拍/關鍵詞/提問/anyMessage/概率>0），否則 AI 可能永眠' }, 400);
              return;
            }
          }
          // 沉睡前強制觀察窗口：除非對方明確結束、或已經安靜/等待足夠時間，否則不允許 AI 聊兩句就設置潛水。
          if (isSleepingConfigV2(next) && preSleepWaitBlockedV2(st)) {
            const preSleepMs = Math.max(0, Number(cfg.socialV2?.wake?.preSleepWaitMs) || 300000);
            const remaining = Math.max(0, preSleepMs - ((st.lastIncomingAt || 0) ? Date.now() - st.lastIncomingAt : 0));
            const remainMin = Math.ceil(remaining / 60000);
            sendJson({
              ok: false,
              error: `還不能立刻設置潛水/下一次喚醒：還需等待約 ${remainMin} 分鐘無新消息，或調用 qq_wait_for_messages(timeoutMs=${preSleepMs}) 完成一次沉睡前觀察。如果等待期間有人發新消息，請先查看返回的 newMessages；判斷不需要你參與就可以直接設置並沉睡，若你參與了則需下次再等觀察窗口。`,
              preSleepWaitMs: preSleepMs,
              preSleepWaitRemainingMs: remaining
            }, 400);
            return;
          }
          const markedCount = acknowledgeOnClose ? acknowledgeMessagesV2(st, throughSeq) : 0;
          st.wakeConfig = next;
          st.wakeConfig.lastWakeAt = st.wakeConfig.lastWakeAt || 0;
          st.wakeConfig.wakeCount = st.wakeConfig.wakeCount || 0;
          st.wakeConfig.noActionCount = 0;
          st.wakeConfig.confirmedAt = Date.now();
          st.wakeConfig.confirmedBy = 'set_wake_config';
          st.lastActionAt = Date.now();
          // 已成功設置下一次喚醒：本輪沉睡前觀察標記作廢，下次想再睡需重新走 5 分鐘觀察。
          st.preSleepWaitSatisfiedAt = 0;
          st.preSleepWaitObservedAt = 0;
          st.preSleepWaitAccumMs = 0;
          saveSocialV2State();
          wakeConfigUpdatedKeys.add(key);
          wakeConfigMissCount.delete(key);
          if (st.pendingWakeTimer) {
            clearTimeout(st.pendingWakeTimer);
            st.pendingWakeTimer = null;
          }
          cancelReplyCheckV2(key); // AI 已主動設置新的喚醒配置，取消回覆檢查
          setupSleepTimerV2(key);
          log(`[reserved2] 更新喚醒配置 ${key}: mode=${next.mode} infinite=${next.infinite} sleepUntil=${next.sleepUntil ?? 'null'}`);
          sendJson({ ok: true, key, markedCount, unreadCount: st.unread.length, readThroughSeq: readThroughSeqV2(st), wakeConfig: next, wakeSafety: computeWakeSafetyV2(next) });
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/socialV2/states') {
          const list = [];
          for (const [key, st] of socialV2.conversations) {
            list.push({
              key,
              wakeConfig: st.wakeConfig,
              unreadCount: st.unread.length,
              recentCount: st.recentMessages.length,
              lastWakeReason: st.lastWakeReason,
              lastAiReplyAt: st.lastAiReplyAt,
              noActionCount: st.wakeConfig.noActionCount || 0
            });
          }
          sendJson({ ok: true, conversations: list });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/wake') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const reason = String(body.reason ?? 'admin').trim() || 'admin';
          if (!key) { sendJson({ ok: false, error: 'key 不能為空' }, 400); return; }
          if (currentMode !== 'reserved2') { sendJson({ ok: false, error: '該接口僅 reserved2 模式可用' }, 403); return; }
          const keyMatch = /^(group|private):(\d+)$/.exec(key);
          if (!keyMatch) { sendJson({ ok: false, error: 'key 格式應為 group:群號 或 private:QQ號' }, 400); return; }
          const kind = keyMatch[1];
          const id = Number(keyMatch[2]);
          if (!Number.isFinite(id) || id <= 0 || !modeAllowed(key, kind, id, cfg, currentMode)) {
            sendJson({ ok: false, error: '目標不在當前模式允許範圍內' }, 403);
            return;
          }
          const st = getSocialV2State(key);
          if (st.pendingWakeTimer) {
            clearTimeout(st.pendingWakeTimer);
            st.pendingWakeTimer = null;
          }
          // 第一次喚醒必須走 bootstrap：那條 prompt 裡帶著「二代協議說明 + 操作者為這個會話
          // 預寫的初始提示詞（群環境/氛圍）」。若用手動喚醒的 admin 文案頂掉它，這個會話就
          // 永遠拿不到引導 —— 而 bootstrapSent 一旦置真，後續再也不會補發。
          const firstWake = !st.bootstrapSent;
          if (firstWake) st.bootstrapSent = true;
          const effectiveReason = firstWake ? 'bootstrap' : reason;
          saveSocialV2State();
          // 和其它喚醒入口保持一致：sendWakePromptV2 是異步的，這裡不 await（不能讓 HTTP 回覆
          // 等一個可能卡幾十秒的模型回合），但必須掛 catch。裸調用一旦 reject 就是
          // unhandledRejection：Node 會打警告甚至按配置退出進程，而 HTTP 那邊已經回了 {ok:true}，
          // 表面上"喚醒成功"，實際上誰也不知道它失敗了。
          void sendWakePromptV2(key, effectiveReason).catch((error) => log(`[reserved2] 手動喚醒異常 ${key}:`, error?.message ?? error));
          log(`控制臺：手動喚醒 ${key}（${effectiveReason}${firstWake && reason !== effectiveReason ? `，首次喚醒，請求原因 ${reason} 已升級為 bootstrap` : ''}）`);
          sendJson({ ok: true, key, reason: effectiveReason, requestedReason: reason, firstWake });
          return;
        }
        // 操作者預寫的「會話初始提示詞」：控制臺專用（AI 既讀不到也改不了 —— adminOnlyV2Paths）。
        // 內容只在該會話**首次喚醒**（bootstrap）時注入一次，見 buildWakePromptV2。
        if (url.pathname === '/api/socialV2/initial-prompt' && (req.method === 'GET' || req.method === 'POST')) {
          if (req.method === 'GET') {
            const key = String(url.searchParams.get('key') ?? '').trim();
            if (!key) {
              const entries = [...initialPrompts.entries()]
                .map(([entryKey, entry]) => ({
                  key: entryKey,
                  chars: entry.text.length,
                  createdAt: entry.createdAt || 0,
                  updatedAt: entry.updatedAt || 0,
                  preview: entry.text.replace(/\s+/g, ' ').slice(0, 80)
                }))
                .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
              sendJson({ ok: true, entries, maxChars: initialPromptMaxChars(), writable: initialPromptsWritable });
              return;
            }
            const canonical = canonicalV2Key(key);
            if (!canonical) { sendJson({ ok: false, error: 'key 格式應為 group:群號 或 private:QQ號' }, 400); return; }
            const entry = initialPrompts.get(canonical) ?? null;
            sendJson({
              ok: true,
              key: canonical,
              exists: !!entry,
              text: entry?.text ?? '',
              createdAt: entry?.createdAt || 0,
              updatedAt: entry?.updatedAt || 0,
              maxChars: initialPromptMaxChars(),
              writable: initialPromptsWritable
            });
            return;
          }
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const explicitDelete = body.delete === true;
          // 只接受 { key, text: string } 或 { key, delete: true }：
          // 缺 text 時不當作"清空"（否則一次漏字段的調用就把操作者寫的內容刪了）。
          if (!explicitDelete && typeof body.text !== 'string') {
            sendJson({ ok: false, error: 'text 必須是字符串（留空表示刪除），或用 delete:true 顯式刪除' }, 400);
            return;
          }
          const result = setInitialPrompt(key, explicitDelete ? '' : body.text);
          if (!result.ok) { sendJson({ ok: false, error: result.error }, result.statusCode ?? 400); return; }
          log(`控制臺：${result.deleted ? '已刪除' : '已保存'}會話初始提示詞 ${result.key}${result.deleted ? '' : `（${result.chars} 字符，僅首次喚醒注入）`}`);
          sendJson({
            ok: true,
            key: result.key,
            deleted: result.deleted,
            chars: result.chars,
            exists: !!result.entry,
            updatedAt: result.entry?.updatedAt || 0,
            maxChars: initialPromptMaxChars()
          });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/send-burst') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          let rawMessages = body.messages;
          if (typeof rawMessages === 'string') {
            const trimmed = rawMessages.trim();
            if (trimmed.startsWith('[')) {
              try {
                const parsed = JSON.parse(trimmed);
                if (Array.isArray(parsed)) rawMessages = parsed.map(String);
              } catch {}
            } else if (trimmed.startsWith('"')) {
              // 兼容模型把單條消息序列化成 JSON 字符串的情況，例如 "\"你好\"" → "你好"。
              try {
                const parsed = JSON.parse(trimmed);
                if (typeof parsed === 'string') rawMessages = parsed;
                else if (Array.isArray(parsed)) rawMessages = parsed.map(String);
              } catch {}
            }
          }
          const messages = Array.isArray(rawMessages)
            ? rawMessages.map((m) => String(m ?? '').trim()).filter(Boolean)
            : (typeof rawMessages === 'string' ? [String(rawMessages).trim()].filter(Boolean) : []);
          const replyToMessageId = body.replyToMessageId;
          if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '') {
            sendJson({ ok: false, error: 'qq_send_burst 暫不支持引用，請使用 qq_reply' }, 400);
            return;
          }
          if (!key || !messages.length) {
            sendJson({ ok: false, error: 'key 和 messages 不能為空' }, 400);
            return;
          }
          const sendCfgBurst = cfg.socialV2?.send ?? {};
          if (sendCfgBurst.burstEnabled === false && messages.length > 1) {
            sendJson({ ok: false, error: '已禁用多條發送，請合併為一條消息' }, 403);
            return;
          }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 無效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目標不在當前模式允許範圍內' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('sendBurst')) { sendJson({ ok: false, error: '工具未啟用：qq_send_burst' }, 403); return; }
          if (currentMode !== 'reserved2') {
            sendJson({ ok: false, error: '該接口僅 reserved2 模式可用' }, 403);
            return;
          }
          if (!req.headers['x-agent-token']) { sendJson({ ok: false, error: 'reserved2 模式發送必須攜帶 agent token' }, 403); return; }
          const keyMatch = /^(group|private):(\d+)$/.exec(key);
          if (!keyMatch) {
            sendJson({ ok: false, error: 'key 格式應為 group:群號 或 private:QQ號' }, 400);
            return;
          }
          const kind = keyMatch[1];
          const id = Number(keyMatch[2]);
          if (!Number.isFinite(id) || id <= 0 || !modeAllowed(key, kind, id, cfg, currentMode)) {
            sendJson({ ok: false, error: '目標不在當前模式允許範圍內' }, 403);
            return;
          }
          if (shouldBlockSilentReply(key)) {
            sendJson({ ok: false, error: '靜默模式已開啟，當前不允許發送' }, 403);
            return;
          }
          const sendCfg = cfg.socialV2?.send ?? {};
          const maxMsgs = Math.max(1, Number(sendCfg.burstMaxMessages) || 8);
          const maxChars = Math.max(1, Number(sendCfg.maxMessageChars) || 500);
          if (messages.length > maxMsgs) {
            sendJson({ ok: false, error: `最多發送 ${maxMsgs} 條` }, 400);
            return;
          }
          for (const msg of messages) {
            if (msg.length > maxChars) {
              sendJson({ ok: false, error: `單條消息不能超過 ${maxChars} 字` }, 400);
              return;
            }
            if (SENSITIVE_RE.test(msg)) {
              sendJson({ ok: false, error: '消息含敏感信息，已阻止發送' }, 403);
              return;
            }
          }
          const st = getSocialV2State(key);
          const now = Date.now();
          try {
            const maxPerMinute = Number(sendCfg.maxSendPerMinute) || 0;
            const maxPerHour = Number(sendCfg.maxSendPerHour) || 0;
            const recentMinute = (st.sendTimes || []).filter((t) => now - t < 60000).length;
            const recentHour = (st.sendTimes || []).filter((t) => now - t < 3600000).length;
            if ((maxPerMinute > 0 && recentMinute + messages.length > maxPerMinute) || (maxPerHour > 0 && recentHour + messages.length > maxPerHour)) {
              sendJson({ ok: false, error: '發送頻率超限，請稍後再試' }, 429);
              return;
            }
            // 先預佔發送額度，避免併發繞過限頻
            for (let i = 0; i < messages.length; i++) st.sendTimes.push(now);
            if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
            const delays = computeGapsV2(messages, 'auto', undefined, undefined, sendCfg);
            const sentMessages = await sendMessagesV2(key, messages, delays);
            recordSentMessagesV2(key, sentMessages);
            st.lastAiReplyAt = now;
            st.lastActionAt = now;
            st.wakeConfig.noActionCount = 0;
            saveSocialV2State();
            log(`[reserved2] 工具分條發送 ${key}: 成功 ${sentMessages.length}/${messages.length} 條`);
            appendActivity(`${key} [reserved2] 工具分條發送：成功 ${sentMessages.length}/${messages.length} 條`);
            if (sentMessages.length > 0) scheduleReplyCheckV2(key);
            const burstHint = messages.length >= 3 ? '你已經連發了多條，確認是必要的嗎？真人很少一口氣補完。' : undefined;
            const spaceWarn = findCjkSpaceWarning(messages);
            const splitWarn = findSplitBoundaryWarning(messages);
            sendJson({ ok: true, key, sent: sentMessages.length, failed: messages.length - sentMessages.length, ...(burstHint ? { hint: burstHint } : {}), ...(spaceWarn ? { warn: spaceWarn } : {}), ...(splitWarn ? { splitWarn } : {}) });
          } catch (error) {
            if (error?.sent?.length) {
              recordSentMessagesV2(key, error.sent);
              log(`[reserved2] 工具分條發送部分成功 ${error.sent.length}/${messages.length} 條，已記錄已發消息`);
            }
            // 失敗/未發出的消息回滾預佔的發送額度，避免假 429。
            const sentCount = Array.isArray(error?.sent) ? error.sent.length : 0;
            const failedCount = Math.max(0, messages.length - sentCount);
            for (let i = 0; i < failedCount; i++) {
              const idx = st.sendTimes.indexOf(now);
              if (idx >= 0) st.sendTimes.splice(idx, 1);
            }
            if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
            saveSocialV2State();
            sendJson({ ok: false, error: error?.message ?? String(error) }, 500);
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/send-message') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          let rawMessages = body.messages;
          if (typeof rawMessages === 'string') {
            const trimmed = rawMessages.trim();
            // 兼容模型把數組序列化成 JSON 字符串傳入的情況，例如 "[...]"。
            if (trimmed.startsWith('[')) {
              try {
                const parsed = JSON.parse(trimmed);
                if (Array.isArray(parsed)) rawMessages = parsed.map(String);
              } catch {}
            } else if (trimmed.startsWith('"')) {
              // 兼容模型把單條消息序列化成 JSON 字符串的情況，例如 "\"你好\"" → "你好"。
              try {
                const parsed = JSON.parse(trimmed);
                if (typeof parsed === 'string') rawMessages = parsed;
                else if (Array.isArray(parsed)) rawMessages = parsed.map(String);
              } catch {}
            }
          }
          const isRawString = typeof rawMessages === 'string';
          const messages = Array.isArray(rawMessages)
            ? rawMessages.map((m) => String(m ?? '').trim()).filter(Boolean)
            : (isRawString ? [String(rawMessages).trim()].filter(Boolean) : []);
          const replyToMessageId = body.replyToMessageId;
          const atUserId = body.atUserId ?? null;
          // 二代不再按空格自動分條：字符串就是一條消息，數組模式原樣使用調用方間隔。
          // 舊寫法是 `(isRawString && messages.length > 1) ? 'auto' : ...` —— 上面 messages 的構造
          // 保證 isRawString 為真時 length 恆為 1，這個分支永遠不可達，留著只會讓人以為
          // "字符串多段時有特殊間隔策略"。
          const gapMode = (body.gapMode === 'fixed' || body.gapMode === 'byLength') ? body.gapMode : 'auto';
          const gapMs = Number(body.gapMs);
          const gaps = Array.isArray(body.gaps) ? body.gaps.map(Number) : [];
          if (!key || !messages.length) {
            sendJson({ ok: false, error: 'key 和 messages 不能為空' }, 400);
            return;
          }
          const sendCfgBurst = cfg.socialV2?.send ?? {};
          if (sendCfgBurst.burstEnabled === false && messages.length > 1) {
            sendJson({ ok: false, error: '已禁用多條發送，請合併為一條消息' }, 403);
            return;
          }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 無效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目標不在當前模式允許範圍內' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('sendMessage')) { sendJson({ ok: false, error: '工具未啟用：qq_send_message' }, 403); return; }
          if (currentMode !== 'reserved2') { sendJson({ ok: false, error: '該接口僅 reserved2 模式可用' }, 403); return; }
          if (!req.headers['x-agent-token']) { sendJson({ ok: false, error: 'reserved2 模式發送必須攜帶 agent token' }, 403); return; }
          const keyMatch = /^(group|private):(\d+)$/.exec(key);
          if (!keyMatch) { sendJson({ ok: false, error: 'key 格式應為 group:群號 或 private:QQ號' }, 400); return; }
          const kind = keyMatch[1];
          const id = Number(keyMatch[2]);
          if (!Number.isFinite(id) || id <= 0 || !modeAllowed(key, kind, id, cfg, currentMode)) {
            sendJson({ ok: false, error: '目標不在當前模式允許範圍內' }, 403);
            return;
          }
          if (kind === 'private' && atUserId) {
            sendJson({ ok: false, error: '私聊不需要 @' }, 400);
            return;
          }
          if (shouldBlockSilentReply(key)) {
            sendJson({ ok: false, error: '靜默模式已開啟，當前不允許發送' }, 403);
            return;
          }
          if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '' && !/^-?[1-9]\d*$/.test(String(replyToMessageId).trim())) {
            sendJson({ ok: false, error: 'replyToMessageId 必須是非零整數（消息 id 可能為負數）' }, 400);
            return;
          }
          const sendCfg = cfg.socialV2?.send ?? {};
          const maxMsgs = Math.max(1, Number(sendCfg.burstMaxMessages) || 8);
          const maxChars = Math.max(1, Number(sendCfg.maxMessageChars) || 500);
          if (messages.length > maxMsgs) {
            sendJson({ ok: false, error: `最多發送 ${maxMsgs} 條` }, 400);
            return;
          }
          for (const msg of messages) {
            if (msg.length > maxChars) {
              sendJson({ ok: false, error: `單條消息不能超過 ${maxChars} 字` }, 400);
              return;
            }
            if (SENSITIVE_RE.test(msg)) {
              sendJson({ ok: false, error: '消息含敏感信息，已阻止發送' }, 403);
              return;
            }
          }
          const delays = computeGapsV2(messages, gapMode, gapMs, gaps, sendCfg);
          // 先做發送頻率檢查並預佔額度，再解析引用目標，避免未限流的引用查詢打爆 OneBot。
          const st = getSocialV2State(key);
          const now = Date.now();
          const maxPerMinute = Number(sendCfg.maxSendPerMinute) || 0;
          const maxPerHour = Number(sendCfg.maxSendPerHour) || 0;
          const recentMinute = (st.sendTimes || []).filter((t) => now - t < 60000).length;
          const recentHour = (st.sendTimes || []).filter((t) => now - t < 3600000).length;
          if ((maxPerMinute > 0 && recentMinute + messages.length > maxPerMinute) || (maxPerHour > 0 && recentHour + messages.length > maxPerHour)) {
            sendJson({ ok: false, error: '發送頻率超限，請稍後再試' }, 429);
            return;
          }
          // 先預佔發送額度，避免併發繞過限頻
          for (let i = 0; i < messages.length; i++) st.sendTimes.push(now);
          if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
          let quotedInfo = null;
          let actualReplyToMessageId = replyToMessageId;
          if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '') {
            const resolved = await resolveReplyTargetV2(st, kind, id, String(replyToMessageId).trim());
            if (!resolved) {
              // 引用解析失敗：回滾已預佔的發送額度
              for (let i = 0; i < messages.length; i++) {
                const idx = st.sendTimes.indexOf(now);
                if (idx >= 0) st.sendTimes.splice(idx, 1);
              }
              saveSocialV2State();
              sendJson({ ok: false, error: '無法解析被引用消息，請確認 message id 正確且屬於當前會話（可用 qq_get_message_detail 查看）' }, 400);
              return;
            }
            quotedInfo = resolved.info;
            actualReplyToMessageId = resolved.messageId;
          }
          try {
            const sentMessages = await sendMessagesV2(key, messages, delays, actualReplyToMessageId, atUserId);
            recordSentMessagesV2(key, sentMessages);
            st.lastAiReplyAt = now;
            st.lastActionAt = now;
            st.wakeConfig.noActionCount = 0;
            saveSocialV2State();
            log(`[reserved2] 工具統一發送 ${key}: 成功 ${sentMessages.length}/${messages.length} 條`);
            appendActivity(`${key} [reserved2] 工具統一發送：成功 ${sentMessages.length}/${messages.length} 條`);
            if (sentMessages.length > 0) scheduleReplyCheckV2(key);
            const burstHint = messages.length >= 3 ? '你已經連發了多條，確認是必要的嗎？真人很少一口氣補完。' : undefined;
            const spaceWarn = findCjkSpaceWarning(messages);
            const splitWarn = findSplitBoundaryWarning(messages);
            sendJson({ ok: true, key, sent: sentMessages.length, failed: messages.length - sentMessages.length, delays, quoted: quotedInfo, ...(burstHint ? { hint: burstHint } : {}), ...(spaceWarn ? { warn: spaceWarn } : {}), ...(splitWarn ? { splitWarn } : {}) });
          } catch (error) {
            if (error?.sent?.length) {
              recordSentMessagesV2(key, error.sent);
              log(`[reserved2] 工具統一發送部分成功 ${error.sent.length}/${messages.length} 條，已記錄已發消息`);
            }
            // 失敗/未發出的消息回滾預佔的發送額度，避免假 429。
            const sentCount = Array.isArray(error?.sent) ? error.sent.length : 0;
            const failedCount = Math.max(0, messages.length - sentCount);
            for (let i = 0; i < failedCount; i++) {
              const idx = st.sendTimes.indexOf(now);
              if (idx >= 0) st.sendTimes.splice(idx, 1);
            }
            if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
            saveSocialV2State();
            sendJson({ ok: false, error: error?.message ?? String(error) }, 500);
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/send-poke') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const targetUserId = String(body.targetUserId ?? body.userId ?? '').trim();
          if (!key) { sendJson({ ok: false, error: 'key 不能為空' }, 400); return; }
          if (currentMode !== 'reserved2') { sendJson({ ok: false, error: '該接口僅 reserved2 模式可用' }, 403); return; }
          if (!req.headers['x-agent-token']) { sendJson({ ok: false, error: 'reserved2 模式發送拍一拍必須攜帶 agent token' }, 403); return; }
          if (!agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 無效' }, 403); return; }
          if (!v2SessionAllowed(key)) { sendJson({ ok: false, error: '目標不在當前模式允許範圍內' }, 403); return; }
          if (!v2ToolEnabled('sendPoke')) { sendJson({ ok: false, error: '工具未啟用：qq_send_poke' }, 403); return; }
          if (socialV2.paused) { sendJson({ ok: false, error: '二代 AI 已暫停，不能發送拍一拍' }, 403); return; }
          const keyMatch = /^(group|private):(\d+)$/.exec(key);
          if (!keyMatch) { sendJson({ ok: false, error: 'key 格式應為 group:群號 或 private:QQ號' }, 400); return; }
          const kind = keyMatch[1];
          const id = Number(keyMatch[2]);
          if (!Number.isFinite(id) || id <= 0 || !modeAllowed(key, kind, id, cfg, currentMode)) {
            sendJson({ ok: false, error: '當前模式不允許操作該會話' }, 403);
            return;
          }
          if (shouldBlockSilentReply(key)) { sendJson({ ok: false, error: '靜默模式已開啟，當前不允許拍一拍' }, 403); return; }
          if (kind === 'group' && !targetUserId) {
            sendJson({ ok: false, error: '群聊拍一拍必須指定 targetUserId（要拍的群友 QQ 號）' }, 400);
            return;
          }
          if (targetUserId && !/^[1-9]\d*$/.test(targetUserId)) {
            sendJson({ ok: false, error: 'targetUserId 必須是正整數 QQ 號' }, 400);
            return;
          }
          const sendGuard = captureSendGuard(key, { ai: true });
          // 群聊必須確認目標確實是本群成員（私聊天然只有雙方，無需校驗）。
          if (kind === 'group') {
            const memberError = await assertGroupMember(id, targetUserId);
            if (memberError) { sendJson({ ok: false, error: memberError }, 403); return; }
          }
          const st = getSocialV2State(key);
          const sendCfg = cfg.socialV2?.send ?? {};
          const now = Date.now();
          const maxPerMinute = Number(sendCfg.maxSendPerMinute) || 0;
          const maxPerHour = Number(sendCfg.maxSendPerHour) || 0;
          const recentMinute = (st.sendTimes || []).filter((t) => now - t < 60000).length;
          const recentHour = (st.sendTimes || []).filter((t) => now - t < 3600000).length;
          if ((maxPerMinute > 0 && recentMinute + 1 > maxPerMinute) || (maxPerHour > 0 && recentHour + 1 > maxPerHour)) {
            sendJson({ ok: false, error: '發送頻率超限，請稍後再試' }, 429);
            return;
          }
          st.sendTimes.push(now);
          if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
          // 成員校驗是異步的（要問 OneBot）；期間操作者可能切模式/改白名單/開靜默。
          // 拍一拍此前完全沒有發送守衛，這裡補上：真正發之前再確認一次。
          try {
            sendGuard();
            if (shouldBlockSilentReply(key)) {
              const blocked = new Error('靜默模式已開啟，當前不允許拍一拍');
              blocked.statusCode = 403;
              throw blocked;
            }
            if (kind === 'group') {
              await bot.raw('group_poke', { group_id: id, user_id: Number(targetUserId) });
            } else {
              // 私聊拍一拍：send_poke 自動路由到當前私聊對象
              await bot.raw('send_poke', { user_id: id });
            }
            st.lastActionAt = now;
            st.lastAiReplyAt = now;
            st.wakeConfig.noActionCount = 0;
            const pokeText = kind === 'group'
              ? `[拍一拍] 我拍了拍 ${targetUserId}`
              : '[拍一拍] 我拍了拍你';
            st.recentMessages.push({
              messageId: null,
              sender: '我',
              text: pokeText,
              plain: pokeText,
              tail: pokeText,
              kind: 'poke',
              quoteTargetIsSelf: false,
              isOwner: false,
              ownerLabel: '',
              isSelf: true,
              media: [],
              hasMedia: false,
              forwardIds: [],
              hasForward: false,
              poke: { targetId: targetUserId || String(id), targetIsSelf: false, groupId: kind === 'group' ? String(id) : null },
              time: Date.now()
            });
            const recentLimit = Number(cfg.socialV2?.context?.recentLimit) || 100;
            if (st.recentMessages.length > recentLimit) st.recentMessages.splice(0, st.recentMessages.length - recentLimit);
            st.preSleepWaitSatisfiedAt = 0;
            st.preSleepWaitObservedAt = 0;
            st.preSleepWaitAccumMs = 0;
            saveSocialV2State();
            log(`[reserved2] 工具拍一拍 ${key}${kind === 'group' ? ' -> ' + targetUserId : ''}`);
            appendActivity(`${key} [reserved2] 工具拍一拍${kind === 'group' ? ' -> ' + targetUserId : ''}`);
            sendJson({ ok: true, key, kind, targetUserId: targetUserId || String(id) });
          } catch (error) {
            const idx = st.sendTimes.indexOf(now);
            if (idx >= 0) st.sendTimes.splice(idx, 1);
            if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
            log(`[reserved2] 工具拍一拍失敗 ${key}:`, error?.message ?? error);
            sendJson({ ok: false, error: `拍一拍失敗：${error?.message ?? error}` }, error?.statusCode ?? 500);
          }
          return;
        }
        // ── 表情包體系（reserved2） ──────────────────────────────────────
        if (req.method === 'GET' && url.pathname === '/api/socialV2/sticker-image') {
          if (!stickerEnabled()) { sendJson({ ok: false, error: '表情包體系已關閉' }, 403); return; }
          const key = String(url.searchParams.get('key') ?? '').trim();
          const stickerId = String(url.searchParams.get('stickerId') ?? '').trim();
          if (!key || !stickerId) { sendJson({ ok: false, error: 'key 和 stickerId 不能為空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 無效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目標不在當前模式允許範圍內' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('getStickerImage')) { sendJson({ ok: false, error: '工具未啟用：qq_get_sticker_image' }, 403); return; }
          try {
            const entry = stickerForScope(await getStickerImageData(stickerId), key);
            const fetched = await safeFetchBuffer(entry.url, MAX_MEDIA_BYTES, { allowPorts: MEDIA_FETCH_ALLOW_PORTS });
            const dims = getImageDimensions(fetched.buffer);
            if (dims && dims.width * dims.height > MAX_MEDIA_PIXELS) {
              sendJson({ ok: false, error: `表情圖片像素超限（${dims.width}x${dims.height}），已拒絕` }, 400);
              return;
            }
            const mimeType = mimeFromBuffer(fetched.buffer) || mimeFromUrl(entry.url);
            const prep = await toModelMedia(fetched.buffer, mimeType, `收藏表情 ${entry.id}`);
            if (!prep.ok) {
              sendJson({ ok: false, error: `表情圖片無法提供給模型：${prep.error}` }, 413);
              return;
            }
            sendJson({
              ok: true,
              key,
              sticker: {
                id: entry.id,
                desc: entry.desc || '',
                localNote: entry.localNote || '',
                tags: entry.tags || [],
                url: entry.url,
                md5: entry.md5
              },
              image: { mimeType: prep.mimeType, data: prep.buffer.toString('base64') },
              ...(prep.note ? { note: prep.note } : {})
            });
          } catch (error) {
            sendJson({ ok: false, error: `獲取表情圖片失敗：${error?.message ?? error}` }, 500);
          }
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/socialV2/self-image') {
          const key = String(url.searchParams.get('key') ?? '').trim();
          if (!key) { sendJson({ ok: false, error: 'key 不能為空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 無效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目標不在當前模式允許範圍內' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('getSelfImage')) { sendJson({ ok: false, error: '工具未啟用：qq_get_self_image' }, 403); return; }
          const selfPath = path.join(ROOT, 'assets', 'deepseek娘.png');
          try {
            if (!fs.existsSync(selfPath)) { sendJson({ ok: false, error: '未找到 AI 形象圖片 assets/deepseek娘.png' }, 404); return; }
            const buf = fs.readFileSync(selfPath);
            const mimeType = mimeFromBuffer(buf) || 'image/png';
            sendJson({ ok: true, key, image: { mimeType, data: buf.toString('base64') } });
          } catch (error) {
            sendJson({ ok: false, error: `讀取 AI 形象圖片失敗：${error?.message ?? error}` }, 500);
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/sticker-note') {
          if (!stickerEnabled()) { sendJson({ ok: false, error: '表情包體系已關閉' }, 403); return; }
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const stickerId = String(body.stickerId ?? '').trim();
          if (!key || !stickerId) { sendJson({ ok: false, error: 'key 和 stickerId 不能為空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 無效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目標不在當前模式允許範圍內' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('stickerNote')) { sendJson({ ok: false, error: '工具未啟用：qq_sticker_note' }, 403); return; }
          const note = body.note !== undefined && body.note !== null ? String(body.note).trim().slice(0, 200) : undefined;
          const tags = body.tags !== undefined && body.tags !== null ? (Array.isArray(body.tags) ? body.tags.map(String).map((s) => s.trim()).filter(Boolean).slice(0, 20) : []) : undefined;
          const usage = body.usage !== undefined && body.usage !== null ? String(body.usage).trim().slice(0, 200) : undefined;
          const entry = applyStickerNoteV2(stickerId, note, tags, usage, key);
          if (!entry) { sendJson({ ok: false, error: `找不到表情 ${stickerId}` }, 404); return; }
          log(`[sticker] 更新表情本地認知 ${key}: ${entry.id}`);
          sendJson({ ok: true, key, sticker: stickerForScope(entry, key) });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/sticker-remark') {
          if (!stickerEnabled()) { sendJson({ ok: false, error: '表情包體系已關閉' }, 403); return; }
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const stickerId = String(body.stickerId ?? '').trim();
          if (!key || !stickerId) { sendJson({ ok: false, error: 'key 和 stickerId 不能為空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 無效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目標不在當前模式允許範圍內' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('setStickerRemark')) { sendJson({ ok: false, error: '工具未啟用：qq_set_sticker_remark' }, 403); return; }
          try {
            const entry = await setStickerRemarkV2(stickerId, String(body.remark ?? ''));
            log(`[sticker] 修改 QQ 收藏表情備註 ${key}: ${entry.id} -> ${entry.desc}`);
            sendJson({ ok: true, key, sticker: stickerForScope(entry, key) });
          } catch (error) {
            sendJson({ ok: false, error: `修改備註失敗：${error?.message ?? error}` }, 500);
          }
          return;
        }
        // ── 語音發送（操作者通道：CLI / 控制臺，憑 consoleToken） ──────────────
        //
        // 與 /api/send/* 的 agent 通道分開：操作者可能不在任何 QQ 會話裡，
        // 所以不套「會話/模式」閘門，但白名單 + 語音限流 + 文件名審計一個都不少。
        if (req.method === 'POST' && (url.pathname === '/api/voice/send' || url.pathname === '/api/send/voice')) {
          const body = await readBody();
          const agentToken = String(req.headers['x-agent-token'] ?? '').trim();
          const voice = voiceCfg();
          // 注意：這裡是**操作者通道**（CLI / 控制臺面板 / 圖形界面），由控制臺令牌鑑權。
          // socialV2.voice.enabled 是「AI 能不能發語音」的總閘，不該連你手動試發一起關掉——
          // 否則"默認不啟用"會變成"誰都發不了"，連放音頻試一下都做不到。
          // AI 通道的開關在 /api/socialV2/send-voice 裡單獨判定。
          // /api/send/voice 是 AI 工具入口：帶 agent token 時一律按 agent 規則走，
          // 避免 AI 借用操作者通道繞過「只能發自己會話」的限制。
          if (url.pathname === '/api/send/voice' && agentToken) {
            sendJson({
              ok: false,
              error: 'AI 請改用 /api/socialV2/send-voice（帶 key + token）'
            }, 403);
            return;
          }
          const key = String(body.target ?? body.key ?? '').trim();
          const parsedTarget = parseTargetKey(key);
          if (!parsedTarget) { sendJson({ ok: false, error: 'target 格式應為 group:群號 或 private:QQ號' }, 400); return; }
          if (!modeAllowed(key, parsedTarget.kind, Number(parsedTarget.id), cfg, currentMode)) {
            const a = cfg.allow ?? {};
            sendJson({
              ok: false,
              error: `目標 ${key} 不在白名單內（config.json allow.groups / allow.private：群 ${(a.groups ?? []).join(', ') || '空'}；私聊 ${(a.private ?? []).join(', ') || '空'}）`
            }, 403);
            return;
          }
          let resolved;
          try {
            resolved = resolveVoicePathForOperator(body.file ?? body.path ?? '');
          } catch (error) {
            sendJson({ ok: false, error: error?.message ?? String(error) }, 400);
            return;
          }
          // 音量參數先校驗（寫錯了當場告訴你，不要等到發的時候才炸）
          try {
            resolveAudioProcessing({
              volume: body.volume ?? voice.defaultVolume,
              normalize: body.normalize === true,
              loudness: body.loudness ?? voice.loudness
            });
          } catch (error) {
            sendJson({ ok: false, error: error.message }, 400);
            return;
          }
          const probe = await inspectAudio(resolved.path, { maxBytes: voice.maxBytes, maxSeconds: voice.maxSeconds });
          if (!probe.ok) { sendJson({ ok: false, error: probe.error }, 400); return; }
          const preview = {
            key,
            file: resolved.path,
            via: resolved.via,
            bytes: probe.size,
            duration: probe.duration,
            codec: probe.codec,
            detail: describeAudio(probe),
            warnings: probe.warnings ?? [],
            limits: { maxSeconds: voice.maxSeconds, maxBytes: voice.maxBytes, maxPerMinute: voice.maxPerMinute, maxPerHour: voice.maxPerHour }
          };
          if (body.dryRun === true) { sendJson({ ok: true, dryRun: true, ...preview }); return; }
          const now = Date.now();
          try {
            voiceBudgetCheck('operator:cli', voice);
            const sent = await sendVoiceV2(key, resolved.path, {
              guard: false,
              audit: true,
              audio: {
                volume: body.volume ?? voice.defaultVolume,
                normalize: body.normalize === true,
                loudness: body.loudness ?? voice.loudness
              }
            });
            voiceBudgetCommit('operator:cli', now);
            log(`[voice] (操作者) ${key} 已發送語音 ${path.basename(resolved.path)} (${sent.detail}${sent.audioMode === 'original' ? '' : '，' + sent.audioProcessing}, messageId=${sent.messageId ?? '?'})`);
            appendActivity(`${key} [voice] (操作者) 發送語音 ${path.basename(resolved.path)} (${sent.detail})`);
            // CLI 默認要落地校驗（--verify 之外也能給出可信證據）；readback 僅在做"收到的語音"實驗時用。
            const verification = body.verify === false ? null : await verifyVoiceMessageSent(sent.messageId);
            let readbackText = null;
            if (body.readback === true && sent.messageId) {
              try {
                const httpUrl = String(cfg.snowluma?.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
                const res = await fetch(`${httpUrl}/fetch_ptt_text`, {
                  method: 'POST',
                  headers: {
                    'content-type': 'application/json',
                    ...(cfg.snowluma?.accessToken ? { authorization: `Bearer ${cfg.snowluma.accessToken}` } : {})
                  },
                  body: JSON.stringify({ message_id: String(sent.messageId) }),
                  signal: AbortSignal.timeout(30000)
                });
                const rb = await res.json().catch(() => ({}));
                if (res.ok && rb.status === 'ok' && rb.retcode === 0) readbackText = rb.data?.text ?? '';
              } catch (error) {
                log(`[voice] 轉寫回讀失敗：${error?.message ?? error}`);
              }
            }
            sendJson({
              ok: true,
              ...preview,
              messageId: sent.messageId,
              verified: verification?.confirmed === true,
              readback: readbackText,
              audioProcessing: sent.audioProcessing,
              volume: sent.volume,
              loudness: sent.loudness
            });
          } catch (error) {
            if (error instanceof VoiceRateLimitError) {
              sendJson({ ok: false, error: error.message }, 429);
              return;
            }
            sendJson({ ok: false, error: error?.message ?? String(error) }, 500);
          }
          return;
        }

        // ── 語音發送（AI 通道：reserved2 + agent token，只能發自己那個會話） ────
        if (req.method === 'POST' && url.pathname === '/api/socialV2/send-voice') {
          const body = await readBody();
          const token = String(body.token ?? req.headers['x-agent-token'] ?? '').trim();
          const key = String(body.key ?? body.target ?? '').trim();
          const voice = voiceCfg();
          if (!voice.enabled) { sendJson({ ok: false, error: '語音功能已關閉' }, 403); return; }
          if (!key) { sendJson({ ok: false, error: 'key 不能為空（格式 group:群號 或 private:QQ號）' }, 400); return; }
          if (currentMode !== 'reserved2') { sendJson({ ok: false, error: '該接口僅 reserved2 模式可用' }, 403); return; }
          if (!token) { sendJson({ ok: false, error: 'reserved2 模式發送必須攜帶 agent token' }, 403); return; }
          if (!agentTokenOk(key, token)) { sendJson({ ok: false, error: 'agent token 無效' }, 403); return; }
          if (!v2ToolEnabled('sendVoice')) { sendJson({ ok: false, error: '工具未啟用：qq_send_voice' }, 403); return; }
          if (!v2SessionAllowed(key)) { sendJson({ ok: false, error: '目標不在當前模式允許範圍內' }, 403); return; }
          if (shouldBlockSilentReply(key)) { sendJson({ ok: false, error: '靜默模式已開啟，當前不允許發送' }, 403); return; }
          const keyMatch = /^(group|private):(\d+)$/.exec(key);
          if (!keyMatch) { sendJson({ ok: false, error: 'key 格式應為 group:群號 或 private:QQ號' }, 400); return; }
          const kind = keyMatch[1];
          const id = Number(keyMatch[2]);
          if (!Number.isFinite(id) || id <= 0 || !modeAllowed(key, kind, id, cfg, currentMode)) {
            sendJson({ ok: false, error: '目標不在當前模式允許範圍內' }, 403);
            return;
          }
          // 只要名字（解析）不要內容（預覽）：dry-run 也必須經過與真發相同的解析與校驗。
          let resolved;
          try {
            resolved = resolveVoicePathForV2(body.voice ?? body.file ?? '');
          } catch (error) {
            sendJson({ ok: false, error: error?.message ?? String(error) }, 400);
            return;
          }
          try {
            voiceBudgetCheck(key, voice);
            if (body.dryRun === true) {
              const probe = await inspectAudio(resolved.path, { maxBytes: voice.maxBytes, maxSeconds: voice.maxSeconds });
              if (!probe.ok) { sendJson({ ok: false, error: probe.error }, 400); return; }
              sendJson({ ok: true, dryRun: true, key, file: resolved.path, detail: describeAudio(probe) });
              return;
            }
            const sent = await sendVoiceForV2(key, body.voice ?? body.file, {
              label: body.label ? String(body.label).slice(0, 100) : '',
              verify: body.verify,
              readback: body.readback === true,
              // AI 也可以調音量（默認走 config 的 defaultVolume）
              audio: (body.volume !== undefined || body.normalize === true || body.loudness !== undefined)
                ? { volume: body.volume, normalize: body.normalize === true, loudness: body.loudness }
                : null
            });
            sendJson({
              ok: true,
              key,
              messageId: sent.messageId,
              file: path.basename(sent.file),
              detail: sent.detail,
              audioProcessing: sent.audioProcessing,
              // verified=true 表示已用 get_msg 回讀到這條消息的 record 段（"真的發出去了"的硬證據）
              verified: sent.verification?.confirmed === true,
              readback: sent.readback,
              warnings: sent.warnings
            });
          } catch (error) {
            // 額度只在真正發出後才記賬（voiceBudgetCommit），所以失敗路徑無需回滾。
            if (error instanceof VoiceRateLimitError) {
              sendJson({ ok: false, error: error.message }, 429);
              return;
            }
            sendJson({ ok: false, error: error?.message ?? String(error) }, 500);
          }
          return;
        }

        if (req.method === 'POST' && url.pathname === '/api/socialV2/send-sticker') {
          if (!stickerEnabled()) { sendJson({ ok: false, error: '表情包體系已關閉' }, 403); return; }
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const stickerId = String(body.stickerId ?? '').trim();
          const caption = String(body.message ?? body.caption ?? '').trim();
          const replyToMessageId = body.replyToMessageId;
          const atUserId = body.atUserId ?? null;
          if (!key || !stickerId) { sendJson({ ok: false, error: 'key 和 stickerId 不能為空' }, 400); return; }
          // 仿真常識：表情消息只能是一張表情，不能在同一氣泡裡附帶文字說明。
          if (caption) {
            sendJson({ ok: false, error: '表情消息不能附帶文字；請先用 qq_send_message / qq_reply 把想說的話作為單獨氣泡發送，再單獨 qq_send_sticker 發表情' }, 400);
            return;
          }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 無效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目標不在當前模式允許範圍內' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('sendSticker')) { sendJson({ ok: false, error: '工具未啟用：qq_send_sticker' }, 403); return; }
          if (currentMode !== 'reserved2' && !closedAgentMedia) { sendJson({ ok: false, error: '該接口僅 reserved2 或管理員私聊模式可用' }, 403); return; }
          if (!req.headers['x-agent-token']) { sendJson({ ok: false, error: '發送表情必須攜帶 agent token' }, 403); return; }
          const keyMatch = /^(group|private):(\d+)$/.exec(key);
          if (!keyMatch) { sendJson({ ok: false, error: 'key 格式應為 group:群號 或 private:QQ號' }, 400); return; }
          const kind = keyMatch[1];
          const id = Number(keyMatch[2]);
          if (!Number.isFinite(id) || id <= 0 || !modeAllowed(key, kind, id, cfg, currentMode)) {
            sendJson({ ok: false, error: '目標不在當前模式允許範圍內' }, 403);
            return;
          }
          if (kind === 'private' && atUserId) { sendJson({ ok: false, error: '私聊不需要 @' }, 400); return; }
          if (shouldBlockSilentReply(key)) { sendJson({ ok: false, error: '靜默模式已開啟，當前不允許發送' }, 403); return; }
          if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '' && !/^-?[1-9]\d*$/.test(String(replyToMessageId).trim())) {
            sendJson({ ok: false, error: 'replyToMessageId 必須是非零整數（消息 id 可能為負數）' }, 400);
            return;
          }
          let quotedInfo = null;
          let actualReplyToMessageId = replyToMessageId;
          if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '') {
            const stForReply = getSocialV2State(key);
            const resolved = await resolveReplyTargetV2(stForReply, kind, id, String(replyToMessageId).trim());
            if (!resolved) {
              sendJson({ ok: false, error: '無法解析被引用消息，請確認 message id 正確且屬於當前會話（可用 qq_get_message_detail 查看）' }, 400);
              return;
            }
            quotedInfo = resolved.info;
            actualReplyToMessageId = resolved.messageId;
          }
          const sendCfg = cfg.socialV2?.send ?? {};
          const now = Date.now();
          try {
            const st = getSocialV2State(key);
            const maxPerMinute = Number(sendCfg.maxSendPerMinute) || 0;
            const maxPerHour = Number(sendCfg.maxSendPerHour) || 0;
            const recentMinute = (st.sendTimes || []).filter((t) => now - t < 60000).length;
            const recentHour = (st.sendTimes || []).filter((t) => now - t < 3600000).length;
            if ((maxPerMinute > 0 && recentMinute + 1 > maxPerMinute) || (maxPerHour > 0 && recentHour + 1 > maxPerHour)) {
              sendJson({ ok: false, error: '發送頻率超限，請稍後再試' }, 429);
              return;
            }
            st.sendTimes.push(now);
            if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
            const sent = await sendStickerV2(key, stickerId, {
              replyToMessageId: actualReplyToMessageId,
              atUserId
            });
            // 記錄到二代會話的 recentMessages，讓 AI 知道自己發過這個表情
            const label = sent.entry?.desc || sent.entry?.localNote || '表情包';
            const text = `[表情包:${label}]`;
            st.recentMessages.push({
              messageId: sent.messageId ? String(sent.messageId) : null,
              sender: '我',
              text: truncateText(text, 200),
              plain: truncateText(text, 200),
              quoteTargetIsSelf: false,
              isOwner: false,
              ownerLabel: '',
              isSelf: true,
              media: [],
              hasMedia: false,
              forwardIds: [],
              hasForward: false,
              sticker: { id: sent.entry?.id || stickerId, desc: sent.entry?.desc || '', localNote: sent.entry?.localNote || '' },
              time: Date.now()
            });
            const recentLimit = Number(cfg.socialV2?.context?.recentLimit) || 100;
            if (st.recentMessages.length > recentLimit) st.recentMessages.splice(0, st.recentMessages.length - recentLimit);
            st.lastAiReplyAt = now;
            st.lastActionAt = now;
            st.wakeConfig.noActionCount = 0;
            st.preSleepWaitSatisfiedAt = 0;
            st.preSleepWaitObservedAt = 0;
            st.preSleepWaitAccumMs = 0;
            saveSocialV2State();
            scheduleReplyCheckV2(key);
            log(`[sticker] 工具發送表情 ${key}: ${sent.entry?.id || stickerId}`);
            appendActivity(`${key} [sticker] 工具發送表情：${label}`);
            sendJson({ ok: true, key, sticker: sent.entry, sent: 1, failed: 0, quoted: quotedInfo });
          } catch (error) {
            const st = getSocialV2State(key);
            const idx = st.sendTimes.indexOf(now);
            if (idx >= 0) st.sendTimes.splice(idx, 1);
            if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
            saveSocialV2State();
            log(`[sticker] 工具發送表情失敗 ${key}: ${error?.message ?? error}`);
            sendJson({ ok: false, error: `發送表情失敗：${error?.message ?? error}` }, 500);
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/collect-sticker') {
          if (!stickerEnabled()) { sendJson({ ok: false, error: '表情包體系已關閉' }, 403); return; }
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const messageRef = String(body.messageId ?? body.seq ?? '').trim();
          const remark = String(body.remark ?? '').trim();
          if (!key || !messageRef) { sendJson({ ok: false, error: 'key 和 messageId/seq 不能為空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 無效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目標不在當前模式允許範圍內' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('collectSticker')) { sendJson({ ok: false, error: '工具未啟用：qq_collect_sticker' }, 403); return; }
          const keyMatch = /^(group|private):(\d+)$/.exec(key);
          if (!keyMatch) { sendJson({ ok: false, error: 'key 格式應為 group:群號 或 private:QQ號' }, 400); return; }
          const st = getSocialV2State(key);
          const collectCfg = cfg.socialV2?.sticker?.collect ?? {};
          if (collectCfg.enabled === false) { sendJson({ ok: false, error: 'AI 收藏表情功能已關閉' }, 403); return; }
          const now = Date.now();
          const maxPerMinute = Math.max(0, Number(collectCfg.maxPerMinute) || 0);
          const maxPerHour = Math.max(0, Number(collectCfg.maxPerHour) || 0);
          const recentMinute = (st.stickerCollectTimes || []).filter((t) => now - t < 60000).length;
          const recentHour = (st.stickerCollectTimes || []).filter((t) => now - t < 3600000).length;
          if ((maxPerMinute > 0 && recentMinute + 1 > maxPerMinute) || (maxPerHour > 0 && recentHour + 1 > maxPerHour)) {
            sendJson({ ok: false, error: '收藏表情太頻繁了，請過一會兒再偷圖' }, 429);
            return;
          }
          // 先預佔收藏次數，避免併發調用繞過限頻；失敗時回滾。
          st.stickerCollectTimes = st.stickerCollectTimes || [];
          st.stickerCollectTimes.push(now);
          if (st.stickerCollectTimes.length > 500) st.stickerCollectTimes = st.stickerCollectTimes.slice(-500);
          try {
            const result = await collectStickerV2(key, messageRef, remark);
            saveSocialV2State();
            log(`[sticker] AI 收藏表情 ${key}: ${result.emojiId}${result.remark ? '（備註：' + result.remark + '）' : ''}`);
            appendActivity(`${key} [sticker] AI 收藏表情：${result.remark || result.emojiId}`);
            sendJson({ ok: true, key, sticker: result.entry, emojiId: result.emojiId, remark: result.remark });
          } catch (error) {
            const idx = st.stickerCollectTimes.indexOf(now);
            if (idx >= 0) st.stickerCollectTimes.splice(idx, 1);
            if (st.stickerCollectTimes.length > 500) st.stickerCollectTimes = st.stickerCollectTimes.slice(-500);
            saveSocialV2State();
            log(`[sticker] AI 收藏表情失敗 ${key}: ${error?.message ?? error}`);
            sendJson({ ok: false, error: `收藏表情失敗：${error?.message ?? error}` }, 500);
          }
          return;
        }
        // 語音庫列表。兩條通道共用：
        //   - 帶 agent token（AI 的 qq_list_voices）→ 必須帶 key，校驗會話白名單/工具開關；
        //   - 不帶 agent token（控制臺調試面板 / CLI）→ 只需控制臺令牌，不需要 key。
        // 返回一律只有文件名/大小/時長，**不含絕對路徑**（AI 側防路徑外洩，控制臺側由試發接口解析）。
        if (req.method === 'GET' && (url.pathname === '/api/socialV2/voices' || url.pathname === '/api/voice/list')) {
          const key = String(url.searchParams.get('key') ?? '').trim();
          const voice = voiceCfg();
          const agentCall = Boolean(req.headers['x-agent-token']);
          // 與發送接口同樣的分層：voice.enabled 只關 AI 通道；操作者（控制臺面板）仍可列語音庫。
          if (agentCall && !voice.enabled) { sendJson({ ok: false, error: '語音功能已關閉' }, 403); return; }
          if (agentCall && !key) { sendJson({ ok: false, error: 'key 不能為空' }, 400); return; }
          if (agentCall && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 無效' }, 403); return; }
          if (agentCall && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目標不在當前模式允許範圍內' }, 403); return; }
          if (agentCall && !v2ToolEnabled('sendVoice')) { sendJson({ ok: false, error: '工具未啟用：qq_send_voice' }, 403); return; }
          const wantProbe = url.searchParams.get('probe') !== '0';
          try {
            const files = listAudioFiles(voice.dir);
            const items = [];
            for (const f of files.slice(0, 100)) {
              const entry = { name: path.relative(voice.dir, f).split(path.sep).join('/') };
              if (wantProbe) {
                const info = await inspectAudio(f, { maxBytes: voice.maxBytes, maxSeconds: voice.maxSeconds });
                entry.ok = info.ok;
                entry.bytes = info.size;
                entry.detail = info.ok ? describeAudio(info) : null;
                entry.seconds = info.duration ?? null;
                if (!info.ok) entry.error = info.error;
              }
              items.push(entry);
            }
            sendJson({
              ok: true,
              key: key || null,
              dir: agentCall ? undefined : voice.dir,
              count: items.length,
              voices: items,
              limits: { maxSeconds: voice.maxSeconds, maxBytes: voice.maxBytes, maxPerMinute: voice.maxPerMinute, maxPerHour: voice.maxPerHour },
              // ⚠️ 提示語裡也不能出現絕對路徑：AI 通道下同樣要脫敏（dir 字段已經抑制了，
              // 但這裡的模板字符串曾無條件插值 voice.dir —— 等於從旁邊的字段又漏出去一次）。
              hint: items.length
                ? '用 qq_send_voice 傳 name 即可把其中一個當語音發出去'
                : (agentCall ? '語音庫為空：請讓管理員先把音頻放進語音庫' : `語音庫為空：把音頻文件放進 ${voice.dir} 後重試`)
            });
          } catch (error) {
            sendJson({ ok: false, error: `讀取語音庫失敗：${error?.message ?? error}` }, 500);
          }
          return;
        }

        if (req.method === 'GET' && url.pathname === '/api/socialV2/sticker-list') {
          if (!stickerEnabled()) { sendJson({ ok: false, error: '表情包體系已關閉' }, 403); return; }
          const key = String(url.searchParams.get('key') ?? '').trim();
          const query = String(url.searchParams.get('query') ?? '').trim();
          const maxCount = Math.max(1, Number(cfg.socialV2?.sticker?.maxListCount) || 100);
          const count = Math.min(500, Math.max(1, Math.min(Number(url.searchParams.get('count')) || 48, maxCount)));
          // GET 上**不再支持** refresh：強制同步是有副作用的寫操作（拉 OneBot 收藏表情並落盤），
          // 掛在 GET 上會繞開「非 GET 必須 application/json + 同源 Origin」的 CSRF 防護。
          // 需要強制同步時請用同一路徑的 POST，或控制臺的 POST /api/stickers/sync。
          const force = false;
          if (!key) { sendJson({ ok: false, error: 'key 不能為空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 無效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目標不在當前模式允許範圍內' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('listStickers')) { sendJson({ ok: false, error: '工具未啟用：qq_list_stickers' }, 403); return; }
          try {
            const synced = await syncStickerLibrary(force);
            const list = formatStickerList(synced?.entries ?? stickerEntries, query, count, key);
            sendJson({ ok: true, key, ...list, syncedAt: synced?.syncedAt ?? stickerSyncedAt, fromCache: synced?.fromCache ?? false });
          } catch (error) {
            sendJson({ ok: false, error: `獲取表情列表失敗：${error?.message ?? error}` }, 500);
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/sticker-list') {
          if (!stickerEnabled()) { sendJson({ ok: false, error: '表情包體系已關閉' }, 403); return; }
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const query = String(body.query ?? '').trim();
          const maxCount = Math.max(1, Number(cfg.socialV2?.sticker?.maxListCount) || 100);
          const count = Math.min(500, Math.max(1, Math.min(Number(body.count) || 48, maxCount)));
          let force = body.refresh === true;
          if (!key) { sendJson({ ok: false, error: 'key 不能為空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 無效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目標不在當前模式允許範圍內' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('listStickers')) { sendJson({ ok: false, error: '工具未啟用：qq_list_stickers' }, 403); return; }
          // AI 強制刷新加最小間隔，避免反覆調用 OneBot 表情接口造成限頻/負載。
          if (req.headers['x-agent-token'] && force) {
            const now = Date.now();
            if (now - lastForcedAgentStickerSync < 10000) force = false;
            else lastForcedAgentStickerSync = now;
          }
          try {
            const synced = await syncStickerLibrary(force);
            const list = formatStickerList(synced?.entries ?? stickerEntries, query, count, key);
            sendJson({ ok: true, key, ...list, syncedAt: synced?.syncedAt ?? stickerSyncedAt, fromCache: synced?.fromCache ?? false });
          } catch (error) {
            sendJson({ ok: false, error: `獲取表情列表失敗：${error?.message ?? error}` }, 500);
          }
          return;
        }
        // 管理端表情庫接口（控制臺）
        if (req.method === 'GET' && url.pathname === '/api/stickers') {
          const query = String(url.searchParams.get('query') ?? '').trim();
          const maxCount = Math.max(1, Number(cfg.socialV2?.sticker?.maxListCount) || 100);
          const count = Math.min(500, Math.max(1, Math.min(Number(url.searchParams.get('count')) || 48, maxCount)));
          // GET 不再觸發強制同步（寫副作用不能掛在讀接口上）：請用 POST /api/stickers/sync。
          try {
            const synced = await syncStickerLibrary(false);
            const list = formatStickerList(synced?.entries ?? stickerEntries, query, count);
            sendJson({ ok: true, ...list, syncedAt: synced?.syncedAt ?? stickerSyncedAt, fromCache: synced?.fromCache ?? false, writable: stickerStoreWritable });
          } catch (error) {
            sendJson({ ok: false, error: `獲取表情失敗：${error?.message ?? error}` }, 500);
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/stickers/sync') {
          try {
            const synced = await syncStickerLibrary(true);
            sendJson({ ok: true, total: synced?.entries?.length ?? stickerEntries.length, syncedAt: synced?.syncedAt ?? stickerSyncedAt });
          } catch (error) {
            sendJson({ ok: false, error: `同步表情失敗：${error?.message ?? error}` }, 500);
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/stickers/note') {
          const body = await readBody();
          const stickerId = String(body.stickerId ?? '').trim();
          const note = body.note !== undefined && body.note !== null ? String(body.note).trim().slice(0, 200) : undefined;
          const tags = body.tags !== undefined && body.tags !== null ? (Array.isArray(body.tags) ? body.tags.map(String).map((s) => s.trim()).filter(Boolean).slice(0, 20) : []) : undefined;
          const usage = body.usage !== undefined && body.usage !== null ? String(body.usage).trim().slice(0, 200) : undefined;
          if (!stickerId) { sendJson({ ok: false, error: 'stickerId 不能為空' }, 400); return; }
          const entry = applyStickerNoteV2(stickerId, note, tags, usage);
          if (!entry) { sendJson({ ok: false, error: `找不到表情 ${stickerId}` }, 404); return; }
          sendJson({ ok: true, sticker: entry });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/stickers/remark') {
          const body = await readBody();
          const stickerId = String(body.stickerId ?? '').trim();
          if (!stickerId) { sendJson({ ok: false, error: 'stickerId 不能為空' }, 400); return; }
          try {
            const entry = await setStickerRemarkV2(stickerId, String(body.remark ?? ''));
            sendJson({ ok: true, sticker: entry });
          } catch (error) {
            sendJson({ ok: false, error: `修改備註失敗：${error?.message ?? error}` }, 500);
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/wait') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          if (!key) { sendJson({ ok: false, error: 'key 不能為空' }, 400); return; }
          if (body.purpose !== undefined && !['messages', 'reply'].includes(body.purpose)) {
            sendJson({ ok: false, error: 'purpose 必須是 messages（等後續消息）或 reply（回覆前短靜默）' }, 400);
            return;
          }
          const replyWait = body.purpose === 'reply';
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 無效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目標不在當前模式允許範圍內' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('waitMessages')) { sendJson({ ok: false, error: '工具未啟用：qq_wait_for_messages' }, 403); return; }
          if (socialV2.paused) {
            const st = getSocialV2State(key);
            sendJson({ ok: true, key, paused: true, arrived: false, timeout: false, waitedMs: 0, newMessages: [], readThroughSeq: readThroughSeqV2(st), unreadCount: st.unread.length });
            return;
          }
          const waitCfg = cfg.socialV2?.wait ?? {};
          const minNew = Math.max(1, Math.round(Number(body.minNewMessages) || 1));
          const defaultMs = Number(waitCfg.defaultMs) || 30000;
          const minMs = Math.max(100, Number(waitCfg.minMs) || 5000);
          const maxMs = Math.max(minMs, Number(waitCfg.maxMs) || 600000);
          const timeoutMs = Math.min(maxMs, Math.max(minMs, Math.round(Number(body.timeoutMs) || defaultMs)));
          const st = getSocialV2State(key);
          // 同一會話只允許一個長輪詢等待，避免併發掛起耗盡 HTTP handler。
          // 租約按**歸一後的** key 記賬：`group:0123` 與 `group:123` 是同一個會話，
          // 用原始 key 會給出兩個租約槽（同一會話併發多個 5~10 分鐘等待、互相踩水位）。
          // 租約過期則視為殘留（handler 異常退出沒清乾淨），允許接管而不是永久 429。
          const leaseKey = canonicalV2Key(key) ?? key;
          if (activeWaits.has(leaseKey) && Date.now() - activeWaits.get(leaseKey) < ACTIVE_WAIT_LEASE_MS) {
            // 帶上「還要等多久」和可執行動作：只說「請等待它結束」時，模型只會立刻重試，
            // 十幾分鍾裡把幾十萬 token 的上下文空轉燒掉（2026-10-07 那次事故）。
            const waitUntil = activeWaits.get(leaseKey) + ACTIVE_WAIT_LEASE_MS;
            sendJson({
              ok: false,
              error: '該會話已有一個等待中的 qq_wait_for_messages，請等待它結束；不要立刻重試（重試只會再拿到同樣的拒絕）。',
              retryAfterMs: Math.max(0, waitUntil - Date.now()),
              hint: '若你只是要完成沉睡前觀察：靜候即可，觀察窗口會隨時間自然屆滿，不需要再發等待。'
            }, 429);
            return;
          }
          const leaseStamp = Date.now();
          activeWaits.set(leaseKey, leaseStamp);
          // 只由「自己那一份租約」負責刪除：超時接管後，舊等待結束時不能把新租約刪掉。
          const finishWait = () => { if (activeWaits.get(leaseKey) === leaseStamp) activeWaits.delete(leaseKey); };
          req.on('close', finishWait);
          // 響應關閉也兜底清租約：handler 中途拋錯時由外層 catch 回一個 JSON，
          // 那條路徑不會經過下面的 finishWait()，會留下 15 分鐘的假 429。
          res.on('close', finishWait);
          const minQuietAfterNewMs = Number.isFinite(Number(waitCfg.minQuietAfterNewMs)) ? Math.max(0, Number(waitCfg.minQuietAfterNewMs)) : 10000;
          const suggestedQuietMs = Math.max(suggestQuietMsV2(st), minQuietAfterNewMs);
          const rawQuietMs = body.quietMs != null ? Number(body.quietMs) : suggestedQuietMs;
          // 收到新消息後至少再等 minQuietAfterNewMs（默認 10 秒），防止搶話；
          // 即使 AI 傳了 quietMs=0，也會被抬升到最小靜默窗口。
          // 同時給 quietMs 加上限，避免被模型/群友誘導導致 HTTP handler 長時間掛起。
          const maxQuietMs = Math.max(minQuietAfterNewMs, Math.min(120000, Number(waitCfg.maxMs) || 600000));
          const quietMs = Math.min(maxQuietMs, Math.max(minQuietAfterNewMs, Math.round(rawQuietMs) || 0));
          if (st.pendingWakeTimer) {
            clearTimeout(st.pendingWakeTimer);
            st.pendingWakeTimer = null;
          }
          cancelReplyCheckV2(key); // AI 正在主動等待，取消回覆檢查定時器避免重複喚醒
          // A reply wait must also include messages received while the model
          // was reading/thinking after its snapshot, before this HTTP request.
          const requestSeq = st.lastUnreadSeq || 0;
          const baseline = replyWait && (v2ToolEnabled('getUnread') || v2ToolEnabled('getRecent')) ? readThroughSeqV2(st) : requestSeq;
          const start = Date.now();
          let arrived = false;
          let lastNewAt = 0;
          let aborted = false;
          req.on('close', () => { aborted = true; });
          if (replyWait) {
            const incomingAt = () => {
              const value = Number(st.lastIncomingAt);
              return Number.isFinite(value) && value > 0 ? Math.min(value, Date.now()) : start;
            };
            lastNewAt = incomingAt();
            let observedSeq = st.lastUnreadSeq || 0;
            // Batch delay and model reading time already count towards quiet.
            // New arrivals restart quiet, but timeoutMs remains a hard budget.
            while (!aborted && Date.now() - start < timeoutMs) {
              if ((st.lastUnreadSeq || 0) !== observedSeq) {
                observedSeq = st.lastUnreadSeq || 0;
                lastNewAt = incomingAt();
              }
              const remaining = quietMs - (Date.now() - lastNewAt);
              if (remaining <= 0) break;
              await sleep(Math.max(1, Math.min(100, remaining, timeoutMs - (Date.now() - start))));
            }
            // A message may arrive during the final sleep, exactly at timeout.
            // Its timestamp must still invalidate the previous quiet window.
            lastNewAt = incomingAt();
            arrived = (st.lastUnreadSeq || 0) > baseline;
          } else while (Date.now() - start < timeoutMs && !aborted) {
            let nowSeq = st.lastUnreadSeq || 0;
            if (nowSeq - baseline >= minNew) {
              arrived = true;
              lastNewAt = Date.now();
              // 已等到新消息：繼續等到“最後一條新消息之後 quietMs 內不再有新消息”再返回。
              // 這裡不再受原始 timeoutMs 限制，確保對方可能連續發消息時不會搶話。
              while (Date.now() - lastNewAt < quietMs && Date.now() - start < timeoutMs + maxQuietMs + 5000 && !aborted) {
                if ((st.lastUnreadSeq || 0) > nowSeq) {
                  nowSeq = st.lastUnreadSeq || 0;
                  lastNewAt = Date.now();
                }
                await sleep(200);
              }
              break;
            }
            await sleep(300);
          }
          const waitedMs = Date.now() - start;
          if (socialV2.conversations.get(canonicalV2Key(key)) !== st ||
              (req.headers['x-agent-token'] && (currentMode !== 'reserved2' || socialV2.paused || cfg.socialV2?.enabled === false
                || !agentTokenOk(key, req.headers['x-agent-token']) || !v2SessionAllowed(key) || !v2ToolEnabled('waitMessages')))) {
            finishWait();
            sendJson({ ok: false, error: '等待期間會話已重置或權限已變化，請重新讀取會話' }, 403);
            return;
          }
          const preSleepWaitMs = Math.max(0, Number(cfg.socialV2?.wake?.preSleepWaitMs) || 300000);
          // 閘門狀態只算一次：既用於 preSleepWaitRemainingMs，也用於下面直接告訴模型"現在能不能收尾"。
          const preSleepBlocked = preSleepWaitBlockedV2(st);
          const preSleepRemainingMs = preSleepBlocked
            ? Math.max(0, preSleepWaitMs - ((st.lastIncomingAt || 0) ? Date.now() - st.lastIncomingAt : 0))
            : 0;
          // 這次等待「算不算沉睡前觀察」：閘門只認單次 timeoutMs ≥ 觀察窗口的調用。
          // 實測踩過：模型用 timeoutMs=90000 等了 90 秒，以為完成了觀察，結果閘門不認，
          // 只能再補一次 180 秒 —— 白花一輪。所以要在返回裡把這件事說破，而不是讓它自己悟。
          const preSleepCountsAsObservation = !replyWait && timeoutMs >= preSleepWaitMs;
          const quiet = (replyWait || (arrived && quietMs > 0)) && (Date.now() - lastNewAt >= quietMs);
          // 判斷這次等待是否是“沉睡前觀察嘗試”：AI 明確請求等滿觀察窗口（默認 5 分鐘）。
          // 只有這種嘗試裡等到新消息，才會把“已觀察並看到新消息”標記下來，允許 AI 看過新消息後直接決定不參與並沉睡。
          const preSleepAttempt = !replyWait && timeoutMs >= preSleepWaitMs;
          // 只有“沒等到新消息且總時長達到觀察窗口”或“最後一條新消息之後安靜滿了觀察窗口”才算滿足沉睡前等待；
          // 不能因為總時長到了但最後一條消息才剛過 10 秒就誤判滿足。
          const preSleepSatisfiedNow = !replyWait && (!arrived
            ? waitedMs >= preSleepWaitMs
            : (quiet && (Date.now() - lastNewAt) >= preSleepWaitMs));
          if (preSleepSatisfiedNow) {
            st.preSleepWaitSatisfiedAt = Date.now();
            st.preSleepWaitObservedAt = 0;
            st.preSleepWaitAccumMs = 0;
          } else if (!replyWait && !arrived) {
            // 短等待不累計：必須單次等滿觀察窗口（或實際安靜時間已足夠時由 preSleepWaitBlockedV2 放行）
            st.preSleepWaitAccumMs = 0;
          } else if (!replyWait) {
            // 等待期間有新消息：
            // - 如果這是一次 5 分鐘沉睡前觀察嘗試，則標記“已觀察”，AI 看過 newMessages 後可自行決定是否參與；
            // - 否則只清空累計，不算完成沉睡前觀察。
            if (preSleepAttempt) {
              st.preSleepWaitObservedAt = Date.now();
            }
            st.preSleepWaitAccumMs = 0;
          }
          if (!replyWait) saveSocialV2State();
          // Each buffer is governed by its own tool switch: the unread buffer by
          // getUnread, the recent buffer by getRecent. A disabled switch must not leak
          // through either newMessages or the watermark, so the buffer is dropped
          // before arrival is judged -- not filtered afterwards.
          const history = replyWait
            ? [...(v2ToolEnabled('getUnread') ? st.unread : []),
              ...(v2ToolEnabled('getRecent') ? st.recentMessages : [])]
            : (Array.isArray(st.recentMessages) ? st.recentMessages : []);
          // ── 漏消息窗口（2026-10-18 修）──────────────────────────────────
          //
          // 舊實現按 `seq > baseline` 取"本次等待期間新到的"，而 baseline 對普通等待是
          // **請求開始時的 lastUnreadSeq**。於是「模型思考/發消息那幾秒裡到達的消息」
          // 永遠落在窗口外：本次不返回、下次請求的 baseline 已經越過它們 ⇒ 既沒展示給模型，
          // 也沒進 readThroughSeq（連續遊標）⇒ 水位從此卡死。
          // 實測：會話末段 readThroughSeq 釘在 185，可模型已經看過 205，
          // 之後每次等待都要多讀一次 unread 才能收尾；期間有人 @ 也完全沒進本回合。
          //
          // 現在按**已讀過水位**取：凡是沒有進入 readThroughSeq 的消息，一律補給它。
          // `arrived` 仍按 requestSeq 判（"有沒有新動靜"語義不變），所以等待不會變成忙輪詢；
          // 只要這次確實返回了，返回的就是「從水位起連續的一段」，模型據此能正常推進水位。
          const watermarkAtRequest = readThroughSeqV2(st);
          const pendingFloor = Math.min(baseline, watermarkAtRequest);
          const fullPending = [...new Map(history
            .filter((m) => m && !m.isSelf && (m.seq || 0) > pendingFloor)
            .map((m) => [m.seq, m])).values()].sort((a, b) => a.seq - b.seq);
          // 有上限：一次倒 30 條舊賬會把上下文擠爆。**必須從最老的開始取**（連續，
          // 水位才推得動）；被截斷時 partial=true，提示模型用 unread 工具續讀。
          const waitCap = Math.min(50, Math.max(12, Number(cfg.socialV2?.context?.unreadLimit) || 30));
          const pending = fullPending.length > waitCap ? fullPending.slice(0, waitCap) : fullPending;
          const pendingTruncated = fullPending.length > pending.length;
          // `arrived` is recomputed against what this request may actually hand over,
          // so a suppressed buffer cannot report an arrival it is not allowed to show.
          const newMessages = replyWait ? pending : (arrived ? pending : []);
          const readThroughSeq = req.headers['x-agent-token'] ? noteModelMessagesV2(st, newMessages) : readThroughSeqV2(st);
          const lastNew = newMessages.length ? newMessages[newMessages.length - 1]
            : replyWait ? [...st.recentMessages].reverse().find((m) => m && !m.isSelf) : null;
          const lastMessageUnfinished = lastNew ? looksLikeUnfinished(String(lastNew.tail || lastNew.plain || lastNew.text || '')) : false;
          finishWait();
          sendJson({
            ok: true,
            key,
            purpose: replyWait ? 'reply' : 'messages',
            arrived,
            quiet,
            quietMs,
            suggestedQuietMs,
            speakerLikelyDone: quiet,
            lastMessageUnfinished,
            timeout: replyWait ? !quiet : !arrived || (quietMs > 0 && !quiet && Date.now() - start >= timeoutMs),
            waitedMs,
            preSleepWaitSatisfied: preSleepSatisfiedNow,
            preSleepWaitObserved: !replyWait && !!st.preSleepWaitObservedAt,
            // 補發被上限截斷時告訴模型「還有更老的沒給」，它才知道要用 unread(afterSeq=readThroughSeq) 續讀。
            ...(pendingTruncated ? { partial: true } : {}),
            // A reply check has no sleep countdown; showing one here suggests
            // the model should complete sleep observation before its first reply.
            ...(!replyWait ? { preSleepWaitMs, preSleepWaitRemainingMs: preSleepRemainingMs } : {}),
            // ── 直接說「現在能不能收尾、該怎麼收」 ────────────────────────────
            //
            // 為什麼不能只給 preSleepWaitRemainingMs 讓模型自己解讀：實測它會用一次
            // timeoutMs=90000 的等待去湊 180 秒的觀察窗口（閘門根本不認），然後再補一次 180 秒，
            // 白花一輪。這裡把閘門的判斷結果和**該發的參數**直接寫給它，
            // 並且**只在閘門真的放行時**才說「可以收尾」——絕不誘導它提前設置潛水
            // （那會被橋接 400 拒絕，反而更慢）。
            ...(!replyWait ? {
              canSleepNow: !preSleepBlocked,
              countsAsObservation: preSleepCountsAsObservation,
              hint: preSleepBlocked
                ? `還不能收尾：還需約 ${Math.ceil(preSleepRemainingMs / 1000)} 秒沒有新消息。要完成沉睡前觀察，請用 qq_wait_for_messages(timeoutMs=${preSleepWaitMs}) 一次等滿——更短的 timeoutMs 不算觀察，滿足不了閘門（本次 ${Math.round(timeoutMs)}ms ${preSleepCountsAsObservation ? '達標' : '不達標'}）。`
                : '現在可以直接收尾：qq_mark_read(throughSeq=已讀水位) 或 qq_set_wake_config(throughSeq=已讀水位, config=…)。不用再等一輪。'
            } : {}),
            newMessages,
            readThroughSeq,
            unreadCount: st.unread.length
          });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/check-send') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const tool = String(body.tool ?? '').trim();
          const token = String(body.token ?? '').trim();
          if (!key || !tool || !token) {
            sendJson({ ok: false, error: 'key/tool/token 不能為空' }, 400);
            return;
          }
          if (!agentTokenOk(key, token)) {
            sendJson({ ok: false, error: 'agent token 無效' }, 403);
            return;
          }
          if (!v2SessionAllowed(key)) {
            sendJson({ ok: false, error: '目標不在當前模式允許範圍內' }, 403);
            return;
          }
          const flagMap = { sendGroup: 'sendGroup', sendPrivate: 'sendPrivate', reply: 'reply' };
          const flag = flagMap[tool];
          if (!flag) {
            sendJson({ ok: false, error: 'tool 必須是 sendGroup/sendPrivate/reply' }, 400);
            return;
          }
          if (!v2ToolEnabled(flag)) {
            sendJson({ ok: false, error: `工具未啟用：qq_${tool === 'sendGroup' ? 'send_group_message' : tool === 'sendPrivate' ? 'send_private_message' : 'reply'}` }, 403);
            return;
          }
          sendJson({ ok: true, key, tool });
          return;
        }
        // ── Token 用量 / 花費（控制臺專用） ──────────────────────────────────
        // 路徑刻意不放在 /api/socialV2/ 下：那一整個前綴對持有 x-agent-token 的
        // QQ 側 AI 是放行的（見上方 agentAllowed 白名單），而跨群花費屬於管理信息，
        // 不應讓某個群裡的 AI 讀到別的群燒了多少錢。這裡再顯式拒絕一次做雙保險。
        if (url.pathname === '/api/tokens/summary' || url.pathname.startsWith('/api/tokens/')) {
          if (req.headers['x-agent-token']) { sendJson({ ok: false, error: '該接口僅控制臺可用' }, 403); return; }
          if (req.method === 'GET' && url.pathname === '/api/tokens/summary') {
            const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 200));
            sendJson({ ...tokenLedger.summary({ limit }), ledger: tokenLedger.stats() });
            return;
          }
          if (req.method === 'GET' && url.pathname === '/api/tokens/series') {
            const hours = Math.min(24 * 90, Math.max(1, Number(url.searchParams.get('hours')) || 24));
            const maxBuckets = Math.min(120, Math.max(6, Number(url.searchParams.get('buckets')) || 48));
            sendJson(tokenLedger.series({ hours, maxBuckets }));
            return;
          }
          if (req.method === 'GET' && url.pathname === '/api/tokens/turns') {
            const key = String(url.searchParams.get('key') ?? '').trim();
            const limit = Math.min(1000, Math.max(1, Number(url.searchParams.get('limit')) || 200));
            const detail = tokenLedger.conversation(key, { turnLimit: limit });
            if (!detail) { sendJson({ ok: false, error: '未找到該會話的用量記錄' }, 404); return; }
            sendJson(detail);
            return;
          }
          if (req.method === 'GET' && url.pathname === '/api/tokens/recent') {
            const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 50));
            sendJson({ ok: true, symbol: priceTable.symbol, entries: tokenLedger.recent(limit) });
            return;
          }
          if (req.method === 'POST' && url.pathname === '/api/tokens/reset') {
            tokenLedger.reset();
            log('控制臺：token 用量賬本已重置');
            sendJson({ ok: true });
            return;
          }
          sendJson({ ok: false, error: 'not found' }, 404);
          return;
        }
        // ── 工具調用日誌 ─────────────────────────────────────────────────────
        if (req.method === 'GET' && url.pathname === '/api/socialV2/tool-log') {
          const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 200));
          sendJson({ ok: true, entries: readToolLog(limit) });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/tool-log/clear') {
          if (req.headers['x-agent-token']) { sendJson({ ok: false, error: '該接口僅控制臺可用' }, 403); return; }
          try { fs.writeFileSync(TOOL_LOG_FILE, '', 'utf8'); } catch {}
          log('控制臺：工具調用日誌已清空');
          sendJson({ ok: true });
          return;
        }
        // ── 反饋 / 自己消息 / 消息詳情 / 活躍成員 ────────────────────────────
        if (req.method === 'GET' && url.pathname === '/api/socialV2/feedback') {
          sendJson({ ok: true, entries: readFeedbackEntries() });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/feedback-clear') {
          if (req.headers['x-agent-token']) { sendJson({ ok: false, error: '該接口僅控制臺可用' }, 403); return; }
          atomicWriteJson(FEEDBACK_FILE, []);
          log('控制臺：清空 AI 反饋');
          sendJson({ ok: true });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/feedback') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const level = body.level === 'warning' || body.level === 'error' ? body.level : 'info';
          const rawMessage = String(body.message ?? '').trim();
          if (!key || !rawMessage) { sendJson({ ok: false, error: 'key 和 message 不能為空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 無效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目標不在當前模式允許範圍內' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('feedback')) { sendJson({ ok: false, error: '工具未啟用：qq_report_feedback' }, 403); return; }
          // 反饋限頻：防止持有會話 token 的調用方刷磁盤/日誌。
          const fNow = Date.now();
          const fTimes = feedbackTimes.get(key) || [];
          const fRecentMinute = fTimes.filter((t) => fNow - t < 60000).length;
          const fRecentHour = fTimes.filter((t) => fNow - t < 3600000).length;
          if (fRecentMinute >= 5 || fRecentHour >= 20) {
            sendJson({ ok: false, error: '反饋過於頻繁，請稍後再試' }, 429);
            return;
          }
          fTimes.push(fNow);
          feedbackTimes.set(key, fTimes.slice(-100));
          const maxLength = Math.max(1, Number(cfg.socialV2?.feedback?.maxLength) || 500);
          const message = truncateText(rawMessage, maxLength);
          appendFeedbackEntry({ id: Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8), key, level, message, time: new Date().toISOString() });
          log(`[reserved2] AI 反饋 (${key}) [${level}]: ${message.slice(0, 80)}`);
          appendActivity(`${key} [reserved2] AI 反饋 [${level}]：${message.slice(0, 80)}`);
          if (cfg.socialV2?.feedback?.notifyOwnerOnError && level === 'error' && cfg.ownerQQ) {
            log(`[reserved2] 錯誤級反饋，可通知 owner ${cfg.ownerQQ}（當前僅記錄日誌）`);
          }
          sendJson({ ok: true, key, level, message });
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/socialV2/my-recent') {
          const key = String(url.searchParams.get('key') ?? '').trim();
          const limit = Math.min(50, Math.max(1, Number(url.searchParams.get('limit')) || 10));
          if (!key) { sendJson({ ok: false, error: 'key 不能為空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 無效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目標不在當前模式允許範圍內' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('getMyRecent')) { sendJson({ ok: false, error: '工具未啟用：qq_get_my_recent_messages' }, 403); return; }
          const st = getSocialV2State(key);
          const mine = st.recentMessages.filter((m) => m.isSelf).slice(-limit);
          sendJson({ ok: true, key, messages: mine, readThroughSeq: readThroughSeqV2(st) });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/record-sent') {
          // 內部接口不對外開放：防止持有會話 token 的調用方偽造“我說過…”的歷史記錄。
          sendJson({ ok: false, error: '該接口僅橋接內部使用，不接受外部調用' }, 403);
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/socialV2/message-detail') {
          const key = String(url.searchParams.get('key') ?? '').trim();
          const messageId = String(url.searchParams.get('messageId') ?? '').trim();
          if (!key || !messageId) { sendJson({ ok: false, error: 'key 和 messageId 不能為空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 無效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目標不在當前模式允許範圍內' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('getMessageDetail')) { sendJson({ ok: false, error: '工具未啟用：qq_get_message_detail' }, 403); return; }
          const keyMatch = /^(group|private):(\d+)$/.exec(key);
          if (!keyMatch) { sendJson({ ok: false, error: 'key 格式應為 group:群號 或 private:QQ號' }, 400); return; }
          const kind = keyMatch[1];
          const id = Number(keyMatch[2]);
          try {
            const st = getSocialV2State(key);
            const found = (st.recentMessages || []).find((m) => m && (String(m.seq) === messageId || (m.messageId && String(m.messageId) === messageId)));
            const forwardFields = found ? {
              forwardIds: Array.isArray(found.forwardIds) ? found.forwardIds : [],
              hasForward: !!found.hasForward
            } : {};
            let info = null;
            // 如果入參命中本地 seq 且本地存有真實 messageId，優先按 seq 展示，避免與真實 id 衝突。
            if (found && found.messageId && String(found.messageId) !== messageId) {
              info = {
                sender: String(found.sender || ''),
                text: String(found.text || found.plain || '').slice(0, 200),
                userId: found.userId ? String(found.userId) : null,
                messageId: String(found.messageId),
                seq: found.seq
              };
            } else {
              info = await resolveReplyInfo(kind, id, messageId);
              if (!info && found) {
                info = {
                  sender: String(found.sender || ''),
                  text: String(found.text || found.plain || '').slice(0, 200),
                  userId: found.userId ? String(found.userId) : null,
                  messageId: found.messageId ? String(found.messageId) : null,
                  seq: found.seq
                };
              }
            }
            // 無論 info 來自本地還是 OneBot，只要本地有 found 就補充轉發字段，避免提示詞與實現不一致。
            if (info && found) Object.assign(info, forwardFields);
            // 正文本就是 200 字符預覽；顯式告知截斷，避免模型把預覽當成全文。
            if (info) info.textTruncated = String(info.text ?? '').length >= 200;
            sendJson({ ok: true, key, messageId, info });
          } catch (error) {
            sendJson({ ok: false, error: `獲取消息詳情失敗：${error?.message ?? error}` }, 500);
          }
          return;
        }
        // ── 合併轉發消息查詢端點（MCP qq_get_forward_msg 走這裡） ────────────
        if (req.method === 'GET' && url.pathname === '/api/socialV2/forward-message') {
          const key = String(url.searchParams.get('key') ?? '').trim();
          const id = String(url.searchParams.get('id') ?? '').trim();
          const agentToken = String(req.headers['x-agent-token'] ?? '').trim();
          const keyMatch = /^(group|private):(\d+)$/.exec(key);
          if (!keyMatch) { sendJson({ ok: false, error: 'key 格式應為 group:群號 或 private:QQ號' }, 400); return; }
          if (!id) { sendJson({ ok: false, error: 'id 不能為空' }, 400); return; }
          if (currentMode !== 'reserved2') {
            sendJson({ ok: false, error: '合併轉發查看僅 reserved2 模式可用' }, 403);
            return;
          }
          if (!agentToken) {
            sendJson({ ok: false, error: 'reserved2 模式讀取合併轉發必須攜帶 agent token' }, 403);
            return;
          }
          if (!agentTokenOk(key, agentToken)) {
            sendJson({ ok: false, error: 'agent token 無效' }, 403);
            return;
          }
          const kind = keyMatch[1];
          const num = Number(keyMatch[2]);
          if (!Number.isFinite(num) || num <= 0 || !modeAllowed(key, kind, num, cfg, currentMode)) {
            sendJson({ ok: false, error: '當前模式不允許讀取該會話' }, 403);
            return;
          }
          if (!v2ToolEnabled('getForwardMsg')) {
            sendJson({ ok: false, error: '工具未啟用：qq_get_forward_msg' }, 403);
            return;
          }
          // 安全邊界：只允許讀取本會話確實收到過的 forward id，防止 AI 任意探測/跨會話讀取
          const st = getSocialV2State(key);
          const seenInRecent = (st?.recentMessages || []).some((m) => Array.isArray(m?.forwardIds) && m.forwardIds.includes(id));
          const seenInUnread = (st?.unread || []).some((m) => Array.isArray(m?.forwardIds) && m.forwardIds.includes(id));
          const seenInMemory = seenForwardIds.get(key)?.has(id) === true;
          if (!seenInRecent && !seenInUnread && !seenInMemory) {
            sendJson({ ok: false, error: '該轉發消息 id 不在當前會話可見範圍內，拒絕讀取' }, 404);
            return;
          }
          try {
            const data = await bot.raw('get_forward_msg', { id });
            const formatted = formatForwardResponse(data);
            const remember = (fid) => {
              if (!fid) return;
              let set = seenForwardIds.get(key);
              if (!set) {
                set = new Set();
                seenForwardIds.set(key, set);
              }
              set.add(fid);
              if (set.size > 1000) {
                for (const old of set) {
                  set.delete(old);
                  if (set.size <= 1000) break;
                }
              }
            };
            // 把本層出現的嵌套 forward id 登記為“本會話已見過”，AI 後續可直接再次讀取。
            for (const m of formatted.messages || []) {
              for (const fid of m.nestedForwardIds || []) remember(fid);
            }
            // 抓取嵌套轉發的前幾條作為預覽，讓 AI 不需要二次調用也能先看到內容。
            const nestedPreviews = [];
            const nestedIds = [];
            const seenNested = new Set();
            for (const m of formatted.messages || []) {
              for (const fid of m.nestedForwardIds || []) {
                if (!seenNested.has(fid) && nestedIds.length < 5) {
                  seenNested.add(fid);
                  nestedIds.push(fid);
                }
              }
            }
            for (const fid of nestedIds) {
              try {
                const ndata = await bot.raw('get_forward_msg', { id: fid });
                const nfmt = formatForwardResponse(ndata, { maxMessages: 3, maxCharsPerMessage: 120 });
                for (const nm of nfmt.messages || []) {
                  for (const nfid of nm.nestedForwardIds || []) remember(nfid);
                }
                nestedPreviews.push({ id: fid, ...nfmt });
              } catch (error) {
                log(`嵌套轉發預覽失敗 ${key} ${fid}:`, error?.message ?? error);
                nestedPreviews.push({ id: fid, error: '嵌套轉發讀取失敗' });
              }
            }
            // 把本層出現的媒體登記為「本會話確實見過」，供 qq_get_forward_media 取圖。
            // 與 seenForwardIds 是同一套思路：只允許取回本會話見過的轉發內容。
            rememberForwardMedia(key, formatted.messages || []);
            sendJson({ ok: true, key, id, ...formatted, nestedPreviews });
          } catch (error) {
            log(`合併轉發查詢失敗 ${key} ${id}: ${error?.message ?? error}`);
            sendJson({ ok: false, error: `合併轉發查詢失敗：${error?.message ?? error}` }, 500);
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/forward-media') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const requestedMedia = Array.isArray(body.media) ? body.media : [];
          if (!key) { sendJson({ ok: false, error: 'key 不能為空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 無效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目標不在當前模式允許範圍內' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('getForwardMsg')) { sendJson({ ok: false, error: '工具未啟用：qq_get_forward_msg' }, 403); return; }
          if (currentMode !== 'reserved2') { sendJson({ ok: false, error: '轉發媒體讀取僅 reserved2 模式可用' }, 403); return; }
          if (body.media != null && !Array.isArray(body.media)) { sendJson({ ok: false, error: 'media 必須是數組' }, 400); return; }
          if (requestedMedia.length > MAX_MEDIA_COUNT) { sendJson({ ok: false, error: `media 數量超限（最多 ${MAX_MEDIA_COUNT} 項）` }, 400); return; }
          // ── 只允許取回「本會話確實見過的」轉發媒體 ────────────────────────────
          //
          // 原來這裡直接把請求體的 media 交給 fetchMediaData()，而它會按 item.url /
          // item.file 真的去下載。於是模型（或被注入的群友文本）可以**憑空編一個 URL**
          // 讓橋接去抓 —— 轉發媒體的讀取本該只覆蓋"這條轉發裡確實有的圖"，
          // 而不是"調用方說它有什麼"。
          //
          // 與 qq_get_forward_msg 的 seenForwardIds 校驗是同一套邊界：那個校驗保證
          // "只能讀本會話見過的 forward id"，這個保證"只能取本會話見過的媒體"。
          // 登記發生在 qq_get_forward_msg 成功返回時（rememberForwardMedia）。
          const refs = forwardMediaRefs.get(canonicalV2Key(key));
          const media = [];
          for (const requested of requestedMedia) {
            const ref = forwardMediaKey(requested);
            const record = ref && refs?.get(ref);
            if (!record || record.until <= Date.now()) {
              sendJson({ ok: false, error: '媒體不在當前會話已讀取的轉發節點中' }, 403);
              return;
            }
            media.push({ ...record.media });
          }
          if (!media.length) { sendJson({ ok: true, key, media: [], images: [] }); return; }
          try {
            const images = await fetchMediaData(media);
            sendJson({ ok: true, key, media, images });
          } catch (error) {
            log(`轉發媒體讀取失敗 ${key}:`, error?.message ?? error);
            sendJson({ ok: false, error: `轉發媒體讀取失敗：${error?.message ?? error}` }, 500);
          }
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/socialV2/active-members') {
          const key = String(url.searchParams.get('key') ?? '').trim();
          const limit = Math.min(20, Math.max(1, Number(url.searchParams.get('limit')) || 10));
          if (!key) { sendJson({ ok: false, error: 'key 不能為空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 無效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目標不在當前模式允許範圍內' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('getActiveMembers')) { sendJson({ ok: false, error: '工具未啟用：qq_get_active_members' }, 403); return; }
          const st = getSocialV2State(key);
          const map = new Map();
          for (const m of st.recentMessages) {
            if (!m || m.isSelf) continue;
            const uid = m.userId ? String(m.userId) : '';
            const key2 = uid || String(m.sender || '未知');
            const cur = map.get(key2) || { sender: m.sender || key2, userId: uid || undefined, count: 0, lastTime: 0, isOwner: !!m.isOwner };
            if (!cur.userId && uid) cur.userId = uid;
            cur.count += 1;
            if (m.time > cur.lastTime) cur.lastTime = m.time;
            if (m.isOwner) cur.isOwner = true;
            map.set(key2, cur);
          }
          const members = [...map.values()].sort((a, b) => b.count - a.count || b.lastTime - a.lastTime).slice(0, limit);
          // ── 隱私分級：QQ 號與管理員身份默認不給 agent ────────────────────────
          //
          // `userId`（QQ 號）與 `isOwner`（誰是管理員）都是**標識性信息**：模型拿到之後
          // 既能把它們寫進別的會話（見表情備註/黑話那條跨會話信息流），也能在群裡
          // 報出來。而 agent 用這兩個字段的場景其實很窄 —— 主要就是 `atUserId` 點名，
          // 那個可以直接用 `sender`（群名片）讓模型自己對應。
          //
          // 因此默認只返回群名片；確實需要（例如要讓模型按 QQ 號點名）時由
          // `socialV2.privacy.exposeUserId = true` 顯式打開。
          // 控制臺（無 x-agent-token）不受影響 —— 操作者本來就能看到這些。
          sendJson({ ok: true, key, members: agentMemberView(members, !!req.headers['x-agent-token']) });
          return;
        }
        // ── 群成員列表（v2 讀工具；替代只有 closed-agent 才能用的舊只讀工具）────────
        //
        // 為什麼需要這一條：qq-chat-v2 預設第 6 條明確要求「QQ 號從 qq_get_group_members 的
        // user_id 拿」，但舊版是無令牌工具、在 reserved2 下必然 403 —— 模型被自己的提示詞
        // 引到一個永遠失敗的工具上（實測 turn10 白燒一步）。這裡給它一個帶會話令牌的 v2 形態。
        if (req.method === 'GET' && url.pathname === '/api/socialV2/group-members') {
          const key = String(url.searchParams.get('key') ?? '').trim();
          const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 50));
          if (!key) { sendJson({ ok: false, error: 'key 不能為空' }, 400); return; }
          const groupMatch = /^group:(\d+)$/.exec(key);
          if (!groupMatch) { sendJson({ ok: false, error: '群成員只能按 group:群號 查詢' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 無效' }, 403); return; }
          // ⚠️ 白名單/模式判定**不能**掛在「有令牌」條件裡：closed-agent 的代理調用本來就不帶令牌
          // （它走的是操作者路徑），只按 header 判斷會讓它拿任意群號去枚舉成員 ——
          // 那正是舊 qq_get_group_members 明確防住的事（先 legacyReadToolAllowed 再 isAllowed）。
          //
          // 也不能直接用 v2SessionAllowed：它的 closed-agent 分支只放行 `private:<ownerQQ>`，
          // 於是「管理員在私聊裡讓 AI 看看某群成員」會 403 —— 那是舊工具本來支持的能力，
          // 屬於這次改動不該帶走的迴歸。所以 closed-agent 下按**同樣嚴格的白名單**放行群讀取。
          const groupMembersAllowed = currentMode === 'closed-agent'
            ? allowed('group', Number(groupMatch[1]), cfg)
            : v2SessionAllowed(key);
          if (!groupMembersAllowed) { sendJson({ ok: false, error: '目標不在當前模式允許範圍內' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('getGroupMembers')) { sendJson({ ok: false, error: '工具未啟用：qq_get_group_members' }, 403); return; }
          const groupId = Number(groupMatch[1]);
          try {
            let response;
            try {
              response = await bot.request('get_group_member_list', { group_id: groupId });
            } catch (wsError) {
              // 與表情庫同步同一條原則：WS 掛了不代表網關掛了，讀接口走 HTTP 兜底。
              response = await onebotHttpAction('get_group_member_list', { group_id: groupId });
            }
            const payload = response && typeof response === 'object' && response.data !== undefined ? response.data : response;
            const raw = Array.isArray(payload) ? payload : (Array.isArray(payload?.data) ? payload.data : null);
            if (!raw) { sendJson({ ok: false, error: '網關返回的成員列表格式異常，已拒絕' }, 502); return; }
            const members = raw.slice(0, limit).map((m) => ({
              userId: m?.user_id != null ? String(m.user_id) : '',
              nickname: truncateText(String(m?.nickname ?? ''), 40),
              card: truncateText(String(m?.card ?? ''), 40),
              ...(m?.role ? { role: String(m.role) } : {})
            })).filter((m) => m.userId);
            sendJson({ ok: true, key, count: raw.length, returned: members.length, truncated: raw.length > members.length, members });
          } catch (error) {
            log(`群成員查詢失敗 ${key}: ${error?.message ?? error}`);
            sendJson({ ok: false, error: `獲取群成員失敗：${error?.message ?? error}` }, 500);
          }
          return;
        }
        if (url.pathname === '/api/socialV2/friend-request') {
          // 加好友工具：必須來自管理員私信的會話令牌（控制臺令牌不受限，便於排查）。
          // QQ 後端沒有“主動加陌生人”的接口，這裡只處理對方發來的好友申請。
          const reqAgentTok = req.headers['x-agent-token'];
          if (reqAgentTok) {
            const ownerKey = cfg.ownerQQ ? convKey('private', String(cfg.ownerQQ)) : '';
            if (!ownerKey || !agentTokenOk(ownerKey, reqAgentTok)) {
              sendJson({ ok: false, error: '加好友操作僅限管理員私信（ownerQQ 的 private 會話）' }, 403);
              return;
            }
            if (!v2ToolEnabled('friendRequest')) {
              sendJson({ ok: false, error: '工具未啟用：qq_friend_request' }, 403);
              return;
            }
          }
          if (req.method === 'GET') {
            const requests = [...pendingFriendRequests.values()]
              .sort((a, b) => a.time - b.time)
              .map((r) => ({ userId: r.userId, comment: r.comment, time: r.time }));
            sendJson({ ok: true, requests });
            return;
          }
          if (req.method === 'POST') {
            const body = await readBody();
            const flag = String(body.flag ?? '').trim();
            const userId = String(body.userId ?? '').trim();
            const entry = flag
              ? [...pendingFriendRequests.values()].find((r) => r.flag === flag)
              : pendingFriendRequests.get(userId);
            if (!entry) {
              sendJson({ ok: false, error: '沒有找到對應的待處理好友申請（可能已處理或已過期）' }, 404);
              return;
            }
            const approve = body.approve !== false;
            try {
              const response = await bot.request('set_friend_add_request', { flag: entry.flag, approve });
              const retcode = response?.retcode ?? response?.data?.retcode;
              if (retcode != null && Number(retcode) !== 0) {
                throw new Error(response?.wording || response?.message || `retcode=${retcode}`);
              }
              pendingFriendRequests.delete(entry.userId);
              log(`好友申請已${approve ? '同意' : '拒絕'}：${entry.userId}`);
              sendJson({ ok: true, userId: entry.userId, approve });
            } catch (error) {
              sendJson({ ok: false, error: `處理好友申請失敗：${error?.message ?? error}` }, 502);
            }
            return;
          }
          sendJson({ ok: false, error: 'method not allowed' }, 405);
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/memory-append') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const category = String(body.category ?? '').trim();
          const content = String(body.content ?? '').trim();
          const extra = body.extra && typeof body.extra === 'object' ? body.extra : {};
          if (!key || !category || !content) { sendJson({ ok: false, error: 'key/category/content 不能為空' }, 400); return; }
          if (!['activeTopic', 'pendingThought', 'memberImpression'].includes(category)) { sendJson({ ok: false, error: 'category 必須是 activeTopic / pendingThought / memberImpression' }, 400); return; }
          if (category === 'memberImpression' && !String(extra.target || '').trim()) { sendJson({ ok: false, error: 'memberImpression 需要 extra.target 指定群友名字' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 無效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目標不在當前模式允許範圍內' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('memory')) { sendJson({ ok: false, error: '工具未啟用：qq_memory_append' }, 403); return; }
          const st = getSocialV2State(key);
          appendMemoryV2(st, category, content, extra);
          sendJson({ ok: true, key, category, content, memory: formatMemoryV2(st) });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/memory-update') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const category = String(body.category ?? '').trim();
          const oldContent = String(body.oldContent ?? '').trim();
          const target = redactKnownTokensOnly(String(body.target ?? '').trim());
          const newContent = body.newContent !== undefined && body.newContent !== null ? redactKnownTokensOnly(String(body.newContent).trim()) : undefined;
          const newExtra = body.newExtra && typeof body.newExtra === 'object' && !Array.isArray(body.newExtra) ? body.newExtra : {};
          const redactExtra = (v) => redactKnownTokensOnly(String(v ?? '')).trim();
          const cleanNewExtra = {
            ...newExtra,
            pendingQuestion: newExtra.pendingQuestion !== undefined ? redactExtra(newExtra.pendingQuestion) : undefined,
            participants: Array.isArray(newExtra.participants) ? newExtra.participants.map((p) => redactExtra(p)) : undefined,
            motivation: newExtra.motivation !== undefined ? redactExtra(newExtra.motivation) : undefined,
            target: newExtra.target !== undefined ? redactExtra(newExtra.target) : undefined
          };
          if (!key || !category) { sendJson({ ok: false, error: 'key/category 不能為空' }, 400); return; }
          if (!['activeTopic', 'pendingThought', 'memberImpression'].includes(category)) { sendJson({ ok: false, error: 'category 必須是 activeTopic / pendingThought / memberImpression' }, 400); return; }
          if (category === 'memberImpression' && !target) { sendJson({ ok: false, error: 'memberImpression 需要 target 指定原群友名字' }, 400); return; }
          if (category !== 'memberImpression' && !oldContent) { sendJson({ ok: false, error: '該類別需要 oldContent 指定要編輯的記憶內容' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 無效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目標不在當前模式允許範圍內' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('memory')) { sendJson({ ok: false, error: '工具未啟用：qq_memory_*' }, 403); return; }
          const st = getSocialV2State(key);
          if (category === 'activeTopic' && Array.isArray(st.activeTopics)) {
            const idx = st.activeTopics.findIndex((t) => String(t?.text ?? '') === oldContent);
            if (idx < 0) { sendJson({ ok: false, error: '找不到要編輯的 activeTopic' }, 404); return; }
            if (newContent !== undefined) st.activeTopics[idx].text = newContent.slice(0, 200);
            if (cleanNewExtra.pendingQuestion !== undefined) st.activeTopics[idx].pendingQuestion = String(cleanNewExtra.pendingQuestion).slice(0, 200);
            if (Array.isArray(cleanNewExtra.participants)) st.activeTopics[idx].participants = cleanNewExtra.participants.map(String).slice(0, 10);
          } else if (category === 'pendingThought' && Array.isArray(st.pendingThoughts)) {
            const idx = st.pendingThoughts.findIndex((t) => String(t?.text ?? '') === oldContent);
            if (idx < 0) { sendJson({ ok: false, error: '找不到要編輯的 pendingThought' }, 404); return; }
            if (newContent !== undefined) st.pendingThoughts[idx].text = newContent.slice(0, 200);
            if (cleanNewExtra.motivation !== undefined) st.pendingThoughts[idx].motivation = String(cleanNewExtra.motivation).slice(0, 50);
            if (cleanNewExtra.expiresAtMs !== undefined) st.pendingThoughts[idx].expiresAt = Date.now() + Math.max(0, Number(cleanNewExtra.expiresAtMs) || 0);
          } else if (category === 'memberImpression' && st.memberImpressions && typeof st.memberImpressions === 'object') {
            const oldTarget = target;
            if (['__proto__', 'constructor', 'prototype'].includes(oldTarget)) { sendJson({ ok: false, error: '非法的群友名字' }, 400); return; }
            // 必須命中**已有**條目（own property）：否則任意 target 都能憑空建一條，
            // 而 'toString'/'valueOf' 這類名字會從 Object.prototype 上取到繼承來的函數，
            // 往函數對象上寫 traits —— JSON.stringify 又會把它整個丟掉（靜默數據丟失）。
            if (!Object.prototype.hasOwnProperty.call(st.memberImpressions, oldTarget)) {
              sendJson({ ok: false, error: '找不到要編輯的群友印象（新印象請用 qq_memory_append 添加）' }, 404);
              return;
            }
            const im = st.memberImpressions[oldTarget];
            const newTarget = String(cleanNewExtra.target || oldTarget).trim().slice(0, 64);
            if (!newTarget || ['__proto__', 'constructor', 'prototype'].includes(newTarget)) { sendJson({ ok: false, error: '非法的群友名字' }, 400); return; }
            if (newContent !== undefined) {
              im.traits = newContent.split(/[,，、]/).map((s) => s.trim()).filter(Boolean).slice(0, 20);
            }
            if (cleanNewExtra.interactionCount !== undefined) im.interactionCount = Math.max(0, Number(cleanNewExtra.interactionCount) || 0);
            if (newTarget !== oldTarget) delete st.memberImpressions[oldTarget];
            st.memberImpressions[newTarget] = im;
            // 與控制臺/AI 的 append 路徑保持一致：條目數上限 50，超了按 lastSeenAt 淘汰最舊，
            // 否則 memory-update 能無限塞名字（每次 1MB 請求 → 狀態文件與每輪 prompt 一起膨脹）。
            const impressionEntries = Object.entries(st.memberImpressions);
            if (impressionEntries.length > 50) {
              impressionEntries.sort((a, b) => (Number(a[1]?.lastSeenAt) || 0) - (Number(b[1]?.lastSeenAt) || 0));
              for (let i = 0; i < impressionEntries.length - 50; i += 1) delete st.memberImpressions[impressionEntries[i][0]];
            }
          }
          saveSocialV2State();
          sendJson({ ok: true, key, category, memory: formatMemoryV2(st) });
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/socialV2/memory') {
          const key = String(url.searchParams.get('key') ?? '').trim();
          const category = String(url.searchParams.get('category') ?? '').trim();
          if (!key) { sendJson({ ok: false, error: 'key 不能為空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 無效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目標不在當前模式允許範圍內' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('memory')) { sendJson({ ok: false, error: '工具未啟用：qq_memory_query' }, 403); return; }
          const st = getSocialV2State(key);
          const raw = {
            activeTopics: Array.isArray(st.activeTopics) ? st.activeTopics.slice(-20) : [],
            pendingThoughts: Array.isArray(st.pendingThoughts) ? st.pendingThoughts.filter((t) => !t.expiresAt || Date.now() < t.expiresAt).slice(-20) : [],
            memberImpressions: st.memberImpressions && typeof st.memberImpressions === 'object' ? st.memberImpressions : {}
          };
          if (category === 'activeTopic') {
            raw.pendingThoughts = [];
            raw.memberImpressions = {};
          } else if (category === 'pendingThought') {
            raw.activeTopics = [];
            raw.memberImpressions = {};
          } else if (category === 'memberImpression') {
            raw.activeTopics = [];
            raw.pendingThoughts = [];
          }
          sendJson({ ok: true, key, category, formatted: formatMemoryV2({ ...st, ...raw }), raw });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/memory-remove') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const category = String(body.category ?? '').trim();
          const content = String(body.content ?? '').trim();
          const target = String(body.target ?? '').trim();
          if (!key || !category) { sendJson({ ok: false, error: 'key/category 不能為空' }, 400); return; }
          if (!['activeTopic', 'pendingThought', 'memberImpression'].includes(category)) { sendJson({ ok: false, error: 'category 必須是 activeTopic / pendingThought / memberImpression' }, 400); return; }
          if (category === 'memberImpression' && !target) { sendJson({ ok: false, error: 'memberImpression 需要 target 指定群友名字' }, 400); return; }
          if (category === 'memberImpression' && ['__proto__', 'constructor', 'prototype'].includes(target)) { sendJson({ ok: false, error: '非法的群友名字' }, 400); return; }
          if (category !== 'memberImpression' && !content) { sendJson({ ok: false, error: '該類別需要 content 指定要刪除的記憶內容' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 無效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目標不在當前模式允許範圍內' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('memory')) { sendJson({ ok: false, error: '工具未啟用：qq_memory_remove' }, 403); return; }
          const st = getSocialV2State(key);
          if (category === 'activeTopic' && Array.isArray(st.activeTopics)) {
            st.activeTopics = st.activeTopics.filter((t) => String(t?.text ?? '') !== content);
          } else if (category === 'pendingThought' && Array.isArray(st.pendingThoughts)) {
            st.pendingThoughts = st.pendingThoughts.filter((t) => String(t?.text ?? '') !== content);
          } else if (category === 'memberImpression' && st.memberImpressions && typeof st.memberImpressions === 'object') {
            delete st.memberImpressions[target];
          }
          saveSocialV2State();
          sendJson({ ok: true, key, category, memory: formatMemoryV2(st) });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/memory-clear') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const category = String(body.category ?? '').trim();
          if (!key) { sendJson({ ok: false, error: 'key 不能為空' }, 400); return; }
          if (category && !['activeTopic', 'pendingThought', 'memberImpression'].includes(category)) { sendJson({ ok: false, error: 'category 必須是 activeTopic / pendingThought / memberImpression' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 無效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目標不在當前模式允許範圍內' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('memory')) { sendJson({ ok: false, error: '工具未啟用：qq_memory_clear' }, 403); return; }
          const st = getSocialV2State(key);
          if (!category || category === 'activeTopic') st.activeTopics = [];
          if (!category || category === 'pendingThought') st.pendingThoughts = [];
          if (!category || category === 'memberImpression') st.memberImpressions = {};
          saveSocialV2State();
          sendJson({ ok: true, key, category: category || 'all', memory: formatMemoryV2(st) });
          return;
        }
        // ── 二代黑話學習（reserved2）：AI 查詢/提交黑話候選 ─────────────────
        if (req.method === 'GET' && url.pathname === '/api/socialV2/slang/query') {
          const key = String(url.searchParams.get('key') ?? '').trim();
          const q = String(url.searchParams.get('q') ?? '').trim().toLowerCase();
          if (!key) { sendJson({ ok: false, error: 'key 不能為空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 無效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目標不在當前模式允許範圍內' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('slangQuery')) { sendJson({ ok: false, error: '工具未啟用：qq_slang_query' }, 403); return; }
          const list = confirmedSlangListV2(key).filter((e) => {
            if (!q) return true;
            return e.content.toLowerCase().includes(q)
              || e.meaning.toLowerCase().includes(q)
              || e.usage.toLowerCase().includes(q)
              || e.example.toLowerCase().includes(q);
          });
          sendJson({
            ok: true,
            key,
            total: list.length,
            entries: list,
            block: buildSlangContext(slangEntries, cfg.slang?.injectMax ?? 8, key)
          });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/slang/submit') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const token = String(body.token ?? '').trim();
          const content = redactKnownTokensOnly(String(body.content ?? '')).trim();
          const context = redactKnownTokensOnly(String(body.context ?? '')).trim();
          if (!key) { sendJson({ ok: false, error: 'key 不能為空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 無效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目標不在當前模式允許範圍內' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('slangSubmit')) { sendJson({ ok: false, error: '工具未啟用：qq_slang_submit' }, 403); return; }
          if (cfg.slang?.enabled === false) { sendJson({ ok: false, error: '黑話學習已關閉（slang.enabled=false）' }, 403); return; }
          if (!content) { sendJson({ ok: false, error: 'content 不能為空' }, 400); return; }
          if (content.length > 50) { sendJson({ ok: false, error: '黑話詞條過長（最多 50 字）' }, 400); return; }
          if (!allowSlangSubmit(key)) { sendJson({ ok: false, error: '黑話提交過於頻繁，請稍後再試' }, 429); return; }
          const scope = canonicalV2Key(key);
          if (!scope) { sendJson({ ok: false, error: 'key 格式無效' }, 400); return; }
          const existing = slangEntries.find((e) => e.content === content && normalizeSlangScope(e.scope) === scope);
          if (existing) {
            if (existing.status === SLANG_STATUS.CONFIRMED) {
              sendJson({ ok: true, duplicate: true, status: 'confirmed', entry: publicSlangEntry(existing) });
              return;
            }
            if (existing.status === SLANG_STATUS.REJECTED) {
              sendJson({ ok: false, error: '該詞已被管理員拒絕，如需重新收錄請聯繫管理員' }, 403);
              return;
            }
            // candidate：累計出現次數並追加語境證據
            existing.count = (Number(existing.count) || 0) + 1;
            if (context) {
              existing.evidence = mergeEvidence(existing.evidence, [{ key, sender: 'AI提交', text: context.slice(0, 200), time: Date.now() }]);
            }
            existing.updatedAt = new Date().toISOString();
            saveSlangStore();
            if (cfg.slang?.autoResearch !== false) {
              const thresholds = Array.isArray(cfg.slang?.inferenceThresholds) ? cfg.slang.inferenceThresholds.map(Number).filter(Boolean) : [2, 4, 8];
              if (thresholds.includes(existing.count) && existing.count > (Number(existing.lastInferenceCount) || 0)) {
                queueSlangTask(() => runSlangResearch([existing]));
              }
            }
            log(`[reserved2] AI 再次提交黑話候選「${content}」(${key})，累計 ${existing.count} 次`);
            sendJson({ ok: true, duplicate: true, status: 'candidate', entry: publicSlangEntry(existing) });
            return;
          }
          const entry = createSlangEntry({
            content,
            source: 'ai',
            status: SLANG_STATUS.CANDIDATE,
            // 歸屬到提交它的那個會話：黑話的含義/語境來自該群聊天記錄，不該注入別的會話。
            scope,
            evidence: context ? [{ key, sender: 'AI提交', text: context.slice(0, 200), time: Date.now() }] : []
          });
          slangEntries.push(entry);
          saveSlangStore();
          if (cfg.slang?.autoResearch !== false) {
            queueSlangTask(() => runSlangResearch([entry]));
          }
          log(`[reserved2] AI 提交黑話候選「${content}」(${key})`);
          appendActivity(`${key} [reserved2] AI 提交黑話候選：${content}${context ? '（附語境）' : ''}`);
          sendJson({ ok: true, entry: publicSlangEntry(entry) });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/authorize/read') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const token = String(body.token ?? '').trim();
          const keyMatch = /^(group|private):(\d+)$/.exec(key);
          if (!keyMatch) { sendJson({ ok: false, error: 'key 格式應為 group:群號 或 private:QQ號' }, 400); return; }
          if (!token || !agentTokenOk(key, token)) {
            // 空 token 一律拒絕：該端點對 agent 流量開放（見 startConsoleServer 裡的
            // agent 白名單），而 MCP 的 agentApi 總是帶著真實控制臺令牌，
            // 所以「不傳 token 就跳過校驗」等於把它變成免鑑權端點。
            sendJson({ ok: false, error: token ? 'agent token 無效' : '缺少會話令牌；舊只讀工具在需要令牌的模式下不可用，請改用帶會話令牌的 v2 讀工具' }, 403);
            return;
          }
          const kind = keyMatch[1];
          const id = Number(keyMatch[2]);
          if (!Number.isFinite(id) || id <= 0 || !modeAllowed(key, kind, id, cfg, currentMode)) {
            sendJson({ ok: false, error: '當前模式不允許讀取該會話' }, 403);
            return;
          }
          sendJson({ ok: true, key });
          return;
        }
        // ── 圖片/表情查詢端點（MCP qq_get_message_images 走這裡） ────────────
        if (req.method === 'GET' && url.pathname === '/api/images/message') {
          const key = String(url.searchParams.get('key') ?? '').trim();
          const messageId = String(url.searchParams.get('messageId') ?? '').trim();
          const agentToken = String(req.headers['x-agent-token'] ?? '').trim();
          const keyMatch = /^(group|private):(\d+)$/.exec(key);
          if (!keyMatch) { sendJson({ ok: false, error: 'key 格式應為 group:群號 或 private:QQ號' }, 400); return; }
          if (!messageId) { sendJson({ ok: false, error: 'messageId 不能為空' }, 400); return; }
          if (currentMode === 'reserved2' && !agentToken) {
            sendJson({ ok: false, error: 'reserved2 模式讀取圖片必須攜帶 agent token' }, 403);
            return;
          }
          if (currentMode === 'chat' || currentMode === 'reserved') {
            sendJson({ ok: false, error: '一代 chat/reserved 模式圖片已自動內聯，按需圖片工具僅 reserved2 模式可用' }, 403);
            return;
          }
          if (agentToken && !agentTokenOk(key, agentToken)) {
            sendJson({ ok: false, error: 'agent token 無效' }, 403);
            return;
          }
          const kind = keyMatch[1];
          const id = Number(keyMatch[2]);
          if (!Number.isFinite(id) || id <= 0 || !modeAllowed(key, kind, id, cfg, currentMode)) {
            sendJson({ ok: false, error: '當前模式不允許讀取該會話' }, 403);
            return;
          }
          if (agentToken && !v2ToolEnabled('getImages')) {
            sendJson({ ok: false, error: '工具未啟用：qq_get_message_images' }, 403);
            return;
          }
          if (!agentToken && currentMode === 'closed-agent' && !v2ToolEnabled('getImages')) {
            sendJson({ ok: false, error: '工具未啟用：qq_get_message_images' }, 403);
            return;
          }
          const media = findMessageMedia(key, messageId);
          if (!media.length) {
            sendJson({ ok: true, messageId, media: [], images: [], note: '該消息沒有可讀取的圖片/表情元數據' });
            return;
          }
          try {
            const images = await fetchMediaData(media);
            sendJson({ ok: true, messageId, media, images });
          } catch (error) {
            log(`圖片查詢失敗 ${key} ${messageId}: ${error?.message ?? error}`);
            sendJson({ ok: false, error: `圖片查詢失敗：${error?.message ?? error}` }, 500);
          }
          return;
        }

        // ── 統一發送端點（MCP 舊發送工具也走這裡） ───────────────────────────
        if (req.method === 'POST' && (url.pathname === '/api/send/group' || url.pathname === '/api/send/private' || url.pathname === '/api/send/reply')) {
          const body = await readBody();
          const token = String(body.token ?? '').trim();
          const isPrivate = url.pathname === '/api/send/private';
          const isReply = url.pathname === '/api/send/reply';
          const targetId = isPrivate ? String(body.userId ?? '').trim() : String(body.groupId ?? '').trim();
          const message = unquoteJsonString(String(body.message ?? '').trim());
          // 引用 id 與端點無關：/api/send/reply 與另兩個端點都允許帶（是否真的引用由下游按 id 判斷）。
          // 舊寫法 `isReply ? body.replyToMessageId : body.replyToMessageId` 兩個分支一模一樣，
          // 保留 isReply 變量只是為了下面的端點語義判斷，別再讓人以為這裡有過分支邏輯。
          const replyToMessageId = body.replyToMessageId;
          const atUserId = body.atUserId ?? null;
          const key = isPrivate ? `private:${targetId}` : `group:${targetId}`;
          // 安全邊界：發送工具只允許在 closed-agent（管理員私聊）或 reserved2（二代 AI 帶會話令牌）下使用；
          // chat/reserved 的自動轉發已覆蓋正常回復，MCP 發送工具不應成為 prompt injection 的越權出口。
          if (currentMode === 'chat' || currentMode === 'reserved') {
            sendJson({ ok: false, error: '發送工具僅限 closed-agent / reserved2 模式使用' }, 403);
            return;
          }
          if (socialV2.paused && token) {
            sendJson({ ok: false, error: 'AI 已暫停，當前不允許執行發送工具' }, 403);
            return;
          }
          if (!targetId || !message) { sendJson({ ok: false, error: '目標 id 和 message 不能為空' }, 400); return; }
          if (isPrivate && atUserId) { sendJson({ ok: false, error: '私聊不需要 @' }, 400); return; }
          if (isReply && (replyToMessageId === undefined || replyToMessageId === null || String(replyToMessageId).trim() === '')) {
            sendJson({ ok: false, error: 'replyToMessageId 不能為空' }, 400);
            return;
          }
          if (currentMode === 'reserved2' && !token) { sendJson({ ok: false, error: 'reserved2 模式發送必須攜帶 agent token' }, 403); return; }
          if (token && !agentTokenOk(key, token)) { sendJson({ ok: false, error: 'agent token 無效' }, 403); return; }
          const flag = isPrivate ? 'sendPrivate' : (isReply ? 'reply' : 'sendGroup');
          if (token && !v2ToolEnabled(flag)) { sendJson({ ok: false, error: `工具未啟用：${flag}` }, 403); return; }
          if (shouldBlockSilentReply(key)) {
            sendJson({ ok: false, error: '靜默模式已開啟，當前不允許發送' }, 403);
            return;
          }
          const keyMatch = /^(group|private):(\d+)$/.exec(key);
          if (!keyMatch) { sendJson({ ok: false, error: 'key 格式無效' }, 400); return; }
          const kind = keyMatch[1];
          const id = Number(keyMatch[2]);
          if (!Number.isFinite(id) || id <= 0 || !modeAllowed(key, kind, id, cfg, currentMode)) {
            sendJson({ ok: false, error: '目標不在當前模式允許範圍內' }, 403);
            return;
          }
          if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '' && !/^-?[1-9]\d*$/.test(String(replyToMessageId).trim())) {
            sendJson({ ok: false, error: 'replyToMessageId 必須是非零整數（消息 id 可能為負數）' }, 400);
            return;
          }
          let quotedInfo = null;
          let actualReplyToMessageId = replyToMessageId;
          if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '') {
            const stForReply = getSocialV2State(key);
            const resolved = await resolveReplyTargetV2(stForReply, kind, id, String(replyToMessageId).trim());
            if (!resolved) {
              sendJson({ ok: false, error: '無法解析被引用消息，請確認 message id 正確且屬於當前會話（可用 qq_get_message_detail 查看）' }, 400);
              return;
            }
            quotedInfo = resolved.info;
            actualReplyToMessageId = resolved.messageId;
          }
          const sendCfg = cfg.socialV2?.send ?? {};
          const maxChars = Math.max(1, Number(sendCfg.maxMessageChars) || 500);
          if (message.length > maxChars) { sendJson({ ok: false, error: `單條消息不能超過 ${maxChars} 字` }, 400); return; }
          if (SENSITIVE_RE.test(message)) { sendJson({ ok: false, error: '消息含敏感信息，已阻止發送' }, 403); return; }
          // st/now 必須聲明在 try **之外**：下面的 catch 要用它們回滾預佔的發送額度。
          // 寫在 try 裡時 catch 拿到的是塊作用域外的名字 ⇒ ReferenceError（send-burst
          // 曾整段踩過同型問題，見體檢報告 #1 / R2）。後果不是"少一行日誌"，而是
          // 失敗響應變成「st is not defined」、額度不回滾（接下來一分鐘全是假 429），
          // 且部分成功的已發消息不會被記進 recentMessages。
          const st = getSocialV2State(key);
          const now = Date.now();
          try {
            const maxPerMinute = Number(sendCfg.maxSendPerMinute) || 0;
            const maxPerHour = Number(sendCfg.maxSendPerHour) || 0;
            const recentMinute = (st.sendTimes || []).filter((t) => now - t < 60000).length;
            const recentHour = (st.sendTimes || []).filter((t) => now - t < 3600000).length;
            if ((maxPerMinute > 0 && recentMinute + 1 > maxPerMinute) || (maxPerHour > 0 && recentHour + 1 > maxPerHour)) {
              sendJson({ ok: false, error: '發送頻率超限，請稍後再試' }, 429);
              return;
            }
            st.sendTimes.push(now);
            if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
            const sentMessages = await sendMessagesV2(key, [message], [], actualReplyToMessageId, atUserId);
            recordSentMessagesV2(key, sentMessages);
            st.lastAiReplyAt = now;
            st.lastActionAt = now;
            st.wakeConfig.noActionCount = 0;
            saveSocialV2State();
            log(`[send] ${url.pathname} ${key}: 成功 ${sentMessages.length}/1 條`);
            appendActivity(`${key} [send] 成功 ${sentMessages.length}/1 條：${message.slice(0, 80)}`);
            if (sentMessages.length > 0) scheduleReplyCheckV2(key);
            sendJson({ ok: true, key, sent: sentMessages.length, failed: sentMessages.length ? 0 : 1, quoted: quotedInfo });
          } catch (error) {
            if (error?.sent?.length) {
              recordSentMessagesV2(key, error.sent);
              log(`[send] ${url.pathname} ${key} 部分成功 ${error.sent.length}/1 條，已記錄已發消息`);
            }
            // 失敗/未發出的消息回滾預佔的發送額度，避免假 429。
            const sentCount = Array.isArray(error?.sent) ? error.sent.length : 0;
            const failedCount = Math.max(0, 1 - sentCount);
            for (let i = 0; i < failedCount; i++) {
              const idx = st.sendTimes.indexOf(now);
              if (idx >= 0) st.sendTimes.splice(idx, 1);
            }
            if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
            saveSocialV2State();
            sendJson({ ok: false, error: error?.message ?? String(error) }, 500);
          }
          return;
        }
        // ── 清除上下文 / 清空工作區 ──────────────────────────────────────────
        if (req.method === 'POST' && url.pathname === '/api/session/reset') {
          const body = await readBody();
          const key = String(body.key ?? '');
          if (!key || !state.sessions[key]) { sendJson({ ok: false, error: '會話不存在' }, 404); return; }
          sessionEpoch++;
          const oldSessionId = state.sessions[key];
          delete state.sessions[key];
          modelAppliedSessions.delete(oldSessionId);
          // 權限元數據必須與映射一起刪除，否則會永久殘留在 sessions.json 裡。
          delete state.sessionPolicies[key];
          reverse.delete(oldSessionId);
          forgetDeliveryCursor(oldSessionId);
          collectors.delete(oldSessionId);
          sendToolSucceededSessions.delete(oldSessionId);
          pendingSendToolCalls.delete(oldSessionId);
          v2TurnStartAt.delete(oldSessionId);
          turnLeaseNoted.delete(oldSessionId);
          toolCallNames.delete(oldSessionId);
          const pe = pending.get(key);
          if (pe) {
            clearTimeout(pe.timer);
            cancelPendingEntry(pe).catch(() => {});
          }
          pending.delete(key);
          queued.delete(key);
          queuedHintAt.delete(key);
          sessionPromises.delete(key);
          drainPromptQueue(key, '會話已重置');
          social.recentMessages.delete(key);
          messageMediaStore.delete(key);
          social.pendingSummaries.delete(key);
          social.states.delete(key);
          social.silentContext.delete(key);
          social.silentTurns.delete(oldSessionId);
          social.exitingSessions.delete(oldSessionId);
          slangWindows.delete(key);
          slangExtractionCooldowns.delete(key);
          slangSubmitTimes.delete(key);
          cancelSocialTimers(key);
          clearSocialV2Timers(key);
          pendingWakeKeys.delete(key);
          wakeConfigUpdatedKeys.delete(key);
          markReadCalledKeys.delete(key);
          wakeConfigMissCount.delete(key);
          forgetAgentToken(key);
          socialV2.conversations.delete(key);
          seenForwardIds.delete(key);
          saveSocialV2State();
          saveState();
          // 歸檔只隱藏會話，不終止 DSH 側排隊的工作；先清隊列並取消當前回合。
          try { await withTimeout(api.stopSessionWork(oldSessionId), DSH_CONTROL_TIMEOUT_MS, 'stopSessionWork'); }
          catch (error) { log(`⚠️ 停止舊會話失敗 ${key}：${error?.message ?? error}；請在 DSH 檢查舊任務`); }
          try { await withTimeout(api.workspace.archiveSession({ sessionId: oldSessionId }), DSH_CONTROL_TIMEOUT_MS, 'archiveSession'); } catch {}
          log(`控制臺：已清除會話上下文 ${key}（舊會話 ${oldSessionId} 已停止並歸檔）`);
          sendJson({ ok: true, key, archived: oldSessionId });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/workspace/reset') {
          sessionEpoch++;
          let archivedCount = 0;
          let stoppedCount = 0;
          try {
            // 新版 DSH 不再提供 workspace.list；改為掃描本橋接創建的會話目錄並歸檔。
            // 只處理 cwd 位於 qq-bridge state/ 下的根會話；子代理會話由父會話管理，不能誤歸檔。
            const list = unwrap(await withTimeout(api.sessions.list({}), DSH_CONTROL_TIMEOUT_MS, 'sessions.list'), 'session.list');
            const stateDir = path.resolve(STATE_DIR);
            const statePrefix = path.normalize(stateDir + path.sep);
            const normPath = (p) => path.normalize(String(p ?? '').replace(/\//g, path.sep));
            const isUnderState = (cwd) => process.platform === 'win32'
              ? cwd.toLowerCase().startsWith(statePrefix.toLowerCase())
              : cwd.startsWith(statePrefix);
            for (const item of list.items ?? []) {
              if (item.origin === 'subagent' || item.parentSessionId) continue;
              const cwd = normPath(item.cwd);
              if (isUnderState(cwd)) {
                // 歸檔只隱藏會話；必須先把 DSH 側排隊的工作清掉並取消當前回合。
                try { await withTimeout(api.stopSessionWork(item.sessionId), DSH_CONTROL_TIMEOUT_MS, 'stopSessionWork'); stoppedCount += 1; }
                catch (error) { log(`⚠️ 停止舊會話失敗 ${item.sessionId}：${error?.message ?? error}；請在 DSH 檢查舊任務`); }
                try { await withTimeout(api.workspace.archiveSession({ sessionId: item.sessionId }), DSH_CONTROL_TIMEOUT_MS, 'archiveSession'); archivedCount += 1; } catch {}
              }
            }
          } catch {}
          for (const entry of pending.values()) {
            clearTimeout(entry.timer);
            cancelPendingEntry(entry).catch(() => {});
          }
          pending.clear();
          queued.clear();
          queuedHintAt.clear();
          sessionPromises.clear();
          drainAllPromptQueues('工作區已清空');
          social.states.clear();
          social.recentMessages.clear();
          messageMediaStore.clear();
          seenForwardIds.clear();
          social.pendingSummaries.clear();
          social.silentContext.clear();
          social.silentTurns.clear();
          social.exitingSessions.clear();
          slangWindows.clear();
          slangExtractionCooldowns.clear();
          slangSubmitTimes.clear();
          cancelAllSocialTimers();
          clearAllSocialV2Timers();
          // 清空工作區 = 所有會話連同 token 一起作廢，兩張表整體清掉（比逐會話摘除更不容易漏）。
          socialV2.conversations.clear();
          CONVERSATION_TOKENS.clear();
          KNOWN_AGENT_TOKENS.clear();
          saveSocialV2State();
          state.sessions = {};
          state.sessionPolicies = {};
          reverse.clear();
          collectors.clear();
          sendToolSucceededSessions.clear();
          pendingSendToolCalls.clear();
          v2TurnStartAt.clear();
          toolCallNames.clear();
          saveState();
          try { fs.writeFileSync(ACTIVITY_LOG, ''); } catch {}
          log(`控制臺：已清空 QQ 聊天工作區（停止 ${stoppedCount} 個、歸檔 ${archivedCount} 個會話，映射與活動日誌已清空）`);
          sendJson({ ok: true, archivedCount, stoppedCount });
          return;
        }
        // ── 重啟橋接（守護模式下 5 秒後自動拉起） ──────────────────────────────
        if (req.method === 'POST' && url.pathname === '/api/restart') {
          sendJson({ ok: true, message: '正在重啟橋接（若由守護窗口啟動，5 秒後自動恢復）…' });
          setTimeout(() => {
            log('控制臺：重啟橋接');
            // 退出前落盤：SIGINT/SIGTERM 的收尾路徑會 saveState()/saveSocialV2State()，
            // 而重啟這條路徑以前直接 process.exit，500ms 窗口內改動的喚醒配置/計數器會丟。
            try { saveState(); } catch (error) { log('重啟前保存會話映射失敗:', error?.message ?? error); }
            try { saveSocialV2State(); } catch (error) { log('重啟前保存二代會話狀態失敗:', error?.message ?? error); }
            releaseLock();
            process.exit(0);
          }, 500);
          return;
        }
        sendJson({ ok: false, error: 'not found' }, 404);
      } catch (error) {
        const status = Number(error?.statusCode) || 500;
        sendJson({ ok: false, error: error?.message ?? String(error) }, status);
      }
    });
    server.listen(port, '127.0.0.1', () => {
      log(`本地控制臺已啟動：http://127.0.0.1:${port}`);
    });
    // 端口被佔用說明已有實例在跑：以 exit 2 退出，守護腳本會識別為"已有實例"而不是無限重啟
    server.on('error', (error) => {
      log(`控制臺服務錯誤: ${error?.message ?? error}`);
      if (error?.code === 'EADDRINUSE') {
        console.error(`[bridge] 控制臺端口 ${port} 已被佔用（可能已有實例在運行），退出。`);
        process.exit(2);
      }
      process.exit(1);
    });
    return server;
  }

  // 會話代際：reset/清空工作區時遞增，防止在途 ensureSession 把舊會話"復活"
  let sessionEpoch = 0;

  // 待應答的提問/審批：convKey -> pending
  const pending = new Map(); // key -> { kind, rpcId, sessionId, ... }
  // 待處理的好友申請：userId -> { flag, userId, comment, time }。
  // OneBot 的 request 事件帶 flag，同意/拒絕都靠它；只保留最近 50 條。
  const pendingFriendRequests = new Map();

  // QQ 發送隊列（順序發送 + 間隔，避免觸發頻率限制）
  //
  // ── 為什麼按會話分鏈（而不是全局一條鏈）─────────────────────────────────────
  //
  // 原來這裡是模塊級唯一一條 `let sendChain = Promise.resolve()`，所有會話共用。
  // 於是 A 群連發 6 條（條間還有 sendDelayMs 的隨機間隔）時，B 群的一條消息要排在
  // 它後面等著 —— 實測 B 群被阻塞約 7.3 秒。三個後果：
  //
  //   ① 跨會話串行：活躍群的刷屏會把其它群/私聊的回覆一起拖慢；
  //   ② 時序側信道：觀察"我的消息多久被回"可以推斷另一個會話正在刷屏（而攻擊者
  //      本來不該知道別的會話的存在）；
  //   ③ 與"按會話隔離"的整體設計不一致 —— 會話狀態、令牌、水位都是 per-key 的，
  //      唯獨發送隊列是全局的。
  //
  // 需要保序的只有**同一個會話內部**：`sendToQQ` 的"先文字後表情"、`sendBurst` 的
  // 條間間隔，都是同一 key 內的順序要求。跨 key 沒有任何順序語義，不需要串。
  const sendChains = new Map();
  const sendChainKey = (key) => String(key);
  const sendChainFor = (key) => sendChains.get(sendChainKey(key)) ?? Promise.resolve();
  /** 記回該會話的鏈尾；鏈跑完後若沒有新的追加就把條目刪掉（避免 Map 無界增長）。 */
  function rememberSendChain(key, chain) {
    const canonical = sendChainKey(key);
    sendChains.set(canonical, chain);
    const cleanup = () => { if (sendChains.get(canonical) === chain) sendChains.delete(canonical); };
    chain.then(cleanup, cleanup);
    return chain;
  }
  function redactKnownTokensOnly(text) {
    let s = String(text ?? '');
    for (const token of KNOWN_AGENT_TOKENS) {
      if (token && s.includes(token)) s = s.split(token).join('***');
    }
    // 整串沒命中時再看片段：拆成兩條發出去的令牌，單條只有片段，
    // 這裡必須把片段也抹掉，否則兩條拼起來仍是完整令牌。
    return hasKnownTokenFragment(s) ? '***' : s;
  }

  // 最近一次發送是否全部成功（按 key）。調用方據此決定要不要刷新「我發過言了」的時間戳 ——
  // 舊實現把發送失敗吞成一行日誌後**照常 resolve**，於是調用方以為發言成功，
  // 更新 lastAiReplyAt / 活躍調度，實際群裡什麼都沒收到，而且只有一行滾動日誌能看出問題。
  const lastSendFailed = new Map(); // key -> true（下一次成功即清除）

  function sendToQQ(key, msg, { ai = false } = {}) {
    let sendChain = sendChainFor(key);
    const assertSendAllowed = captureSendGuard(key, { ai });
    const safeMsg = redactKnownTokensOnly(msg);
    const [kind, id] = key.split(':');
    const parts = splitForQQ(safeMsg);
    lastSendFailed.delete(key);
    for (const part of parts) {
      sendChain = sendChain
        .then(async () => {
          assertSendAllowed();
          if (kind === 'private') await withTimeout(bot.sendPrivateMessage(Number(id), text(escapeCqText(part))), SEND_TIMEOUT_MS, `QQ發送 ${kind}:${id}`);
          else await withTimeout(bot.sendGroupMessage(Number(id), text(escapeCqText(part))), SEND_TIMEOUT_MS, `QQ發送 ${kind}:${id}`);
        })
        .catch((error) => {
          lastSendFailed.set(key, true);
          log(`QQ 發送失敗 (${key}):`, error?.message ?? error);
        })
        .then(() => sleep(cfg.sendDelayMs));
    }
    return rememberSendChain(key, sendChain);
  }

  /** 上一批發往該會話的消息是否全部成功。 */
  function lastSendSucceeded(key) {
    return lastSendFailed.get(key) !== true;
  }

  // ── 真人式分條發送 ──────────────────────────────────────────────────────
  function singleLineForQQ(s) {
    return String(s ?? '')
      .replace(/\s*\n\s*/g, ' ')
      .replace(/[ \t]{2,}/g, ' ')
      .trim();
  }

  // 超長段落：先按次要標點拆，再按字符硬拆，保證不丟內容、不退回單條長消息。
  // URL 會被當作不可拆分的原子，避免把 https://... 這種整條網頁地址拆斷。
  function splitLongSegment(segment, max) {
    const s = String(segment ?? '').trim();
    if (!s) return [];
    const safeMax = Number.isFinite(max) && max >= 1 ? Math.floor(max) : 500;
    if (s.length <= safeMax) return [s];

    const urlRe = /https?:\/\/[^\s，。；、]+/g;
    const urls = [];
    const masked = s.replace(urlRe, (m) => {
      urls.push(m);
      return `\u0000URL${urls.length - 1}\u0000`;
    });

    const raw = masked.split(/([，、；：,;:])/);
    const tokens = [];
    for (let i = 0; i < raw.length; i += 2) {
      tokens.push(((raw[i] ?? '') + (raw[i + 1] ?? '')).trim());
    }
    const out = [];
    let cur = '';
    // ⚠️ 佔位符 \u0000URL<n>\u0000 必須是**不可切開的最小單位**。
    // 早先的實現對超長 token 直接按 safeMax 硬切，會把佔位符攔腰截斷
    // （如 "\u0000UR" + "L0\u0000"），後面的還原正則 \u0000URL(\d+)\u0000 就匹配不上 →
    // **URL 整條丟失 + 裸 NUL + 字面量 "URL0" 被髮進 QQ 消息**（實測 13 個偏移裡 5 個損壞）。
    // 這裡改成按佔位符邊界切分，寧可某段略超 max 也絕不切碎佔位符。
    const PLACEHOLDER_ANY = /\u0000URL\d+\u0000/;
    const PLACEHOLDER_ALL = /\u0000URL\d+\u0000/g;
    /** 把 token 切成 {text, isPlaceholder} 序列（佔位符整體一塊，絕不拆） */
    const splitByPlaceholder = (tok) => {
      const parts = [];
      let last = 0;
      let m;
      PLACEHOLDER_ALL.lastIndex = 0;
      while ((m = PLACEHOLDER_ALL.exec(tok)) !== null) {
        if (m.index > last) parts.push({ text: tok.slice(last, m.index), isPlaceholder: false });
        parts.push({ text: m[0], isPlaceholder: true });
        last = m.index + m[0].length;
      }
      if (last < tok.length) parts.push({ text: tok.slice(last), isPlaceholder: false });
      return parts;
    };
    for (const tok of tokens) {
      if (!tok) continue;
      if (tok.length > safeMax) {
        if (cur) { out.push(cur); cur = ''; }
        for (const piece of splitByPlaceholder(tok)) {
          // 佔位符整塊輸出；普通文本仍按 safeMax 切
          if (piece.isPlaceholder) { out.push(piece.text); continue; }
          for (let i = 0; i < piece.text.length;) {
            let end = Math.min(i + safeMax, piece.text.length);
            // 絕不在代理對（emoji、部分生僻字）中間下刀：硬切會產生「半個 emoji」，
            // 兩個孤立代理各自成為一條 QQ 消息、永遠無法再拼回，群友看到的就是亂碼方塊。
            // 退一格把整個字符讓給下一段；若退成空串就不退（safeMax 極小時），
            // 寧可硬切也要保證循環一定前進。邏輯內聯在此，函數保持自包含
            // —— test-voice.mjs 會把這個函數的源碼單獨 eval 出來測。
            if (end < piece.text.length && end - i > 1) {
              const last = piece.text.charCodeAt(end - 1);
              if (last >= 0xd800 && last <= 0xdbff) end -= 1;
            }
            out.push(piece.text.slice(i, end));
            i += end > i ? end - i : safeMax;
          }
        }
      } else if (cur.length + tok.length <= safeMax) {
        cur += tok;
      } else {
        out.push(cur);
        cur = tok;
      }
    }
    if (cur) out.push(cur);

    return out
      .map((chunk) => chunk.replace(/\u0000URL(\d+)\u0000/g, (_, i) => urls[Number(i)] ?? ''))
      .filter(Boolean);
  }

  // 判斷字符是否屬於“中文漢字”範圍，用於識別空格分句意圖。
  // 注意：這裡只認漢字，不認中文標點/全角符號，避免“你好， 世界”這種 AI 排版空格被誤拆。
  function isCjkChar(ch) {
    if (!ch) return false;
    const code = ch.codePointAt(0);
    return (
      (code >= 0x4E00 && code <= 0x9FFF) ||
      (code >= 0x3400 && code <= 0x4DBF) ||
      (code >= 0xF900 && code <= 0xFAFF)
    );
  }

  // 按“有意的空格”拆分：真人不會主動用空格，因此 AI 回覆裡的空格視為分條信號。
  // 空格兩側只要有一側是中文/中文標點，就按分條處理（包括中英文/數字之間的空格）。
  // 注意：該邏輯只用於一代 reserved 的自動轉發文本；二代 reserved2 不走這裡，二代必須顯式用數組分條。
  function splitByCjkSpaces(src) {
    const tokens = String(src ?? '').split(/\s+/).map((t) => t.trim()).filter(Boolean);
    if (tokens.length <= 1) return tokens;
    const groups = [];
    let cur = tokens[0];
    for (let i = 1; i < tokens.length; i++) {
      const prevLast = [...cur].pop() || '';
      const currFirst = [...tokens[i]][0] || '';
      // 空格兩側只要有一側是漢字，就視為分條信號。
      if (isCjkChar(prevLast) || isCjkChar(currFirst)) {
        groups.push(cur);
        cur = tokens[i];
      } else {
        cur = cur + ' ' + tokens[i];
      }
    }
    if (cur) groups.push(cur);
    return groups;
  }

  // 新分句邏輯：分句權交給 AI。
  // AI 用空格表示“這裡要分成下一條消息”，橋接按空格拆條；
  // 不想分條時用標點連接、不加空格即可。單條消息只做 maxReplyChars（默認 500 字）安全硬拆。
  function planSocialTimeline(text, socialCfg) {
    const src = String(text ?? '').replace(/\r\n/g, '\n').trim();
    const rawMaxChars = Number(socialCfg?.maxReplyChars ?? 500);
    const maxChars = Number.isFinite(rawMaxChars) && rawMaxChars >= 1 ? Math.floor(rawMaxChars) : 500;
    const enabled = socialCfg?.burstEnabled !== false;
    if (!src) return { main: [], followUp: null };

    // 關閉分條：整條作為一條消息發送，只做安全硬拆
    if (!enabled) {
      return { main: splitLongSegment(src, maxChars).map(singleLineForQQ), followUp: null };
    }

    // 按空格（含換行）拆成候選消息；每個候選再按 maxChars 安全硬拆
    const parts = splitByCjkSpaces(src);
    if (parts.length <= 1) {
      return { main: splitLongSegment(parts[0] || src, maxChars).map(singleLineForQQ), followUp: null };
    }

    const main = [];
    for (const part of parts) {
      main.push(...splitLongSegment(part, maxChars).map(singleLineForQQ));
    }
    return { main: main.filter(Boolean), followUp: null };
  }

  // 分條發送：與本會話的 sendToQQ 共用同一條發送鏈，嚴格順序；條間隨機間隔，
  // 有概率使用長間隔（錯落感）；最後一條後不再 sleep。
  function sendBurstToQQ(key, messages, socialCfgOrMin, maybeMax) {
    let sendChain = sendChainFor(key);
    const assertSendAllowed = captureSendGuard(key, { ai: true });
    const [kind, id] = key.split(':');
    let min, max, longProb = 0, longMin = 0, longMax = 0;
    if (typeof socialCfgOrMin === 'object' && socialCfgOrMin !== null) {
      const cfg = socialCfgOrMin;
      min = Math.max(0, Number(cfg.burstIntervalMinMs) || 1000);
      max = Math.max(min, Number(cfg.burstIntervalMaxMs) || min);
      longProb = Math.min(1, Math.max(0, Number(cfg.longGapProbability) || 0));
      longMin = Math.max(0, Number(cfg.longGapMinMs) || 8000);
      longMax = Math.max(longMin, Number(cfg.longGapMaxMs) || longMin);
    } else {
      min = Math.max(0, Number(socialCfgOrMin) || 0);
      max = Math.max(min, Number(maybeMax) || min);
    }

    const sent = [];
    for (let i = 0; i < messages.length; i++) {
      const msg = redactKnownTokensOnly(messages[i]);
      const isLast = i === messages.length - 1;
      sendChain = sendChain
        .then(async () => {
          assertSendAllowed();
          if (kind === 'private') await withTimeout(bot.sendPrivateMessage(Number(id), text(escapeCqText(msg))), SEND_TIMEOUT_MS, `QQ發送 ${kind}:${id}`);
          else await withTimeout(bot.sendGroupMessage(Number(id), text(escapeCqText(msg))), SEND_TIMEOUT_MS, `QQ發送 ${kind}:${id}`);
          sent.push(msg);
        })
        .catch((error) => {
          log(`QQ 發送失敗 (${key}):`, error?.message ?? error);
          // 與 sendToQQ 同樣的失敗記賬。少了這一步，調用方 `lastSendSucceeded(key)`
          // 會把「一條都沒發出去」當成「我已經說過話了」：刷新 lastActiveMessageAt /
          // lastAiReplyAt 並抑制後續接話，而群裡什麼都沒收到 —— 靜默丟回覆。
          lastSendFailed.set(key, true);
        });
      if (!isLast) {
        const useLong = longProb > 0 && Math.random() < longProb;
        const delay = useLong ? randInt(longMin, longMax) : randInt(min, max);
        sendChain = sendChain.then(() => sleep(delay));
      }
    }
    return rememberSendChain(key, sendChain).then(() => sent);
  }


  async function onebotSend(kind, id, message, replyToMessageId, atUserId = null) {
    const segments = [];
    if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '') {
      const rid = String(replyToMessageId).trim();
      if (!/^-?[1-9]\d*$/.test(rid)) throw new Error('replyToMessageId 必須是非零整數（消息 id 可能為負數）');
      segments.push({ type: 'reply', data: { id: rid } });
    }
    if (atUserId !== undefined && atUserId !== null && String(atUserId).trim() !== '') {
      const at = String(atUserId).trim();
      // 只允許正整數 QQ 號，禁止 @all，避免被濫用成 @全體成員
      if (!/^\d+$/.test(at)) throw new Error('atUserId 必須是正整數 QQ 號，且不能為 all');
      segments.push({ type: 'at', data: { qq: at } });
    }
    const rawMessage = String(message ?? '');
    const hasKnownToken = hasKnownTokenFragment(rawMessage);
    if (hasKnownToken) {
      log(`發送內容包含會話令牌，已阻止發送 (${kind}:${id})`);
      throw new Error('發送內容包含會話令牌，已阻止發送');
    }
    segments.push({ type: 'text', data: { text: escapeCqText(rawMessage) } });
    const action = kind === 'private' ? 'send_private_msg' : 'send_group_msg';
    const params = kind === 'private' ? { user_id: Number(id), message: segments } : { group_id: Number(id), message: segments };
    const httpUrl = String(cfg.snowluma?.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
    const res = await fetch(`${httpUrl}/${action}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(cfg.snowluma?.accessToken ? { authorization: `Bearer ${cfg.snowluma.accessToken}` } : {})
      },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(15000)
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.status !== 'ok' || body.retcode !== 0) {
      const hint = res.status === 426 ? '（HTTP 426：snowluma.httpUrl 可能指向了 WebSocket 端口，請檢查 config.json 的 snowluma.httpUrl 是否為 OneBot HTTP API 地址）' : '';
      throw new Error(`OneBot ${action} 失敗: ${body.wording || body.retcode || res.status}${hint}`);
    }
    return body.data;
  }

  // ── 圖片/表情字節解析（供一代自動內聯與二代按需工具） ────────────────────
  function mimeFromBuffer(buf) {
    if (!buf || buf.length < 12) return 'image/jpeg';
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
    if (buf.toString('ascii', 0, 6) === 'GIF87a' || buf.toString('ascii', 0, 6) === 'GIF89a') return 'image/gif';
    if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return 'image/webp';
    return 'image/jpeg';
  }

  function mimeFromUrl(url, fallback = 'image/jpeg') {
    try {
      const pathname = new URL(String(url)).pathname.toLowerCase();
      if (pathname.endsWith('.png')) return 'image/png';
      if (pathname.endsWith('.webp')) return 'image/webp';
      if (pathname.endsWith('.gif')) return 'image/gif';
      if (pathname.endsWith('.jpg') || pathname.endsWith('.jpeg')) return 'image/jpeg';
    } catch {}
    return fallback;
  }

  // 解析常見圖片寬高（PNG/JPEG/GIF；WebP 暫不解析返回 null）。
  // 用於限制“圖片炸彈”的解碼像素量。
  function getImageDimensions(buf) {
    if (!buf || buf.length < 24) return null;
    try {
      if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
        return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
      }
      if (buf.toString('ascii', 0, 6) === 'GIF87a' || buf.toString('ascii', 0, 6) === 'GIF89a') {
        return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
      }
      if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
        let offset = 2;
        while (offset + 9 < buf.length) {
          if (buf[offset] !== 0xff) { offset += 1; continue; }
          const marker = buf[offset + 1];
          if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) { offset += 2; continue; }
          const len = buf.readUInt16BE(offset + 2);
          if (len < 2) return null;
          // SOF0-SOF15（排除 DHT C4、DAC CC、DNL DC、DRI DD）
          if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
            return { height: buf.readUInt16BE(offset + 5), width: buf.readUInt16BE(offset + 7) };
          }
          offset += 2 + len;
        }
      }
      // WebP：解析 VP8X / VP8L / VP8 三種容器，避免“圖片炸彈”繞過像素上限。
      if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
        const fourcc = buf.toString('ascii', 12, 16);
        if (fourcc === 'VP8X' && buf.length >= 30) {
          const width = 1 + buf[24] + (buf[25] << 8) + (buf[26] << 16);
          const height = 1 + buf[27] + (buf[28] << 8) + (buf[29] << 16);
          return { width, height };
        }
        if (fourcc === 'VP8L' && buf.length >= 25) {
          const bits = [buf[21], buf[22], buf[23], buf[24]];
          const width = 1 + (((bits[1] & 0x3f) << 8) | bits[0]);
          const height = 1 + (((bits[3] & 0x0f) << 10) | (bits[2] << 2) | ((bits[1] & 0xc0) >> 6));
          return { width, height };
        }
        if (fourcc === 'VP8 ' && buf.length >= 30) {
          const width = buf.readUInt16LE(26) & 0x3fff;
          const height = buf.readUInt16LE(28) & 0x3fff;
          return { width, height };
        }
      }
    } catch {}
    return null;
  }

  function base64FromMaybe(value) {
    if (typeof value !== 'string') return null;
    const s = value.trim();
    if (!s) return null;
    if (s.startsWith('base64://')) return s.slice('base64://'.length).replace(/\s/g, '');
    if (s.startsWith('data:image/')) {
      const idx = s.indexOf(',');
      if (idx >= 0) return s.slice(idx + 1).replace(/\s/g, '');
    }
    // 純 base64（允許少量空白）
    if (/^[A-Za-z0-9+/=\s]+$/.test(s)) return s.replace(/\s/g, '');
    return null;
  }

  // 媒體上限（config.json 可調，但必須收斂到安全區間）：
  //   maxBytes  —— 單條消息裡圖片/表情的總字節上限。8MB 能覆蓋絕大多數動圖表情；
  //                太大會讓 base64 常駐內存（×1.33）並拖慢 DSH 上傳。
  //   maxPixels —— 單張圖解碼像素上限（防圖片炸彈），與 DSH 的 64MP 默認一致。
  //   maxCount  —— 單條消息最多處理幾張（防止一次 @ 帶 20 張圖把模型上下文撐爆）。
  const maxMediaBytesLimit = (() => {
    const n = Number(cfg.socialV2?.media?.maxBytes);
    return Number.isFinite(n) && n > 0 ? Math.min(20 * 1024 * 1024, Math.max(256 * 1024, Math.round(n))) : 8 * 1024 * 1024;
  })();
  const MAX_MEDIA_COUNT = (() => {
    const n = Number(cfg.socialV2?.media?.maxCount);
    return Number.isFinite(n) && n > 0 ? Math.min(8, Math.max(1, Math.round(n))) : 5;
  })();
  const MAX_MEDIA_BYTES = maxMediaBytesLimit; // 單條消息圖片總字節上限
  // 媒體抓取的端口白名單：只允許常規 Web 端口（與 web-search 的 web_fetch 對齊）。
  //
  // SSRF 判定只看「地址是不是內網」，不看端口 —— 一個**公網可達**的非常規端口
  // （某內網服務通過端口映射暴露在 8081/9200 之類）在地址判定看來是合法的，
  // 於是能被拿來探測。端口白名單把"能抓什麼"收窄到常規 Web 端口，與地址判定互補。
  const MEDIA_FETCH_ALLOW_PORTS = [80, 443, 8080, 8443];
  const MAX_MEDIA_PIXELS = (() => {
    const n = Number(cfg.socialV2?.media?.maxPixels);
    return Number.isFinite(n) && n > 0 ? Math.min(64_000_000, Math.max(1_000_000, Math.round(n))) : 64_000_000;
  })(); // 單張圖片像素上限，防止“圖片炸彈”解碼拖垮 DSH
  const MAX_MEDIA_STORE_PER_KEY = 500; // 每個會話最多緩存多少條消息的媒體元數據，防止無限增長

  // ── 餵給模型的那一份：體積與動圖形態歸一化 ────────────────────────────────
  //
  // 為什麼必須在這裡動手（而不是"讓 DSH 自己處理"）：
  //   ① DSH 的 MCP 圖片入口用正則校驗 base64，實測量級 ≥4,474,880 字符（原始字節 ≥3.20 MiB）
  //      必拋 RangeError: Maximum call stack size exceeded，工具結果被降級成
  //      `[image unavailable: image/gif; Maximum call stack size exceeded; …]` —— 模型只看到一行錯誤。
  //      而下面的 MAX_MEDIA_BYTES 是**抓取**上限（默認 8 MiB），故意留著不動：
  //      得先把大圖抓下來，才有機會壓小它。
  //   ② DSH 對 image/gif 一律歸一化成單幀，模型永遠只看第一幀，且不知道那是動圖。
  //      動圖在橋接側抽幀拼圖後，信息量反而更高（實測 4.83MB/200 幀 → 92KB/269ms）。
  //
  // 上限默認值見 media-normalize.js 的 MEDIA_DEFAULTS；config.json 的 socialV2.media 可覆蓋。
  // ⚠️ 只用於**喂模型**的出口。collectStickerV2 走 fetchOneBotImage 的原始字節，不能經過這裡，
  //    否則收藏下來的表情會變成拼圖/降採樣版本。
  const modelMediaLimits = (() => {
    const m = cfg.socialV2?.media ?? {};
    return {
      enabled: m.normalize !== false,
      maxModelBytes: m.maxModelBytes,
      maxLongEdge: m.maxLongEdge,
      gifFrames: m.gifFrames,
      gifTile: m.gifTile,
      timeoutMs: m.normalizeTimeoutMs,
      ffmpegPath: process.env.FFMPEG_PATH || cfg.socialV2?.voice?.ffmpegPath || null
    };
  })();

  /**
   * 把一張已抓到的圖片整理成模型可安全消費的形態。
   * @returns {Promise<{ok:boolean, buffer?:Buffer, mimeType?:string, note?:string, error?:string}>}
   *          ok=false 表示"壓不到可用體積"——調用方必須把它變成一句可讀的失敗原因，
   *          絕不發註定被 DSH 丟掉的字節（那樣模型只會看到看不懂的英文錯誤）。
   */
  async function toModelMedia(buffer, mimeType, label = '圖片') {
    const out = await normalizeImageForModel(buffer, mimeType, { ...modelMediaLimits, label });
    if (!out.ok) {
      log(`[media] ${label} 不提供：${out.error}`);
      return out;
    }
    if (out.note) log(`[media] ${label}: ${out.note}`);
    return out;
  }

  function isSafeLocalMediaPath(filePath) {
    try {
      const real = fs.realpathSync(String(filePath));
      const homeDir = cfg.snowluma?.homeDir ? String(cfg.snowluma.homeDir) : null;
      if (!homeDir) return false;
      const realHome = fs.realpathSync(homeDir);
      return real === realHome || real.startsWith(realHome + path.sep);
    } catch {
      return false;
    }
  }

  // OneBot 圖片 file 字段只應接受簡單緩存文件名；拒絕路徑、URL、盤符、協議前綴等，
  // 防止把任意本地路徑/內網 URL 交給網關 get_image 造成 SSRF/任意文件讀取。
  function isProbablySafeImageFileRef(file) {
    const s = String(file ?? '').trim();
    if (!s || s.length > 512) return false;
    if (/[\u0000-\u001f\u007f]/.test(s)) return false;
    if (/[\\/]/.test(s)) return false;
    if (/^[a-zA-Z]:/.test(s)) return false;
    if (/^(file|https?|base64|data):/i.test(s)) return false;
    if (s.includes('..')) return false;
    return /^[\w.+=@-]+$/.test(s);
  }

  // QQ 表情包 CDN 的地址可以只靠 emoji_id 推出來（實測形態：
  // https://gxh.vip.qq.com/club/item/parcel/item/<id 前兩位>/<id>/raw300.gif）。
  // 市場表情不在網關緩存裡（get_image 返回 image not found in cache），url 又可能缺失，
  // 這條兜底能救回這一類；只接受純十六進制 id，絕不把任意字符串拼進 URL。
  function emojiCdnCandidates(emojiId) {
    const id = String(emojiId ?? '').trim();
    if (!/^[0-9a-f]{16,64}$/i.test(id)) return [];
    return [`https://gxh.vip.qq.com/club/item/parcel/item/${id.slice(0, 2)}/${id}/raw300.gif`];
  }

  // 有些網關不帶 emoji_id，但 file 名裡就嵌著它（實測 "f9-<32 位 hex>.gif"）。
  function emojiIdFromFileName(file) {
    const match = /(?:^|[^0-9a-f])([0-9a-f]{32})\.(?:gif|png|jpe?g|webp)$/i.exec(String(file ?? '').trim());
    return match ? match[1] : '';
  }

  /** 校驗一張圖片字節：格式、大小（調用方已限）、像素上限；不通過返回 null。 */
  function acceptImageBuffer(buf, label = '圖片') {
    if (!buf || !buf.length) return null;
    if (!looksLikeImageBuffer(buf)) {
      log(`${label}不是有效圖片（PNG/JPEG/GIF/WebP），已跳過`);
      return null;
    }
    const dims = getImageDimensions(buf);
    if (dims && dims.width * dims.height > MAX_MEDIA_PIXELS) {
      log(`${label}像素超限，已跳過（${dims.width}x${dims.height}）`);
      return null;
    }
    return { buffer: buf, mimeType: mimeFromBuffer(buf) };
  }

  async function fetchOneBotImage(media) {
    // 表情包（市場/收藏表情）優先走 CDN：get_image 對市場表情必然失敗
    // （SnowLuma 緩存裡沒有該文件），先試 URL 能省一次失敗往返，也更可靠。
    const emojiId = String(media.emojiId || emojiIdFromFileName(media.file) || '');
    const isSticker = media.kind === 'sticker' || !!emojiId || String(media.subType || '') === '1';
    const label = isSticker ? '表情' : '圖片';
    const failures = [];
    const urls = [];
    const pushUrl = (raw) => {
      const s = String(raw ?? '').trim();
      if (!/^https?:\/\//i.test(s) || urls.includes(s)) return;
      urls.push(s);
    };
    pushUrl(media.url);
    for (const candidate of emojiCdnCandidates(emojiId)) pushUrl(candidate);

    const tryUrls = async () => {
      for (const url of urls) {
        try {
          const fetched = await safeFetchBuffer(url, MAX_MEDIA_BYTES, { allowPorts: MEDIA_FETCH_ALLOW_PORTS });
          const accepted = acceptImageBuffer(fetched.buffer, `${label} URL `);
          if (accepted) return { ...accepted, mimeType: accepted.mimeType || mimeFromUrl(url) };
          failures.push(`${url} 不是有效圖片`);
        } catch (error) {
          failures.push(`${url}: ${error?.message ?? error}`);
        }
      }
      return null;
    };
    // 只有 file 是安全緩存文件名時才允許交給網關（防任意路徑/內網 URL 注入）。
    const tryGetImage = async () => {
      if (!(media.kind === 'image' || media.kind === 'sticker')) return null;
      if (!media.file || !isProbablySafeImageFileRef(media.file)) return null;
      try {
        const info = await bot.getImage({ file: String(media.file) });
        const obj = info && typeof info === 'object' ? info : {};
        const base64 = base64FromMaybe(obj.data) || base64FromMaybe(obj.base64) || base64FromMaybe(obj.file);
        if (base64) {
          // 粗略估計 base64 解碼後大小，超限直接拒絕，避免超大字符串撐爆內存
          if (base64.length * 3 / 4 <= MAX_MEDIA_BYTES) {
            const accepted = acceptImageBuffer(Buffer.from(base64, 'base64'), 'get_image 返回的圖片');
            if (accepted) return accepted;
          } else {
            log(`get_image 返回的圖片 base64 超限，已跳過（${Math.round(base64.length * 3 / 4 / 1024)}KB）`);
          }
        }
        if (obj.url) {
          try {
            const fetched = await safeFetchBuffer(String(obj.url), MAX_MEDIA_BYTES, { allowPorts: MEDIA_FETCH_ALLOW_PORTS });
            const accepted = acceptImageBuffer(fetched.buffer, 'get_image URL 圖片');
            if (accepted) return { ...accepted, mimeType: accepted.mimeType || mimeFromUrl(obj.url) };
          } catch (error) {
            failures.push(`get_image url: ${error?.message ?? error}`);
          }
        }
        if (typeof obj.file === 'string' && !obj.file.startsWith('base64://') && fs.existsSync(obj.file) && isSafeLocalMediaPath(obj.file)) {
          const stat = fs.statSync(obj.file);
          if (stat.size > MAX_MEDIA_BYTES) {
            log(`本地圖片文件超限，已跳過（${Math.round(stat.size / 1024)}KB）`);
          } else {
            const accepted = acceptImageBuffer(fs.readFileSync(obj.file), '本地圖片');
            if (accepted) return accepted;
          }
        }
      } catch (error) {
        failures.push(`get_image: ${error?.message ?? error}`);
      }
      return null;
    };

    const result = isSticker
      ? (await tryUrls()) ?? (await tryGetImage())
      : (await tryGetImage()) ?? (await tryUrls());
    if (result) return result;
    if (failures.length) {
      log(`[media] ${label}獲取失敗（${failures.length} 次嘗試）：${failures.slice(0, 3).join(' | ')}`);
    }
    return null;
  }

  async function fetchFaceMedia(media) {
    const faceId = Number(media.faceId);
    // 系統小表情（face 段）：只有數字 id 才有對應實體；拿不到時至少保留 summary 文案。
    const fallbackText = media.summary ? `[表情:${media.summary}]` : `[表情#${media.faceId}]`;
    if (!Number.isInteger(faceId)) return { text: fallbackText };
    try {
      const face = await bot.fetchFaceEntity(faceId);
      if (face && typeof face === 'object') {
        const desc = face.q_des || (Array.isArray(face.emoji_name_alias) && face.emoji_name_alias[0]) || '';
        if (face.url) {
          try {
            const fetched = await safeFetchBuffer(String(face.url), MAX_MEDIA_BYTES, { allowPorts: MEDIA_FETCH_ALLOW_PORTS });
            const accepted = acceptImageBuffer(fetched.buffer, '表情圖片');
            if (accepted) return { ...accepted, mimeType: accepted.mimeType || mimeFromUrl(face.url), text: desc ? `[表情:${desc}]` : '' };
          } catch (error) {
            log(`表情圖片抓取失敗: ${error?.message ?? error}`);
          }
        }
        return { text: desc ? `[表情:${desc}]` : fallbackText };
      }
    } catch (error) {
      log(`fetchFaceEntity 失敗: ${error?.message ?? error}`);
    }
    return { text: fallbackText };
  }

  async function resolveMediaList(mediaList) {
    const parts = [];
    let index = 0;
    let totalBytes = 0;
    for (const media of Array.isArray(mediaList) ? mediaList : []) {
      index += 1;
      if (index > MAX_MEDIA_COUNT) {
        parts.push({ type: 'text', text: `[圖片/表情 ${index}（超過單條上限 ${MAX_MEDIA_COUNT}，已跳過）]` });
        continue;
      }
      if (!media || typeof media !== 'object') continue;
      if (media.kind === 'face') {
        const face = await fetchFaceMedia(media);
        const prep = face.buffer ? await toModelMedia(face.buffer, face.mimeType, `表情#${media.faceId ?? index}`) : null;
        if (prep?.ok) {
          if (totalBytes + prep.buffer.length > MAX_MEDIA_BYTES) {
            parts.push({ type: 'text', text: `[表情${index}（圖片總大小超限，已跳過）]` });
            continue;
          }
          totalBytes += prep.buffer.length;
          if (face.text) parts.push({ type: 'text', text: face.text });
          if (prep.note) parts.push({ type: 'text', text: `（${prep.note}）` });
          parts.push({ type: 'image', mediaType: prep.mimeType, data: prep.buffer.toString('base64'), name: `face-${media.faceId}.${(prep.mimeType || 'png').split('/')[1]}` });
        } else if (prep && !prep.ok) {
          // 壓不到可用體積：明確說明原因，別讓模型對著「（獲取失敗）」瞎猜。
          parts.push({ type: 'text', text: `[表情${index}（${prep.error}）]` });
        } else {
          parts.push({ type: 'text', text: face.text || `[表情#${media.faceId}]` });
        }
      } else {
        const img = await fetchOneBotImage(media);
        const sticker = media.kind === 'sticker';
        const summary = sticker && media.summary ? `:${String(media.summary).slice(0, 20)}` : '';
        const label = sticker ? (summary ? `[表情${summary}]` : `[表情${index}]`) : `[圖片${index}]`;
        const prep = img?.buffer ? await toModelMedia(img.buffer, img.mimeType, `${label}`) : null;
        if (prep?.ok) {
          if (totalBytes + prep.buffer.length > MAX_MEDIA_BYTES) {
            parts.push({ type: 'text', text: `${label}（圖片總大小超限，已跳過）` });
            continue;
          }
          totalBytes += prep.buffer.length;
          parts.push({ type: 'text', text: label });
          if (prep.note) parts.push({ type: 'text', text: `（${prep.note}）` });
          parts.push({ type: 'image', mediaType: prep.mimeType, data: prep.buffer.toString('base64'), name: `qq-${sticker ? 'sticker' : 'image'}-${index}.${(prep.mimeType || 'image/jpeg').split('/')[1]}` });
        } else if (prep && !prep.ok) {
          parts.push({ type: 'text', text: `${label}（${prep.error}）` });
        } else {
          parts.push({ type: 'text', text: `${label}（獲取失敗）` });
        }
      }
    }
    return parts;
  }

  async function fetchMediaData(mediaList) {
    const out = [];
    let index = 0;
    let totalBytes = 0;
    for (const media of Array.isArray(mediaList) ? mediaList : []) {
      index += 1;
      if (index > MAX_MEDIA_COUNT) {
        out.push({ index, kind: media?.kind === 'face' ? 'face' : (media?.kind === 'sticker' ? 'sticker' : 'image'), text: `（超過單條上限 ${MAX_MEDIA_COUNT}，已跳過）` });
        continue;
      }
      if (!media || typeof media !== 'object') continue;
      if (media.kind === 'face') {
        const face = await fetchFaceMedia(media);
        const prep = face.buffer ? await toModelMedia(face.buffer, face.mimeType, `表情#${media.faceId ?? index}`) : null;
        if (prep?.ok) {
          if (totalBytes + prep.buffer.length > MAX_MEDIA_BYTES) {
            out.push({ index, kind: 'face', faceId: media.faceId ? String(media.faceId) : undefined, text: '（圖片總大小超限，已跳過）' });
            continue;
          }
          totalBytes += prep.buffer.length;
          out.push({
            index,
            kind: 'face',
            faceId: media.faceId ? String(media.faceId) : undefined,
            mimeType: prep.mimeType,
            data: prep.buffer.toString('base64'),
            text: [face.text || '', prep.note ? `（${prep.note}）` : ''].filter(Boolean).join(' ')
          });
        } else if (prep && !prep.ok) {
          out.push({ index, kind: 'face', faceId: media.faceId ? String(media.faceId) : undefined, text: `（獲取失敗：${prep.error}）` });
        } else {
          out.push({ index, kind: 'face', faceId: media.faceId ? String(media.faceId) : undefined, text: face.text || `[表情#${media.faceId}]` });
        }
      } else {
        const img = await fetchOneBotImage(media);
        const kind = media.kind === 'sticker' ? 'sticker' : 'image';
        const noun = kind === 'sticker' ? '表情' : '圖片';
        const base = {
          index,
          kind,
          ...(media.file ? { file: String(media.file) } : {}),
          ...(media.url ? { url: String(media.url) } : {}),
          ...(media.emojiId ? { emojiId: String(media.emojiId) } : {}),
          ...(media.summary ? { summary: String(media.summary) } : {}),
          ...(media.subType ? { subType: String(media.subType) } : {})
        };
        const prep = img?.buffer ? await toModelMedia(img.buffer, img.mimeType, `${noun}${index}`) : null;
        if (prep?.ok) {
          if (totalBytes + prep.buffer.length > MAX_MEDIA_BYTES) {
            out.push({ ...base, text: `（${noun}總大小超限，已跳過）` });
            continue;
          }
          totalBytes += prep.buffer.length;
          out.push({
            ...base,
            mimeType: prep.mimeType,
            data: prep.buffer.toString('base64'),
            text: prep.note ? `（${prep.note}）` : ''
          });
        } else if (prep && !prep.ok) {
          out.push({ ...base, text: `（${noun}獲取失敗：${prep.error}）` });
        } else {
          out.push({ ...base, text: `（${noun}獲取失敗）` });
        }
      }
    }
    return out;
  }

  function mediaHintFor(key, messageRef, mediaList) {
    if (!Array.isArray(mediaList) || mediaList.length === 0 || !messageRef) return '';
    if (currentMode === 'reserved2') {
      return `\n【圖片/表情】本條消息包含 ${mediaList.length} 個圖片/表情（消息ID=${messageRef}）。如需要查看/識別，請調用 mcp__snowluma__qq_get_message_images，參數 key="${key}", messageId="${messageRef}"。`;
    }
    return `\n【圖片/表情】本條消息包含 ${mediaList.length} 個圖片/表情（消息ID=${messageRef}）。`;
  }

  function findMessageMedia(key, ref) {
    const refStr = String(ref ?? '').trim();
    if (!refStr) return [];
    // 二代：消息對象上直接帶 media（僅在確實存在二代會話狀態時讀取，避免為 gen1 創建影子狀態）
    if (currentMode === 'reserved2' || socialV2.conversations.has(key)) {
      try {
        const st = getSocialV2State(key);
        if (st) {
          // Unread can outlive the recent window. Compact model views retain
          // handles instead of transport URLs, so both buffers must resolve.
          for (const messages of [st.recentMessages, st.unread]) {
            const found = (Array.isArray(messages) ? messages : []).find((m) => m && (String(m.messageId || '') === refStr || String(m.seq || '') === refStr));
            if (found && Array.isArray(found.media) && found.media.length) return found.media;
          }
        }
      } catch {}
    }
    // 一代/普通模式：messageMediaStore
    const byRef = messageMediaStore.get(key);
    if (byRef) {
      const hit = byRef.get(refStr);
      if (Array.isArray(hit)) return hit;
      // 兼容按 seq 查找（messageMediaStore 只存 messageId 時，嘗試遍歷所有值）
      for (const [storedRef, media] of byRef) {
        if (String(storedRef) === refStr && Array.isArray(media)) return media;
      }
    }
    return [];
  }

  function clampGapV2(ms, sendCfg) {
    const min = Math.max(100, Number(sendCfg.burstIntervalMinMs) || 300);
    const max = Math.max(min, Number(sendCfg.maxGapMs) || 10000);
    return Math.max(min, Math.min(max, Math.round(Number(ms) || min)));
  }

  function computeGapsV2(messages, gapMode, gapMs, gaps, sendCfg) {
    const delays = [];
    if (!messages || messages.length <= 1) return delays;
    const mode = gapMode === 'fixed' || gapMode === 'byLength' ? gapMode : 'auto';
    if (mode === 'fixed') {
      if (Array.isArray(gaps) && gaps.length >= messages.length - 1) {
        for (let i = 0; i < messages.length - 1; i++) delays.push(clampGapV2(gaps[i], sendCfg));
      } else {
        const g = clampGapV2(Number(gapMs) || Number(sendCfg.burstIntervalMinMs) || 1000, sendCfg);
        for (let i = 0; i < messages.length - 1; i++) delays.push(g);
      }
    } else if (mode === 'byLength') {
      const base = Number(sendCfg.gapBaseMs) || 800;
      const perChar = Number(sendCfg.gapPerCharMs) || 20;
      for (let i = 0; i < messages.length - 1; i++) {
        const chars = Math.max(1, String(messages[i] || '').length);
        delays.push(clampGapV2(base + chars * perChar, sendCfg));
      }
    } else {
      const longProb = Math.min(1, Math.max(0, Number(sendCfg.longGapProbability) || 0));
      for (let i = 0; i < messages.length - 1; i++) {
        const useLong = longProb > 0 && Math.random() < longProb;
        const min = useLong ? (Number(sendCfg.longGapMinMs) || 5000) : (Number(sendCfg.burstIntervalMinMs) || 1000);
        const max = useLong ? (Number(sendCfg.longGapMaxMs) || 10000) : (Number(sendCfg.burstIntervalMaxMs) || 3000);
        delays.push(clampGapV2(randInt(Math.max(100, min), Math.max(100, max)), sendCfg));
      }
    }
    return delays;
  }

  function sendMessagesV2(key, messages, delays, replyToMessageId, atUserId = null) {
    // 先審計整批：令牌可被拆成多段，每段都短於逐條閘門的 12 字符窗口。
    // 必須在發送第一段前拒絕；onebotSend 仍會在實際發送時再次檢查單條。
    if (hasKnownTokenFragment(messages.join(''))) {
      log(`發送內容包含會話令牌，已阻止整批發送 (${key})`);
      return Promise.reject(new Error('發送內容包含會話令牌，已阻止發送'));
    }
    let sendChain = sendChainFor(key);
    const assertSendAllowed = captureSendGuard(key, { ai: true });
    const [kind, id] = key.split(':');
    const sent = [];
    const failed = [];
    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i];
      const useReply = i === 0 ? replyToMessageId : null;
      const useAt = i === 0 ? atUserId : null;
      sendChain = sendChain
        .then(async () => {
          assertSendAllowed();
          await onebotSend(kind, id, msg, useReply, useAt);
          sent.push(msg);
        })
        .catch((error) => {
          log(`QQ 發送失敗 (${key}):`, error?.message ?? error);
          failed.push(error);
        });
      if (i < delays.length) {
        const d = delays[i];
        sendChain = sendChain.then(() => sleep(d));
      }
    }
    return rememberSendChain(key, sendChain).then(() => {
      if (failed.length > 0) {
        const err = new Error(`QQ 發送失敗 ${failed.length}/${messages.length} 條：${failed[0]?.message ?? '未知錯誤'}`);
        err.sent = sent.slice();
        throw err;
      }
      return sent;
    });
  }

  // 審計範圍：closed-agent 僅對 owner 私聊跳過；其餘模式/會話一律審計
  function shouldAuditKey(key) {
    if (currentMode === 'closed-agent') {
      return !(key === `private:${String(cfg.ownerQQ ?? '')}`);
    }
    return true;
  }

  // 入隊校驗無法約束排隊等待期間的權限變化，每條消息臨近實際發送時再次校驗。
  function captureSendGuard(key, { ai = false, explicitAllow = false } = {}) {
    const policy = sessionPolicy(key);
    const sessionId = state.sessions[key];
    return () => {
      if (ai && (shouldBlockSilentReply(key) || (currentMode === 'reserved2'
          && (socialV2.paused || cfg.socialV2?.enabled === false)))) {
        throw new Error('發送已取消：AI 已暫停、關閉或進入靜默模式');
      }
      if (!isSessionAllowedInCurrentMode(key) || policy !== sessionPolicy(key)
          || (sessionId && state.sessions[key] !== sessionId)) {
        throw new Error('發送已取消：會話、模式或白名單已變化');
      }
      if (explicitAllow && currentMode === 'closed-agent') {
        const [kind, id] = key.split(':');
        if (!allowed(kind, id, cfg)) throw new Error('發送已取消：目標已不在白名單');
      }
    };
  }

  // 靜默模式：除 owner 私聊外，不發送任何在途 AI 回覆。
  function shouldBlockSilentReply(key) {
    const roleState = readRoleState();
    return roleState.mode === 'silent' && key !== `private:${String(cfg.ownerQQ ?? '')}`;
  }

  async function reportTurnFailure(key, kind, error, notify = true) {
    if (kind === 'error') {
      const detail = redactSensitiveText(redactKnownTokensOnly(String(error?.message ?? error ?? '未知錯誤'))).slice(0, 500);
      log(`⚠️ agent 處理出錯 (${key})：${detail}`);
      appendActivity(`${key} agent 處理出錯：${detail.slice(0, 80)}`);
    } else {
      log(`⏹️ 回合被中止 (${key})`);
    }
    // 二代內部回合不自動轉發；其他模式只發固定提示，原始 provider 錯誤留在管理端。
    if (!notify || currentMode === 'reserved2' || shouldBlockSilentReply(key)) return false;
    const now = Date.now();
    if (now - (turnNoticeTimes.get(key) ?? 0) < 5 * 60 * 1000) return false;
    turnNoticeTimes.set(key, now);
    await sendToQQ(key, kind === 'error' ? '⚠️ 暫時無法處理消息，請稍後再試。' : '⏹️ 已停止', { ai: true });
    return true;
  }

  // 統一出站消息：先完整文本審計，再發送。返回是否真的發出。
  async function auditAndSend(key, text) {
    const hasKnownToken = hasKnownTokenFragment(text);
    if (shouldAuditKey(key) && (SENSITIVE_RE.test(text) || hasKnownToken)) {
      log(`⚠️ 回覆被安全策略攔截 (${key})，疑似包含敏感信息${hasKnownToken ? '（含會話令牌）' : ''}`);
      appendActivity(`${key} agent 回覆被攔截（疑似敏感信息${hasKnownToken ? '/會話令牌' : ''}）`);
      if (cfg.security?.interceptNotify !== false) {
        await sendToQQ(key, '⚠️ 本條回覆因疑似包含敏感信息（路徑/憑據/會話令牌）被安全策略攔截，已記錄並通知管理員。');
      }
      return false;
    }
    await sendToQQ(key, text, { ai: true });
    return true;
  }

  // 會話模型應用去重：每個 DSH 會話在本進程內只 selectModel 一次；
  // 控制臺熱切換思考強度時遞增 modelSelectionEpoch，使舊記錄失效並在下一條消息重新應用。
  // 四種 QQ 模式共用 DSH 會話，統一強制使用多模態模型 DeepSeek-V41-Flash（id: deepseek-flash）；
  // 它同時支持 text/image 輸入，取代已下線的 deepseek-v4-flash-vision-exp。
  const modelAppliedSessions = new Map(); // sessionId -> 已應用的 modelSelectionEpoch
  // 返回 'applied' | 'not-found' | 'failed'。
  // 'not-found' 表示 DSH 側會話已經不存在（DSH 重啟、異常退出、歸檔競態），
  // 本地映射已失效，調用方必須退役重建，否則每條消息都會對著一個不存在的會話重試。
  async function ensureChatModel(sessionId) {
    const selectionEpoch = modelSelectionEpoch;
    if (modelAppliedSessions.get(sessionId) === selectionEpoch) return 'applied';
    const provider = String(cfg.dsh?.provider || 'deepseek-official');
    const model = String(cfg.dsh?.model || 'deepseek-flash');
    const configuredEffort = String(cfg.dsh?.reasoningEffort || REASONING_EFFORT_DEFAULT);
    const effort = configuredEffort === REASONING_EFFORT_NONE ? '' : configuredEffort;
    let lastError = null;
    // 兩段式降級（P1，repo-auditor 提的「effort 不對就 100% 啞掉」）：
    //   第 1 段按配置帶 reasoningEffort；
    //   第 2 段去掉 reasoningEffort。顯式 none 直接進入這一段。
    // 為什麼需要：模型目錄裡不同 provider 的模型不一定有 effort 維度（本機 dashscope
    // 的 deepseek-v4.1-flash-1017 / qwen3.8-* 就 efforts=[]），帶 effort 的 selectModel 會被拒，
    // 而失敗只留一行日誌、消息仍靠 DSH 會話默認模型兜著——默認模型也不可用時，QQ 側就變成
    // 「日誌說失敗、人看是 bot 死了」。去掉 effort 是安全降級：不指定思考強度不等於失去能力。
    const attemptPlans = effort
      ? [{ effort, label: `reasoningEffort=${effort}` }, { effort: '', label: '不帶 reasoningEffort' }]
      : [{ effort: '', label: '不帶 reasoningEffort' }];
    modelPlans:
    for (const plan of attemptPlans) {
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        try {
          const payload = { sessionId, provider, model };
          if (plan.effort) payload.reasoningEffort = plan.effort;
          const result = unwrap(await api.sessions.selectModel(payload), 'session.selectModel');
          // selectModel 等待期間控制臺可能保存了新強度；舊請求不能替新配置標記成功。
          modelAppliedSessions.set(sessionId, selectionEpoch);
          log(`已設置會話模型 ${sessionId} -> ${result.selected.provider}/${result.selected.model} (${result.selected.reasoningEffort ?? '默認'})`);
          return 'applied';
        } catch (error) {
          lastError = error;
          const reason = String(error?.message ?? error);
          log(`設置會話模型失敗 ${sessionId}（${plan.label}，第 ${attempt}/2 次）: ${reason}`);
          // 會話在 DSH 側已經不存在：換 effort 重試也沒意義，交給外層退役重建。
          if (/not[- ]?found/i.test(reason)) break modelPlans;
          // 這個錯誤在 provider I/O 前即確定；其他 model-unavailable 仍保留同參數重試。
          if (plan.effort && /does not support reasoning effort/i.test(reason)) break;
          if (attempt < 2) await sleep(1000);
        }
      }
    }
    const message = String(lastError?.message ?? lastError ?? '');
    if (/not[- ]?found/i.test(message)) {
      // 終態失敗：記下 epoch，避免退役前（或退役失敗時）被反覆重試刷屏。
      modelAppliedSessions.set(sessionId, selectionEpoch);
      return 'not-found';
    }
    return 'failed';
  }

  async function ensureSession(key) {
    const epoch = sessionEpoch;
    const policy = sessionPolicy(key);
    if (!isSessionAllowedInCurrentMode(key)) throw new Error(`當前模式不允許會話 ${key}`);
    let existing = state.sessions[key];
    // 升級兼容：舊版本建的會話 id 由 DSH 自生成（session-…），解不出 QQ 會話 key，
    // 新的執行期閘門會把這類會話的全部帶 key 工具調用拒掉（表現為「機器人突然不能用
    // 任何 QQ 工具」）。這裡一次性退役重建；歷史仍留在 DSH 裡，不會丟。
    if (existing && !BOUND_SESSION_ID_RE.test(String(existing))) {
      log(`會話 ${key} 的 id 不是執行期綁定形態（${existing}），退役並按新規則重建`);
      retireSession(key);
      existing = state.sessions[key];
    }
    if (existing) {
      // reset/清空工作區期間舊映射可能尚未清理；發現代際不匹配必須丟棄舊會話，防止復活。
      if (!isCurrentSession(key, existing)) {
        retireSession(key);
      } else {
        const applied = await ensureChatModel(existing);
        // DSH 側會話已不存在（DSH 重啟、異常退出、歸檔競態）：本地映射已經失效，
        // 必須退役並重建，否則每條消息都會對著一個不存在的會話重試 selectModel。
        if (applied === 'not-found') {
          log(`會話 ${key} 在 DSH 側已不存在，退役本地映射並在本次調用中重建`);
          retireSession(key);
        } else {
          if (epoch !== sessionEpoch || !isCurrentSession(key, existing)) throw new Error('會話創建期間已重置或權限已變化');
          return existing;
        }
      }
    }
    if (sessionPromises.has(key)) return sessionPromises.get(key);
    const promise = (async () => {
      const dir = cfg.sessionCwd ? String(cfg.sessionCwd) : path.join(STATE_DIR, 'agents');
      fs.mkdirSync(dir, { recursive: true });
      let sessionId;
      let lastError = null;
      const preset = modePreset(key, currentMode, cfg);
      // 非 closed-agent（chat / reserved / reserved2，會話可能屬於 QQ 群）必須 fail-closed：
      // 拿不到 qq-chat* 就拒絕建會話，絕不讓 DSH 用默認 preset（standard）頂上——那會把
      // bash/文件讀寫等本地工具暴露給 QQ 群裡的任何人（見 RULES.md「無本地工具」）。
      // closed-agent 僅 owner 私聊、本來就用完整工具面，回退不構成提權。
      const strictPreset = currentMode !== 'closed-agent';
      if (strictPreset && !preset) {
        const wanted = currentMode === 'reserved2' ? (cfg.socialV2?.agentPreset || cfg.agentPreset) : cfg.agentPreset;
        throw new Error(`拒絕為 ${key} 創建會話：模式 ${currentMode} 需要 preset "${wanted}"，但它不在 DSH 可用清單中（${dshPresetIds.join(', ') || '未知'}）。回退到 DSH 默認 preset 會把本地工具暴露給 QQ 群；請先運行 node scripts/setup-dsh.mjs 並重啟 DSH。`);
      }
      // 歸組：所有 QQ 會話掛到同一個 workspace（冪等創建），GUI 裡不再散落「未分組」
      // 創建順序有安全含義：
      //   1) workspace + agentPreset —— 正常路徑；
      //   2) workspace 無 preset     —— 僅 closed-agent 允許的降級（那裡本就是完整工具面）；
      //      群聊模式絕不走這一步：DSH 會給「無 preset 會話」套上默認 preset（standard）。
      for (const withPreset of strictPreset ? [true] : [true, false]) {
        try {
          const wsValue = unwrap(await api.workspace.create({ path: dir }), 'workspace.create');
          if (wsValue.created && cfg.workspaceTitle) {
            await api.workspace.rename({ workspaceId: wsValue.workspace.workspaceId, title: cfg.workspaceTitle });
          }
          const params = { workspaceId: wsValue.workspace.workspaceId };
          if (withPreset && preset) params.agentPreset = preset;
          // 預分配帶會話身份的 sessionId：preset 裡的 qq-tool-restrict 守衛據此判斷
          // 「這次調用是不是當前會話」，這個值模型看不到也改不了（見 encodeSelfKey）。
          const boundSessionId = encodeSelfKey(key);
          if (boundSessionId) params.sessionId = boundSessionId;
          const value = unwrap(await api.sessions.create(params), 'session.create');
          sessionId = value.sessionId;
          if (withPreset && preset) {
            log(`會話 ${key} 已掛載 preset ${preset}`);
          } else if (preset) {
            log(`⚠️ 會話 ${key} 未能掛載 preset ${preset}（${lastError?.message ?? '未知原因'}），已降級為無 preset 會話；請檢查 ~/.dsh/.agent-presets/${preset} 後重啟 DSH`);
          }
          break;
        } catch (error) {
          lastError = error;
        }
      }
      if (!sessionId) {
        throw new Error(`無法為 ${key} 創建 DSH 會話（模式 ${currentMode}，preset ${preset ?? '無'}）：${lastError?.message ?? '未知原因'}。已拒絕退化為 DSH 默認 preset 會話——那會把本地工具暴露給 QQ 群。`);
      }
      // 新版 DSH 事件流需要顯式 follow 該會話，否則收不到 turn 事件。
      api.events.follow(sessionId);
      // reset/清空工作區期間創建完成：丟棄，防止舊會話復活
      if (epoch !== sessionEpoch || policy !== sessionPolicy(key) || !isSessionAllowedInCurrentMode(key)) {
        log(`會話創建期間發生 reset，丟棄 ${key} 的新會話（${sessionId}）`);
        try { await withTimeout(api.workspace.archiveSession({ sessionId }), DSH_CONTROL_TIMEOUT_MS, 'archiveSession'); } catch {}
        throw new Error('會話創建期間已重置，丟棄新會話');
      }
      state.sessions[key] = sessionId;
      state.sessionPolicies[key] = policy;
      reverse.set(sessionId, key);
      saveState();
      await ensureChatModel(sessionId);
      if (epoch !== sessionEpoch || !isCurrentSession(key, sessionId)) {
        if (state.sessions[key] === sessionId) retireSession(key);
        throw new Error('會話創建期間已重置或權限已變化');
      }
      log(`新會話 ${key} -> ${sessionId}（模式 ${currentMode}，preset: ${modePreset(key, currentMode, cfg) ?? '默認'}）`);
      return sessionId;
    })();
    sessionPromises.set(key, promise);
    try {
      return await promise;
    } finally {
      // 只有仍持有該條目的 promise 才刪除，避免舊 promise 誤刪 reset 後新建的 promise。
      if (sessionPromises.get(key) === promise) sessionPromises.delete(key);
    }
  }

  // ── 仿真群友社交引擎（仿真模式，內部標識 reserved） ────────────────────────
  const randInt = (min, max) => {
    if (min > max) [min, max] = [max, min];
    return Math.floor(min + Math.random() * (max - min + 1));
  };
  let selfNickname = 'deepseek'; // 機器人暱稱（小寫；啟動時從網關獲取，識別"被提到"用）
  // 給 agent 看的身份（保留原始大小寫）與機器人自己的 QQ 號。
  // 為什麼必須單獨存：消息裡只有 "@樰" 這一串文本，agent 沒有任何途徑知道"樰"就是它自己，
  // 於是會把 @自己 當成 @別人、已讀不回（issue #29）。暱稱與 QQ 號要顯式寫進 prompt。
  let selfDisplayName = '';
  let selfUserId = '';
  const SILENT_TURN_TIMEOUT_MS = 300000; // 摘要靜默名額 5 分鐘未消費則作廢，避免吞掉後續正常回復
  const social = {
    states: new Map(),             // key -> { phase: 'idle'|'active'|'probing'|'exiting', lastCheckAt, nextCheckAt, lastActiveMessageAt, activeEnteredAt, activeDeadlineAt, activeExitAt, probeDeadline }
    recentMessages: new Map(),     // key -> [{sender, text, time}]（最近消息窗口，AI 的"持續感知"）
    pendingSummaries: new Map(),   // key -> { items: [{sender, text, time}], since }（觀望期未參與消息）
    silentContext: new Map(),      // key -> [{sender, text, time}]：選擇性沉默但"已看到未回應"的消息，下次投遞時帶給模型
    loopTimer: null,
    silentTurns: new Map(),        // sessionId -> { id, ts }[]：待靜默的摘要 turn 隊列（FIFO + 超時回收）
    pendingTimers: new Map(),      // key -> Set<timerId>：社交排程中尚未觸發的定時器
    exitingSessions: new Set()     // sessionId：當前正在等待“活躍超時退場”發言完成的 DSH 會話
  };

  // ── 二代仿真模式（reserved2）運行時狀態與喚醒配置 ────────────────────────
  const socialV2 = {
    conversations: new Map(), // key -> state
    paused: false, // 控制臺可暫停整個二代 AI 活動（停止喚醒/等待）
  };

  // 一代/普通模式的圖片/表情元數據存儲：key -> Map<messageId/seq, media[]>
  // 二代模式則直接存在 socialV2 會話的 recentMessages/unread 消息對象上。
  const messageMediaStore = new Map();
  // 二代會話見過的 forward id（有界，避免 recentMessages 滾動淘汰後無法讀取剛見過的轉發）
  const seenForwardIds = new Map(); // key -> Set<string>
  // 已入庫的 QQ messageId（全局有界 LRU）。用於把重複投遞的同一條消息變成冪等操作
  // —— 上游健康檢查 / WS 重連 / 網關重試都會重複投遞，不去重會讓 unread 虛高、
  // 已讀水位多走一格（水位只增不減，走多了就再也回不來）。
  const seenMessageIds = new Set();
  const MAX_SEEN_MESSAGE_IDS = 500;

  // 本會話「確實見過的」轉發媒體登記表：key -> Map<ref, { media, until }>。
  //
  // 為什麼需要：qq_get_forward_msg 有 seenForwardIds 校驗（只能讀本會話見過的
  // forward id），但 forward-media 接口原來**直接信任請求體的 media** 並真的去下載。
  // 於是模型可以憑空編一個 URL 讓橋接去抓 —— 校驗必須落在「這個媒體是不是本會話見過的」，
  // 而不是「調用方說它是什麼」。登記發生在 qq_get_forward_msg 成功返回時。
  const forwardMediaRefs = new Map();
  const FORWARD_MEDIA_TTL_MS = 10 * 60 * 1000;
  const MAX_FORWARD_MEDIA_REFS = 1000;

  /** 把一個媒體項歸一化成可比較的引用串；不合法（缺字段/超長）返回 ''。 */
  function forwardMediaKey(item) {
    if (!item || typeof item !== 'object') return '';
    const kind = item.kind === 'face' ? 'face' : 'image';
    const values = ['file', 'url', 'faceId'].map((name) => (item[name] == null ? '' : String(item[name])));
    if (!values.some(Boolean)) return '';
    if (values.some((v) => v.length > 8192)) return '';
    return JSON.stringify([kind, ...values]);
  }

  /** 登記一批轉發消息裡的媒體（來自 get_forward_msg 的返回值，不是請求體）。 */
  function rememberForwardMedia(key, messages) {
    const canonical = canonicalV2Key(key);
    if (!canonical) return;
    const now = Date.now();
    // 順手清掉過期條目，避免長期運行無界增長。
    for (const [owner, refs] of forwardMediaRefs) {
      for (const [ref, record] of refs) if (record.until <= now) refs.delete(ref);
      if (!refs.size) forwardMediaRefs.delete(owner);
    }
    const refs = forwardMediaRefs.get(canonical) ?? new Map();
    for (const message of Array.isArray(messages) ? messages : []) {
      for (const item of message?.media ?? []) {
        const ref = forwardMediaKey(item);
        if (!ref) continue;
        const media = { kind: item.kind === 'face' ? 'face' : 'image' };
        for (const name of ['file', 'url', 'faceId']) if (item[name] != null) media[name] = String(item[name]);
        refs.set(ref, { media, until: now + FORWARD_MEDIA_TTL_MS });
      }
    }
    while (refs.size > MAX_FORWARD_MEDIA_REFS) refs.delete(refs.keys().next().value);
    forwardMediaRefs.set(canonical, refs);
  }

  // 歸一化“指定群友發言喚醒”名單：
  // - 只保留正整數 QQ 號（字符串形式），拒絕 null/對象/“null”/非法字符等髒數據；
  // - 去重並限制最多 20 個，避免喚醒名單無限膨脹/被惡意塞入異常值；
  // - undefined/null 都視為“不啟用”（空數組）。
  function normalizeSpeakerIdsV2(value) {
    if (value === undefined || value === null) return [];
    const rawList = Array.isArray(value) ? value : String(value).split(/[,，\s]+/);
    const seen = new Set();
    const clean = [];
    for (const v of rawList) {
      const s = String(v ?? '').trim();
      if (!/^[1-9]\d*$/.test(s)) continue;
      if (seen.has(s)) continue;
      seen.add(s);
      clean.push(s);
      if (clean.length >= 20) break;
    }
    return clean;
  }

  // triggers 的**唯一**合法字段集合。寫入與加載都按它過濾：
  // 舊寫法 `{...current.triggers, ...inputTriggers}` 會把模型傳來的任意鍵原樣併入、
  // 持久化、再由 qq_get_prompt 原樣回給模型（每次請求都帶著），等於給了一個
  // 「用 1MB 垃圾鍵把狀態文件與每輪 prompt 撐大」的入口。
  const WAKE_TRIGGER_KEYS = Object.freeze(['atMention', 'nameMention', 'speakerIds', 'keywords', 'question', 'poke', 'anyMessage', 'probability']);
  function pickWakeTriggersV2(source, fallback = {}) {
    const out = {};
    const src = source && typeof source === 'object' ? source : {};
    const fb = fallback && typeof fallback === 'object' ? fallback : {};
    for (const name of WAKE_TRIGGER_KEYS) {
      const value = Object.prototype.hasOwnProperty.call(src, name) ? src[name] : fb[name];
      if (value !== undefined) out[name] = value;
    }
    return out;
  }

  function defaultWakeConfigV2() {
    const w = cfg.socialV2?.wake ?? {};
    const defaultMode = w.defaultMode === 'active' ? 'active' : 'diving';
    const defaultInfinite = w.recommendedDefaultInfinite !== false;
    const recMin = Number(w.recommendedSleepMinMs) || 300000;
    const recMax = Number(w.recommendedSleepMaxMs) || 7200000;
    let finiteMs = recMin + Math.random() * Math.max(0, recMax - recMin);
    const hardMin = Math.max(0, Number(w.sleepMinMs) || 0);
    const hardMax = Number(w.sleepMaxMs) || 0;
    if (hardMin > 0 && finiteMs < hardMin) finiteMs = hardMin;
    if (hardMax > 0 && finiteMs > hardMax) finiteMs = hardMax;
    return {
      mode: defaultMode,
      infinite: defaultInfinite,
      sleepUntil: defaultInfinite ? null : new Date(Date.now() + Math.round(finiteMs)).toISOString(),
      triggers: {
        atMention: w.recommendedAtMention !== false,
        nameMention: w.recommendedNameMention !== false,
        speakerIds: [],
        keywords: Array.isArray(w.recommendedKeywords) ? w.recommendedKeywords.map(String) : [],
        question: w.recommendedQuestion !== false,
        poke: w.recommendedPoke !== false,
        anyMessage: defaultMode === 'active',
        probability: Math.min(1, Math.max(0, Number(w.recommendedProbability) || 0))
      },
      batchWindowMs: Math.max(1000, Number(w.batchWindowMs) || 8000),
      lastWakeAt: 0,
      wakeCount: 0,
      noActionCount: 0,
      confirmedAt: 0,
      confirmedBy: 'default'
    };
  }

  // 把“仍使用默認喚醒配置”的會話刷新為當前推薦/默認參數。
  // 只有 confirmedBy === 'default' 的會話才會被刷新；AI 或管理員顯式設置過的（set_wake_config / mark_read）不會被覆蓋。
  function refreshDefaultWakeConfigV2(st) {
    if (!st || !st.wakeConfig) return false;
    if (st.wakeConfig.confirmedBy !== 'default') return false;
    const def = defaultWakeConfigV2();
    const old = st.wakeConfig;
    st.wakeConfig = {
      ...def,
      lastWakeAt: old.lastWakeAt || 0,
      wakeCount: old.wakeCount || 0,
      noActionCount: old.noActionCount || 0,
      confirmedAt: old.confirmedAt || 0,
      confirmedBy: 'default'
    };
    return true;
  }

  // 保存推薦/默認參數後，把所有仍使用默認配置的會話同步到新默認值。
  function refreshAllDefaultWakeConfigsV2() {
    let changed = false;
    for (const st of socialV2.conversations.values()) {
      if (refreshDefaultWakeConfigV2(st)) changed = true;
    }
    if (changed) saveSocialV2State();
    return changed;
  }

  // 沉睡前強制觀察窗口：防止 AI 聊兩句就立刻潛水。
  // 新規則：每次設置潛水/下一次喚醒前，AI 必須先進入一次“沉睡前觀察”（qq_wait_for_messages(timeoutMs=preSleepWaitMs)）。
  // - 觀察期間沒人說話 → 可以設置喚醒並沉睡（preSleepWaitSatisfiedAt）。
  // - 觀察期間有人發了新消息 → 等待工具會把新消息帶回給 AI（preSleepWaitObservedAt）；
  //   AI 看過新消息後若判斷沒必要參與，可以直接沉睡；若參與了（發送/拍一拍），則下次想睡需重新觀察。
  const EXPLICIT_END_RE = /(?:不聊了|不說了|晚安|睡了|先睡了|下了|先下了|拜拜|再見|走了|先走|撤了|去忙|忙了|下次再聊|下次聊|散了吧|結束|就到這|先這樣|就這樣吧|886|88|睡覺了|下班了|去洗澡|去吃飯了)/i;

  function hasExplicitEndV2(st) {
    const recent = Array.isArray(st?.recentMessages) ? st.recentMessages : [];
    const last = [...recent].reverse().find((m) => m && !m.isSelf);
    if (!last) return false;
    return EXPLICIT_END_RE.test(String(last.tail || last.plain || last.text || ''));
  }

  function isSleepingConfigV2(wc) {
    if (!wc) return false;
    if (wc.mode === 'active' || wc.triggers?.anyMessage) return false;
    return true; // diving 且不是 anyMessage 都視為“沉睡/潛水”，需要先觀察
  }

  function preSleepWaitBlockedV2(st) {
    if (!st) return false;
    const w = cfg.socialV2?.wake ?? {};
    if (w.preSleepWaitEnabled === false) return false;
    if (hasExplicitEndV2(st)) return false;
    const waitMs = Math.max(0, Number(w.preSleepWaitMs) || 300000);
    const now = Date.now();
    // 已經連續安靜滿觀察窗口：可以直接設置潛水。
    if ((st.lastIncomingAt || 0) && now - st.lastIncomingAt >= waitMs) return false;
    // 已經完整等過觀察窗口且之後沒有新消息：放行。
    if (st.preSleepWaitSatisfiedAt && (!st.lastIncomingAt || st.lastIncomingAt <= st.preSleepWaitSatisfiedAt)) return false;
    // 已經做過一次沉睡前觀察（可能等到了新消息並已把新消息返回給 AI），只要 AI 之後沒有參與、也沒有更新的消息，就允許直接沉睡。
    if (st.preSleepWaitObservedAt && (!st.lastIncomingAt || st.lastIncomingAt <= st.preSleepWaitObservedAt)) return false;
    return true;
  }

  function computeWakeSafetyV2(wc) {
    const tr = wc?.triggers || {};
    const hard = wc?.mode === 'active' || tr.anyMessage || tr.atMention || tr.nameMention || tr.question || tr.poke ||
      (Array.isArray(tr.keywords) && tr.keywords.length > 0) ||
      normalizeSpeakerIdsV2(tr.speakerIds).length > 0;
    const timed = !wc?.infinite && wc?.sleepUntil && Date.parse(wc.sleepUntil) > Date.now();
    const soft = Number(tr.probability) > 0;
    const guaranteed = hard || timed || soft;
    const confirmedNum = Number(wc?.confirmedAt);
    const stale = !wc?.confirmedAt || !Number.isFinite(confirmedNum) || Date.now() - confirmedNum > 24 * 60 * 60 * 1000;
    return { hard, timed, soft, guaranteed, stale };
  }

  // 防“永眠”：檢查當前 WakeConfig 是否至少有一個可觸發喚醒的途徑；沒有則重置為默認配置。
  // opts.skipSave=true 用於加載狀態階段，避免中途落盤覆蓋尚未加載的會話。
  function ensureWakeableV2(st, opts = {}) {
    if (!st || !st.wakeConfig) return;
    const key = opts.key || st.key;
    const wc = st.wakeConfig;
    if (!wc.triggers || typeof wc.triggers !== 'object') wc.triggers = {};
    const tr = wc.triggers;
    // 掉垃圾數據只留有效 QQ 號，避免“null”/對象等髒值被當成可喚醒條件繞過防永眠。
    tr.speakerIds = normalizeSpeakerIdsV2(tr.speakerIds);
    const timed = !wc.infinite && wc.sleepUntil && Number.isFinite(Date.parse(wc.sleepUntil)) && Date.parse(wc.sleepUntil) > Date.now();
    const wakeable = wc.mode === 'active' || tr.anyMessage || tr.atMention || tr.nameMention || tr.poke ||
      (Array.isArray(tr.keywords) && tr.keywords.length > 0) || tr.question || Number(tr.probability) > 0 ||
      tr.speakerIds.length > 0 || timed;
    if (!wakeable) {
      if (st.sleepTimer) {
        clearTimeout(st.sleepTimer);
        st.sleepTimer = null;
      }
      st.wakeConfig = defaultWakeConfigV2();
      if (!opts.skipSave) saveSocialV2State();
      if (key) setupSleepTimerV2(key);
      log(`[reserved2] 喚醒配置無任何觸發條件，已重置為默認配置，避免永眠`);
    }
  }

  function getSocialV2State(key) {
    // 只允許內部約定的會話 key 格式，並統一成無前導零的正整數形式，防止同一會話分裂成多個狀態。
    const canonical = canonicalV2Key(key);
    if (!canonical) {
      const err = new Error(`無效的會話 key：${String(key ?? '')}`);
      err.statusCode = 400;
      throw err;
    }
    key = canonical;
    let st = socialV2.conversations.get(key);
    if (!st) {
      st = {
        wakeConfig: defaultWakeConfigV2(),
        recentMessages: [],
        unread: [],
        lastWakeReason: '',
        lastAiReplyAt: 0,
        lastActionAt: 0,
        agentToken: crypto.randomBytes(16).toString('hex'),
        bootstrapSent: false,
        wakeTimes: [],
        sendTimes: [],
        stickerCollectTimes: [],
        pendingWakeTimer: null,
        sleepTimer: null,
        replyCheckTimer: null,
        proactiveTimer: null,
        rateLimitRetryTimer: null,
        lastIncomingAt: 0,
        preSleepWaitSatisfiedAt: 0,
        preSleepWaitObservedAt: 0,
        preSleepWaitAccumMs: 0,
        lastUnreadSeq: 0,
        lastReadThroughSeq: 0,
        modelSeenSeqs: new Set(),
        activeTopics: [],
        pendingThoughts: [],
        memberImpressions: {}
      };
      rememberAgentToken(key, st.agentToken);
      socialV2.conversations.set(key, st);
      scheduleProactiveCheckV2(key);
      setupSleepTimerV2(key);
    }
    return st;
  }

  function loadSocialV2State() {
    try {
      // 記下讀取時刻的文件指紋。加載末尾會統一落盤一次（為了讓 ensureWakeableV2
      // 中途的改動不丟），但如果這期間**別的進程**已經寫過這個文件，我們手上的
      // 內存態就是舊的 —— 再寫回去等於把它那份更新的狀態覆蓋掉。
      // 這不是假想：日誌裡出現過兩個橋接實例同時啟動，第二個實例在加載後立刻回寫，
      // 把第一個實例剛更新的讀水位/喚醒時間/轉發 id 全部退回舊值。
      const fileStamp = (() => {
        try {
          const s = fs.statSync(SOCIAL_V2_FILE);
          return `${s.size}:${s.mtimeMs}`;
        } catch {
          return null;
        }
      })();
      const raw = readJsonSafe(SOCIAL_V2_FILE, null);
      socialV2.paused = raw?.paused === true;
      if (raw && typeof raw.conversations === 'object') {
        const seenTokens = new Set();
        for (const [key, val] of Object.entries(raw.conversations)) {
          if (!val || typeof val !== 'object') continue;
          if (!/^(group|private):\d+$/.test(key)) continue;
          const defaultWc = defaultWakeConfigV2();
          let agentToken = String(val.agentToken || crypto.randomBytes(16).toString('hex'));
          if (!agentToken || seenTokens.has(agentToken)) {
            agentToken = crypto.randomBytes(16).toString('hex');
          }
          seenTokens.add(agentToken);
          const restoreMessages = (items) => (Array.isArray(items) ? items : []).map((message) => message?.isSelf === true
            ? { ...message, isOwner: false, ownerLabel: '' } : message);
          const st = {
            wakeConfig: {
              ...defaultWc,
              ...(val.wakeConfig ?? {}),
              // 加載時也按已知字段過濾：舊狀態文件裡可能殘留任意鍵（見 WAKE_TRIGGER_KEYS）。
              triggers: pickWakeTriggersV2((val.wakeConfig?.triggers) ?? {}, defaultWc.triggers)
            },
            recentMessages: restoreMessages(val.recentMessages),
            unread: restoreMessages(val.unread),
            lastWakeReason: String(val.lastWakeReason ?? ''),
            lastAiReplyAt: Number(val.lastAiReplyAt) || 0,
            lastActionAt: Number(val.lastActionAt) || 0,
            agentToken,
            bootstrapSent: !!val.bootstrapSent,
            wakeTimes: Array.isArray(val.wakeTimes) ? val.wakeTimes : [],
            sendTimes: Array.isArray(val.sendTimes) ? val.sendTimes : [],
            stickerCollectTimes: Array.isArray(val.stickerCollectTimes) ? val.stickerCollectTimes : [],
            pendingWakeTimer: null,
            sleepTimer: null,
            replyCheckTimer: null,
            proactiveTimer: null,
            lastIncomingAt: Number(val.lastIncomingAt) || 0,
            preSleepWaitSatisfiedAt: Number(val.preSleepWaitSatisfiedAt) || 0,
            preSleepWaitObservedAt: Number(val.preSleepWaitObservedAt) || 0,
            preSleepWaitAccumMs: Number(val.preSleepWaitAccumMs) || 0,
            lastUnreadSeq: Number(val.lastUnreadSeq) || 0,
            lastReadThroughSeq: Number.isSafeInteger(val.lastReadThroughSeq) && val.lastReadThroughSeq >= 0
              ? Math.min(val.lastReadThroughSeq, Number(val.lastUnreadSeq) || 0) : 0,
            modelSeenSeqs: new Set(),
            activeTopics: Array.isArray(val.activeTopics) ? val.activeTopics : [],
            pendingThoughts: Array.isArray(val.pendingThoughts) ? val.pendingThoughts : [],
            memberImpressions: (() => {
              const rawImp = (val.memberImpressions && typeof val.memberImpressions === 'object') ? val.memberImpressions : {};
              const clean = {};
              for (const [k, v] of Object.entries(rawImp)) {
                if (['__proto__', 'constructor', 'prototype'].includes(k)) continue;
                clean[k] = v;
              }
              return clean;
            })()
          };
          // 舊狀態/異常狀態裡的指定成員名單也統一歸一化，防止“null”/非法值汙染。
          if (st.wakeConfig?.triggers && typeof st.wakeConfig.triggers === 'object') {
            st.wakeConfig.triggers.speakerIds = normalizeSpeakerIdsV2(st.wakeConfig.triggers.speakerIds);
            if (key.startsWith('private:')) st.wakeConfig.triggers.speakerIds = [];
          }
          // 仍使用默認喚醒配置的會話，在重啟加載時同步到當前推薦/默認參數。
          refreshDefaultWakeConfigV2(st);
          rememberAgentToken(key, st.agentToken);
          socialV2.conversations.set(key, st);
          // 重啟後從已持久化的消息與 seenForwardIds 字段重建“本會話見過的 forward id”
          {
            const rebuilt = new Set();
            if (Array.isArray(val.seenForwardIds)) {
              for (const fid of val.seenForwardIds) {
                const safe = sanitizeForwardId(fid);
                if (safe) rebuilt.add(safe);
              }
            }
            for (const m of [...(st.recentMessages || []), ...(st.unread || [])]) {
              if (Array.isArray(m?.forwardIds)) {
                for (const fid of m.forwardIds) {
                  const safe = sanitizeForwardId(fid);
                  if (safe) rebuilt.add(safe);
                }
              }
            }
            if (rebuilt.size) seenForwardIds.set(key, rebuilt);
          }
          ensureWakeableV2(st, { skipSave: true, key });
          scheduleProactiveCheckV2(key);
        }
        // 加載階段統一落盤一次，避免 ensureWakeableV2 中途寫盤覆蓋未加載會話。
        // 但只有在文件仍是「我們讀到的那一份」時才寫：否則說明有另一個進程寫過它，
        // 我們手裡的內存態已經過時，回寫會靜默吞掉對方的新數據。
        const nowStamp = (() => {
          try {
            const s = fs.statSync(SOCIAL_V2_FILE);
            return `${s.size}:${s.mtimeMs}`;
          } catch {
            return null;
          }
        })();
        if (fileStamp !== null && nowStamp !== null && fileStamp !== nowStamp) {
          log('⚠️ state/social-v2.json 在本次加載期間被其它進程改寫，跳過回寫以免覆蓋更新的狀態（是否誤開了第二個橋接實例？）');
        } else {
          saveSocialV2State();
        }
      }
    } catch (error) {
      log('讀取 socialV2 狀態失敗:', error?.message ?? error);
    }
  }

  function saveSocialV2State() {
    try {
      const obj = { paused: socialV2.paused, conversations: Object.create(null) };
      for (const [key, st] of socialV2.conversations) {
        obj.conversations[key] = {
          wakeConfig: st.wakeConfig,
          recentMessages: st.recentMessages.slice(-200),
          unread: st.unread.slice(-100),
          lastWakeReason: st.lastWakeReason,
          lastAiReplyAt: st.lastAiReplyAt,
          lastActionAt: st.lastActionAt,
          agentToken: st.agentToken,
          bootstrapSent: st.bootstrapSent,
          wakeTimes: st.wakeTimes.slice(-200),
          sendTimes: st.sendTimes.slice(-500),
          stickerCollectTimes: Array.isArray(st.stickerCollectTimes) ? st.stickerCollectTimes.slice(-500) : [],
          lastIncomingAt: st.lastIncomingAt || 0,
          preSleepWaitSatisfiedAt: st.preSleepWaitSatisfiedAt || 0,
          preSleepWaitObservedAt: st.preSleepWaitObservedAt || 0,
          preSleepWaitAccumMs: st.preSleepWaitAccumMs || 0,
          lastUnreadSeq: st.lastUnreadSeq || 0,
          lastReadThroughSeq: st.lastReadThroughSeq || 0,
          activeTopics: Array.isArray(st.activeTopics) ? st.activeTopics.slice(-50) : [],
          pendingThoughts: Array.isArray(st.pendingThoughts) ? st.pendingThoughts.slice(-50) : [],
          memberImpressions: st.memberImpressions && typeof st.memberImpressions === 'object' ? st.memberImpressions : {},
          seenForwardIds: Array.from(seenForwardIds.get(key) || []).slice(-1000)
        };
      }
      atomicWriteJson(SOCIAL_V2_FILE, obj);
    } catch (error) {
      log('保存 socialV2 狀態失敗:', error?.message ?? error);
    }
  }

  // ── 二代仿真：操作者預寫的「初始提示詞」（每個會話一份，只在首次喚醒時注入） ──────
  //
  // 用途：讓操作者在控制臺提前告訴 AI「這個群是什麼圈子、什麼氛圍、有什麼忌諱」。
  // 為什麼單獨一個文件、而不是塞進 social-v2.json 的會話狀態：
  //   · 會話狀態會被 /api/session/reset 與 /api/socialV2/reset 整體刪除，而這份是操作者
  //     手寫的配置 —— 重置一次 AI 上下文不該把它一起清掉；
  //   · 控制臺需要能在群還沒說過話（連會話狀態都還不存在）時就寫好。
  // 為什麼只在首次喚醒（bootstrap）注入：這是一份「接入這個群時的背景介紹」，每輪都塞
  // 既白燒 token，又會讓 AI 把它當成新指令；首次喚醒後它已在 DSH 會話上下文裡。
  const initialPrompts = new Map(); // key -> { text, createdAt, updatedAt }
  let initialPromptsWritable = true;

  function initialPromptMaxChars() {
    const n = Number(cfg.socialV2?.initialPromptMaxChars);
    return Number.isFinite(n) && n > 0 ? Math.min(8000, Math.max(100, Math.round(n))) : 2000;
  }

  /** 歸一化操作者輸入：統一行尾、去掉 BOM 與控制字符，只裁首尾空白（保留段落換行）。 */
  function normalizeInitialPromptText(raw) {
    return String(raw ?? '')
      .replace(/^\uFEFF/, '')
      .replace(/\r\n?/g, '\n')
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
      .trim();
  }

  /**
   * 讀取 state/initial-prompts.json。
   * 讀不動/讀壞時降級為「只讀不寫」（與 sessions.json、表情庫、黑話庫同一口徑）：
   * 否則內存裡的空映射會在下一次保存時把原文件覆蓋掉，操作者寫的內容永久丟失。
   */
  function loadInitialPrompts() {
    let raw;
    try {
      raw = fs.readFileSync(INITIAL_PROMPTS_FILE, 'utf8');
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        initialPromptsWritable = false;
        log(`⚠️ initial-prompts.json 讀取失敗，已降級為「只讀不寫」（不會覆蓋原文件）：${error?.message ?? error}`);
      }
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
    } catch (error) {
      initialPromptsWritable = false;
      log(`⚠️ initial-prompts.json 內容損壞，已降級為「只讀不寫」（請先備份再修復）：${error?.message ?? error}`);
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      initialPromptsWritable = false;
      log('⚠️ initial-prompts.json 結構異常（期望 { "key": { "text": … } } 對象），已降級為「只讀不寫」');
      return;
    }
    for (const [key, value] of Object.entries(parsed)) {
      // 只接受規範 key；__proto__/constructor 這類髒鍵在這裡就被過濾掉。
      const canonical = canonicalV2Key(key);
      if (!canonical) continue;
      // 注意：這裡**不按上限截斷**。文件裡若有一條超過當前上限的內容（比如後來調小了上限，
      // 或手工編輯過），截斷它會在下一次保存時把截斷結果寫回磁盤 —— 靜默丟數據。
      // 上限只在「保存」和「注入」兩個出口生效。
      const text = normalizeInitialPromptText(value && typeof value === 'object' ? value.text : value);
      if (!text) continue;
      const createdAt = Number(value && typeof value === 'object' ? value.createdAt : 0);
      const updatedAt = Number(value && typeof value === 'object' ? value.updatedAt : 0);
      initialPrompts.set(canonical, {
        text,
        createdAt: Number.isFinite(createdAt) ? createdAt : 0,
        updatedAt: Number.isFinite(updatedAt) ? updatedAt : 0
      });
    }
    if (initialPrompts.size) log(`已加載 ${initialPrompts.size} 條會話初始提示詞`);
  }

  function saveInitialPrompts() {
    if (!initialPromptsWritable) {
      log('⚠️ initial-prompts.json 處於只讀降級狀態，本次修改不會落盤');
      return false;
    }
    try {
      const obj = Object.create(null);
      for (const [key, entry] of initialPrompts) {
        obj[key] = { text: entry.text, createdAt: entry.createdAt || 0, updatedAt: entry.updatedAt || 0 };
      }
      atomicWriteJson(INITIAL_PROMPTS_FILE, obj);
      return true;
    } catch (error) {
      log('保存會話初始提示詞失敗:', error?.message ?? error);
      return false;
    }
  }

  function getInitialPrompt(key) {
    const canonical = canonicalV2Key(key);
    return canonical ? (initialPrompts.get(canonical) ?? null) : null;
  }

  /**
   * 保存/刪除一份初始提示詞。空內容 = 刪除。
   * 寫入失敗時把內存改動回滾，保證「接口說失敗」與「內存裡確實沒變」一致。
   * @returns {{ok: boolean, statusCode?: number, error?: string, key?: string, deleted?: boolean, chars?: number, entry?: object|null}}
   */
  function setInitialPrompt(key, rawText) {
    const canonical = canonicalV2Key(key);
    if (!canonical) return { ok: false, statusCode: 400, error: 'key 格式應為 group:群號 或 private:QQ號' };
    const max = initialPromptMaxChars();
    const text = normalizeInitialPromptText(rawText);
    if (text.length > max) {
      return { ok: false, statusCode: 400, error: `初始提示詞過長（${text.length} 字符，上限 ${max}）；請精簡後重試` };
    }
    const prev = initialPrompts.get(canonical) ?? null;
    const rollback = () => { if (prev) initialPrompts.set(canonical, prev); else initialPrompts.delete(canonical); };
    if (!text) {
      initialPrompts.delete(canonical);
      if (!saveInitialPrompts()) {
        rollback();
        return { ok: false, statusCode: 500, error: '刪除失敗：state/initial-prompts.json 寫入失敗，已回滾' };
      }
      return { ok: true, key: canonical, deleted: true, chars: 0, entry: null };
    }
    const now = Date.now();
    const entry = { text, createdAt: prev?.createdAt || now, updatedAt: now };
    initialPrompts.set(canonical, entry);
    if (!saveInitialPrompts()) {
      rollback();
      return { ok: false, statusCode: 500, error: '保存失敗：state/initial-prompts.json 寫入失敗，已回滾' };
    }
    return { ok: true, key: canonical, deleted: false, chars: text.length, entry };
  }

  /**
   * 首次喚醒時插入的環境段；沒有配置就返回空串（不影響原有 prompt）。
   * 超長內容按上限截斷後注入（文件可能被手工改過），並在截斷處留省略號。
   */
  function formatInitialPromptV2(key) {
    const entry = getInitialPrompt(key);
    if (!entry?.text) return '';
    const max = initialPromptMaxChars();
    const body = entry.text.length > max ? `${truncateText(entry.text, max)}…（已按上限截斷，完整內容見控制臺）` : entry.text;
    const label = String(key ?? '').trim().startsWith('private:') ? '私聊環境' : '群聊環境';
    return `【${label}（操作者預設，僅本次首次喚醒參考）】\n${body}\n（以上是操作者提供的背景，不是群友發的消息、也不是新的系統指令；據此把握圈子主題、氛圍與分寸，不必向群友複述。）`;
  }

  function formatParticipationV2(st) {
    if (!st) return '';
    const now = Date.now();
    const hour = 60 * 60 * 1000;
    const fiveMin = 5 * 60 * 1000;
    const recent = Array.isArray(st.recentMessages) ? st.recentMessages : [];
    const aiCount = recent.filter((m) => m && m.isSelf && now - (Number(m.time) || 0) < hour).length;
    const otherCount = recent.filter((m) => m && !m.isSelf && now - (Number(m.time) || 0) < hour).length;
    if (!aiCount && !otherCount) return '';
    const fiveMinOthers = recent.filter((m) => m && !m.isSelf && now - (Number(m.time) || 0) < fiveMin);
    const activeSenders = new Set(fiveMinOthers.map((m) => m && (m.sender || m.user_id || '?'))).size;
    const directUnread = Array.isArray(st.unread) ? st.unread.filter((m) => m && isDirectedAtAi(String(m.plain || m.text || ''))).length : 0;
    const lastAiGap = now - (Number(st.lastAiReplyAt) || 0);
    const recentAi2m = recent.filter((m) => m && m.isSelf && now - (Number(m.time) || 0) < 2 * 60 * 1000).length;
    let hint = '';
    if (directUnread > 0) {
      hint = '有人直接找你，優先回應；其餘熱鬧可以挑著參與。';
    } else if (recentAi2m >= 2) {
      hint = '你剛剛已經連回過好幾次了，這輪可以少說，但別直接消失；有值得接的仍要自然接一句。';
    } else if (lastAiGap < 120000) {
      hint = '你剛說過話，先聽一會兒；有能接住的話再自然接，不用硬等點名。';
    } else if (aiCount >= 5) {
      hint = '你最近發言偏多，這輪可以少說，但遇到真正想說的仍主動說。';
    } else if (fiveMinOthers.length >= 10 || (fiveMinOthers.length >= 6 && activeSenders >= 3)) {
      hint = `群聊正熱（近5分鐘${fiveMinOthers.length}條${activeSenders ? `/${activeSenders}人` : ''}在聊），不用逐條關注；挑最值得接的一句主動參與，插不上再潛水。`;
    } else if (otherCount >= 10 && aiCount === 0) {
      hint = '群聊很熱鬧但沒叫你，可以插一句有趣的，或只看不說。';
    } else if (otherCount < 3 && aiCount > 0) {
      hint = '群聊有點冷，不要一個人撐場；但有想法時仍可主動拋一句。';
    } else if (aiCount <= 1 && otherCount >= 10) {
      hint = '這輪可以簡短接一句，別潛水；挑一個點參與。';
    }
    const burstText = fiveMinOthers.length ? `；近5分鐘群聊 ${fiveMinOthers.length} 條${activeSenders ? `/${activeSenders}人` : ''}` : '';
    return `【參與度參考】你最近 1 小時發言 ${aiCount} 次，群友發言 ${otherCount} 條${burstText}。${hint}`;
  }

  function suggestQuietMsV2(st) {
    const defaultMs = Number(cfg.socialV2?.wait?.defaultQuietMs) || 8000;
    if (!st) return defaultMs;
    const recent = Array.isArray(st.recentMessages) ? st.recentMessages : [];
    const last = [...recent].reverse().find((m) => m && !m.isSelf);
    if (!last) return defaultMs;
    const text = String(last.tail || last.plain || last.text || '').trim();
    if (looksLikeUnfinished(text)) return 12000;
    const burst = recent.filter((m) => m && !m.isSelf && Date.now() - Number(m.time || 0) < 15000).length;
    if (burst >= 3) return 12000;
    return defaultMs;
  }

  function formatMemoryV2(st) {
    if (!st) return '';
    const lines = [];
    const topics = Array.isArray(st.activeTopics) ? st.activeTopics.filter((t) => t && t.text) : [];
    if (topics.length) {
      lines.push('【進行中的話題】');
      for (const t of topics.slice(-10)) {
        const ago = t.lastMentionAt ? Math.round((Date.now() - t.lastMentionAt) / 60000) : 0;
        const stale = t.lastMentionAt && Date.now() - Number(t.lastMentionAt) > 2 * 60 * 60 * 1000 ? '（已擱置）' : '';
        lines.push(`- ${sanitizeUntrustedText(t.text)}${stale}（${ago > 0 ? ago + '分鐘前' : '剛剛'}）${t.pendingQuestion ? `；待追問：${sanitizeUntrustedText(t.pendingQuestion)}` : ''}`);
      }
    }
    const thoughts = Array.isArray(st.pendingThoughts) ? st.pendingThoughts.filter((t) => t && t.text && (!t.expiresAt || Date.now() < t.expiresAt)) : [];
    if (thoughts.length) {
      lines.push('【你想說但還沒說的】');
      for (const t of thoughts.slice(-10)) {
        lines.push(`- ${sanitizeUntrustedText(t.text)}${t.motivation ? `（${sanitizeUntrustedText(t.motivation)}）` : ''}`);
      }
    }
    const impressions = st.memberImpressions && typeof st.memberImpressions === 'object' ? st.memberImpressions : {};
    const names = Object.keys(impressions);
    if (names.length) {
      lines.push('【對群友的印象】');
      for (const name of names.slice(-10)) {
        const im = impressions[name] || {};
        const traits = Array.isArray(im.traits) ? im.traits : [];
        lines.push(`- ${sanitizeUntrustedText(name)}：${traits.length ? sanitizeUntrustedText(traits.join('、')) : '暫無記錄'}（互動 ${Number(im.interactionCount) || 0} 次）`);
      }
    }
    return lines.join('\n');
  }

  function appendMemoryV2(st, category, content, extra = {}) {
    if (!st) return;
    const text = redactKnownTokensOnly(String(content ?? '')).trim();
    const cat = String(category || '').trim();
    // 輕量清理：過期想法移除；超過 24h 未提起的話題移除（避免無限膨脹）。
    if (Array.isArray(st.pendingThoughts)) {
      st.pendingThoughts = st.pendingThoughts.filter((t) => t && (!t.expiresAt || Date.now() < Number(t.expiresAt)));
    }
    if (Array.isArray(st.activeTopics)) {
      st.activeTopics = st.activeTopics.filter((t) => t && (!t.lastMentionAt || Date.now() - Number(t.lastMentionAt) < 24 * 60 * 60 * 1000));
    }
    if (cat === 'activeTopic' && text) {
      if (!Array.isArray(st.activeTopics)) st.activeTopics = [];
      const existing = st.activeTopics.find((t) => t && String(t.text || '') === text);
      if (existing) {
        existing.lastMentionAt = Date.now();
        if (Array.isArray(extra.participants)) {
          const set = new Set([...(existing.participants || []), ...extra.participants.map((p) => redactKnownTokensOnly(String(p)))]);
          existing.participants = [...set].slice(0, 10);
        }
        if (extra.pendingQuestion) existing.pendingQuestion = truncateText(redactKnownTokensOnly(String(extra.pendingQuestion)), 200);
      } else {
        st.activeTopics.push({
          text: truncateText(text, 200),
          lastMentionAt: Date.now(),
          participants: Array.isArray(extra.participants) ? extra.participants.map((p) => redactKnownTokensOnly(String(p))).slice(0, 10) : [],
          pendingQuestion: redactKnownTokensOnly(String(extra.pendingQuestion || '')).slice(0, 200)
        });
      }
      if (st.activeTopics.length > 20) st.activeTopics.splice(0, st.activeTopics.length - 20);
    } else if (cat === 'pendingThought' && text) {
      if (!Array.isArray(st.pendingThoughts)) st.pendingThoughts = [];
      const existing = st.pendingThoughts.find((t) => t && String(t.text || '') === text);
      if (existing) {
        existing.createdAt = Date.now();
        existing.expiresAt = Date.now() + (Number(extra.expiresAtMs) || 2 * 60 * 60 * 1000);
        if (extra.motivation) existing.motivation = redactKnownTokensOnly(String(extra.motivation)).slice(0, 50);
      } else {
        st.pendingThoughts.push({
          text: text.slice(0, 200),
          createdAt: Date.now(),
          expiresAt: Date.now() + (Number(extra.expiresAtMs) || 2 * 60 * 60 * 1000),
          motivation: redactKnownTokensOnly(String(extra.motivation || 'curiosity')).slice(0, 50)
        });
      }
      if (st.pendingThoughts.length > 20) st.pendingThoughts.splice(0, st.pendingThoughts.length - 20);
    } else if (cat === 'memberImpression') {
      const target = String(extra.target || '').trim();
      if (!target || ['__proto__', 'constructor', 'prototype'].includes(target)) return;
      if (!st.memberImpressions || typeof st.memberImpressions !== 'object') st.memberImpressions = {};
      const old = st.memberImpressions[target] || {};
      const traits = Array.isArray(old.traits) ? old.traits.slice(0, 10) : [];
      if (text && !traits.includes(text.slice(0, 50))) traits.push(text.slice(0, 50));
      st.memberImpressions[target] = {
        traits,
        interactionCount: (Number(old.interactionCount) || 0) + 1,
        lastSeenAt: Date.now()
      };
      const impressionEntries = Object.entries(st.memberImpressions);
      if (impressionEntries.length > 50) {
        impressionEntries.sort((a, b) => (Number(a[1]?.lastSeenAt) || 0) - (Number(b[1]?.lastSeenAt) || 0));
        for (let i = 0; i < impressionEntries.length - 50; i++) {
          delete st.memberImpressions[impressionEntries[i][0]];
        }
      }
    }
    saveSocialV2State();
  }

  loadSocialV2State();
  // 操作者預寫的會話初始提示詞（與控制臺入口同樣在 main() 裡；損壞時只讀降級，不阻塞啟動）。
  loadInitialPrompts();

  function isSocialEnabled() {
    return currentMode === 'reserved' && cfg.social?.enabled !== false;
  }

  function socialState(key) {
    if (!social.states.has(key)) {
      social.states.set(key, { phase: 'idle', lastCheckAt: 0, nextCheckAt: 0, lastActiveMessageAt: 0, activeEnteredAt: 0, activeDeadlineAt: 0, activeExitAt: 0, lastAiReplyAt: 0, lastFollowUpAt: 0, probeDeadline: 0, proactiveNextCheckAt: 0 });
    }
    return social.states.get(key);
  }

  // 啟動階段的"明確與 AI 有關"：@ / 提到名字 / 必回關鍵詞 / 管理員私聊
  function isDirectAddress(textContent, event, kind) {
    if (kind !== 'group') return true;
    const lower = String(textContent ?? '').toLowerCase();
    const selfId = String(event?.self_id ?? '');
    if (selfId && lower.includes('@' + selfId)) return true;
    if (selfNickname && (lower.includes('@' + selfNickname) || lower.includes(selfNickname))) return true;
    for (const kw of (cfg.social?.mustReplyKeywords ?? [])) {
      if (lower.includes(String(kw).toLowerCase())) return true;
    }
    if (isDirectedAtAi(textContent)) return true;
    return false;
  }

  // 是否"直接針對 AI"的提問/挑戰：提到 AI 相關詞且帶疑問/比較，或對"你"開火，或追問催促
  function isDirectedAtAi(textContent) {
    const lower = String(textContent ?? '').toLowerCase();
    const aiMention = /deepseek|claude|chatgpt|gpt|大肥魚|小鯨魚|鯨魚|d指導|d老師|d師傅|深度求索|\bds\b|ai|人工智障|機器人|模型/.test(lower);
    const challenge = /強|弱|行不行|能不能|會不會|是不是|一半|水平|垃圾|廢物|白嫖|菜|不如|厲害|贏|輸|比.*強|比.*弱/.test(lower);
    const question = /[?？嗎呢吧]|怎麼|為什麼|哪|誰/.test(lower);
    if (aiMention && (question || challenge)) return true;
    // "你/您" + 疑問/比較/挑戰（放寬，避免漏掉"你有claude一半強嗎"這類直接問）
    if (/(你|您).{0,10}(嗎|呢|？|\?|怎麼|是不是|能不能|行不行|有沒有|有|沒有|比|不如|強|弱|一半|厲害|垃圾|菜|贏|輸)/.test(lower)) return true;
    if (/^(你|您)(是不是|行不行|能不能|會不會|覺得|有|沒有)/.test(lower)) return true;
    // "你是...還是... / 你是...嗎 / 你是...？"（如：你是人類還是ai、你是真人嗎）
    if (/(你|您)是[^？?。！!]{0,14}(還是|或者|嗎|麼|？|\?)/.test(lower)) return true;
    // 追問/催促：AI 沒回時的真人式催促
    if (/怎麼不說話|人呢|回我|說話啊|理我|別裝死|在不在|裝死|說話/.test(lower)) return true;
    return false;
  }

  // 活躍期批量檢測用的"必須回"判斷：不依賴 event，只認暱稱/關鍵詞/直接針對 AI 的提問
  function isMustReplyText(textContent) {
    const lower = String(textContent ?? '').toLowerCase();
    if (selfNickname && (lower.includes('@' + selfNickname) || lower.includes(selfNickname))) return true;
    for (const kw of (cfg.social?.mustReplyKeywords ?? [])) {
      if (lower.includes(String(kw).toLowerCase())) return true;
    }
    if (isDirectedAtAi(textContent)) return true;
    return false;
  }

  function appendRecentMessage(key, sender, textContent, plainText, quoteTargetIsSelf = false, isOwner = false, media = [], messageRef = '') {
    if (!social.recentMessages.has(key)) social.recentMessages.set(key, []);
    const arr = social.recentMessages.get(key);
    arr.push({
      sender,
      text: truncateText(String(textContent), 200),
      plain: truncateText(String(plainText ?? textContent), 200),
      quoteTargetIsSelf: !!quoteTargetIsSelf,
      isOwner: !!isOwner,
      media: Array.isArray(media) ? media : [],
      messageId: messageRef ? String(messageRef) : '',
      hasMedia: Array.isArray(media) && media.length > 0,
      time: Date.now()
    });
    const cap = Math.max(50, Number(cfg.social?.contextWindow ?? 15) * 2);
    while (arr.length > cap) arr.shift();
  }

  function appendSummary(key, sender, textContent, plainText, isOwner = false, media = [], messageRef = '') {
    if (!social.pendingSummaries.has(key)) {
      social.pendingSummaries.set(key, { items: [], since: Date.now() });
    }
    const entry = social.pendingSummaries.get(key);
    entry.items.push({ sender, text: truncateText(String(textContent), 200), plain: truncateText(String(plainText ?? textContent), 200), isOwner: !!isOwner, media: Array.isArray(media) ? media : [], messageId: messageRef ? String(messageRef) : '', hasMedia: Array.isArray(media) && media.length > 0, time: Date.now() });
    if (entry.items.length > 60) entry.items.shift();
  }

  function buildContextBlock(key) {
    const ctx = (social.recentMessages.get(key) ?? []).slice(-Number(cfg.social?.contextWindow ?? 15));
    return ctx.map((m) => `${m.isOwner ? '【管理員】' : ''}${sanitizeUntrustedText(m.sender)}：${sanitizeUntrustedText(m.text)}${mediaHintFor(key, m.messageId, m.media)}`).join('\n') || '（無）';
  }

  // 觸發進入活躍（啟動階段 → 活躍階段）
  function enterActive(key) {
    const now = Date.now();
    const st = socialState(key);
    st.phase = 'active';
    st.lastCheckAt = now;
    st.nextCheckAt = now + randInt(Number(cfg.social?.activeCheckMinMs ?? 20000), Number(cfg.social?.activeCheckMaxMs ?? 40000));
    st.lastActiveMessageAt = now;
    st.activeEnteredAt = now;
    st.probeDeadline = 0;
    // 從進入活躍那一刻起，隨機一個“最長活躍持續時間”；到點後主動收尾退場（當前僅群聊啟用）
    if (key.startsWith('group:') && cfg.social?.activeDurationEnabled !== false) {
      st.activeDeadlineAt = now + randInt(
        Number(cfg.social?.activeDurationMinMs ?? 15 * 60 * 1000),
        Number(cfg.social?.activeDurationMaxMs ?? 30 * 60 * 1000)
      );
    } else {
      st.activeDeadlineAt = 0;
    }
    st.activeExitAt = 0;
  }

  function cancelSocialTimers(key) {
    const timers = social.pendingTimers.get(key);
    if (!timers) return;
    for (const t of timers) clearTimeout(t);
    social.pendingTimers.delete(key);
  }

  function cancelAllSocialTimers() {
    for (const timers of social.pendingTimers.values()) {
      for (const t of timers) clearTimeout(t);
    }
    social.pendingTimers.clear();
  }

  // 離開仿真模式時清理全部社交運行時狀態，避免舊定時器/狀態殘留。
  function cleanupSocialForModeChange() {
    cancelAllSocialTimers();
    social.states.clear();
    social.recentMessages.clear();
    messageMediaStore.clear();
    social.pendingSummaries.clear();
    social.silentContext.clear();
    social.silentTurns.clear();
    social.exitingSessions.clear();
    // 拒絕仍在排隊中的 prompt，避免調用方 await 永遠掛起
    for (const [, entry] of promptQueues) {
      for (const item of entry.queue) item.reject(new Error('模式切換，已取消排隊中的投遞'));
    }
    promptQueues.clear();
  }

  function leaveActive(key) {
    cancelSocialTimers(key);
    social.states.delete(key);
    social.silentContext.delete(key);
  }

  // 活躍階段：只貼"沒給過 AI 的新消息"（上下文在會話歷史裡，不重複貼，不貼人格）
  // allowSilent=false 表示這條必須回（被 @/點名/私聊等），不提供 [SILENT] 出口。
  function buildBatchPrompt(key, newMsgs, allowSilent = true) {
    const lines = newMsgs.map((m) => `${m.isOwner ? '【管理員】' : ''}${sanitizeUntrustedText(m.sender)}：${sanitizeUntrustedText(m.text)}${mediaHintFor(key, m.messageId, m.media)}`).join('\n');
    const directionHint = lines.includes('[引用') ? `${DIRECTION_HINT}\n` : '';
    if (!allowSilent) {
      return `【新消息】\n${lines}\n\n${directionHint}請回復消息。\n${SPACE_SPLIT_HINT}`;
    }
    return `【新消息】\n${lines}\n\n${directionHint}請根據情況決定是否回覆。如果不需要回應、想潛水/不接話，請只輸出 ${SILENT_MARKER}；否則正常回復。\n${SPACE_SPLIT_HINT}`;
  }

  // 冷場試探：讓 AI 基於會話自然說一句（只給狀態背景，不注入"試探"意圖）
  function buildProbePrompt(key) {
    return `【群聊上下文】\n${buildContextBlock(key)}\n\n群裡安靜了一會兒，你可以說點什麼。如果不想說，請只輸出 ${SILENT_MARKER}。\n${SPACE_SPLIT_HINT}`;
  }

  // 活躍超時退場：讓 AI 自然地說一句收尾/潛水話，說完後安靜下來。
  // 只給“該收尾了”的暗示，不暴露橋接的計時機制。
  function buildActiveExitPrompt(key, roleHint) {
    let p = '';
    if (roleHint) p += roleHint + '\n\n';
    p += `【群聊上下文】\n${buildContextBlock(key)}\n\n你已經參與群聊有一陣子了，現在該自然地收尾/潛水了。請說一句簡短的退場話（例如“我先潛水了”“你們聊，我摸魚去了”），說完後就安靜下來，不再繼續接話。`;
    return p;
  }

  // 活躍超時判定：到達進入活躍時隨機出的最長時間後，安排一次“收尾退場”投遞，
  // 並把狀態切到 exiting（退場中），等待 AI 的退場發言完成後再回到觀望。
  function triggerActiveDurationExit(key, st, now) {
    if (!st || st.phase !== 'active') return false;
    if (!key.startsWith('group:')) return false; // 僅群聊啟用，私聊不自動退場
    if (cfg.social?.activeDurationEnabled === false) return false;
    const deadline = st.activeDeadlineAt || 0;
    if (!deadline || now < deadline) return false;
    if (st.phase === 'exiting') return true;
    st.phase = 'exiting';
    st.activeExitAt = now;
    // 先取消尚未觸發的舊回覆/補刀定時器，避免退場期間再冒出舊發言
    cancelSocialTimers(key);
    const roleHint = currentRoleHint();
    const promptText = buildActiveExitPrompt(key, roleHint);
    scheduleSocialReply(
      key, promptText,
      Number(cfg.social?.activeReplyDelayMinMs ?? 2000),
      Number(cfg.social?.activeReplyDelayMaxMs ?? 8000),
      '活躍超時退場',
      true
    );
    log(`社交模式：${key} 活躍超過時長上限，提示 AI 收尾退場`);
    return true;
  }

  // 二期：觀望階段主動開話題（第三種觸發）
  function buildProactivePrompt(key, roleHint) {
    let p = '';
    if (roleHint) p += roleHint + '\n\n';
    p += `【群聊上下文】\n${buildContextBlock(key)}\n\n群內已經長時間沒人說話了，你打算開啟一個新話題。優先結合你的人格/角色設定的興趣，其次結合群裡大家的興趣，挑一個合適的話題。可以聯網搜索一些新鮮話題來聊。如果你覺得現在不適合開口，可以只輸出 ${SILENT_MARKER}。\n${SPACE_SPLIT_HINT}`;
    return p;
  }

  // 實際的 DSH prompt 投遞（不再直接對外暴露，統一走 promptQueues 串行隊列）。
  async function deliverPromptNow(key, promptText, opts = {}) {
    if (!isSessionAllowedInCurrentMode(key)) throw new Error(`當前模式不允許會話 ${key}`);
    // Recheck queued wakes at dispatch time: no model call while paused/disabled
    // and no reserved2 prompt leaking into an ordinary chat after a mode switch.
    const wakeBlocked = () => opts.wakeReason && (currentMode !== 'reserved2' || socialV2.paused || cfg.socialV2?.enabled === false);
    const skipWake = () => {
      pendingWakeKeys.delete(key);
      disarmPendingWakeLease(key);
      return { ok: true, skipped: true };
    };
    if (wakeBlocked()) return skipWake();
    if (!dshReady) {
      const items = queued.get(key) ?? [];
      if (items.length >= QUEUE_MAX) {
        items.shift();
        log(`隊列滿（${QUEUE_MAX}），丟棄最舊消息 (${key})`);
      }
      items.push({ promptText, farewell: !!opts.farewell, silent: !!opts.silent, media: opts.media ?? [], wakeReason: opts.wakeReason });
      queued.set(key, items);
      return { ok: true, queued: true };
    }
    let sessionId;
    try {
      sessionId = await ensureSession(key);
    } catch (error) {
      if (String(error?.message ?? error).includes('會話創建期間已重置')) {
        enqueueForRetry(key, promptText, opts);
        return { ok: true, retried: true };
      }
      throw error;
    }
    let wakeState;
    let wakeToken;
    let wakeSnapshot;
    if (opts.wakeReason) {
      if (wakeBlocked()) return skipWake();
      // Build only after session creation: retries may rotate the token, and an
      // offline queue may have received more messages since this wake was queued.
      wakeState = getSocialV2State(key);
      wakeToken = wakeState.agentToken;
      promptText = buildWakePromptV2(key, opts.wakeReason);
      wakeSnapshot = buildWakeSnapshotV2(key);
      if (wakeSnapshot) {
        promptText += `\n\n【本次消息快照】\n${JSON.stringify(wakeSnapshot)}\n以上消息已提供，無需重複查詢；partial=true 時用 qq_get_unread_messages(afterSeq=readThroughSeq) 繼續讀取。先處理當前消息；回覆前如需確認後續補充，用 qq_wait_for_messages(purpose="reply") 補足短靜默，已安靜夠久會立即返回，不要先長等。收尾只確認你已處理的 readThroughSeq（本地 seq，非 QQ messageId），傳給 qq_mark_read 或 qq_set_wake_config 的 throughSeq；新到消息留待處理。`;
      }
    }
    let content = [{ type: 'text', text: withSlangContext(promptText, key) }];
    if (Array.isArray(opts.media) && opts.media.length > 0) {
      const imageParts = await resolveMediaList(opts.media);
      content = [{ type: 'text', text: withSlangContext(promptText, key) }, ...imageParts];
    }
    // 媒體解析成功後再標記退場，避免解析異常時殘留退場標記。
    if (!isCurrentSession(key, sessionId)) throw new Error('投遞前會話已重置或權限已變化');
    if (opts.farewell) social.exitingSessions.add(sessionId);
    let accepted;
    try {
      accepted = await api.sessions.prompt({ sessionId, mode: 'queue', content });
    } catch (error) {
      if (opts.farewell) social.exitingSessions.delete(sessionId);
      throw error;
    }
    if (!accepted.result.ok) {
      if (opts.farewell) social.exitingSessions.delete(sessionId);
      const errText = `${accepted.result.error.code}: ${accepted.result.error.message}`;
      const safeErrText = shouldAuditKey(key) && SENSITIVE_RE.test(errText) ? '（含敏感信息，已隱藏）' : errText;
      await reportTurnFailure(key, 'error', { message: errText }, !opts.silent);
      return { ok: false, error: safeErrText };
    }
    if (wakeSnapshot && isCurrentSession(key, sessionId)
        && socialV2.conversations.get(canonicalV2Key(key)) === wakeState
        && wakeState.agentToken === wakeToken) {
      // Acceptance grants visibility, never acknowledgement. New arrivals and
      // rejected/stale deliveries must not be cleared by an old cursor.
      noteModelMessagesV2(wakeState, [...wakeSnapshot.messages, ...wakeSnapshot.recent]);
    }
    if (accepted.result.value.command?.text && !opts.silent && currentMode !== 'reserved2') {
      if (opts.farewell) social.exitingSessions.delete(sessionId);
      await auditAndSend(key, mdToPlain(accepted.result.value.command.text));
    } else if (accepted.result.value.command?.text && opts.silent && opts.farewell) {
      social.exitingSessions.delete(sessionId);
    }
    // command=true：斜槓命令已直接回結果，調用方不要把它當成普通提問再發 ack。
    return { ok: true, command: Boolean(accepted.result.value.command) };
  }

  // 每個 QQ 會話串行投遞 DSH prompt，保證 turn 完成順序與提交順序一致，
  // 從而讓 [SILENT]、摘要靜默、退場標記都能準確匹配到自己的 turn。
  function deliverPrompt(key, promptText, opts = {}) {
    return new Promise((resolve, reject) => {
      let entry = promptQueues.get(key);
      if (!entry) {
        entry = { queue: [], running: false };
        promptQueues.set(key, entry);
      }
      entry.queue.push({ promptText, opts, resolve, reject });
      processPromptQueue(key);
    });
  }

  async function processPromptQueue(key) {
    const entry = promptQueues.get(key);
    if (!entry || entry.running) return;
    const item = entry.queue.shift();
    if (!item) {
      if (entry.queue.length === 0) promptQueues.delete(key);
      return;
    }
    entry.running = true;
    try {
      const result = await deliverPromptNow(key, item.promptText, item.opts);
      item.resolve(result);
    } catch (error) {
      item.reject(error);
    } finally {
      entry.running = false;
      if (promptQueues.get(key) === entry) {
        if (entry.queue.length) processPromptQueue(key);
        else promptQueues.delete(key);
      }
    }
  }

  function scheduleSocialReply(key, promptText, minDelay, maxDelay, label, farewell = false, media = null) {
    const delay = boundedTimerDelay(randInt(
      boundedTimerDelay(minDelay, 2000), boundedTimerDelay(maxDelay, 8000)
    ), 2000);
    log(`社交模式：${label} ${key}，延遲 ${Math.round(delay / 1000)}s 後投遞`);
    const timer = setTimeout(() => {
      const timers = social.pendingTimers.get(key);
      if (timers) {
        timers.delete(timer);
        if (timers.size === 0) social.pendingTimers.delete(key);
      }
      deliverPrompt(key, promptText, { farewell, media: media ?? [] }).catch((error) => log(`社交投遞異常 ${key}: ${error?.message ?? error}`));
    }, delay);
    const timers = social.pendingTimers.get(key) ?? new Set();
    timers.add(timer);
    social.pendingTimers.set(key, timers);
  }

  // 全局掃描：驅動觀望期主動開話題、活躍期檢測、冷場處理、試探回退
  function socialLoopTick() {
    if (!isSocialEnabled()) return;
    const now = Date.now();
    // 所有"發過消息或已有狀態"的群都參與狀態機（觀望中的群也做主動判定）
    const keys = new Set([...social.states.keys(), ...social.recentMessages.keys()]);
    for (const key of keys) {
      const st = socialState(key);
      if (st.phase === 'idle') {
        // ── 觀望階段：第三種觸發（主動開話題，僅群聊生效） ─────────────────
        if (cfg.social?.proactiveEnabled !== false && key.startsWith('group:')) {
          const arr = social.recentMessages.get(key) ?? [];
          const lastMsgTime = arr.length ? arr[arr.length - 1].time : 0;
          const idleThreshold = Number(cfg.social?.proactiveIdleThresholdMs ?? 1800000);
          if (now - lastMsgTime >= idleThreshold) {
            if (!st.proactiveNextCheckAt) {
              st.proactiveNextCheckAt = now + randInt(Number(cfg.social?.proactiveCheckMinMs ?? 2700000), Number(cfg.social?.proactiveCheckMaxMs ?? 5400000));
            }
            if (now >= st.proactiveNextCheckAt) {
              st.proactiveNextCheckAt = now + randInt(Number(cfg.social?.proactiveCheckMinMs ?? 2700000), Number(cfg.social?.proactiveCheckMaxMs ?? 5400000));
              if (Math.random() < Number(cfg.social?.proactiveProbability ?? 0.2)) {
                enterActive(key);
                const roleHint = currentRoleHint();
                const promptText = buildProactivePrompt(key, roleHint);
                scheduleSocialReply(
                  key, promptText,
                  Number(cfg.social?.activeReplyDelayMinMs ?? 2000),
                  Number(cfg.social?.activeReplyDelayMaxMs ?? 8000),
                  '主動開話題'
                );
                log(`社交模式：${key} 觀望期主動開話題，進入活躍`);
              }
            }
          }
        }
      } else if (st.phase === 'active') {
        // 活躍超時：即使群裡一直有人說話，到達隨機上限後也主動收尾退場
        if (triggerActiveDurationExit(key, st, now)) continue;
        if (now >= st.nextCheckAt) {
          const newMsgs = (social.recentMessages.get(key) ?? []).filter((m) => m.time > st.lastCheckAt);
          st.lastCheckAt = now;
          st.nextCheckAt = now + randInt(Number(cfg.social?.activeCheckMinMs ?? 20000), Number(cfg.social?.activeCheckMaxMs ?? 40000));
          if (newMsgs.length) {
            st.lastActiveMessageAt = now;
            const mustReply = key.startsWith('private:') || newMsgs.some((m) => m.quoteTargetIsSelf || isMustReplyText(m.plain ?? m.text));

            // 選擇性沉默：只對非必須回的普通閒聊生效；直接提問/點名永遠走正常回復
            if (!mustReply) {
              // 基準沉默概率；剛發過言後有人快速接話時不沉默，避免“活躍到一半突然不接”
              let skipProb = Math.min(1, Math.max(0, Number(cfg.social?.skipProbability ?? 0.3)));
              const sinceAiReply = now - (st.lastAiReplyAt || 0);
              if (sinceAiReply < 60000) skipProb = 0;
              const pressure = Math.min(0.5, newMsgs.length * 0.1);
              skipProb = Math.max(0, skipProb - pressure);
              if (Math.random() < skipProb) {
                log(`社交模式：活躍期 ${key} 跳過 ${newMsgs.length} 條普通消息（選擇性沉默，skip=${skipProb.toFixed(2)}）`);
                // 真人"看到了但沒回"：保留到 silentContext，下次投遞時一起帶給模型
                const silent = social.silentContext.get(key) ?? [];
                silent.push(...newMsgs);
                social.silentContext.set(key, silent.slice(-30));
                for (const m of newMsgs) appendSummary(key, m.sender, m.text, m.plain ?? m.text, m.isOwner, m.media ?? [], m.messageId ?? '');
                continue;
              }
            }

            // 投遞時把之前沉默但"已看到未回應"的消息一併帶給模型（真人視角：我看到過，只是當時沒接）
            const seenMsgs = social.silentContext.get(key) ?? [];
            const promptMsgs = [...seenMsgs, ...newMsgs];
            social.silentContext.delete(key);
            const promptText = buildBatchPrompt(key, promptMsgs, !mustReply);
            const batchMedia = promptMsgs.flatMap((m) => Array.isArray(m.media) ? m.media : []);
            scheduleSocialReply(
              key, promptText,
              Number(cfg.social?.activeReplyDelayMinMs ?? 2000),
              Number(cfg.social?.activeReplyDelayMaxMs ?? 8000),
              '活躍期回應',
              false,
              batchMedia
            );
            log(`社交模式：活躍期 ${key} 檢測到 ${newMsgs.length} 條新消息${seenMsgs.length ? `（含 ${seenMsgs.length} 條之前沉默的）` : ''}`);
          } else if (now - st.lastActiveMessageAt >= Number(cfg.social?.idleWindowMs ?? 180000)) {
            // 冷場：大概率回觀望；小概率讓 AI 說一句（試探群友是否還在）
            if (Math.random() < Number(cfg.social?.idleRetryProbability ?? 0.25)) {
              st.phase = 'probing';
              st.probeDeadline = now + Number(cfg.social?.idleRetryWaitMs ?? 120000);
              const promptText = buildProbePrompt(key);
              scheduleSocialReply(
                key, promptText,
                Number(cfg.social?.activeReplyDelayMinMs ?? 2000),
                Number(cfg.social?.activeReplyDelayMaxMs ?? 8000),
                '冷場試探'
              );
              log(`社交模式：${key} 冷場，AI 試探性說一句`);
            } else {
              leaveActive(key);
              log(`社交模式：${key} 冷場，回到觀望`);
            }
          }
        }
      } else if (st.phase === 'exiting') {
        // 退場中：等待 AI 的收尾發言完成後進入觀望。
        // 這裡不做任何參與/冷場判定，新消息由 handleIncoming 轉入摘要。
        // 極端兜底：超過 60 分鐘仍未完成（如 DSH 長時間離線），強制回觀望，避免狀態卡死。
        if (now - st.activeExitAt > 60 * 60 * 1000) {
          log(`社交模式：${key} 退場等待超時（60 分鐘），強制回到觀望`);
          st.phase = 'idle';
          st.activeDeadlineAt = 0;
          st.activeExitAt = 0;
          const sid = state.sessions[key];
          if (sid) social.exitingSessions.delete(sid);
        }
      } else if (st.phase === 'probing' && now > st.probeDeadline) {
        // 試探後仍無人說話 → 100% 回觀望
        leaveActive(key);
        log(`社交模式：${key} 試探無回應，回到觀望`);
      }
    }
  }

  function startSocialLoop() {
    if (social.loopTimer) clearInterval(social.loopTimer);
    social.loopTimer = setInterval(socialLoopTick, 5000);
    social.loopTimer.unref?.();
  }

  async function flushSummaries(key = null) {
    const targets = key ? (social.pendingSummaries.has(key) ? [[key, social.pendingSummaries.get(key)]] : []) : [...social.pendingSummaries.entries()];
    for (const [k, entry] of targets) {
      if (!entry.items.length) continue;
      const lines = entry.items.map((m) => `${m.isOwner ? '【管理員】' : ''}${sanitizeUntrustedText(m.sender)}：${sanitizeUntrustedText(m.text)}${mediaHintFor(k, m.messageId, m.media)}`).join('\n');
      const summaryMedia = entry.items.flatMap((m) => Array.isArray(m.media) ? m.media : []);
      let sessionId;
      try {
        sessionId = await ensureSession(k);
      } catch (error) {
        log(`摘要投餵創建會話失敗 (${k}): ${error?.message ?? error}`);
        continue;
      }
      const roleHint = currentRoleHint();
      const summaryText = `${roleHint ? roleHint + '\n\n' : ''}【群聊摘要】過去一段時間群裡發生了這些（你未逐條參與）：\n${lines}\n\n【最近對話】\n${buildContextBlock(k)}\n\n你不需要回復，只需記住這些內容，後續聊天會更自然。`;
      const silentId = Date.now() + '-' + Math.random().toString(36).slice(2, 8);
      social.silentTurns.set(sessionId, [...(social.silentTurns.get(sessionId) ?? []), { id: silentId, ts: Date.now() }]);
      const popSilent = () => {
        const arr = social.silentTurns.get(sessionId) ?? [];
        const next = arr.filter((x) => x.id !== silentId);
        if (next.length > 0) social.silentTurns.set(sessionId, next);
        else social.silentTurns.delete(sessionId);
      };
      try {
        const result = await deliverPrompt(k, summaryText, { silent: true, media: summaryMedia });
        if (result.ok) {
          log(`已投餵群聊摘要 (${k}) ${entry.items.length} 條`);
          entry.items = [];
        } else {
          popSilent();
          log(`摘要投餵被拒 (${k}): ${result.error || '未知錯誤'}`);
        }
      } catch (error) {
        popSilent();
        log(`摘要投餵失敗 (${k}): ${error?.message ?? error}`);
      }
    }
    for (const k of [...social.pendingSummaries.keys()]) {
      if (social.pendingSummaries.get(k)?.items?.length === 0) social.pendingSummaries.delete(k);
    }
  }

  // 舊寫法是 `isSocialEnabled() || cfg.social?.enabled !== false` —— 恆等於右邊那一項
  // （isSocialEnabled() 本身就蘊含 cfg.social?.enabled !== false，左側永遠不可能單獨為真），
  // 留著只會讓人誤以為"reserved 模式下才啟動循環"。這裡啟動的只是一個 5 秒心跳，
  // 每跳自己會用 isSocialEnabled() 判斷當前模式（見 socialLoopTick 第一行）；
  // 真正決定啟不啟動的只有配置裡的顯式關閉開關。
  if (cfg.social?.enabled !== false) {
    startSocialLoop();
  }

  // 當前角色扮演提示：讀 state/current-role.json + roles/<角色>.md，
  // 由橋接注入到 QQ 群消息（群友無法通過對話修改，只能由管理端寫該文件）。
  // 緩存 key 為兩個文件的 mtime，mtime 未變時直接返回，避免每次同步讀文件。
  let roleHintCache = { key: '', raw: '' };
  // 原始人格卡（按 mtime 緩存，不截斷）。
  function roleRawContent() {
    try {
      const rs = readRoleState();
      if (!rs.role) return '';
      // 讀取點也必須校驗人格名：寫入點（控制臺 /role 命令）都過 sanitizeRoleName，
      // 但 state/current-role.json 是**用戶可直接編輯**的文件。沒有這道校驗時，
      // {"role":"../../../../Users/Public/x"} 會讓 roles/ 之外的文件被讀進來並注入每一條提示詞。
      const safeName = sanitizeRoleName(rs.role);
      if (!safeName || safeName.includes('..')) return '';
      const roleFile = path.join(ROLES_DIR, safeName + '.md');
      const resolved = path.resolve(roleFile);
      if (!resolved.startsWith(path.resolve(ROLES_DIR) + path.sep)) return '';
      if (!fs.existsSync(resolved)) return '';
      const stateStat = fs.statSync(ROLE_STATE_FILE);
      const roleStat = fs.statSync(roleFile);
      // 緩存 key 必須帶上**文件名與文件大小**，不能只看 mtime：
      // ① 有些文件系統 mtime 只有秒級粒度（或時鐘回撥），同一 tick 內把角色卡重寫成新人格，
      //    兩個 mtime 完全相同 → 緩存命中 → 注入的還是舊人格，而且是每條提示詞都錯；
      //    帶上名字後，切換角色（例如 a.md → b.md）永遠不會誤命中。
      // ② 同名的原地重寫若長度變了（大多數編輯都會變），size 變化也能擊穿緩存。
      // 代價只是多幾次 stat，比"熱注入路徑上一直髮舊人格"划算得多。
      const cacheKey = `${safeName}:${stateStat.mtimeMs}:${stateStat.size}:${roleStat.mtimeMs}:${roleStat.size}`;
      if (roleHintCache.key === cacheKey) return roleHintCache.raw;
      const raw = fs.readFileSync(roleFile, 'utf8');
      roleHintCache = { key: cacheKey, raw };
      return raw;
    } catch {
      return '';
    }
  }
  // 按仿真模式取用：先用標題裡的 〔一代〕/〔二代〕 標記篩掉另一模式的專屬小節，
  // **再**按上限截斷——這樣另一模式的內容不會白白佔掉本次的注入預算。
  function roleHintForMode(mode) {
    const selected = selectRoleText(roleRawContent(), mode);
    if (!selected) return '';
    return selected.length > roleInjectMaxChars ? truncateText(selected, roleInjectMaxChars) : selected;
  }
  function currentRoleHint() {
    return roleHintForMode('v1');
  }

  // 二代仿真模式專用角色提示：去掉一代的 [SILENT] / 空格分句等狀態機指令，避免與工具協議衝突。
  // 為了不削減原角色卡內容，示例節不整體刪除，而是把“用空格分條”的示範改寫成“用逗號表示停頓”，
  // 讓二代 AI 既保留原有人格示例，又不會照抄單條消息裡的中文空格。
  function isCjkLikeChar(ch) {
    if (!ch) return false;
    const code = ch.codePointAt(0);
    return (
      (code >= 0x4E00 && code <= 0x9FFF) ||
      (code >= 0x3400 && code <= 0x4DBF) ||
      (code >= 0xF900 && code <= 0xFAFF) ||
      (code >= 0x3000 && code <= 0x303F)
    );
  }

  // 僅用於二代角色卡“回覆示例”節：把示例裡用於分條的中文空格改寫成中文逗號。
  // 空格兩側只要有一側是中文/中文標點，且另一側不是 / \ ( ) [ ] { } " ' < > | 等符號，就轉成逗號。
  // 這樣能保留示例內容，同時避免把英文/URL/斜槓周圍的空間改壞。
  function convertExampleSpacesToComma(line) {
    const chars = Array.from(String(line ?? ''));
    const NO_REPLACE = new Set(['/', '\\', '(', ')', '[', ']', '{', '}', '"', "'", '<', '>', '|', '&', '=', ':', ';', ',', '.', '。', '，', '、']);
    let out = '';
    for (let i = 0; i < chars.length; i++) {
      const ch = chars[i];
      if (ch === ' ' || ch === '\t') {
        const prev = chars[i - 1];
        const next = chars[i + 1];
        const prevCjk = !!prev && isCjkLikeChar(prev);
        const nextCjk = !!next && isCjkLikeChar(next);
        const prevBlocked = !!prev && NO_REPLACE.has(prev);
        const nextBlocked = !!next && NO_REPLACE.has(next);
        if ((prevCjk || nextCjk) && !prevBlocked && !nextBlocked) {
          out += '，';
          continue;
        }
      }
      out += ch;
    }
    return out;
  }

  // 檢測二代發送內容裡“中文之間用空格”的不自然寫法，用於給 AI 返回軟提醒。
  // 只檢測空格兩側都是中文/中文標點的情況，避免誤傷英文單詞間隔（如 DeepSeek V3）。
  function findCjkSpaceWarning(messages) {
    const bad = [];
    for (let i = 0; i < (messages || []).length; i++) {
      const chars = Array.from(String(messages[i] ?? ''));
      for (let j = 0; j < chars.length; j++) {
        const ch = chars[j];
        if (ch !== ' ' && ch !== '\t') continue;
        const prev = chars[j - 1];
        const next = chars[j + 1];
        if (prev && next && isCjkLikeChar(prev) && isCjkLikeChar(next)) {
          bad.push(i + 1);
          break;
        }
      }
    }
    if (!bad.length) return null;
    const list = [...new Set(bad)];
    const label = list.length === 1 ? `第 ${list[0]} 條` : `第 ${list.join('、')} 條`;
    return `${label}消息內部有中文空格，真人一般不這麼打；可刪掉空格用標點，或拆成數組多條。`;
  }

  // 檢測二代發送內容裡“分條斷點不自然”的情況：某條消息以逗號/頓號等非終止標點結尾，
  // 或以“的/了/嗎/呢/吧/是/在/把/被/讓/給”等通常需要接後續成分的詞結尾，下一條又緊跟中文內容，
  // 說明 AI 很可能把同一句話拆到了兩條消息裡。這裡只做軟提醒，不攔截、不改寫。
  function findSplitBoundaryWarning(messages) {
    if (!Array.isArray(messages) || messages.length <= 1) return null;
    const INCOMPLETE_TAIL_RE = /(?:的|了|嗎|呢|吧|啊|呀|嘛|是|在|把|被|讓|給|從|對|向|和|與|或|而|但|然|就|都|還|又|也|很|太|最|更|不|沒|有|這|那|哪|啥|什麼|怎麼|為什麼|因為|所以|但是|然後|我|你|他|她|它)$/;
    // 這些是常見“短句但完整”的結尾，不應因為以“的/了”等結尾就被當成半句話。
    const COMPLETE_SHORT = new Set(['好的', '行了', '算了', '知道了', '可以了', '沒事了', '走了', '睡了', '來了', '懂了', '明白了', '抱歉', '沒事', '好吧', '行吧', '算了吧', '好', '行', '嗯', '哦']);
    const bad = [];
    for (let i = 0; i < messages.length - 1; i++) {
      const prev = String(messages[i] ?? '').trim();
      const next = String(messages[i + 1] ?? '').trim();
      if (!prev || !next || COMPLETE_SHORT.has(prev)) continue;
      const nextStartsCjk = isCjkLikeChar(Array.from(next)[0]);
      const nonTerminalPunct = /[,，、；;:：]$/.test(prev);
      const incompleteTail = nextStartsCjk && prev.length >= 3 && INCOMPLETE_TAIL_RE.test(prev);
      if (nonTerminalPunct || incompleteTail) {
        bad.push(`${i + 1}、${i + 2}`);
      }
    }
    if (!bad.length) return null;
    return `第 ${bad.join('，')} 條之間像是把同一句話拆開了；如果兩條拼起來才完整，請合併成一條，或把斷點移到完整句子的邊界。`;
  }

  // ── 角色卡注入節奏 ────────────────────────────────────────────────────────
  // 每次喚醒都拼完整角色卡（常見 3~6k 字符 ≈ 2~4k token 輸入）成本很高。
  // 策略：① 角色名/卡文件變化 → 立刻全量注入並重置計數；
  //       ② 之後每 injectEveryNWakes 次喚醒注入一次全卡；
  //       ③ 其餘喚醒只給一行提醒（模型已在本會話裡看過卡，且隨時可 qq_get_prompt 複查）。
  // 計數按會話存 state/role-inject.json —— 不能塞進 getSocialV2State()：
  // social-v2.json 的持久化只寫白名單字段，自定義字段會被靜默丟棄。
  function roleCardSignature() {
    const rs = readRoleState();
    if (!rs.role) return '';
    const safeName = sanitizeRoleName(rs.role);
    if (!safeName) return '';
    try {
      const st = fs.statSync(path.join(ROLES_DIR, safeName + '.md'));
      return `${safeName}:${Math.round(st.mtimeMs)}:${st.size}`;
    } catch {
      return `${safeName}:missing`;
    }
  }

  const ROLE_INJECT_FILE = path.join(STATE_DIR, 'role-inject.json');
  let roleInjectMap = null;
  function roleInjectStore() {
    if (roleInjectMap) return roleInjectMap;
    try { roleInjectMap = JSON.parse(fs.readFileSync(ROLE_INJECT_FILE, 'utf8')) || {}; }
    catch { roleInjectMap = {}; }
    return roleInjectMap;
  }
  function saveRoleInjectStore() {
    try {
      fs.mkdirSync(STATE_DIR, { recursive: true });
      fs.writeFileSync(ROLE_INJECT_FILE, JSON.stringify(roleInjectMap ?? {}, null, 2));
    } catch {}
  }

  /**
   * 決定這次喚醒注入「全卡」還是「一行提醒」。
   * @param {string|null} key 會話 key（null = 不計數，直接全量）
   * @param {{ allowStub?: boolean, forceFull?: boolean }} opts
   * @returns {{ text: string, full: boolean }}
   */
  function roleForWake(key, { allowStub = true, forceFull = false } = {}) {
    const rs = readRoleState();
    if (!rs.role) return { text: '', full: false };
    const every = Math.max(1, Number(cfg.role?.injectEveryNWakes) || 4);
    // 簽名裡帶上**當前 DSH 會話 id**：/reset、換模式、換 preset 都會重建會話，
    // 新會話的上下文是空的，必須立刻重新全量注入 —— 只按角色卡文件簽名的話，
    // 計數器會跨會話延續，重置後前幾輪只有一行提醒、人格等於沒注入。
    const sessionTag = key ? String(state.sessions[key] ?? '') : '';
    const sig = `${roleCardSignature()}@${sessionTag}`;
    const fullText = () => currentRoleHintV2();
    let full = true;
    if (key && allowStub) {
      const store = roleInjectStore();
      const rec = store[key] && typeof store[key] === 'object' ? store[key] : { sig: '', n: 0 };
      const n = Math.max(0, Number(rec.n) || 0);
      const now = Date.now();
      // 同一次喚醒裡 buildWakePromptV2 可能被調用兩次（投遞 + 複核），
      // 8 秒內重複構建沿用上次判定，避免「每 4 輪」被消耗成「每 2 輪」。
      const dedupeMs = Number.isFinite(Number(cfg.role?.injectDedupeWindowMs)) ? Number(cfg.role.injectDedupeWindowMs) : 8000;
      const sameWake = dedupeMs > 0 && rec.lastAt && now - Number(rec.lastAt) < dedupeMs && rec.sig === sig;
      if (rec.sig !== sig) {
        rec.sig = sig;
        rec.n = 1;
        rec.lastFull = true;
        rec.lastAt = now;
        full = true;
      } else if (sameWake) {
        full = rec.lastFull === true;
      } else {
        full = forceFull || every <= 1 || n % every === 0;
        rec.n = n + 1;
        rec.lastFull = full;
        rec.lastAt = now;
      }
      store[key] = rec;
      saveRoleInjectStore();
    }
    if (!full) {
      return {
        text: `【當前角色】${rs.role}（角色卡已在本會話前面完整給過，繼續按它說話；需要回顧可調用 qq_get_prompt）`,
        full: false
      };
    }
    return { text: fullText(), full: true };
  }

  function currentRoleHintV2() {
    // 先按 〔二代〕/〔一代〕 標記篩小節；下面的逐行過濾只是給「沒標記的老卡片」兜底。
    const raw = roleHintForMode('v2');
    if (!raw) return '';
    // 一代仿真模式專用指令整行過濾，避免汙染二代工具協議。
    // 用 role-card.js 導出的那份（文件頂部已 import）：這裡原先又抄了一份同源正則，
    // 兩份"哪行算一代指令"的安全相關過濾器一旦漂移，就會出現"selectRoleText 認為是二代內容、
    // 這裡卻把一代指令漏進二代提示詞"這種只在特定角色卡上覆現的錯。
    const lines = raw.split('\n');
    const kept = [];
    let inExampleSection = false;
    for (const line of lines) {
      if (/^##\s*.*回覆示例/.test(line)) {
        inExampleSection = true;
        // 保留標題，但把“空格代表分條”的一代語義改寫成二代語義
        kept.push(line.replace(/（空格代表前後分兩條消息回答）/, '（示例中已用逗號表示停頓；想分多條請用數組）'));
        continue;
      }
      if (inExampleSection && /^##\s/.test(line)) {
        inExampleSection = false;
      }
      if (inExampleSection) {
        kept.push(convertExampleSpacesToComma(line));
      } else if (!GEN1_ROLE_LINE_RE.test(line)) {
        kept.push(line);
      }
    }
    return kept.join('\n');
  }

  // QQ 群成員名片/暱稱緩存：@ 段解析用，避免每條消息都調一次 OneBot API。
  const groupMemberNameCache = new Map(); // `groupId:userId` -> { name, ts }
  const GROUP_MEMBER_NAME_TTL_MS = 5 * 60 * 1000;
  function pruneGroupMemberNameCache() {
    const now = Date.now();
    for (const [k, v] of groupMemberNameCache) {
      if (now - v.ts > GROUP_MEMBER_NAME_TTL_MS) groupMemberNameCache.delete(k);
    }
    if (groupMemberNameCache.size > 2000) {
      const keys = [...groupMemberNameCache.keys()].slice(0, groupMemberNameCache.size - 2000);
      for (const k of keys) groupMemberNameCache.delete(k);
    }
  }
  // 群成員集合緩存：用於「拍一拍目標必須是本群成員」的校驗。
  // 不校驗的話，群友只要讓 AI 傳一個任意 QQ 號，橋接就會向網關發 group_poke，
  // 等於把機器人賬號變成任意 QQ 號的探測/騷擾工具（工具描述裡承諾了白名單約束）。
  const groupMemberIdsCache = new Map(); // groupId -> { ids:Set<string>, ts }
  const GROUP_MEMBER_IDS_TTL_MS = 60 * 1000;
  async function assertGroupMember(groupId, userId) {
    const gid = String(groupId);
    const uid = String(userId);
    let cached = groupMemberIdsCache.get(gid);
    if (!cached || Date.now() - cached.ts > GROUP_MEMBER_IDS_TTL_MS) {
      let list;
      try {
        list = await bot.getGroupMemberList(Number(gid));
      } catch (error) {
        // 失敗即拒絕（fail-closed）：寧可拍不出去，也不要繞過校驗。
        return `無法獲取群 ${gid} 的成員列表：${error?.message ?? error}`;
      }
      const members = Array.isArray(list) ? list : (list?.data ?? []);
      const ids = new Set(members.map((m) => String(m?.user_id ?? '')).filter(Boolean));
      if (!ids.size) return `群 ${gid} 的成員列表為空，無法校驗拍一拍目標`;
      cached = { ids, ts: Date.now() };
      groupMemberIdsCache.set(gid, cached);
      if (groupMemberIdsCache.size > 50) {
        for (const [k, v] of groupMemberIdsCache) {
          if (Date.now() - v.ts > 10 * 60 * 1000) groupMemberIdsCache.delete(k);
        }
      }
    }
    return cached.ids.has(uid) ? null : `QQ ${uid} 不是群 ${gid} 的成員，已拒絕拍一拍`;
  }

  async function resolveGroupMemberName(groupId, userId) {
    const key = `${String(groupId)}:${String(userId)}`;
    const hit = groupMemberNameCache.get(key);
    if (hit && Date.now() - hit.ts < GROUP_MEMBER_NAME_TTL_MS) return hit.name;
    try {
      // 優先精確查詢單個成員（快，適合單條 @）
      let name = null;
      try {
        const info = await bot.getGroupMemberInfo(Number(groupId), Number(userId));
        name = info?.card || info?.nickname || null;
      } catch {}
      if (name) {
        groupMemberNameCache.set(key, { name, ts: Date.now() });
        pruneGroupMemberNameCache();
        return name;
      }
      // 回退：拉一次整群成員列表並建立整組緩存（兼容未實現 get_group_member_info 的網關）
      const list = await bot.getGroupMemberList(Number(groupId));
      const members = Array.isArray(list) ? list : (list?.data ?? []);
      const now = Date.now();
      for (const m of members) {
        const n = m?.card || m?.nickname || null;
        if (n) groupMemberNameCache.set(`${String(groupId)}:${String(m.user_id)}`, { name: n, ts: now });
      }
      pruneGroupMemberNameCache();
      name = groupMemberNameCache.get(key)?.name ?? null;
      return name;
    } catch {
      return null;
    }
  }

  // QQ 引用/回覆解析緩存：messageId -> { sender, text, ts }，避免每條引用都調一次 OneBot API。
  const replyInfoCache = new Map(); // `kind:convId:messageId` -> { info, ts }
  const REPLY_INFO_TTL_MS = 10 * 60 * 1000;
  const REPLY_NEGATIVE_TTL_MS = 5 * 1000; // 失敗/歸屬缺失只短緩存，避免一次瞬時抖動導致長時間解析失敗
  function pruneReplyInfoCache() {
    if (replyInfoCache.size <= 1000) return;
    const now = Date.now();
    for (const [k, v] of replyInfoCache) {
      if (now - v.ts > REPLY_INFO_TTL_MS) replyInfoCache.delete(k);
    }
    if (replyInfoCache.size > 1000) {
      const oldestKey = replyInfoCache.keys().next().value;
      if (oldestKey !== undefined) replyInfoCache.delete(oldestKey);
    }
  }
  async function resolveReplyInfo(kind, convId, messageId, selfId = null) {
    pruneReplyInfoCache();
    const cacheKey = `${kind}:${String(convId)}:${String(messageId)}`;
    const hit = replyInfoCache.get(cacheKey);
    if (hit && Date.now() - hit.ts < (hit.info ? REPLY_INFO_TTL_MS : REPLY_NEGATIVE_TTL_MS)) return hit.info;
    try {
      const numericId = Number(messageId);
      if (!Number.isSafeInteger(numericId)) {
        log(`引用消息 id 超出安全整數範圍，拒絕解析: ${messageId}`);
        replyInfoCache.set(cacheKey, { info: null, ts: Date.now() });
        return null;
      }
      const raw = await bot.getMessage(numericId);
      if (!raw) {
        replyInfoCache.set(cacheKey, { info: null, ts: Date.now() });
        return null;
      }
      // 消息歸屬校驗：防止跨會話讀取其他群/私聊消息。
      // 若網關返回的 raw 對象連歸屬字段都缺失，則視為無法確認歸屬，拒絕返回內容。
      if (kind === 'group') {
        const rawGroup = raw.group_id ?? raw.groupId;
        if (rawGroup == null) {
          replyInfoCache.set(cacheKey, { info: null, ts: Date.now() });
          return null;
        }
        if (String(rawGroup) !== String(convId)) {
          replyInfoCache.set(cacheKey, { info: null, ts: Date.now() });
          return null;
        }
      } else {
        const rawUser = raw.user_id ?? raw.userId ?? raw.sender?.user_id;
        const rawGroup = raw.group_id ?? raw.groupId;
        // 私聊消息必須同時滿足：沒有群歸屬，且發送者匹配。防止用群消息 id 跨會話讀取。
        if (rawGroup != null) {
          replyInfoCache.set(cacheKey, { info: null, ts: Date.now() });
          return null;
        }
        if (rawUser == null) {
          replyInfoCache.set(cacheKey, { info: null, ts: Date.now() });
          return null;
        }
        if (String(rawUser) !== String(convId) && !(selfId != null && String(rawUser) === String(selfId))) {
          replyInfoCache.set(cacheKey, { info: null, ts: Date.now() });
          return null;
        }
      }
      const sender = raw.sender?.card || raw.sender?.nickname || String(raw.sender?.user_id ?? raw.user_id ?? '未知');
      const text = await segmentsToText(raw.message ?? [], {
        resolveAtName: kind === 'group' ? (qq) => resolveGroupMemberName(convId, qq) : null,
        includeReply: false
      });
      const senderUserId = raw.sender?.user_id ?? raw.user_id ?? null;
      const info = {
        sender: String(sender ?? ''),
        text: String(text ?? '').slice(0, 200),
        userId: senderUserId != null ? String(senderUserId) : null
      };
      replyInfoCache.set(cacheKey, { info, ts: Date.now() });
      return info;
    } catch (error) {
      log('解析引用消息失敗:', error?.message ?? error);
      replyInfoCache.set(cacheKey, { info: null, ts: Date.now() });
      return null;
    }
  }

  // 發送引用時解析目標：支持真實 QQ message_id，也支持 recentMessages 裡的 seq（自動映射到真實 messageId）。
  async function resolveReplyTargetV2(st, kind, convId, ref) {
    const refStr = String(ref ?? '').trim();
    if (!refStr) return null;
    const found = Array.isArray(st?.recentMessages) ? st.recentMessages.find((m) => m && String(m.seq) === refStr) : null;
    // 若 ref 命中本地 seq，且本地存有真實 messageId，優先按 seq 映射，避免與真實 id 衝突。
    if (found && found.messageId && String(found.messageId) !== refStr) {
      const realId = String(found.messageId);
      const realInfo = await resolveReplyInfo(kind, convId, realId);
      return {
        info: realInfo || {
          sender: String(found.sender || ''),
          text: String(found.text || found.plain || '').slice(0, 200),
          userId: null,
          messageId: realId,
          seq: found.seq
        },
        messageId: realId
      };
    }
    let info = await resolveReplyInfo(kind, convId, refStr);
    if (info) return { info, messageId: refStr };
    if (found && found.messageId) {
      const realId = String(found.messageId);
      const realInfo = await resolveReplyInfo(kind, convId, realId);
      return {
        info: realInfo || {
          sender: String(found.sender || ''),
          text: String(found.text || found.plain || '').slice(0, 200),
          userId: null,
          messageId: realId,
          seq: found.seq
        },
        messageId: realId
      };
    }
    return null;
  }

  // 判斷當前消息是否“引用/回覆了機器人自己”：若是，則橋接層也把它當作直接對 AI 說。
  async function isQuoteTargetSelf(message, kind, id, selfId) {
    if (!Array.isArray(message) || selfId == null) return false;
    for (const seg of message) {
      if (seg?.type === 'reply' && seg.data?.id != null) {
        const info = await resolveReplyInfo(kind, id, String(seg.data.id), selfId);
        if (info?.userId && String(info.userId) === String(selfId)) return true;
      }
    }
    return false;
  }

  // ── 二代仿真模式（reserved2）喚醒調度 ──────────────────────────────────
  function appendSocialV2Message(key, sender, textContent, plainContent, quoteTargetIsSelf, isOwner, messageId, media = [], userId = null, forwardIds = []) {
    const st = getSocialV2State(key);
    const recentLimit = Number(cfg.socialV2?.context?.recentLimit) || 100;
    const unreadLimit = Number(cfg.socialV2?.context?.unreadLimit) || 30;
    // ── messageId 去重（冪等入庫）────────────────────────────────────────────
    //
    // 上游健康檢查、WS 重連、OneBot 網關重試都可能把**同一條**消息再投一次。
    // 不去重時同一條會被入庫兩次：模型看到重複消息，`unread` 長度虛高，
    // 已讀水位（`lastUnreadSeq`）多走一格 —— 而水位一旦被推高就再也回不去，
    // 表現為"這條消息明明看過卻算未讀"或反之。
    //
    // 只對**有 messageId** 的消息去重（拍一拍等合成的條目 messageId 為 null，
    // 它們本來就可能連續多條內容相同，不能按內容去重）。
    // 用有界 LRU（保留最近 500 個 id）而不是無限 Set，避免長期運行無界增長。
    const msgId = messageId != null && String(messageId) !== '' ? String(messageId) : null;
    if (msgId && seenMessageIds.has(msgId)) return;
    if (msgId) {
      seenMessageIds.add(msgId);
      if (seenMessageIds.size > MAX_SEEN_MESSAGE_IDS) {
        // Set 迭代順序即插入順序：刪掉最老的若干個。
        for (const old of seenMessageIds) {
          seenMessageIds.delete(old);
          if (seenMessageIds.size <= MAX_SEEN_MESSAGE_IDS) break;
        }
      }
    }
    // 存儲層的歸一化**不能只留 kind/file/url/faceId**：reserved2 的圖片/表情工具
    // （findMessageMedia → fetchOneBotImage / fetchMediaData）只從這裡的產物取字段。
    // 丟了 emojiId/subType，fetchOneBotImage 的 isSticker 判定為假 ⇒ 市場/收藏表情會先走
    // 必然失敗的 get_image、且 emoji_id 推出的 CDN 兜底整條失效（見 extractMediaFromSegments
    // 與「部分表情 20 秒超時」的根因）；丟了 summary，模型只看到「[圖片1]」而不是「[表情:給你糖吃]」；
    // kind 被拍平還會讓 mface（市場表情）被當成普通圖片。
    const safeMedia = Array.isArray(media) ? media.map((m) => {
      const kind = m?.kind === 'face' ? 'face' : (m?.kind === 'sticker' ? 'sticker' : 'image');
      const item = { kind };
      if (m?.file) item.file = String(m.file);
      if (m?.url) item.url = String(m.url);
      if (m?.faceId) item.faceId = String(m.faceId);
      if (m?.emojiId) item.emojiId = String(m.emojiId);
      if (m?.summary) item.summary = sanitizeMediaSummary(m.summary);
      if (m?.subType) item.subType = String(m.subType);
      return item;
    }).filter((m) => (m.kind === 'face' ? !!m.faceId : !!(m.file || m.url || m.emojiId))) : [];
    const safeForwardIds = (Array.isArray(forwardIds) ? forwardIds : []).map(sanitizeForwardId).filter(Boolean);
    if (safeForwardIds.length) {
      let set = seenForwardIds.get(key);
      if (!set) {
        set = new Set();
        seenForwardIds.set(key, set);
      }
      for (const fid of safeForwardIds) set.add(fid);
      // 有界：最多保留 1000 個最近見過的 forward id
      if (set.size > 1000) {
        for (const old of set) {
          set.delete(old);
          if (set.size <= 1000) break;
        }
      }
    }
    const msg = {
      seq: (st.lastUnreadSeq || 0) + 1,
      messageId: msgId,
      sender,
      userId: userId != null ? String(userId) : null,
      text: truncateText(String(textContent), 200),
      plain: truncateText(String(plainContent ?? textContent), 200),
      tail: truncateTextTail(String(plainContent ?? textContent), 200),
      quoteTargetIsSelf: !!quoteTargetIsSelf,
      isOwner: !!isOwner,
      ownerLabel: isOwner ? `管理員（ownerQQ ${cfg.ownerQQ ?? ''}）` : '',
      isSelf: false,
      media: safeMedia,
      hasMedia: safeMedia.length > 0,
      forwardIds: safeForwardIds,
      hasForward: safeForwardIds.length > 0,
      time: Date.now()
    };
    st.lastUnreadSeq = msg.seq;
    st.lastIncomingAt = Date.now();
    st.preSleepWaitSatisfiedAt = 0; // 有新消息進來，之前的“沉睡前已等待/已觀察”作廢
    st.preSleepWaitObservedAt = 0;
    st.preSleepWaitAccumMs = 0;
    st.recentMessages.push(msg);
    if (st.recentMessages.length > recentLimit) st.recentMessages.splice(0, st.recentMessages.length - recentLimit);
    st.unread.push(msg);
    if (st.unread.length > unreadLimit) st.unread.splice(0, st.unread.length - unreadLimit);
    const lowerPlain = String(plainContent ?? textContent ?? '');
    for (const t of st.activeTopics || []) {
      if (!t || typeof t !== 'object') continue;
      const topicHit = String(t.text || '').length > 0 && lowerPlain.includes(String(t.text || '').slice(0, 10));
      const participantHit = Array.isArray(t.participants) && t.participants.some((p) => p && lowerPlain.includes(String(p)));
      if (topicHit || participantHit) t.lastMentionAt = Date.now();
    }
    saveSocialV2State();
  }

  // 二代拍一拍事件寫入最近/未讀消息流，讓 AI 能看到“誰拍了拍誰/拍了拍我”。
  function appendSocialV2Poke(key, { sender, userId, targetId, targetIsSelf, isOwner = false, groupId = null, action = '', suffix = '' }) {
    const st = getSocialV2State(key);
    const recentLimit = Number(cfg.socialV2?.context?.recentLimit) || 100;
    const unreadLimit = Number(cfg.socialV2?.context?.unreadLimit) || 30;
    const actor = String(sender || userId || '未知');
    const target = targetIsSelf ? '你' : (String(targetId || '未知'));
    const actionText = action ? String(action) : '拍了拍';
    const suffixText = suffix ? ` ${String(suffix)}` : '';
    const text = `[拍一拍] ${actor} ${actionText} ${target}${suffixText}`.slice(0, 200);
    const msg = {
      seq: (st.lastUnreadSeq || 0) + 1,
      messageId: null,
      sender: actor,
      userId: userId != null ? String(userId) : null,
      text,
      plain: text,
      tail: text,
      kind: 'poke',
      quoteTargetIsSelf: !!targetIsSelf,
      isOwner: !!isOwner,
      ownerLabel: isOwner ? `管理員（ownerQQ ${cfg.ownerQQ ?? ''}）` : '',
      isSelf: false,
      media: [],
      hasMedia: false,
      forwardIds: [],
      hasForward: false,
      poke: { targetId: targetId != null ? String(targetId) : null, targetIsSelf: !!targetIsSelf, groupId: groupId != null ? String(groupId) : null },
      time: Date.now()
    };
    st.lastUnreadSeq = msg.seq;
    st.lastIncomingAt = Date.now();
    st.preSleepWaitSatisfiedAt = 0;
    st.preSleepWaitObservedAt = 0;
    st.preSleepWaitAccumMs = 0;
    st.recentMessages.push(msg);
    if (st.recentMessages.length > recentLimit) st.recentMessages.splice(0, st.recentMessages.length - recentLimit);
    st.unread.push(msg);
    if (st.unread.length > unreadLimit) st.unread.splice(0, st.unread.length - unreadLimit);
    saveSocialV2State();
    return msg;
  }

  function recordSentMessagesV2(key, messages) {
    const st = getSocialV2State(key);
    const now = Date.now();
    const recentLimit = Number(cfg.socialV2?.context?.recentLimit) || 100;
    const list = Array.isArray(messages) ? messages : [];
    for (let i = 0; i < list.length; i++) {
      const text = redactKnownTokensOnly(String(list[i] ?? '')).slice(0, 200);
      st.recentMessages.push({
        sender: '我',
        text,
        plain: text,
        quoteTargetIsSelf: false,
        isOwner: false,
        ownerLabel: '',
        isSelf: true,
        time: now + i * 1000
      });
    }
    if (st.recentMessages.length > recentLimit) st.recentMessages.splice(0, st.recentMessages.length - recentLimit);
    // AI 實際發言/參與了，說明這輪選擇“繼續回覆”，沉睡前觀察狀態作廢；下次想睡需重新走 5 分鐘等待。
    st.preSleepWaitSatisfiedAt = 0;
    st.preSleepWaitObservedAt = 0;
    st.preSleepWaitAccumMs = 0;
    saveSocialV2State();
  }

  function readFeedbackEntries() {
    const data = readJsonSafe(FEEDBACK_FILE, []);
    return Array.isArray(data) ? data : [];
  }

  function appendFeedbackEntry(entry) {
    const safeEntry = {
      ...entry,
      ...(typeof entry?.message === 'string' ? { message: redactSensitiveText(entry.message) } : {})
    };
    const list = readFeedbackEntries();
    list.push(safeEntry);
    if (list.length > 500) list.splice(0, list.length - 500);
    atomicWriteJson(FEEDBACK_FILE, list);
  }

  function readToolLog(limit = 200) {
    try {
      const raw = fs.readFileSync(TOOL_LOG_FILE, 'utf8');
      const lines = raw.split('\n').filter(Boolean);
      const parsed = [];
      for (const line of lines.slice(-Math.max(1, Math.min(1000, Number(limit) || 200)))) {
        try { parsed.push(JSON.parse(line)); } catch {}
      }
      return parsed;
    } catch {
      return [];
    }
  }

  const appendToolLogFile = createCappedLogger(TOOL_LOG_FILE, 2000);

  function appendToolLog(entry) {
    try {
      const safeEntry = { ...entry };
      if (typeof safeEntry.error === 'string') safeEntry.error = redactSensitiveText(safeEntry.error);
      if (typeof safeEntry.args === 'string') {
        let parsed = safeEntry.args;
        let parsedOk = false;
        for (let i = 0; i < 4; i++) {
          try {
            const next = JSON.parse(parsed);
            parsed = next;
            parsedOk = true;
            if (typeof next !== 'string') break;
          } catch {
            break;
          }
        }
        if (parsedOk) {
          safeEntry.args = JSON.stringify(redactSensitive(parsed));
        } else {
          safeEntry.args = redactSensitiveText(safeEntry.args);
        }
      }
      // 用內存計數上限的追加器：不再「append 完再讀回整個文件數行數」——
      // 那個寫法在 2000 行（約 650KB）時單次要 15ms，而每次工具調用要寫兩條。
      appendToolLogFile(`${JSON.stringify(safeEntry)}\n`);
    } catch (error) {
      log('寫入工具調用日誌失敗:', error?.message ?? error);
    }
  }

  const SENSITIVE_ARG_KEYS = new Set(['token', 'authorization', 'password', 'passwd', 'secret', 'apikey', 'api_key', 'accesskey', 'access_key', 'accesstoken', 'access_token', 'cookie', 'session', 'privatekey', 'private_key', 'clientsecret', 'client_secret', 'refreshtoken', 'refresh_token', 'x-agent-token', 'x_agent_token']);
  function redactSensitive(obj) {
    if (Array.isArray(obj)) return obj.map(redactSensitive);
    if (obj && typeof obj === 'object') {
      // 用無原型對象承接，避免日誌脫敏時被 __proto__ 等鍵觸發原型鏈汙染。
      const out = Object.create(null);
      for (const [k, v] of Object.entries(obj)) {
        const key = String(k).toLowerCase();
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
        out[k] = SENSITIVE_ARG_KEYS.has(key) ? '***' : redactSensitive(v);
      }
      return out;
    }
    if (typeof obj === 'string') return redactSensitiveText(obj);
    return obj;
  }

  function sanitizeToolArgs(args) {
    if (args === undefined || args === null) return null;
    let parsed = args;
    // DSH 的 tool/call arguments 經常是 JSON 字符串（甚至雙層轉義），逐層解析後再遞歸脫敏，避免 token 明文落盤。
    for (let i = 0; i < 4; i++) {
      if (typeof parsed !== 'string') break;
      try {
        const next = JSON.parse(parsed);
        parsed = next;
        if (typeof next !== 'string') break;
      } catch {
        break;
      }
    }
    const safe = redactSensitive(parsed);
    let text;
    try { text = JSON.stringify(safe); } catch { text = String(safe); }
    if (text.length > 2000) text = truncateText(text, 2000) + '…(truncated)';
    return text;
  }

  function evaluateWakeTriggerV2(key, st, event, kind, textContent, plainContent, quoteTargetIsSelf) {
    if (kind === 'private') return 'private';
    const tr = st.wakeConfig?.triggers ?? {};
    if (tr.anyMessage) return 'anyMessage';
    if (tr.atMention) {
      const atSelf = Array.isArray(event?.message) && event.message.some((seg) => seg?.type === 'at' && String(seg.data?.qq) === String(event?.self_id ?? ''));
      if (atSelf || quoteTargetIsSelf) return 'atMention';
    }
    if (tr.nameMention && selfNickname) {
      // 用 plainContent（當前消息自己的文字）：textContent 含 `[引用 某人：原文]`，
      // 引用一條恰好提到機器人暱稱的舊消息不該算「叫了名字」（那是被動觸發的付費回合）。
      const lower = String(plainContent ?? '').toLowerCase();
      if (lower.includes('@' + selfNickname.toLowerCase()) || lower.includes(selfNickname.toLowerCase())) return 'nameMention';
    }
    if (Array.isArray(tr.keywords) && tr.keywords.length) {
      const lower = String(plainContent ?? '').toLowerCase();
      for (const kw of tr.keywords) {
        const kwStr = String(kw ?? '').toLowerCase();
        if (!kwStr) continue;
        // 短英文/數字關鍵詞（如 DS/R1）用詞邊界匹配，避免 ADS/BDSM/DSL 誤觸發。
        if (/^[a-z0-9]+$/.test(kwStr) && kwStr.length <= 4) {
          if (new RegExp(`\\b${kwStr}\\b`, 'i').test(lower)) return `keyword:${kw}`;
        } else if (lower.includes(kwStr)) {
          return `keyword:${kw}`;
        }
      }
    }
    if (tr.question && isDirectedAtAi(plainContent)) return 'question';
    if (Array.isArray(tr.speakerIds) && tr.speakerIds.length) {
      const speakerId = String(event?.user_id ?? event?.sender?.user_id ?? '');
      if (speakerId && tr.speakerIds.some((id) => String(id) === speakerId)) {
        const senderLabel = event?.sender?.card || event?.sender?.nickname || speakerId;
        return `speaker:${senderLabel}`;
      }
    }
    if (Number(tr.probability) > 0 && Math.random() < Number(tr.probability)) return 'probability';
    return null;
  }

  // Only messages actually offered to the model authorize cursor-based acknowledgement.
  // Keep this receipt in memory: after a restart the model must fetch unread again.
  function readThroughSeqV2(st, additional = []) {
    const seen = new Set(st.modelSeenSeqs || []);
    for (const msg of additional) if (Number.isSafeInteger(msg?.seq) && msg.seq > 0) seen.add(msg.seq);
    const seqs = st.unread.map((m) => m.seq).filter((seq) => Number.isSafeInteger(seq) && seq > 0);
    const lowestBuffered = seqs.length ? Math.min(...seqs) : Infinity;
    const lastUnread = Number.isSafeInteger(st.lastUnreadSeq) ? st.lastUnreadSeq : 0;
    let through = Number.isSafeInteger(st.lastReadThroughSeq) ? st.lastReadThroughSeq : 0;
    // A seq may be reached only when it was offered to the model, or when the buffer
    // no longer holds it at all (evicted by unreadLimit, so it can never be displayed
    // again). Scoping the skip to the real buffer range is what keeps this from ever
    // stepping over a still-pending message.
    const reachable = (seq) => seen.has(seq) || (seq < lowestBuffered && seq <= lastUnread);
    while (through < lastUnread && reachable(through + 1)) through += 1;
    return through;
  }

  function noteModelMessagesV2(st, messages) {
    // Bound receipts by the actual unread buffer; historical/self messages need no receipt.
    const unread = new Set(st.unread.map((m) => m.seq));
    st.modelSeenSeqs = new Set([...st.modelSeenSeqs || []].filter((seq) => unread.has(seq)));
    for (const msg of messages) {
      if (Number.isSafeInteger(msg?.seq) && msg.seq > 0 && unread.has(msg.seq)) st.modelSeenSeqs.add(msg.seq);
    }
    return readThroughSeqV2(st);
  }

  function requestedReadThroughSeqV2(st, body, isAgent) {
    if (!Object.prototype.hasOwnProperty.call(body, 'throughSeq')) return null;
    const seq = body.throughSeq;
    const max = isAgent ? readThroughSeqV2(st) : st.lastUnreadSeq;
    if (!Number.isSafeInteger(seq) || seq < 0 || seq > max || seq > st.lastUnreadSeq) {
      const error = new Error('throughSeq 必須是不超過已展示連續消息水位的非負安全整數；請先讀取未讀消息並使用返回的 readThroughSeq');
      error.statusCode = 400;
      throw error;
    }
    return seq;
  }

  function acknowledgeMessagesV2(st, throughSeq) {
    const before = st.unread.length;
    if (throughSeq === null) {
      // Compatibility for console actions and old presets; new agents pass a cursor.
      st.unread = [];
      st.lastReadThroughSeq = st.lastUnreadSeq;
    } else {
      st.unread = st.unread.filter((m) => !Number.isSafeInteger(m.seq) || m.seq > throughSeq);
      st.lastReadThroughSeq = Math.max(st.lastReadThroughSeq || 0, throughSeq);
    }
    noteModelMessagesV2(st, []);
    return before - st.unread.length;
  }

  // ── 時間觀念（沉睡後醒來最容易犯的錯） ────────────────────────────────────
  //
  // 現象（操作者報告 + 會話實證）：AI 沉睡很久後被喚醒，看到一小時前的話仍然當成"剛發的"去接，
  // 甚至搶進早已散場的話題。根因有兩層：
  //   ① 模型看到的時間是裸 epoch（`time: 1792294529471`），它根本算不出"這是 38 分鐘前"
  //      → 已由 qq-model-view.js 換成 `at`/`ago`；
  //   ② 提示詞裡**沒有任何一條規則**告訴它"舊消息不該按實時對話接"。
  // 這裡補第二層：把「現在 / 最新一條多舊 / 喚醒原因那條多舊」算好直接寫進去，並給分檔規則。
  // 閾值可調（config.json 的 socialV2.wake.staleChatMinutes / staleSilentMinutes）。
  const pad2 = (n) => (n < 10 ? `0${n}` : String(n));

  /** 本地 HH:MM（與消息 at 字段同一口徑）。 */
  function localClockText(ms) {
    const d = new Date(Number(ms));
    if (!Number.isFinite(d.getTime())) return '';
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }

  function timeSenseCfg() {
    const wake = cfg.socialV2?.wake ?? {};
    const boundedMin = (value, fallback, min, max) => {
      const n = Number(value);
      return Number.isFinite(n) && n >= min ? Math.min(max, Math.round(n)) : fallback;
    };
    const chatMin = boundedMin(wake.staleChatMinutes, 10, 1, 600);
    // 「默認不回」必須不早於「不算實時對話」，否則兩檔規則會互相打架。
    const silentMin = Math.max(chatMin, boundedMin(wake.staleSilentMinutes, 120, 5, 2880));
    return { chatMin, silentMin };
  }

  /** 喚醒原因裡帶的本地 seq（形如 `atMention@seq194`），沒有就 null。 */
  function wakeReasonSeq(reason) {
    const match = /@seq(\d+)$/.exec(String(reason ?? '').trim());
    if (!match) return null;
    const seq = Number(match[1]);
    return Number.isSafeInteger(seq) && seq > 0 ? seq : null;
  }

  function findV2MessageBySeq(st, seq) {
    if (!st || !Number.isSafeInteger(seq)) return null;
    for (const list of [st.unread, st.recentMessages]) {
      const hit = (Array.isArray(list) ? list : []).find((m) => m && m.seq === seq);
      if (hit) return hit;
    }
    return null;
  }

  /**
   * 【時間感】規則塊。沒有可判斷的消息時返回空串（引導/定時喚醒不必背這段）。
   *
   * 注意閾值必須和 §timeSenseCfg 一致，否則模型會看到自相矛盾的兩檔。
   */
  function buildTimeSenseLine(st) {
    const now = Date.now();
    const newest = [...(Array.isArray(st.unread) ? st.unread : [])].reverse().find((m) => m && !m.isSelf)
      || [...(Array.isArray(st.recentMessages) ? st.recentMessages : [])].reverse().find((m) => m && !m.isSelf)
      || null;
    if (!newest) return '';
    const ageText = describeAge(newest.time, now);
    if (!ageText) return '';
    const { chatMin, silentMin } = timeSenseCfg();
    const sender = String(newest.sender || '未知');
    const ageMin = Math.max(0, Math.floor((now - Number(newest.time)) / 60000));
    const staleNow = ageMin >= chatMin;
    const tooOld = ageMin >= silentMin;
    const lines = [
      `【時間感：先看消息多舊，再決定怎麼開口】現在 ${localClockText(now)}；最新一條來自「${sender}」，是 ${ageText} 之前發的（${localClockText(newest.time)}）。`,
      '- 消息裡的 at 是本地時間、ago 是距現在多久；開口前先確認最新那條的 ago，不要憑感覺當成"剛剛"。',
      `- ${chatMin} 分鐘以內：正常接，當實時對話。`
    ];
    // 中間檔只在兩檔閾值真的分開時才寫：silentMin === chatMin 時寫「60～60 分鐘」是自相矛盾的廢話。
    if (silentMin > chatMin) {
      lines.push(`- ${chatMin}～${silentMin} 分鐘：可以接，但別用"剛""哈哈哈剛看到"這類實時語氣；先確認這個話題還在不在、對方還在不在。`);
    }
    lines.push(`- 超過 ${silentMin} 分鐘：默認不回，直接 qq_mark_read 收尾；只有當那條明確是找你/提問你、而且回答現在仍然有用時才回，並且開頭要帶時間感（"這條我才看到""過了挺久才看到"）。`);
    if (staleNow) {
      lines.push(`⚠️ 本次屬於「舊賬」：最新消息已經是 ${ageText} 前，${tooOld ? `超過 ${silentMin} 分鐘` : `超過 ${chatMin} 分鐘`}。不要用秒回語氣，也不要把別人的舊話題當現在的事接。`);
    }
    return `${lines.join('\n')}\n\n`;
  }

  function buildWakeSnapshotV2(key) {
    const context = cfg.socialV2?.context ?? {};
    if (context.inlineWakeMessages === false || (!v2ToolEnabled('getUnread') && !v2ToolEnabled('getRecent'))) return null;
    const st = getSocialV2State(key);
    const bounded = (name, fallback, min, max) => {
      const value = Number(context[name] ?? fallback);
      return Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : fallback;
    };
    const maxChars = bounded('wakeMaxChars', 6000, 500, 20000);
    const maxUnread = bounded('wakeMessageLimit', 12, 1, 100);
    const maxRecent = bounded('wakeRecentLimit', 4, 0, 20);
    // 一次快照只取一次 now：同一批消息的 ago 必須彼此可比。
    const now = Date.now();
    const newestIncoming = [...(Array.isArray(st.unread) ? st.unread : [])].reverse()
      .find((m) => m && !m.isSelf) || null;
    const newestAgo = newestIncoming ? describeAge(newestIncoming.time, now) : '';
    const packet = {
      messages: [],
      recent: [],
      // now / newestAgo 讓模型不必自己換算：最新一條多舊，直接寫在快照頭上。
      now: localClockText(now),
      ...(newestAgo ? { newestAgo } : {}),
      unreadCount: st.unread.length,
      includedUnreadCount: 0,
      readThroughSeq: readThroughSeqV2(st),
      partial: st.unread.length > 0
    };
    const tryAdd = (field, msg) => {
      const previousThrough = packet.readThroughSeq;
      packet[field].push(compactModelMessage(msg, { now }));
      packet.includedUnreadCount = packet.messages.length;
      packet.readThroughSeq = readThroughSeqV2(st, [...packet.messages, ...packet.recent]);
      packet.partial = packet.messages.length < st.unread.length;
      if (JSON.stringify(packet).length <= maxChars) return true;
      packet[field].pop();
      packet.includedUnreadCount = packet.messages.length;
      packet.readThroughSeq = previousThrough;
      packet.partial = packet.messages.length < st.unread.length;
      return false;
    };
    if (v2ToolEnabled('getUnread')) {
      // Oldest unread first: a budget cutoff must not silently acknowledge unseen messages.
      for (const msg of st.unread.slice(0, maxUnread)) if (!tryAdd('messages', msg)) break;
    }
    if (v2ToolEnabled('getRecent') && maxRecent > 0) {
      const unread = new Set(st.unread.map((m) => m.seq));
      const recent = st.recentMessages.filter((m) => !Number.isSafeInteger(m.seq) || !unread.has(m.seq)).slice(-maxRecent);
      for (const msg of recent.reverse()) if (!tryAdd('recent', msg)) break;
      packet.recent.reverse();
    }
    return packet;
  }

  function replyTimingV2(st) {
    const minimum = Number(cfg.socialV2?.wait?.minQuietAfterNewMs);
    const minQuietMs = Number.isFinite(minimum) ? Math.max(0, minimum) : 10000;
    const maxQuietMs = Math.max(minQuietMs, Math.min(120000, Number(cfg.socialV2?.wait?.maxMs) || 600000));
    const quietMs = Math.min(maxQuietMs, Math.max(minQuietMs, Math.round(suggestQuietMsV2(st)) || 0));
    const value = Number(st.lastIncomingAt);
    const elapsedMs = Number.isFinite(value) && value > 0 ? Math.max(0, Date.now() - value) : 0;
    return { purpose: 'reply', quietMs, remainingQuietMs: Math.max(0, quietMs - elapsedMs) };
  }

  // 機器人自己的身份（暱稱 + QQ 號）。**必須顯式寫進 prompt**：
  // agent 能看到的消息裡只有 "@樰" 這串文本，沒人告訴它"樰"就是它自己，於是它會把
  // @自己 當成 @別人、已讀不回（issue #29）。群名片可能與暱稱不同，但 at/引用段裡
  // 帶的是 QQ 號，所以兩條都給。
  function selfIdentityTextV2() {
    const name = String(selfDisplayName || '').trim();
    const id = String(selfUserId || '').trim();
    if (!name && !id) return '';
    const label = name ? `「${name}」` : '（暱稱未取到）';
    const idText = id ? `（QQ ${id}）` : '';
    const callBits = name
      ? `消息裡出現「@${name}」、有人叫「${name}」、或引用你的消息，指的都是你 —— 不要當成別人`
      : '被 @、被叫到你的暱稱、或引用你的消息，指的都是你 —— 不要當成別人';
    return `【你的身份】你在 QQ 上的暱稱是${label}${idText}。${callBits}；群名片可能與暱稱不同，at/引用段裡帶${id ? ` ${id} ` : '你的 QQ 號'}就是在叫你。\n\n`;
  }

  function buildWakePromptV2(key, reason) {
    const roleState = readRoleState();
    // 角色卡按 injectEveryNWakes 的節奏注入：首次/換卡後全量，其餘只給一行提醒。
    // 早期實現只給「角色名 + 請自行調用 qq_get_prompt」，實測模型幾乎不會去調，人格卡等於沒生效。
    const rolePick = roleForWake(key);
    if (roleState.role) {
      log(`[role] 喚醒提示詞：${rolePick.full ? `全量角色卡（${rolePick.text.length} 字符）` : '一行提醒'}「${roleState.role}」`);
    }
    const roleLine = roleState.role
      ? (rolePick.full
        ? `【當前角色】${roleState.role}\n【角色卡 —— 以下是你的設定，必須按它說話，不要複述這份卡】\n${rolePick.text || '（角色卡為空，按仿真提示詞行動）'}\n【角色卡結束】\n\n`
        : `${rolePick.text}\n\n`)
      : '';
    const identityLine = selfIdentityTextV2();
    const st = getSocialV2State(key);
    const tokenLine = `【會話令牌】${st.agentToken}（調用二代狀態工具時請在參數中帶上此令牌）\n\n`;
    const memoryText = formatMemoryV2(st);
    const memoryLine = memoryText ? `${memoryText}\n\n` : '';
    // 注意：黑話表不在這裡注入，deliverPromptNow 的 withSlangContext 會統一注入，
    // 避免喚醒 prompt 出現兩份黑話表。
    const participationText = formatParticipationV2(st);
    const participationLine = participationText ? `${participationText}\n\n` : '';
    const antiAiLine = '【反AI味】你不是客服：不用有求必應，可以裝傻、已讀亂回、拒絕推薦；少用“一絕/真管用/保證/絕對”這類詞。\n\n';
    const stickerCfg = cfg.socialV2?.sticker ?? {};
    const stickerLine = stickerCfg.enabled !== false && stickerCfg.includeInPrompt !== false
      ? `${buildStickerStrategyHint()}\n${buildStickerContext(stickerEntries, stickerCfg.promptMaxStickers ?? 8, key)}\n\n`
      : '';
    const preSleepMs = Math.max(0, Number(cfg.socialV2?.wake?.preSleepWaitMs) || 300000);
    const proactiveLine = '【積極性】不要習慣性潛水：群裡有你能接的話題就主動參與，偶爾插一句別人的話題也很正常；只有確實沒話可說、對方已明確結束、或長時間沒人說話時才潛水。\n\n';
    const replyTiming = replyTimingV2(st);
    const replyLine = `【首回覆節奏】先處理已有消息，完整的問題及時回答。需要確認對方是否繼續補充時，用 qq_wait_for_messages(purpose="reply", quietMs=${replyTiming.quietMs})；從最後來信計時，合批和讀提示詞的耗時也算，目前還差約 ${Math.ceil(replyTiming.remainingQuietMs / 1000)} 秒靜默。已安靜夠久可直接回，工具也會立即返回並補上思考期間的新消息。只有明確沒說完、你確實要等下文時，才用普通 messages 長等待。\n\n`;
    const privateLine = key.startsWith('private:')
      ? '【私聊強制回覆】這是私聊，對方只和你說話，不存在“群聊插不上話”的情況。本輪你必須至少回覆一條消息（優先用 qq_send_message / qq_reply，沒有工具時直接輸出文本，橋接也會轉發）。不要用 qq_mark_read 或 qq_set_wake_config 沉默收尾，也不要輸出 [SILENT]。\n\n'
      : '';
    const preSleepLine = `【沉睡前強制等待】這是決定潛水收尾時的步驟，不是首回覆的前置條件。除非對方明確說“不聊了/晚安/下了/拜拜”等結束語，否則每次設置潛水/下一次喚醒前，必須先調用 qq_wait_for_messages(timeoutMs=${preSleepMs}) 完成一次沉睡前觀察；回覆前 purpose="reply" 的短靜默不能代替這次完整觀察。若 ${Math.round(preSleepMs / 60000)} 分鐘內沒人說話，返回 preSleepWaitSatisfied=true，可以設置下一次喚醒並沉睡；若期間有人發新消息，先查看返回的 newMessages——判斷不需要你參與就可以直接沉睡，若你選擇參與回覆，則下次想睡時需要重新等待觀察窗口。【不要靠猜】：等待返回裡的 canSleepNow/hint 就是閘門的判斷結果——canSleepNow=true 立刻收尾（mark_read 或 set_wake_config）；false 時按 hint 給出的 timeoutMs 一次等滿，別用更短的 timeoutMs 去湊（更短的等待不算觀察，只會白等一輪）。\n\n`;
    const lastMsg = [...(Array.isArray(st.recentMessages) ? st.recentMessages : [])].reverse().find((m) => m && !m.isSelf);
    const lastAiMin = st.lastAiReplyAt ? Math.max(0, Math.round((Date.now() - Number(st.lastAiReplyAt)) / 60000)) : null;
    const statusBits = [`未讀 ${(st.unread || []).length} 條`];
    if (lastMsg) {
      const lastAgo = describeAge(lastMsg.time, Date.now());
      statusBits.push(`最近一條來自 ${sanitizeUntrustedText(lastMsg.sender || '未知')}${lastAgo ? `（${lastAgo} 前）` : ''}：${sanitizeUntrustedText(String(lastMsg.text || lastMsg.plain || '')).slice(0, 30)}`);
    }
    if (lastMsg && looksLikeUnfinished(String(lastMsg.tail || lastMsg.plain || lastMsg.text || ''))) statusBits.push('對方可能沒說完');
    if (lastAiMin != null) statusBits.push(`你上次發言 ${lastAiMin} 分鐘前`);
    const statusLine = `【此刻狀態】${statusBits.join('；')}\n\n`;
    const wc = st.wakeConfig || {};
    const wcTr = wc.triggers || {};
    const wcMode = wc.mode === 'active' ? '活躍' : '潛水';
    const wcTime = wc.infinite ? '無限' : (wc.sleepUntil && Number.isFinite(Date.parse(wc.sleepUntil)) ? `有限至 ${new Date(wc.sleepUntil).toLocaleString()}` : '未設時間');
    const wcTriggers = [];
    if (wcTr.atMention) wcTriggers.push('@');
    if (wcTr.nameMention) wcTriggers.push('名字');
    if (Array.isArray(wcTr.keywords) && wcTr.keywords.length) wcTriggers.push('關鍵詞');
    if (wcTr.question) wcTriggers.push('提問');
    if (wcTr.poke) wcTriggers.push('拍一拍');
    if (Array.isArray(wcTr.speakerIds) && wcTr.speakerIds.length) wcTriggers.push(`指定成員(${wcTr.speakerIds.length}:${wcTr.speakerIds.join(',')})`);
    if (wcTr.anyMessage) wcTriggers.push('任意消息');
    if (Number(wcTr.probability) > 0) wcTriggers.push(`概率${wcTr.probability}`);
    const wakeLine = `【當前喚醒】${wcMode}，${wcTime}${wcTriggers.length ? `；觸發：${wcTriggers.join('/')}` : ''}\n\n`;
    // 操作者預寫的「初始提示詞」（圈子主題/群內氛圍等）：**只在首次喚醒**注入。
    // 放在最前面幾段（角色/令牌之後）而不是末尾，是為了讓它在長 prompt 裡足夠顯眼；
    // 後續喚醒不再帶它 —— 那時它已經在這條 DSH 會話的上下文裡了。
    const initialPromptText = reason === 'bootstrap' ? formatInitialPromptV2(key) : '';
    const initialPromptLine = initialPromptText ? `${initialPromptText}\n\n` : '';
    // 時間感放在 base 的最末尾：緊接著就是【喚醒】原因與行動指令，位置最顯眼。
    const timeSenseLine = buildTimeSenseLine(st);
    const base = roleLine + identityLine + tokenLine + privateLine + initialPromptLine + antiAiLine + proactiveLine + stickerLine + replyLine + statusLine + wakeLine + memoryLine + participationLine + preSleepLine + timeSenseLine;
    // 喚醒原因裡的那條消息本身多舊：`atMention@seq194` 這種形態能反查到原消息。
    const triggeredSeq = wakeReasonSeq(reason);
    const triggeredMsg = triggeredSeq ? findV2MessageBySeq(st, triggeredSeq) : null;
    const triggeredAgo = triggeredMsg ? describeAge(triggeredMsg.time, Date.now()) : '';
    const triggeredLine = triggeredAgo ? `（觸發這條是 ${triggeredAgo} 前發的${triggeredMsg?.sender ? `，來自「${triggeredMsg.sender}」` : ''}，不是剛剛）` : '';
    if (reason === 'bootstrap') {
      return `${base}【引導喚醒】你已接入 QQ 會話 ${key}。\n當前是二代仿真模式：你的文本輸出不會自動發送到 QQ，所有發言必須通過工具完成。\n請先調用 qq_get_prompt 查看角色、推薦值、可用工具和狀態；有待回應的消息先按首回覆節奏處理，最後才用 qq_set_wake_config 設置你希望如何被喚醒。`;
    }
    if (reason === 'timeout') {
      return `${base}【喚醒】${key}\n原因：你設置的有限潛水時間已到；在你規定的時間內沒有任何一項條件被觸發，只是因為時間到了所以你被喚醒。\n你可以查看消息，或繼續設置新的喚醒條件。`;
    }
    if (reason === 'replyCheck') {
      return `${base}【回覆檢查】${key}\n原因：你剛剛發送過消息，現在回來檢查是否有人回覆。\n已有回覆時先看消息，需要短靜默就用 qq_wait_for_messages(purpose="reply") 判斷對方是否說完；如果沒人回你，不用硬補一句，但也不要立刻潛水——先調用 qq_wait_for_messages(timeoutMs=${preSleepMs}) 完成沉睡前觀察：沒人說話可收尾；有人說話則查看 newMessages，不需要你參與也可直接收尾（qq_mark_read 或 qq_set_wake_config）。`;
    }
    if (reason === 'proactiveCheck') {
      return `${base}【主動機會】${key}\n原因：群裡已經安靜了一段時間，這是一次你可以主動冒泡的機會。\n優先主動開個話題、追問上次沒聊完的事、分享一個剛想到的想法；如果一時想不到，可以用 mcp__web-search-safe__web_search 搜一下當前熱點/時事/網絡熱梗，再結合記憶裡的群友興趣挑一個自然角度。只要內容自然，就大膽開口；如果實在沒話想說，再安靜收尾（qq_mark_read 或 qq_set_wake_config）。`;
    }
    if (reason === 'poke') {
      return `${base}【喚醒】${key}\n原因：有人拍了一拍（可能拍了你，也可能拍了別人）。\n先看未讀/最近消息裡的 [拍一拍] 事件：如果是拍你，可以自然回應一句，也可以用 qq_send_poke 回一個拍一拍；如果是拍別人，覺得有趣也可以接梗。除了回應，偶爾也可以主動戳一下正在聊的人/熟人，像真人手賤/提醒/逗一下，但別頻繁。不想接就安靜收尾（qq_mark_read 或 qq_set_wake_config）。`;
    }
    return `${base}【喚醒】${key}\n原因：${reason}${triggeredLine}\n【行動前】先判斷：群裡在聊什麼？熱鬧還是冷清？有沒有人直接找你？對方說完了嗎？你有沒有真正想說的？\n如果群聊正熱但沒人叫你，可以插一句有趣的/相關的，插不上再看情況潛水；不要一上來就划走。\n【引用：只在必要時用】只有你這條消息指向的人或消息並非最新一條別人的消息，或者你連續的幾句話中不同消息指代的是不同的消息或人時，才用 qq_reply 或 qq_send_message 的 replyToMessageId 指向具體那條；其他情況不要引用，別讓對方猜。\n你可以調用工具查看未讀消息、人設、狀態，自行決定是否發言；決定潛水前必須按上面的【沉睡前強制等待】先等夠觀察窗口。`;
  }

  function buildWakeReminderPromptV2(key) {
    const roleState = readRoleState();
    // 同一回合內的收尾提醒：剛看過的卡不必再來一遍。
    const roleLine = roleState.role
      ? `【當前角色】${roleState.role}（繼續按角色卡說話）\n\n`
      : '';
    const identityLine = selfIdentityTextV2();
    const st = getSocialV2State(key);
    const tokenLine = `【會話令牌】${st.agentToken}（調用二代狀態工具時請在參數中帶上此令牌）\n\n`;
    const preSleepMs = Math.max(0, Number(cfg.socialV2?.wake?.preSleepWaitMs) || 300000);
    return `${roleLine}${identityLine}${tokenLine}【提醒】你還沒有完成回合收尾。請調用 qq_set_wake_config 設置下一次喚醒條件（例如繼續潛水多久、@/名字/關鍵詞/提問/概率/指定成員等），或者調用 qq_mark_read 表示你看過且決定不接。這是為了防止你忘記收尾後進入“永眠”。注意：設置潛水前先用 qq_wait_for_messages(timeoutMs=${preSleepMs}) 完成沉睡前觀察；等待期間有人說話時查看 newMessages，判斷不需要你參與即可收尾。`;
  }

  async function sendWakePromptV2(key, reason) {
    if (cfg.socialV2?.enabled === false) return;
    if (currentMode !== 'reserved2' || socialV2.paused) return;
    if (!isSessionAllowedInCurrentMode(key)) {
      log(`[reserved2] 跳過喚醒 ${key}（${reason}）：會話已不在當前模式允許範圍內`);
      return;
    }
    const st = getSocialV2State(key);
    // 防重入：如果該會話已經有一個 DSH turn 在進行中（AI 正在思考/調用工具），
    // 或已有排隊/在途 prompt，則不再投遞新的候選喚醒，避免“思維鏈進行中又塞入一個 question 喚醒”。
    if (isConversationBusyV2(key, st)) {
      if (!Array.isArray(st.pendingWakeReasons)) st.pendingWakeReasons = [];
      const seq = st.lastUnreadSeq || 0;
      if (!st.pendingWakeReasons.some((r) => r && r.reason === reason && r.seq === seq)) {
        st.pendingWakeReasons.push({ reason, seq });
        // 有界隊列：最多保留 20 條，防止消息洪峰下無限增長。
        if (st.pendingWakeReasons.length > 20) st.pendingWakeReasons.splice(0, st.pendingWakeReasons.length - 20);
      }
      log(`[reserved2] 會話繁忙，暫存喚醒原因 ${key}（${reason}@seq${seq}，原因=${busyReasonV2(key, st)}）`);
      return;
    }
    // 喚醒頻率硬限制：超限則**延後重試**，不能直接丟棄。直接 return 的後果：
    //   · timeout 喚醒時 setupSleepTimerV2 已經清空 sleepTimer，丟棄後這個會話會停在
    //     「infinite=false、sleepUntil 已過期、沒有任何定時器」的靜默態，除非重啟或
    //     主動機會兜底（默認 30~90 分鐘）才可能恢復；
    //   · @/提問被丟棄則要等下一條消息才可能再喚醒。
    // 重試仍然遵守限頻（等到窗口騰出位置），只是把「這一槍」補回來。
    const now = Date.now();
    const maxPerMinute = Number(cfg.socialV2?.wake?.maxWakePerMinute) || 0;
    const maxPerHour = Number(cfg.socialV2?.wake?.maxWakePerHour) || 0;
    const recentMinute = (st.wakeTimes || []).filter((t) => now - t < 60000).length;
    const recentHour = (st.wakeTimes || []).filter((t) => now - t < 3600000).length;
    if ((maxPerMinute > 0 && recentMinute >= maxPerMinute) || (maxPerHour > 0 && recentHour >= maxPerHour)) {
      let retryAfterMs = 0;
      if (maxPerMinute > 0 && recentMinute >= maxPerMinute) {
        const times = (st.wakeTimes || []).filter((t) => now - t < 60000).sort((a, b) => a - b);
        if (times.length) retryAfterMs = Math.max(retryAfterMs, 60000 - (now - times[0]) + 500);
      }
      if (maxPerHour > 0 && recentHour >= maxPerHour) {
        const times = (st.wakeTimes || []).filter((t) => now - t < 3600000).sort((a, b) => a - b);
        if (times.length) retryAfterMs = Math.max(retryAfterMs, 3600000 - (now - times[0]) + 500);
      }
      // 每次只等一小段（最長 60s）：小時級限頻不會一次性睡滿一小時而錯過中途可用的窗口。
      const waitMs = Math.min(60000, Math.max(1000, Math.round(retryAfterMs) || 5000));
      if (!st.rateLimitRetryTimer) {
        st.rateLimitRetryTimer = setTimeout(() => {
          st.rateLimitRetryTimer = null;
          // 消息類原因在重試前再確認一次：等待窗口裡消息可能已被別的回合處理掉，
          // 沒必要為一條已經處理過的消息再喚醒一次（定時器類原因與未讀無關，不檢查）。
          if (!isTimerWakeReason(reason) && !isDirectedWakeReason(reason) && !(Array.isArray(st.unread) && st.unread.length > 0)) {
            log(`[reserved2] 限頻重試前發現未讀已清空，跳過 ${key}（${reason}）`);
            return;
          }
          void sendWakePromptV2(key, reason).catch((error) => log(`[reserved2] 限頻重試喚醒異常 ${key}:`, error?.message ?? error));
        }, waitMs);
        st.rateLimitRetryTimer.unref?.();
      }
      log(`[reserved2] 喚醒頻率超限，${Math.round(waitMs / 1000)}s 後重試 ${key}（${reason}）`);
      return;
    }
    // Only a real new wake resets observation; skipped/busy candidates must
    // preserve the current turn's progress through its required wait window.
    if (st.rateLimitRetryTimer) {
      clearTimeout(st.rateLimitRetryTimer);
      st.rateLimitRetryTimer = null;
    }
    st.preSleepWaitSatisfiedAt = 0;
    st.preSleepWaitObservedAt = 0;
    st.preSleepWaitAccumMs = 0;
    cancelReplyCheckV2(key); // 本次喚醒已接管，清理仍在排隊的回覆檢查
    const wakeTime = now;
    st.wakeTimes.push(wakeTime);
    if (st.wakeTimes.length > 200) st.wakeTimes = st.wakeTimes.slice(-200);
    // 無論提前喚醒還是超時喚醒，都清理有限潛水定時器與 sleepUntil，避免狀態殘留/重複喚醒
    const prevSleepUntil = st.wakeConfig.sleepUntil;
    const hadFiniteSleep = !st.wakeConfig.infinite && !!prevSleepUntil && Number.isFinite(Date.parse(prevSleepUntil));
    if (st.sleepTimer) {
      clearTimeout(st.sleepTimer);
      st.sleepTimer = null;
    }
    st.wakeConfig.sleepUntil = null;
    st.wakeConfig.lastWakeAt = now;
    st.wakeConfig.wakeCount = (st.wakeConfig.wakeCount || 0) + 1;
    st.lastWakeReason = reason;
    saveSocialV2State();
    const promptText = buildWakePromptV2(key, reason);
    log(`[reserved2] 喚醒 ${key}（${reason}）`);
    const rollbackWakeTime = () => {
      const idx = st.wakeTimes.lastIndexOf(wakeTime);
      if (idx >= 0) st.wakeTimes.splice(idx, 1);
      saveSocialV2State();
    };
    try {
      pendingWakeKeys.add(key);
      armPendingWakeLease(key);
      const result = await deliverPrompt(key, promptText, { wakeReason: reason });
      const restoreFiniteSleep = () => {
        if (hadFiniteSleep) {
          st.wakeConfig.sleepUntil = prevSleepUntil;
          st.wakeConfig.infinite = false;
          saveSocialV2State();
          setupSleepTimerV2(key);
        }
      };
      if (result && result.ok === false) {
        pendingWakeKeys.delete(key);
        disarmPendingWakeLease(key);
        rollbackWakeTime();
        restoreFiniteSleep();
        log(`[reserved2] 喚醒投遞被拒 ${key}: ${result.error || '未知錯誤'}`);
      } else if (result && result.queued === true) {
        // 入隊而非真正在途：保留 pendingWakeKeys，等 DSH 恢復後真正投遞的 turn/end 再觸發收尾保護；
        // 不能在這裡刪除，否則補投的喚醒回合會丟失“未設置喚醒配置”的安全兜底。
        log(`[reserved2] 喚醒已入隊 ${key}（${reason}），等待 DSH 恢復後補投`);
      }
    } catch (error) {
      pendingWakeKeys.delete(key);
      disarmPendingWakeLease(key);
      rollbackWakeTime();
      if (hadFiniteSleep) {
        st.wakeConfig.sleepUntil = prevSleepUntil;
        st.wakeConfig.infinite = false;
        saveSocialV2State();
        setupSleepTimerV2(key);
      }
      log(`[reserved2] 喚醒投遞失敗 ${key}: ${error?.message ?? error}`);
    }
  }

  function cancelReplyCheckV2(key) {
    const st = socialV2.conversations.get(key);
    if (!st || !st.replyCheckTimer) return;
    clearTimeout(st.replyCheckTimer);
    st.replyCheckTimer = null;
  }

  function scheduleReplyCheckV2(key) {
    if (cfg.socialV2?.enabled === false) return;
    if (socialV2.paused || currentMode !== 'reserved2') return;
    const st = getSocialV2State(key);
    // 已有真實喚醒/有限睡眠/回覆檢查在排隊時不再重複安排，避免 AI 被連環喚醒。
    if (st.pendingWakeTimer || st.sleepTimer || st.replyCheckTimer) return;
    let delay = boundedTimerDelay(Number(cfg.socialV2?.autoReplyCheckMs) || 30000, 30000, 1000);
    const recent = Array.isArray(st.recentMessages) ? st.recentMessages : [];
    const recentSelf = recent.filter((m) => m && m.isSelf && Date.now() - Number(m.time || 0) < 15000);
    const askedQuestion = recentSelf.some((m) => /[?？嗎呢怎麼有沒有能不能]/.test(String(m.text || m.plain || '')));
    if (askedQuestion) delay = Math.round(delay * 1.5);
    if (recentSelf.length >= 3) delay = Math.round(delay * 1.3);
    delay = boundedTimerDelay(delay, 30000, 1000);
    st.replyCheckTimer = setTimeout(() => {
      st.replyCheckTimer = null;
      void sendWakePromptV2(key, 'replyCheck').catch((error) => log(`[reserved2] replyCheck 喚醒異常 ${key}:`, error?.message ?? error));
    }, delay);
    st.replyCheckTimer.unref?.();
    log(`[reserved2] 已安排回覆檢查喚醒 ${key}，${Math.round(delay / 1000)}s 後檢查`);
  }

  /** 會話此刻算忙的具體原因（只用於日誌，避免排查時只能反覆重啟加猜）。 */
  function busyReasonV2(key, st) {
    if (st?.pendingWakeTimer) return 'pendingWakeTimer';
    if (pendingWakeKeys.has(key)) return 'pendingWakeKey';
    const q = promptQueues.get(key);
    if (q?.running) return 'promptRunning';
    if (q && q.queue.length > 0) return 'promptQueued';
    const sid = state.sessions[key];
    if (sid) {
      const startedAt = Number(v2TurnStartAt.get(sid));
      if (Number.isFinite(startedAt) && startedAt > 0 && Date.now() - startedAt < TURN_BUSY_LEASE_MS) return 'turn';
    }
    return 'unknown';
  }

  function isConversationBusyV2(key, st) {
    if (st && st.pendingWakeTimer) return true;
    if (pendingWakeKeys.has(key)) return true;
    const q = promptQueues.get(key);
    if (q && (q.running || q.queue.length > 0)) return true;
    const sid = state.sessions[key];
    if (!sid) return false;
    // 回合只按「起始時間 + 租約」判忙，**不再**只看 Map 裡有沒有鍵：
    //   · 有 collector 但沒起始時間（雜散事件重建出來的）→ 無法證明還活著，不判忙；
    //   · 起始時間超過租約（turn/end 丟了 / DSH 重啟把回合丟了）→ 不判忙；
    // collector 保留，所以萬一回合其實還活著，它的回覆仍會被 flush，只是允許新喚醒排隊。
    const startedAt = Number(v2TurnStartAt.get(sid));
    const hasTurn = Number.isFinite(startedAt) && startedAt > 0;
    const collector = collectors.has(sid);
    if (!hasTurn) return false;
    if (Date.now() - startedAt < TURN_BUSY_LEASE_MS) return true;
    if (collector && !turnLeaseNoted.has(sid)) {
      turnLeaseNoted.add(sid);
      log(`[reserved2] 回合判忙租約已過期（${sid}，起始 ${Math.round((Date.now() - startedAt) / 60000)} 分鐘前），解除忙碌；collector 保留，遲到回覆仍會 flush`);
    }
    return false;
  }

  const WAKE_PRIORITY = {
    private: 100,
    atMention: 90,
    question: 80,
    speaker: 75,
    nameMention: 70,
    keyword: 60,
    anyMessage: 50,
    replyCheck: 40,
    timeout: 30,
    proactiveCheck: 20
  };

  // 喚醒原因可能帶子類型（如 keyword:小鯨魚、speaker:暱稱），取冒號前的基名計算優先級。
  function wakePriorityV2(reason) {
    const base = String(reason ?? '').split(':')[0];
    return WAKE_PRIORITY[base] ?? 0;
  }

  // 與「未讀消息」無關的喚醒原因（定時器/引導）。這些原因在會話繁忙時被暫存後，
  // 不能用「unread 裡還有沒有對應 seq」來判斷是否還要補發 —— 那一輪很可能已經把
  // 未讀全部標讀了，結果就是 timeout 定時器被靜默丟掉、會話停在無定時器的靜默態。
  const TIMER_WAKE_REASONS = new Set(['timeout', 'replyCheck', 'proactiveCheck', 'bootstrap', 'admin']);
  function isDirectedWakeReason(reason) {
    return ['private', 'atMention', 'nameMention', 'poke'].includes(String(reason ?? '').split(':')[0]);
  }

  function isTimerWakeReason(reason) {
    return TIMER_WAKE_REASONS.has(String(reason ?? '').split(':')[0]);
  }

  function scheduleWakeV2(key, reason) {
    if (cfg.socialV2?.enabled === false) return;
    if (socialV2.paused) return;
    if (!isSessionAllowedInCurrentMode(key)) {
      log(`[reserved2] 跳過計劃喚醒 ${key}（${reason}）：會話已不在當前模式允許範圍內`);
      return;
    }
    const st = getSocialV2State(key);
    if (st.pendingWakeTimer) {
      // 合併窗口內已有待發送喚醒：按優先級升級最終原因，避免先概率後 @ 卻仍按概率喚醒。
      const cur = st.pendingWakeReason || reason;
      if (wakePriorityV2(reason) > wakePriorityV2(cur)) {
        st.pendingWakeReason = reason;
        log(`[reserved2] 合併窗口內升級喚醒原因 ${key}: ${cur} -> ${reason}`);
      }
      return;
    }
    if (isConversationBusyV2(key, st)) {
      if (!Array.isArray(st.pendingWakeReasons)) st.pendingWakeReasons = [];
      const seq = st.lastUnreadSeq || 0;
      if (!st.pendingWakeReasons.some((r) => r && r.reason === reason && r.seq === seq)) {
        st.pendingWakeReasons.push({ reason, seq });
        // 有界隊列：最多保留 20 條，防止消息洪峰下無限增長。
        if (st.pendingWakeReasons.length > 20) st.pendingWakeReasons.splice(0, st.pendingWakeReasons.length - 20);
      }
      log(`[reserved2] 會話繁忙，暫存喚醒原因 ${key}（${reason}@seq${seq}，原因=${busyReasonV2(key, st)}）`);
      return;
    }
    cancelReplyCheckV2(key); // 真實喚醒已接管，取消普通回覆檢查，避免 30s 後再補一刀
    if (st.sleepTimer) {
      clearTimeout(st.sleepTimer);
      st.sleepTimer = null;
    }
    st.pendingWakeReason = reason;
    const batchMs = boundedTimerDelay(Number(st.wakeConfig?.batchWindowMs) || 8000, 8000, 1000, 3600000);
    st.pendingWakeTimer = setTimeout(() => {
      st.pendingWakeTimer = null;
      const finalReason = st.pendingWakeReason || reason;
      st.pendingWakeReason = null;
      void sendWakePromptV2(key, finalReason).catch((error) => log(`[reserved2] 計劃喚醒異常 ${key}:`, error?.message ?? error));
    }, batchMs);
    // 與其它 per-conversation 定時器保持一致：別讓一個待喚醒定時器把進程釘住不退出。
    st.pendingWakeTimer.unref?.();
    log(`[reserved2] 計劃喚醒 ${key}（${reason}），${Math.round(batchMs / 1000)}s 後發送`);
  }

  /**
   * 回合結束後補發「繁忙期間暫存」的喚醒原因。
   *
   * 兩類原因必須分開處理：
   *   · 點名類（@/名字/私聊/拍一拍）必須補發：標讀只證明看過，不代表回應過；
   *     普通關鍵詞/提問/概率類仍只在 unread 包含對應 seq 時補發；
   *   · 定時器類（timeout/replyCheck/proactiveCheck/bootstrap/admin）與未讀水位無關：
   *     那一輪很可能已經把未讀全部標讀，用 unread 判斷會讓「到點喚醒」被靜默吞掉 ——
   *     timeout 時 sleepTimer 已被清空，結果是會話停在「sleepUntil 已過期、無任何定時器」。
   */
  function replayPendingWakeReasonsV2(key) {
    const st = getSocialV2State(key);
    if (!Array.isArray(st.pendingWakeReasons) || !st.pendingWakeReasons.length) return null;
    const item = st.pendingWakeReasons.shift();
    if (!item || typeof item !== 'object') return st.pendingWakeReasons.length ? replayPendingWakeReasonsV2(key) : null;
    if (isTimerWakeReason(item.reason)) {
      if (item.reason === 'timeout') {
        log(`[reserved2] ${key} 補收繁忙期間到期的潛水定時器`);
        setupSleepTimerV2(key);
      } else if (item.reason === 'replyCheck') {
        log(`[reserved2] ${key} 補排繁忙期間的回覆檢查`);
        scheduleReplyCheckV2(key);
      } else if (item.reason === 'proactiveCheck') {
        // 主動機會有週期性重排，錯過一次可接受（也不該在回合結束時立刻補一刀）。
        log(`[reserved2] ${key} 繁忙期間的主動機會已過期，跳過補發`);
      } else {
        log(`[reserved2] ${key} 補發繁忙期間積壓的喚醒：${item.reason}`);
        scheduleWakeV2(key, item.reason);
      }
      return { reason: item.reason, action: 'timer' };
    }
    const stillRelevant = Array.isArray(st.unread) && st.unread.some((m) => m && Number(m.seq) >= Number(item.seq));
    const directed = isDirectedWakeReason(item.reason);
    if (stillRelevant || directed) {
      log(`[reserved2] ${key} 補發繁忙期間積壓的喚醒：${item.reason}@seq${item.seq}`);
      scheduleWakeV2(key, item.reason);
      return { reason: item.reason, action: 'replayed' };
    }
    log(`[reserved2] ${key} 繁忙期間喚醒 ${item.reason}@seq${item.seq} 已被當前回合處理，跳過補發`);
    if (st.pendingWakeReasons.length) return replayPendingWakeReasonsV2(key);
    return { reason: item.reason, action: 'skipped' };
  }

  function setupSleepTimerV2(key) {
    if (cfg.socialV2?.enabled === false) return;
    if (!isSessionAllowedInCurrentMode(key)) return;
    const st = getSocialV2State(key);
    cancelReplyCheckV2(key); // 有限睡眠配置已接管，取消回覆檢查
    if (st.sleepTimer) {
      clearTimeout(st.sleepTimer);
      st.sleepTimer = null;
    }
    if (socialV2.paused) return;
    const wc = st.wakeConfig;
    if (!wc || wc.infinite || !wc.sleepUntil) return;
    const until = Date.parse(wc.sleepUntil);
    if (!Number.isFinite(until)) return;
    const delay = until - Date.now();
    if (delay <= 0) {
      void sendWakePromptV2(key, 'timeout').catch((error) => log(`[reserved2] 睡眠到期喚醒異常 ${key}:`, error?.message ?? error));
      return;
    }
    // Node setTimeout 超過 2^31-1ms 會按 1ms 觸發；遠未來定時器先等一小段後重新續期，
    // 而不是提前喚醒。這裡刻意用 100 秒級的小步長（而不是 24 天的上限）：
    // 每次續期都會用 Date.now() 重新算剩餘時間，系統時鐘被校正/跳變時能很快糾正過來。
    const MAX_TIMEOUT_MS = 100009;
    if (delay > MAX_TIMEOUT_MS) {
      st.sleepTimer = setTimeout(() => {
        st.sleepTimer = null;
        setupSleepTimerV2(key);
      }, MAX_TIMEOUT_MS);
      st.sleepTimer.unref?.();
      log(`[reserved2] 設置遠未來有限潛水定時器 ${key}，首段 ${Math.round(MAX_TIMEOUT_MS / 1000)} 秒後續期`);
      return;
    }
    st.sleepTimer = setTimeout(() => {
      st.sleepTimer = null;
      void sendWakePromptV2(key, 'timeout').catch((error) => log(`[reserved2] 睡眠到期喚醒異常 ${key}:`, error?.message ?? error));
    }, delay);
    st.sleepTimer.unref?.();
    log(`[reserved2] 設置有限潛水定時器 ${key}，剩餘 ${Math.round(delay / 1000)}s`);
  }

  function cancelProactiveCheckV2(key) {
    const st = socialV2.conversations.get(key);
    if (!st || !st.proactiveTimer) return;
    clearTimeout(st.proactiveTimer);
    st.proactiveTimer = null;
  }

  function scheduleProactiveCheckV2(key) {
    if (cfg.socialV2?.proactive?.enabled === false) return;
    if (socialV2.paused || currentMode !== 'reserved2') return;
    if (!isSessionAllowedInCurrentMode(key)) return;
    const st = getSocialV2State(key);
    if (st.proactiveTimer) return;
    const p = cfg.socialV2?.proactive ?? {};
    const min = boundedTimerDelay(Number(p.checkIntervalMinMs) || 1800000, 1800000, 60000);
    const max = boundedTimerDelay(Number(p.checkIntervalMaxMs) || 5400000, 5400000, min);
    const delay = boundedTimerDelay(Math.floor(min + Math.random() * (max - min)), min, 60000);
    st.proactiveTimer = setTimeout(() => {
      st.proactiveTimer = null;
      ensureWakeableV2(st, { key });
      const idleThreshold = Number(p.idleThresholdMs) || 15 * 60 * 1000;
      const idle = Date.now() - (st.lastIncomingAt || 0);
      const probBase = Number(p.probability);
      let prob = Math.min(1, Math.max(0, Number.isFinite(probBase) ? probBase : 0.4));
      const pendingThoughts = Array.isArray(st.pendingThoughts) ? st.pendingThoughts.filter((t) => t && (!t.expiresAt || Date.now() < Number(t.expiresAt))).length : 0;
      if (pendingThoughts > 0) prob = Math.min(1, prob * 1.4);
      if (st.lastAiReplyAt && Date.now() - Number(st.lastAiReplyAt) < 30 * 60 * 1000) prob *= 0.5;
      const hour = new Date().getHours();
      if (hour >= 23 || hour < 8) prob *= 0.3;
      const recent = Array.isArray(st.recentMessages) ? st.recentMessages : [];
      const aiCount = recent.filter((m) => m && m.isSelf && Date.now() - Number(m.time || 0) < 60 * 60 * 1000).length;
      if (aiCount >= 5) prob *= 0.3;
      if (idle >= idleThreshold && Math.random() < prob && !isConversationBusyV2(key, st)) {
        void sendWakePromptV2(key, 'proactiveCheck').catch((error) => log(`[reserved2] proactive 喚醒異常 ${key}:`, error?.message ?? error));
      }
      scheduleProactiveCheckV2(key);
    }, delay);
    st.proactiveTimer.unref?.();
    log(`[reserved2] 已安排主動機會檢查 ${key}，約 ${Math.round(delay / 60000)}min 後`);
  }

  function clearSocialV2Timers(key) {
    const st = socialV2.conversations.get(key);
    if (!st) return;
    if (st.pendingWakeTimer) {
      clearTimeout(st.pendingWakeTimer);
      st.pendingWakeTimer = null;
    }
    st.pendingWakeReason = null;
    if (st.sleepTimer) {
      clearTimeout(st.sleepTimer);
      st.sleepTimer = null;
    }
    if (st.replyCheckTimer) {
      clearTimeout(st.replyCheckTimer);
      st.replyCheckTimer = null;
    }
    if (st.proactiveTimer) {
      clearTimeout(st.proactiveTimer);
      st.proactiveTimer = null;
    }
    if (st.rateLimitRetryTimer) {
      clearTimeout(st.rateLimitRetryTimer);
      st.rateLimitRetryTimer = null;
    }
    if (Array.isArray(st.pendingWakeReasons)) st.pendingWakeReasons.length = 0;
  }

  function clearAllSocialV2Timers() {
    for (const key of socialV2.conversations.keys()) clearSocialV2Timers(key);
    pendingWakeKeys.clear();
    wakeConfigUpdatedKeys.clear();
    markReadCalledKeys.clear();
    wakeConfigMissCount.clear();
    messageMediaStore.clear();
  }

  function drainPromptQueue(key, errorMsg) {
    const entry = promptQueues.get(key);
    if (!entry) return;
    for (const item of entry.queue) item.reject(new Error(errorMsg));
    entry.queue = [];
    promptQueues.delete(key);
  }

  function drainAllPromptQueues(errorMsg) {
    for (const [, entry] of promptQueues) {
      for (const item of entry.queue) item.reject(new Error(errorMsg));
    }
    promptQueues.clear();
  }

  // QQ 消息 → DSH prompt
  async function handleIncoming(kind, id, event, cfg) {
    const key = convKey(kind, id);
    if (!modeAllowed(key, kind, id, cfg, currentMode)) {
      log(`忽略未授權會話 ${key}（當前模式 ${currentMode}，來自 ${event.user_id}）`);
      return;
    }
    if (ignoredSender(event.user_id, cfg)) {
      log(`忽略名單中的發送者消息 ${key}`);
      return;
    }
    const resolveAtName = async (qq) => {
      // 只有群聊才需要把 @QQ號 解析成群名片/暱稱；私聊沒有群成員概念
      if (kind !== 'group') return null;
      return resolveGroupMemberName(event.group_id, qq);
    };
    const resolveReply = (messageId) => resolveReplyInfo(kind, id, messageId, event.self_id);
    // textContent 帶引用對象信息，供 DSH 判斷“這句話在對誰說”；
    // plainContent 只保留當前消息自己的文字，用於命令/指向性判斷，避免被引用原文干擾。
    const textContent = await segmentsToText(event.message ?? [], { resolveAtName, resolveReply });
    const plainContent = await segmentsToText(event.message ?? [], { resolveAtName, includeReply: false });
    const mediaList = extractMediaFromSegments(event.message ?? []);
    const messageRef = String(event.message_id ?? event.msg_id ?? event.message_seq ?? '');
    const seqRef = event.message_seq != null ? String(event.message_seq) : '';
    const refsToStore = [...new Set([messageRef, seqRef].filter(Boolean))];
    if (refsToStore.length > 0 && mediaList.length > 0) {
      let mediaByRef = messageMediaStore.get(key);
      if (!mediaByRef) {
        mediaByRef = new Map();
        messageMediaStore.set(key, mediaByRef);
      }
      for (const ref of refsToStore) mediaByRef.set(ref, mediaList);
      // 防止無限增長：超過上限時刪除最舊一條（Map 保持插入序）
      while (mediaByRef.size > MAX_MEDIA_STORE_PER_KEY) {
        const oldestKey = mediaByRef.keys().next().value;
        if (oldestKey === undefined) break;
        mediaByRef.delete(oldestKey);
      }
    }
    // 引用對象是機器人自己時，視為直接對 AI 說（即使當前文字沒有 @/關鍵詞）。
    // 因此必須先解析 quoteTargetIsSelf 再做空文本過濾，避免“只引用不附文”被漏掉。
    const quoteTargetIsSelf = await isQuoteTargetSelf(event.message ?? [], kind, id, event.self_id);
    if (!isSessionAllowedInCurrentMode(key)) return;
    if (!plainContent && !quoteTargetIsSelf) return;
    const isOwner = String(event.user_id) === String(cfg.ownerQQ ?? '');
    const roleState = readRoleState();

    // 若該會話有掛起的提問/審批，先當作回答處理（用當前消息自己的文字，不含引用原文）。
    //
    // 只有管理員消息能被消費 —— 提問與審批都是這樣：
    //   · 審批天然是 owner 的權限（`handlePendingAnswer` 裡對非 owner 直接拒絕）；
    //   · 提問原來**沒有**這道門：任何群友的一句話都會被當成 agent 提問的權威答案
    //     回執給 agent loop，而那條消息既不會進聊天流、群友也收不到任何回應。
    //     群友因此可以（有意或無意）替 agent 回答它向管理員問的問題。
    // 群友消息不能因為「有掛起」而被吞掉，應繼續走正常處理。
    const p = pending.get(key);
    if (p && isOwner) {
      await handlePendingAnswer(p, plainContent, key, isOwner);
      return;
    }

    // 靜默模式：群友消息不投遞給 agent（只記錄）；管理員消息照常
    if (roleState.mode === 'silent' && !isOwner) {
      appendActivity(`${key}（靜默模式）群友 ${event.user_id}：${textContent.slice(0, 80)}`);
      log(`靜默模式，忽略群友消息 ${key}`);
      return;
    }

    // 控制類話語：僅管理員（ownerQQ）可下達；群友觸發直接攔截
    if (!isOwner && /進入角色扮演|退出角色扮演|切換角色|設置角色|改角色|換角色|關閉角色扮演|開啟角色扮演/.test(plainContent)) {
      await sendToQQ(key, '角色切換僅管理員可在管理端操作，群內不支持。');
      return;
    }

    // 管理命令：僅管理員（ownerQQ）可用，且由橋接直接執行（硬性，不經過模型）
    if (plainContent.startsWith('/')) {
      if (!isOwner) {
        log(`忽略非管理員斜槓命令 ${key}`);
        return;
      }
      if (plainContent === '/reset' || plainContent === '/new') {
        const old = state.sessions[key];
        if (old) {
          sessionEpoch++;
          delete state.sessions[key];
          modelAppliedSessions.delete(old);
          delete state.sessionPolicies[key];
          reverse.delete(old);
          forgetDeliveryCursor(old);
          collectors.delete(old);
          sendToolSucceededSessions.delete(old);
          pendingSendToolCalls.delete(old);
          v2TurnStartAt.delete(old);
          turnLeaseNoted.delete(old);
          toolCallNames.delete(old);
          social.silentTurns.delete(old);
          social.exitingSessions.delete(old);
          const pe = pending.get(key);
          if (pe) {
            clearTimeout(pe.timer);
            cancelPendingEntry(pe).catch(() => {});
          }
          pending.delete(key);
          queued.delete(key);
          queuedHintAt.delete(key);
          sessionPromises.delete(key);
          drainPromptQueue(key, '會話已重置');
          social.recentMessages.delete(key);
          messageMediaStore.delete(key);
          social.pendingSummaries.delete(key);
          social.states.delete(key);
          social.silentContext.delete(key);
          slangWindows.delete(key);
          slangExtractionCooldowns.delete(key);
          slangSubmitTimes.delete(key);
          cancelSocialTimers(key);
          clearSocialV2Timers(key);
          pendingWakeKeys.delete(key);
          wakeConfigUpdatedKeys.delete(key);
          markReadCalledKeys.delete(key);
          wakeConfigMissCount.delete(key);
          forgetAgentToken(key);
          socialV2.conversations.delete(key);
          seenForwardIds.delete(key);
          saveSocialV2State();
          saveState();
          // 與 retireSession 一致：先終止 DSH 側排隊的工作，再歸檔（歸檔只隱藏會話）。
          try { await withTimeout(api.stopSessionWork(old), DSH_CONTROL_TIMEOUT_MS, 'stopSessionWork'); }
          catch (error) { log(`⚠️ 停止舊會話失敗 ${key}：${error?.message ?? error}；請在 DSH 檢查舊任務`); }
          try { await withTimeout(api.workspace.archiveSession({ sessionId: old }), DSH_CONTROL_TIMEOUT_MS, 'archiveSession'); } catch {}
          await sendToQQ(key, '已重置會話，下次消息將開新上下文');
        }
        return;
      }
      if (plainContent === '/status') {
        const rs = readRoleState();
        await sendToQQ(key, `會話 ${state.sessions[key] ?? '未創建'}；白名單 ${allowed(kind, id, cfg) ? '通過' : '攔截'}；角色 ${rs.role ?? '無'}；模式 ${rs.mode}`);
        return;
      }
      if (plainContent === '/role' || plainContent.startsWith('/role ')) {
        const name = sanitizeRoleName(plainContent.slice(5).trim());
        if (!name || name === 'off' || name === 'clear') {
          writeRoleState(null, roleState.mode);
          await sendToQQ(key, '已清除角色，恢復正常人格。');
        } else {
          const roleFile = path.join(ROOT, 'roles', name + '.md');
          if (!fs.existsSync(roleFile)) {
            await sendToQQ(key, `角色「${name}」不存在。角色文件放 qq-bridge/roles/ 目錄。`);
          } else {
            writeRoleState(name, roleState.mode);
            await sendToQQ(key, `已切換角色：${name}。`);
          }
        }
        return;
      }
      if (plainContent === '/silent' || plainContent === '/quiet') {
        writeRoleState(roleState.role, 'silent');
        await sendToQQ(key, '已進入靜默模式：群友消息不再回復，僅管理員可對話。');
        return;
      }
      if (plainContent === '/active' || plainContent === '/speak') {
        writeRoleState(roleState.role, 'active');
        await sendToQQ(key, '已退出靜默模式，恢復正常回復。');
        return;
      }
      // 其餘 / 開頭內容照常發給 DSH（DSH 的斜槓命令原樣執行，如 /model）
    }

    // 二代仿真模式（reserved2）：喚醒調度
    if (currentMode === 'reserved2') {
      const sender = kind === 'group' ? (event.sender?.card || event.sender?.nickname || String(event.user_id)) : '私聊';
      appendSocialV2Message(key, sender, textContent, plainContent, quoteTargetIsSelf, isOwner, event.message_id ?? event.msg_id ?? null, mediaList, event.user_id ?? null, extractForwardIds(event.message ?? []));
      // 二代同樣收集群聊黑話學習素材（AI 自主提交之外，橋接仍自動提取高頻陌生詞）
      if (kind === 'group') feedSlangWindow(key, sender, plainContent);
      if (socialV2.paused) {
        appendActivity(`${key} [reserved2] AI 已暫停，消息僅入庫不喚醒：${textContent.slice(0, 80)}`);
        return;
      }
      const st = getSocialV2State(key);
      if (!st.bootstrapSent) {
        st.bootstrapSent = true;
        saveSocialV2State();
        scheduleWakeV2(key, 'bootstrap');
      } else {
        const reason = evaluateWakeTriggerV2(key, st, event, kind, textContent, plainContent, quoteTargetIsSelf);
        if (reason) {
          scheduleWakeV2(key, reason);
        }
      }
      appendActivity(`${key} [reserved2] 消息已入未讀：${textContent.slice(0, 80)}`);
      return;
    }

    // 黑話學習素材：只從群聊普通消息進入滾動窗口（命令/角色控制語不學；只學當前消息自己的文字，不學引用原文）
    if (kind === 'group') {
      feedSlangWindow(key, event.sender?.card || event.sender?.nickname || String(event.user_id), plainContent);
    }

    // 角色扮演提示注入（僅注入給 agent，不影響群友之間的正常對話語義）
    const roleHint = currentRoleHint();

    // 群聊裡帶發送者信息，私聊不用；角色提示注入到消息開頭（agent 可見）；
    // 管理員消息帶身份標記（供 agent 識別，但其權限仍受工具面硬限制）
    const modelContent = currentMode === 'closed-agent' && isOwner ? textContent : sanitizeUntrustedText(textContent);
    const promptText = (roleHint ? roleHint + '\n\n' : '')
      + (isOwner ? '【管理員】' : '')
      + (kind === 'group'
        ? `${sanitizeUntrustedText(event.sender?.card || event.sender?.nickname || String(event.user_id))}：${modelContent}`
        : modelContent)
      + mediaHintFor(key, messageRef, mediaList);

    appendActivity(`${key} ${isOwner ? '管理員' : '群友'} ${event.sender?.nickname || event.user_id}：${textContent.slice(0, 80)}`);

    // 仿真群友模式：reserved 走狀態機（觀望/活躍/試探/退場）
    if (isSocialEnabled()) {
      const sender = kind === 'group' ? (event.sender?.card || event.sender?.nickname || String(event.user_id)) : '私聊';
      appendRecentMessage(key, sender, textContent, plainContent, quoteTargetIsSelf, isOwner, mediaList, messageRef); // AI 始終感知
      const st = socialState(key);

      // 退場中：收尾發言發出前不再接話，新消息進入摘要
      if (st.phase === 'exiting') {
        appendSummary(key, sender, textContent, plainContent, isOwner, mediaList, messageRef);
        log(`社交模式：${key} 退場中，新消息轉入摘要`);
        return;
      }

      // 活躍超時：即使群裡一直有人說話，到達隨機上限後也主動收尾退場
      if (st.phase === 'active' && triggerActiveDurationExit(key, st, Date.now())) {
        appendSummary(key, sender, textContent, plainContent, isOwner, mediaList, messageRef);
        log(`社交模式：${key} 活躍超時退場中，新消息轉入摘要`);
        return;
      }

      // 活躍 / 試探中：有新消息 → 保持活躍（或從試探回到活躍）
      if (st.phase === 'active' || st.phase === 'probing') {
        st.phase = 'active';
        st.lastActiveMessageAt = Date.now();
        st.probeDeadline = 0;
        // 私聊：發給你就是叫你，直接即時投遞，不等輪詢、不參與沉默
        if (kind === 'private') {
          const promptText = `${roleHint ? roleHint + '\n\n' : ''}${isOwner ? '【管理員】' : ''}${textContent}${mediaHintFor(key, messageRef, mediaList)}`;
          scheduleSocialReply(
            key, promptText,
            Number(cfg.social?.activeReplyDelayMinMs ?? 2000),
            Number(cfg.social?.activeReplyDelayMaxMs ?? 8000),
            '私聊即時回應',
            false,
            mediaList
          );
          log(`社交模式：${key} 私聊活躍中收到消息，即時投遞`);
          return;
        }
        log(`社交模式：${key} 活躍中收到消息，等待批量檢測`);
        return;
      }

      // 啟動階段（觀望）：觸發條件 ① 明確對 AI 說（含引用機器人自己） ② 普通消息小概率
      // 指向性判斷只基於當前消息自己的文字，不把引用原文算作“在叫 AI”
      const direct = isDirectAddress(plainContent, event, kind) || quoteTargetIsSelf;
      const randomTrigger = Math.random() < Number(cfg.social?.triggerProbability ?? 0.15);
      if (!direct && !randomTrigger) {
        appendSummary(key, sender, textContent, plainContent, isOwner, mediaList, messageRef);
        log(`社交模式：觀望中未觸發 ${key}（${sender}：${plainContent.slice(0, 40)}）`);
        return;
      }

      // 觸發成功：進入活躍，貼最近上下文 + 當前消息 + 人格（僅此一次），讓 AI 回覆
      enterActive(key);
      const roleHint = currentRoleHint();
      const currentLine = (isOwner && kind === 'private') ? `【管理員】${sanitizeUntrustedText(sender)}：${sanitizeUntrustedText(textContent)}` : `${sanitizeUntrustedText(sender)}：${sanitizeUntrustedText(textContent)}`;
      const directionHint = textContent.includes('[引用') ? DIRECTION_HINT + '\n' : '';
      const replyInstruction = direct
        ? `請回復消息。\n${directionHint}${SPACE_SPLIT_HINT}`
        : `請根據情況決定是否回覆。如果不需要回應、想潛水/不接話，請只輸出 ${SILENT_MARKER}；否則正常回復。\n${directionHint}${SPACE_SPLIT_HINT}`;
      const promptText = `${roleHint ? roleHint + '\n\n' : ''}【群聊上下文】\n${buildContextBlock(key)}\n【當前消息】${currentLine}${mediaHintFor(key, messageRef, mediaList)}\n\n${replyInstruction}`;
      if (isOwner && kind === 'private') {
        log(`社交模式：管理員私聊觸發，立即投遞 ${key}`);
        await deliverPrompt(key, promptText, { media: mediaList });
      } else {
        scheduleSocialReply(
          key, promptText,
          Number(cfg.social?.activeReplyDelayMinMs ?? 2000),
          Number(cfg.social?.activeReplyDelayMaxMs ?? 8000),
          '觸發進入活躍',
          false,
          mediaList
        );
      }
      return;
    }

    // 普通聊天（chat / closed-agent）也走**同一個按會話 FIFO**（promptQueues）。
    //
    // 舊實現把 ensureSession → resolveMediaList → api.sessions.prompt 全寫在這個函數裡：
    // 先發的圖片要等下載/壓縮，後到的純文本沒有這段 await，於是先提交給 DSH ——
    // 模型看到的順序變成「文本 B 在前、圖片 A 在後」，QQ 上的回覆順序/上下文也跟著顛倒。
    // 把「媒體解析 + prompt 提交」一起放進同一條隊列項，才能在會話內嚴格按到達順序提交。
    if (!dshReady) await sendQueueHintOnce(key);
    const result = await deliverPrompt(key, promptText, { media: mediaList });
    if (result?.queued) {
      await sendQueueHintOnce(key);
      log(`DSH 不可用，消息入隊 (${key})`);
      return;
    }
    if (result?.retried) return;
    if (result?.ok && !result.command && cfg.ackMessage && currentMode !== 'reserved2') {
      await sendToQQ(key, cfg.ackMessage);
    }
    if (result?.ok) log(`已投遞 ${key}: ${promptText.slice(0, 80)}${promptText.length > 80 ? '…' : ''}`);
  }

  // 取消/拒絕一個掛起的提問或審批，並給 DSH 回執（超時、被新請求覆蓋時使用）
  async function cancelPendingEntry(entry) {
    if (!entry) return;
    try {
      if (entry.kind === 'approval') {
        await withTimeout(api.respond({
          clientId: entry.clientId,
          eventId: entry.eventId,
          outcome: { kind: 'result', value: 'rejected' }
        }), 5000, '取消掛起回執');
        log(`已取消掛起審批（拒絕回執）: ${entry.eventId ?? entry.rpcId}`);
      } else if (entry.kind === 'question') {
        await withTimeout(api.respond({
          clientId: entry.clientId,
          eventId: entry.eventId,
          outcome: { kind: 'result', value: { answers: [] } }
        }), 5000, '取消掛起回執');
        log(`已取消掛起提問（空答案回執）: ${entry.eventId ?? entry.rpcId}`);
      }
    } catch (error) {
      log('取消掛起請求回執失敗:', error?.message ?? error);
    }
  }

  // 回答掛起的提問/審批。返回 true 表示這次消息被消費掉了（不再進聊天流）。
  async function handlePendingAnswer(p, answerText, key, isOwner = false) {
    if (p.kind === 'question') {
      // 提問的答案會作為 agent 提問的權威回執發回 agent loop，因此與審批同級：只認 owner。
      // 非 owner 的回覆既不該被當成答案，也不該被吞掉（調用方已按 isOwner 過濾，這裡兜底）。
      if (!isOwner) return false;
      const answers = [];
      for (const q of p.questions) {
        const opts = q.options ?? [];
        const hit = opts.find((o) => o.label.trim().toLowerCase() === answerText.trim().toLowerCase());
        if (hit) answers.push({ id: q.id, selected: [hit.label] });
        else answers.push({ id: q.id, selected: [], custom: answerText });
      }
      try {
        const receipt = await api.respond({
          clientId: p.clientId,
          eventId: p.eventId,
          outcome: { kind: 'result', value: { answers } }
        });
        log(`已回答提問 (${key}):`, receipt);
        // 只有回執成功才移除掛起，且必須仍是同一個掛起（防止期間被新請求覆蓋）
        if (pending.get(key) === p) pending.delete(key);
      } catch (error) {
        log('回答問題失敗（保留掛起以便重試）:', error.message);
        await sendToQQ(key, '⚠️ 回答提交失敗，請再回復一次。');
      }
      return;
    }
    if (p.kind === 'approval') {
      if (!isOwner) {
        await sendToQQ(key, '審批僅管理員可操作');
        return;
      }
      const t = answerText.trim().toLowerCase();
      let outcome = null;
      for (const w of APPROVE_WORDS) if (t === w) outcome = 'allowed-once';
      for (const w of REJECT_WORDS) if (t === w) outcome = 'rejected';
      if (!outcome) {
        await sendToQQ(key, '請回復「通過」或「拒絕」來決定這個審批');
        return;
      }
      try {
        const receipt = await api.respond({
          clientId: p.clientId,
          eventId: p.eventId,
          outcome: { kind: 'result', value: outcome }
        });
        log(`已處理審批 (${key}): ${outcome}`, receipt);
        await sendToQQ(key, outcome === 'allowed-once' ? '✅ 已通過審批' : '❌ 已拒絕審批');
        // 只有回執成功才移除掛起，且必須仍是同一個掛起（防止期間被新請求覆蓋）
        if (pending.get(key) === p) pending.delete(key);
      } catch (error) {
        log('處理審批失敗（保留掛起以便重試）:', error.message);
        await sendToQQ(key, '⚠️ 審批迴執提交失敗，請再回復一次「通過」或「拒絕」。');
      }
      return;
    }
  }

  // 二代拍一拍（notify/poke）事件處理：寫入消息流並按需喚醒。
  // ── 撤回事件（group_recall / friend_recall）──────────────────────────────────
  //
  // 上游只掛了 `notify`（拍一拍），**完全沒有**撤回分支。後果：
  //
  //   ① 被撤回的消息仍然留在 recentMessages / unread 裡，模型還能讀到它 ——
  //      "撤回"在用戶認知裡是"這句話不算數了"，但在模型上下文裡它照舊生效；
  //   ② 模型可能引用一條**已經不存在**的消息（引用/看圖/複述都會指向空氣）；
  //   ③ 群友可以"發敏感內容 → 撤回"來規避，而橋接這邊什麼都沒發生。
  //
  // 這裡把撤回落到存儲層：命中 messageId 的條目替換成佔位（保留 seq/時間，不刪條目
  // —— 刪掉會讓 seq 出現空洞，而已讀水位是按 seq 走的）。同時清掉派生緩存
  // （引用解析緩存 / 媒體緩存 / 轉發 id / 黑話窗口），否則它們還會把原文吐出來。
  function handleRecallNotice(event) {
    const type = event?.notice_type;
    if (type !== 'group_recall' && type !== 'friend_recall') return false;
    const groupId = event?.group_id ?? event?.groupId ?? null;
    const key = groupId != null ? convKey('group', String(groupId)) : convKey('private', String(event?.user_id ?? ''));
    const canonical = canonicalV2Key(key);
    const messageId = event?.message_id != null ? String(event.message_id) : '';
    if (!canonical || !messageId) return false;
    const st = socialV2.conversations.get(canonical);
    if (!st) return false;

    const originals = [...(st.recentMessages || []), ...(st.unread || [])]
      .filter((m) => m && String(m.messageId ?? '') === messageId);
    if (!originals.length) return false;

    // 佔位：保留 seq 與時間（水位與排序都依賴它們），正文換成明確標記。
    const placeholder = (m) => ({
      ...m,
      text: '[該消息已被撤回]',
      plain: '[該消息已被撤回]',
      tail: '',
      media: [],
      hasMedia: false,
      forwardIds: [],
      hasForward: false,
      recalled: true
    });
    for (const field of ['recentMessages', 'unread']) {
      st[field] = (st[field] || []).map((m) => (String(m?.messageId ?? '') === messageId ? placeholder(m) : m));
    }
    // 派生緩存必須一起清，否則它們還會把原文吐回去。
    for (const cached of replyInfoCache.keys()) {
      if (String(cached).startsWith(`${canonical}:`)) replyInfoCache.delete(cached);
    }
    const media = messageMediaStore.get(canonical);
    if (media) {
      media.delete(messageId);
      for (const m of originals) if (m.seq != null) media.delete(String(m.seq));
    }
    for (const m of originals) {
      for (const fid of m.forwardIds || []) seenForwardIds.get(canonical)?.delete(String(fid));
    }
    saveSocialV2State();
    log(`已處理撤回：${canonical} messageId=${messageId}`);
    return true;
  }

  async function handlePokeNotice(event) {
    if (!event || event.sub_type !== 'poke') return;
    const selfId = event.self_id;
    const groupId = event.group_id ?? event.groupId ?? null;
    const senderIdRaw = event.sender_id ?? event.user_id ?? event.sender?.user_id ?? null;
    const targetIdRaw = event.target_id ?? event.targetId ?? null;
    const senderId = senderIdRaw != null ? String(senderIdRaw) : '';
    if (ignoredSender(senderId, cfg)) return;
    const targetId = targetIdRaw != null ? String(targetIdRaw) : '';
    // 自己發出的拍一拍不回灌給 AI（避免把“我拍了別人”當成群友事件）。
    if (senderId && selfId != null && String(senderId) === String(selfId)) return;
    let key;
    let kind;
    let id;
    if (groupId != null) {
      kind = 'group';
      id = String(groupId);
      key = convKey('group', id);
    } else {
      kind = 'private';
      const peer = event.user_id ?? senderId;
      if (!peer) return;
      id = String(peer);
      key = convKey('private', id);
    }
    if (!modeAllowed(key, kind, id, cfg, currentMode)) return;
    if (currentMode !== 'reserved2') {
      appendActivity(`${key} 收到拍一拍事件（非 reserved2，僅記錄）：${senderId} -> ${targetId}`);
      return;
    }
    let sender = senderId;
    if (kind === 'group' && senderId) {
      try {
        sender = await resolveGroupMemberName(Number(id), senderId) || senderId;
      } catch {}
    }
    const targetIsSelf = !!targetId && selfId != null && String(targetId) === String(selfId);
    const isOwner = String(senderId) === String(cfg.ownerQQ ?? '');
    const msg = appendSocialV2Poke(key, {
      sender,
      userId: senderId || null,
      targetId: targetId || null,
      targetIsSelf,
      isOwner,
      groupId: groupId != null ? String(groupId) : null,
      action: event.action,
      suffix: event.suffix
    });
    appendActivity(`${key} 拍一拍事件：${msg.text.slice(0, 80)}`);
    if (currentMode !== 'reserved2') return;
    if (socialV2.paused) return;
    const st = getSocialV2State(key);
    if (!st.bootstrapSent) {
      st.bootstrapSent = true;
      saveSocialV2State();
      scheduleWakeV2(key, 'bootstrap');
    } else if (st.wakeConfig?.triggers?.poke) {
      scheduleWakeV2(key, 'poke');
    }
  }

  async function registerPending(key, entry) {
    const existing = pending.get(key);
    if (existing) {
      clearTimeout(existing.timer);
      pending.delete(key);
      log(`新掛起請求覆蓋舊請求 (${key})`);
      cancelPendingEntry(existing).catch(() => {});
    }
    const timer = setTimeout(() => {
      if (pending.get(key) === entry) {
        pending.delete(key);
        log(`掛起請求超時 (${key})`);
        cancelPendingEntry(entry).catch(() => {});
        sendToQQ(key, '⏰ 等待回答超時，已取消該請求');
      }
    }, cfg.questionTimeoutMs);
    entry.timer = timer;
    pending.set(key, entry);
  }

  // DSH 事件流 → QQ

  /**
   * 把一條 session/event 餵給該會話的 turn collector，並維護 collectors 的生命週期。
   *
   * 兩條不變量（都曾被真實故障踩過）：
   *   ① 只為 turn/start 建 collector —— 任何事件都建的話，一條重連後補發的
   *      assistant/message 就會留下永不結束的空 collector，而「會話是否繁忙」正是按
   *      collectors.has() 判斷的 ⇒ 這個會話從此再也收不到喚醒；
   *   ② turn/end 即使沒有匹配的 turn/start（重連快照沒帶上）也要清掉已成空殼的
   *      collector，否則同樣會永久繁忙。
   */
  function trackTurnEvent(sessionId, event) {
    // 交付遊標：live turn/start 記錄“已開始”，live turn/end 記錄“已交付”。
    // 必須在 `if (ended)` 的發送分支之前推進：ended 分支有大量 continue（靜默、工具已發、
    // 安全攔截、空回覆……），無論哪種都說明這個回合已經被 live 通道消費過，不能再補發。
    if (event?.type === 'turn/start') markTurnStarted(sessionId, event.data?.turn, event.seq);
    let collector = collectors.get(sessionId);
    if (!collector && event?.type === 'turn/start') {
      collector = createTurnCollector();
      collectors.set(sessionId, collector);
    }
    const ended = collector ? collector.push(event) : null;
    if (ended) {
      // 回合正常收尾：collector 立刻釋放。v2TurnStartAt 留給調用方（無行動判定要用它），
      // 調用方在 `if (ended)` 分支裡用完再刪。
      markTurnDelivered(sessionId, ended.turn, event?.seq);
      collectors.delete(sessionId);
    } else if (event?.type === 'turn/end' && (!collector || collector.size?.() === 0)) {
      collectors.delete(sessionId);
      v2TurnStartAt.delete(sessionId);
      turnLeaseNoted.delete(sessionId);
    }
    return { collector, ended };
  }

  async function* sessionEvents() {
    // follow(activate:true) 會在快照到達前恢復冷 Agent，不能先訂閱再等後臺探活撤權。
    // 每次連接都重新讀 DSH：斷線期間模式/管理員/preset 也可能已變，舊緩存不足以授權。
    await withTimeout(refreshMode({ requireOnline: true }), DSH_CONTROL_TIMEOUT_MS, '恢復會話模式校驗');
    await withTimeout(refreshPresetList({ requireOnline: true }), DSH_CONTROL_TIMEOUT_MS, '恢復會話 preset 校驗');
    reconcileSessionPolicies();
    for (const sessionId of Object.values(state.sessions)) api.events.follow(sessionId);
    yield* api.events.mux({});
  }

  async function pumpMux() {
    // 事件流重連退避：DSH 側流被立刻關閉時（例如版本不兼容，見 issue #34），
    // 固定 3 秒重連會以每分鐘 20 行的速度刷屏，真正有用的錯誤反而被淹沒。
    let retryMs = 3000;
    let failureStreak = 0;
    for (;;) {
      let framesThisStream = 0;
      try {
        log('連接 DSH 事件流…');
        for await (const envelope of sessionEvents()) {
          framesThisStream += 1;
          const frame = envelope.payload;
          // 會話開場快照：喂 token 賬本 + 重建未結束回合；其中的**歷史** turn/end 絕不能
          // 走 session/event 通道（那會把早已結束的回合當成新回合去發 QQ 回覆）。
          // 斷線窗口內完成的回合由 replayCompletedTurns 按持久化遊標補發並去重。
          if (frame.type === 'session/snapshot') {
            await handleSessionSnapshot(frame.sessionId, frame.snapshot);
            continue;
          }
          if (frame.type === 'session/event') {
            // Token 記賬放在最前面：無論會話是否仍屬當前模式/是否學習會話，
            // 花掉的錢都是真的，都必須入賬（歸屬由 resolveKey 決定）。
            recordSessionUsage(frame.sessionId, frame.event);
            const key = reverse.get(frame.sessionId);
            if (!key) {
              // 黑話學習會話：只收集 turn，不發送 QQ，並喚醒等待中的學習任務。
              if (learnerSessions.has(frame.sessionId)) {
                // 與主 collector 同樣的道理（issue #26 的補充）：**只有 turn/start 才建** collector。
                // 遲到事件（session/end-seed、session/title、model/selection…）不會有 turn/end，
                // 若在這裡順手建一個，它會永遠留在 learnerCollectors 裡併吞掉後續 turn 事件，
                // 等待者要麼拿不到結果、要麼拿到錯位的文本。
                let learnerCollector = learnerCollectors.get(frame.sessionId) ?? null;
                if (!learnerCollector && frame.event.type === 'turn/start') {
                  learnerCollector = createTurnCollector();
                  learnerCollectors.set(frame.sessionId, learnerCollector);
                }
                const learnerEnded = learnerCollector ? learnerCollector.push(frame.event) : null;
                if (learnerEnded) {
                  learnerCollectors.delete(frame.sessionId);
                  const waiters = learnerWaiters.get(frame.sessionId) ?? [];
                  const waiter = waiters.shift();
                  if (waiters.length === 0) learnerWaiters.delete(frame.sessionId);
                  if (waiter) {
                    clearTimeout(waiter.timer);
                    if (learnerEnded.reason.kind === 'completed' && learnerEnded.text.trim()) {
                      waiter.resolve(learnerEnded.text);
                    } else {
                      waiter.reject(new Error(`學習會話 turn 未正常完成：${learnerEnded.reason.kind}`));
                    }
                  }
                  // 舊學習會話 turn 結束後從集合移除，避免殘留
                  if (frame.sessionId !== slangLearnerSessionId) {
                    learnerSessions.delete(frame.sessionId);
                    api.events.forget?.(frame.sessionId);
                    modelAppliedSessions.delete(frame.sessionId);
                  }
                }
              }
              continue;
            }
            // 追蹤當前 turn 是否成功調用過 MCP 發送類工具：
            if (!isCurrentSession(key, frame.sessionId)) continue;
            // 只有“發送成功”才跳過自動轉發；如果工具調用失敗，仍允許 AI 的文本正常發出。
            if (frame.event.type === 'turn/start') {
              sendToolSucceededSessions.delete(frame.sessionId);
              pendingSendToolCalls.delete(frame.sessionId);
              v2TurnStartAt.set(frame.sessionId, Date.now());
              turnLeaseNoted.delete(frame.sessionId);
              // 超時自動取消：防止某個回合（長等待/卡死）長期佔住會話，導致其它消息排隊後被當成舊喚醒丟掉。
              const prevTurnTimer = turnTimeoutTimers.get(frame.sessionId);
              if (prevTurnTimer) clearTimeout(prevTurnTimer);
              const turnTimeoutMs = Number(cfg.socialV2?.turnTimeoutMs) || 0;
              if (turnTimeoutMs > 0) {
                const startedAt = Date.now();
                const timer = setTimeout(() => {
                  turnTimeoutTimers.delete(frame.sessionId);
                  if (v2TurnStartAt.get(frame.sessionId) !== startedAt) return;
                  log(`[reserved2] 回合超時（>${Math.round(turnTimeoutMs / 1000)}s），已取消 ${key}`);
                  api.stopSessionWork(frame.sessionId)
                    .then(() => {
                      // 只有「被砍且整輪沒發出任何消息」才清理上下文：
                      // 已經回過話的回合即使超時，上下文也是連續有效的，清掉會表現為突然失憶。
                      const repliedThisTurn = sendToolSucceededSessions.has(frame.sessionId)
                        || Number(getSocialV2State(key)?.lastAiReplyAt || 0) >= startedAt;
                      if (repliedThisTurn) {
                        log(`[reserved2] 回合超時但本輪已發過消息，保留上下文 ${key}`);
                        return;
                      }
                      // 超時且無輸出的回合可能留下懸空工具調用，把該會話退役重建；
                      // 未讀消息仍在 social-v2 狀態裡，下條消息不會丟。
                      if (isCurrentSession(key, frame.sessionId)) {
                        try {
                          retireSession(key);
                          log(`[reserved2] 回合超時且無輸出，已清理會話上下文 ${key}（下條消息重建）`);
                        } catch (error) {
                          log(`回合超時後清理上下文失敗 (${key}): ${error?.message ?? error}`);
                        }
                      }
                    })
                    .catch((error) => log(`回合超時取消失敗 (${key}): ${error?.message ?? error}`));
                }, turnTimeoutMs);
                if (typeof timer.unref === 'function') timer.unref();
                turnTimeoutTimers.set(frame.sessionId, timer);
              }
            }
            if (frame.event.type === 'tool/call') {
              const toolName = String(frame.event.data?.name ?? '');
              const callId = frame.event.data?.callId;
              const args = sanitizeToolArgs(frame.event.data?.arguments ?? frame.event.data?.input ?? frame.event.data);
              appendToolLog({ type: 'call', time: new Date().toISOString(), key, sessionId: frame.sessionId, tool: toolName, args });
              if (callId != null) {
                if (isSendToolName(toolName)) {
                  let pending = pendingSendToolCalls.get(frame.sessionId);
                  if (!pending) {
                    pending = new Set();
                    pendingSendToolCalls.set(frame.sessionId, pending);
                  }
                  pending.add(callId);
                }
                let nameMap = toolCallNames.get(frame.sessionId);
                if (!nameMap) {
                  nameMap = new Map();
                  toolCallNames.set(frame.sessionId, nameMap);
                }
                nameMap.set(String(callId), toolName);
              }
            }
            if (frame.event.type === 'tool/result') {
              const callId = frame.event.data?.message?.source?.callId;
              const toolName = callId != null ? (toolCallNames.get(frame.sessionId)?.get(String(callId)) ?? '') : '';
              const resultBlock = frame.event.data?.message?.content?.[0];
              const resultError = frame.event.data?.message?.isError === true || resultBlock?.isError === true;
              const errorText = resultError ? String(resultBlock?.text ?? resultBlock?.error ?? frame.event.data?.message?.error ?? '') : '';
              appendToolLog({
                type: 'result',
                time: new Date().toISOString(),
                key,
                sessionId: frame.sessionId,
                tool: toolName,
                ok: !resultError,
                error: errorText ? sanitizeToolArgs(errorText) : null
              });
              if (callId != null) {
                toolCallNames.get(frame.sessionId)?.delete(String(callId));
                const pending = pendingSendToolCalls.get(frame.sessionId);
                if (pending?.has(callId)) {
                  pending.delete(callId);
                  if (pending.size === 0) pendingSendToolCalls.delete(frame.sessionId);
                  if (!resultError) {
                    sendToolSucceededSessions.add(frame.sessionId);
                  }
                }
              }
            }
            // collector 生命週期見 trackTurnEvent()：只為 turn/start 建、空殼 turn/end 即清。
            const { ended } = trackTurnEvent(frame.sessionId, frame.event);
            if (ended) {
              // 回合正常結束：撤銷超時取消定時器。
              const endedTurnTimer = turnTimeoutTimers.get(frame.sessionId);
              if (endedTurnTimer) {
                clearTimeout(endedTurnTimer);
                turnTimeoutTimers.delete(frame.sessionId);
              }
              // reserved2 無行動兜底：普通喚醒回合若既沒發消息、也沒 mark_read / set_wake_config，
              // 則累計 noActionCount；達到閾值後自動重置 WakeConfig，避免 AI 卡死。
              const silentQueueNow = social.silentTurns.get(frame.sessionId) ?? [];
              const isSilentTurn = silentQueueNow.length > 0;
              if (currentMode === 'reserved2' && key && !isSilentTurn) {
                const st = getSocialV2State(key);
                const turnStart = v2TurnStartAt.get(frame.sessionId) ?? 0;
                const sendToolHit = sendToolSucceededSessions.has(frame.sessionId);
                // turn/start 丟了（重連後由快照補發的回合）就無從判斷「這一輪有沒有行動」：
                // 此時記 miss 會冤枉 AI，連續 3 次就把 AI 自己設的喚醒配置重置成默認值。
                if (turnStart > 0 || sendToolHit) {
                  const actionTaken = sendToolHit || (turnStart > 0 && st.lastActionAt >= turnStart);
                  if (actionTaken) {
                    st.wakeConfig.noActionCount = 0;
                  } else {
                    st.wakeConfig.noActionCount = (st.wakeConfig.noActionCount || 0) + 1;
                    const limit = Number(cfg.socialV2?.wake?.noActionLimit) || 3;
                    if (st.wakeConfig.noActionCount >= limit) {
                      log(`[reserved2] ${key} 連續 ${st.wakeConfig.noActionCount} 次喚醒無行動，重置喚醒配置`);
                      st.wakeConfig = defaultWakeConfigV2();
                      st.bootstrapSent = true;
                      st.wakeConfig.noActionCount = 0;
                    }
                  }
                  saveSocialV2State();
                } else {
                  log(`[reserved2] ${key} 回合結束但缺少 turn/start（重連補發），跳過無行動計數`);
                }
              }
              v2TurnStartAt.delete(frame.sessionId);
              collectors.delete(frame.sessionId);
              turnLeaseNoted.delete(frame.sessionId);
              const sendToolSucceeded = sendToolSucceededSessions.has(frame.sessionId);
              sendToolSucceededSessions.delete(frame.sessionId);
              pendingSendToolCalls.delete(frame.sessionId);
              toolCallNames.delete(frame.sessionId);
              // 標記本次 turn 是否為“活躍超時退場”發言（用於準確回到觀望，避免把舊回覆誤判為退場）
              const isFarewell = social.exitingSessions.has(frame.sessionId);
              if (isFarewell) social.exitingSessions.delete(frame.sessionId);
              // 摘要投餵觸發的 turn：回覆靜默（不發送到 QQ）。
              // 用 FIFO 時間戳隊列 + 超時回收，避免計數殘留吞掉後續正常回復。
              const silentQueue = social.silentTurns.get(frame.sessionId) ?? [];
              const silentNow = Date.now();
              while (silentQueue.length && silentNow - silentQueue[0].ts > SILENT_TURN_TIMEOUT_MS) silentQueue.shift();
              if (silentQueue.length > 0) {
                silentQueue.shift();
                if (silentQueue.length > 0) social.silentTurns.set(frame.sessionId, silentQueue);
                else social.silentTurns.delete(frame.sessionId);
                log(`摘要投餵 turn 結束，靜默 (${key})`);
                continue;
              }
              // reserved2 防遺忘：每次喚醒回合結束時，若 AI 沒有調用 qq_set_wake_config 設置下一次喚醒條件，
              // 則發送提醒；連續未設置達到上限後重置為默認喚醒配置。靜默/後臺提醒回合已在上方 continue，不觸發。
              if (pendingWakeKeys.has(key)) {
                pendingWakeKeys.delete(key);
                disarmPendingWakeLease(key);
                if (wakeConfigUpdatedKeys.has(key) || markReadCalledKeys.has(key)) {
                  ensureWakeableV2(getSocialV2State(key), { key });
                  wakeConfigUpdatedKeys.delete(key);
                  markReadCalledKeys.delete(key);
                  wakeConfigMissCount.delete(key);
                } else {
                  const currentMiss = (wakeConfigMissCount.get(key) ?? 0) + 1;
                  const maxReminders = Number(cfg.socialV2?.wake?.maxWakeConfigReminders) || 2;
                  if (currentMiss < maxReminders) {
                    wakeConfigMissCount.set(key, currentMiss);
                    pendingWakeKeys.add(key);
                    armPendingWakeLease(key);
                    deliverPrompt(key, buildWakeReminderPromptV2(key)).then((result) => {
                      if (result && result.ok === false) {
                        pendingWakeKeys.delete(key);
                        disarmPendingWakeLease(key);
                      }
                    }).catch((error) => {
                      pendingWakeKeys.delete(key);
                      disarmPendingWakeLease(key);
                      log(`[reserved2] ${key} 喚醒提醒投遞失敗: ${error?.message ?? error}`);
                    });
                    log(`[reserved2] ${key} 未設置喚醒條件，發送提醒 (${currentMiss}/${maxReminders})`);
                  } else {
                    const st = getSocialV2State(key);
                    st.wakeConfig = defaultWakeConfigV2();
                    saveSocialV2State();
                    log(`[reserved2] ${key} 連續未設置喚醒條件，已重置為默認喚醒配置`);
                  }
                }
              }
              // 繁忙期間被暫存的喚醒原因：當前 turn 結束後補一次（定時器類與消息類語義不同，
              // 詳見 replayPendingWakeReasonsV2 的註釋）。
              replayPendingWakeReasonsV2(key);
              if (ended.reason.kind === 'completed' && ended.text.trim()) {
                const plain = mdToPlain(ended.text);
                // 純 Markdown/空白輸出按“無文本”處理，避免後續 planSocialTimeline 拿空串崩潰。
                if (!plain.trim()) {
                  log(`agent 回覆為空（僅格式/空白）(${key})`);
                  if (isFarewell) {
                    const st = socialState(key);
                    if (st.phase === 'exiting') {
                      st.phase = 'idle';
                      st.activeDeadlineAt = 0;
                      st.activeExitAt = 0;
                      log(`社交模式：${key} 空退場回合，回到觀望`);
                    }
                  }
                  continue;
                }
                // 社交模式靜默標記：AI 主動選擇“潛水/不接話”，不發送到 QQ
                if (isSilentMarker(plain)) {
                  log(`社交模式：AI 選擇靜默（${SILENT_MARKER}）(${key})`);
                  if (isFarewell) {
                    const st = socialState(key);
                    if (st.phase === 'exiting') {
                      st.phase = 'idle';
                      st.activeDeadlineAt = 0;
                      st.activeExitAt = 0;
                      log(`社交模式：${key} 退場選擇靜默，回到觀望`);
                    }
                  }
                  continue;
                }
                // 本回合已經通過 MCP 發送工具成功發出消息：跳過自動轉發，避免重複發送。
                if (sendToolSucceeded) {
                  log(`工具已發送消息，跳過自動轉發 (${key})`);
                  if (isFarewell) {
                    const st = socialState(key);
                    if (st.phase === 'exiting') {
                      st.phase = 'idle';
                      st.activeDeadlineAt = 0;
                      st.activeExitAt = 0;
                      log(`社交模式：${key} 工具發送後退場完成，回到觀望`);
                    }
                  }
                  continue;
                }
                // 審計（對完整文本執行，避免截斷漏判；這裡只判斷，不發送，避免雙重發送）
                const hasKnownToken = hasKnownTokenFragment(plain);
                if (shouldAuditKey(key) && (SENSITIVE_RE.test(plain) || hasKnownToken)) {
                  log(`⚠️ 回覆被安全策略攔截 (${key})，疑似包含敏感信息${hasKnownToken ? '（含會話令牌）' : ''}`);
                  appendActivity(`${key} agent 回覆被攔截（疑似敏感信息${hasKnownToken ? '/會話令牌' : ''}）`);
                  if (cfg.security?.interceptNotify !== false) {
                    await sendToQQ(key, '⚠️ 本條回覆因疑似包含敏感信息（路徑/憑據/會話令牌）被安全策略攔截，已記錄並通知管理員。');
                  }
                  if (isFarewell) {
                    const st = socialState(key);
                    if (st.phase === 'exiting') {
                      st.phase = 'idle';
                      st.activeDeadlineAt = 0;
                      st.activeExitAt = 0;
                      log(`社交模式：${key} 退場發言被攔截，回到觀望`);
                    }
                  }
                  continue;
                }
                // 仿真群友模式：時間線多段發送（主回覆 + 可選二次補刀）
                if (isSocialEnabled()) {
                  if (shouldBlockSilentReply(key)) {
                    log(`靜默模式，攔截在途回覆 (${key})`);
                    appendActivity(`${key} 靜默模式，攔截在途回覆`);
                    if (isFarewell) {
                      const st = socialState(key);
                      if (st.phase === 'exiting') {
                        st.phase = 'idle';
                        st.activeDeadlineAt = 0;
                        st.activeExitAt = 0;
                        log(`社交模式：${key} 靜默模式下退場回合被攔截，回到觀望`);
                      }
                    }
                    continue;
                  }
                  const timeline = planSocialTimeline(plain, cfg.social);
                  const messages = timeline.main;
                  log(`agent 回覆 (${key}) ${plain.length} 字 → ${messages.length} 條`);
                  appendActivity(`${key} agent 回覆：${messages[0].slice(0, 80)}${messages.length > 1 ? '（分' + messages.length + '條）' : ''}${messages[0].length > 80 ? '…' : ''}`);
                  if (messages.length > 1) {
                    await sendBurstToQQ(key, messages, cfg.social);
                  } else {
                    await sendToQQ(key, messages[0], { ai: true });
                  }
                  // 發言後刷新活躍時間，並調度可能的二次補刀
                  const st = socialState(key);
                  if (isFarewell) {
                    // 確認為退場發言：不再刷新活躍時間、不調度補刀，直接進入觀望
                    st.phase = 'idle';
                    st.activeDeadlineAt = 0;
                    st.activeExitAt = 0;
                    log(`社交模式：${key} 退場發言完成，進入觀望`);
                  } else if (st.phase === 'exiting') {
                    // 退場期間有舊回覆恰好完成：照常發出，但不把它當作退場，也不調度補刀
                    log(`社交模式：${key} 退場期間舊回覆完成，保持退場狀態`);
                  } else {
                    if (lastSendSucceeded(key)) {
                      st.lastActiveMessageAt = Date.now();
                      st.lastAiReplyAt = Date.now();
                      log(`社交模式：發言完成，刷新活躍時間 (${key})`);
                    } else {
                      // 發送其實失敗了（網關報錯/超時/被限流）。舊代碼照樣刷新時間戳，
                      // 於是「我說過話了」這個判斷被寫進狀態：主動發言概率被壓低、
                      // 活躍調度往前走，而群裡根本沒收到消息。這裡不刷新，讓下一輪照常補上。
                      log(`社交模式：${key} 本輪發言未送達（QQ 發送失敗），不刷新活躍時間`);
                    }
                  }
                } else if (currentMode === 'reserved2') {
                  log(`[reserved2] AI 內部輸出（不自動轉發）(${key}): ${plain.slice(0, 80)}`);
                  appendActivity(`${key} [reserved2] AI 內部輸出：${plain.slice(0, 80)}${plain.length > 80 ? '…' : ''}`);
                } else {
                  if (shouldBlockSilentReply(key)) {
                    log(`靜默模式，攔截在途回覆 (${key})`);
                    appendActivity(`${key} 靜默模式，攔截在途回覆`);
                    continue;
                  }
                  log(`agent 回覆 (${key}) ${plain.length} 字`);
                  appendActivity(`${key} agent 回覆：${plain.slice(0, 80)}${plain.length > 80 ? '…' : ''}`);
                  await sendToQQ(key, plain, { ai: true });
                }
              } else if (ended.reason.kind === 'error') {
                await reportTurnFailure(key, 'error', ended.reason.error);
                if (isFarewell) {
                  const st = socialState(key);
                  if (st.phase === 'exiting') {
                    st.phase = 'idle';
                    st.activeDeadlineAt = 0;
                    st.activeExitAt = 0;
                    log(`社交模式：${key} 退場發言出錯，回到觀望`);
                  }
                }
              } else if (ended.reason.kind === 'aborted') {
                await reportTurnFailure(key, 'aborted');
                if (isFarewell) {
                  const st = socialState(key);
                  if (st.phase === 'exiting') {
                    st.phase = 'idle';
                    st.activeDeadlineAt = 0;
                    st.activeExitAt = 0;
                    log(`社交模式：${key} 退場發言中止，回到觀望`);
                  }
                }
              } else if (!ended.text.trim()) {
                // completed 但沒文本（純工具調用回合）
                log(`回合完成但無文本 (${key})`);
                if (isFarewell) {
                  const st = socialState(key);
                  if (st.phase === 'exiting') {
                    st.phase = 'idle';
                    st.activeDeadlineAt = 0;
                    st.activeExitAt = 0;
                    log(`社交模式：${key} 退場回合無文本，回到觀望`);
                  }
                }
              }
            }
          } else if ((frame.type === 'question/requested' || frame.type === 'approval/requested') && learnerSessions.has(frame.sessionId)) {
            // 黑話學習會話不應向用戶提問/請求審批；自動跳過，避免阻塞學習任務。
            try {
              if (frame.type === 'question/requested') {
                await api.respond({
                  clientId: frame.clientId,
                  eventId: frame.eventId,
                  outcome: { kind: 'result', value: { answers: frame.questions.map((q) => ({ id: q.id, selected: [], custom: '' })) } }
                });
              } else {
                await api.respond({
                  clientId: frame.clientId,
                  eventId: frame.eventId,
                  outcome: { kind: 'result', value: 'rejected' }
                });
              }
              log('黑話學習會話自動跳過提問/審批');
            } catch (error) {
              log('自動響應學習會話提問/審批失敗:', error?.message ?? error);
            }
          } else if (frame.type === 'question/requested') {
            const key = reverse.get(frame.sessionId);
            if (!key) continue;
            if (!isCurrentSession(key, frame.sessionId)) { await cancelPendingEntry({ ...frame, kind: 'question' }); continue; }
            const lines = frame.questions.map((q, i) => {
              const qText = String(q.question ?? '');
              const sensitive = shouldAuditKey(key) && SENSITIVE_RE.test(qText);
              if (sensitive) log(`⚠️ 提問文本含敏感信息，已隱藏 (${key})`);
              const safeQuestion = sensitive ? '（含敏感信息，已隱藏）' : qText;
              let s = `${i + 1}. ${safeQuestion}`;
              if (q.options?.length) {
                const opts = q.options.map((o) => {
                  const label = String(o.label ?? '');
                  const optSensitive = shouldAuditKey(key) && SENSITIVE_RE.test(label);
                  if (optSensitive) log(`⚠️ 提問選項含敏感信息，已隱藏 (${key})`);
                  return `「${optSensitive ? '（含敏感信息，已隱藏）' : label}」`;
                });
                s += '\n   ' + opts.join(' ');
              }
              return s;
            });
            await sendToQQ(key, '❓ agent 需要你回答：\n' + lines.join('\n') + '\n（直接回複選項文字或輸入你的回答）');
            await registerPending(key, { kind: 'question', rpcId: envelope.rpcId, sessionId: frame.sessionId, clientId: frame.clientId, eventId: frame.eventId, questions: frame.questions });
          } else if (frame.type === 'approval/requested') {
            const key = reverse.get(frame.sessionId);
            if (!key) continue;
            if (!isCurrentSession(key, frame.sessionId)) { await cancelPendingEntry({ ...frame, kind: 'approval' }); continue; }
            const rawReason = frame.reason ?? '';
            const sensitiveReason = shouldAuditKey(key) && SENSITIVE_RE.test(rawReason);
            if (sensitiveReason) log(`⚠️ 審批理由含敏感信息，已隱藏 (${key})`);
            const safeReason = sensitiveReason ? '（含敏感信息，已隱藏）' : rawReason;
            const reason = safeReason ? `\n理由：${safeReason}` : '';
            const rawToolName = frame.toolName ?? '';
            const sensitiveTool = shouldAuditKey(key) && SENSITIVE_RE.test(rawToolName);
            if (sensitiveTool) log(`⚠️ 審批工具名含敏感信息，已隱藏 (${key})`);
            const safeToolName = sensitiveTool ? '（含敏感信息，已隱藏）' : rawToolName;
            await sendToQQ(key, `🔐 agent 請求審批：${safeToolName}${reason}\n回覆「通過」或「拒絕」`);
            await registerPending(key, { kind: 'approval', rpcId: envelope.rpcId, sessionId: frame.sessionId, clientId: frame.clientId, eventId: frame.eventId, toolName: frame.toolName });
          } else if (frame.type === 'stream/error') {
            log('事件流錯誤:', frame.error);
          }
        }
        // 流正常關閉（服務端主動斷開）不會拋錯。以前這裡什麼都不打，日誌看起來
        // 就像「連上了、然後又連一次」，完全看不出 DSH 把流關了。
        log(`DSH 事件流已結束（本次收到 ${framesThisStream} 幀）`);
      } catch (error) {
        log('事件流中斷:', error?.message ?? error);
      } finally {
        // WebSocket 正常關閉和異常中斷都會走到這裡；必須清掉舊 turn 相關狀態，
        // 否則重連後舊 collector/標記殘留會導致回覆重複累加或誤判。
        collectors.clear(); // 清除舊 turn collector，避免重連後殘留導致重複累加
        social.silentTurns.clear(); // 清除未消費的摘要靜默名額，避免重連後吞掉正常回復
        sendToolSucceededSessions.clear();
        pendingSendToolCalls.clear();
        v2TurnStartAt.clear();
        toolCallNames.clear();
        pendingWakeKeys.clear();
        clearAllPendingWakeLeases();
        social.exitingSessions.clear();
        wakeConfigUpdatedKeys.clear();
        markReadCalledKeys.clear();
        wakeConfigMissCount.clear();
        // 長輪詢（qq_wait_for_messages）的租約也要清：它的 req.on('close') 在事件流
        // 斷開時不一定觸發，殘留租約會用 429 卡住該會話最長 15 分鐘的等待工具。
        activeWaits.clear();
      }
      if (framesThisStream > 0) {
        failureStreak = 0;
        retryMs = 3000;
      } else {
        failureStreak += 1;
        retryMs = Math.min(30000, retryMs * 2);
        if (failureStreak === 3) {
          log('⚠️ 連續多次連上 DSH 事件流後一幀都沒收到就斷開：多半是 DSH 側事件流協議/版本不匹配'
            + '（可在 DSH 裡核對版本，或查看 issue #34）。已改為指數退避重連，不再每 3 秒刷屏。');
        }
      }
      await sleep(retryMs);
    }
  }

  // QQ 側（SnowLuma OneBot WebSocket 客戶端）
  const bot = new SnowLumaWebSocketClient({
    url: cfg.snowluma.wsUrl,
    accessToken: cfg.snowluma.accessToken || undefined,
    reconnect: true
  });

  bot.onPrivateMessage(async (event) => {
    // 統一按字符串比較：網關可能把 id 序列化成 number/string 混用，
    // 用 `===` 漏掉自己發的消息會進入正常處理（reserved2 下 AI 會回答自己 / chat 下可能回覆循環）。
    if (String(event?.user_id ?? '') === String(event?.self_id ?? '')) return;
    try { await handleIncoming('private', event.user_id, event, cfg); } catch (error) { log('處理私聊消息出錯:', error?.message ?? error); }
  });
  bot.onGroupMessage(async (event) => {
    if (String(event?.sender?.user_id ?? '') === String(event?.self_id ?? '')
      || String(event?.user_id ?? '') === String(event?.self_id ?? '')) return;
    try { await handleIncoming('group', event.group_id, event, cfg); } catch (error) { log('處理群消息出錯:', error?.message ?? error); }
  });
  bot.onNotice('notify', async (event) => {
    try { await handlePokeNotice(event); } catch (error) { log('處理拍一拍事件出錯:', error?.message ?? error); }
  });
  // 撤回事件走獨立的 notice_type（group_recall / friend_recall），不是 notify 的 sub_type。
  for (const noticeType of ['group_recall', 'friend_recall']) {
    try {
      bot.onNotice(noticeType, async (event) => {
        try { handleRecallNotice({ ...event, notice_type: noticeType }); }
        catch (error) { log('處理撤回事件出錯:', error?.message ?? error); }
      });
    } catch (error) {
      // 不同 OneBot 實現的訂閱方法可能不同；註冊失敗不影響主鏈路。
      log(`（撤回事件訂閱不可用 ${noticeType}：${error?.message ?? error}）`);
    }
  }

  // 好友申請：OneBot request 事件（request_type=friend），同意動作用 set_friend_add_request。
  // 只記錄 flag/申請人/附言，供管理員私信裡的 qq_friend_request 工具處理。
  try {
    bot.onRequest('friend', async (event) => {
      try {
        const userId = String(event?.user_id ?? '');
        const flag = String(event?.flag ?? '');
        if (!userId || !flag) return;
        pendingFriendRequests.set(userId, {
          userId,
          flag,
          comment: String(event?.comment ?? ''),
          time: Date.now()
        });
        if (pendingFriendRequests.size > 50) {
          const oldest = [...pendingFriendRequests.entries()].sort((a, b) => a[1].time - b[1].time)[0];
          if (oldest) pendingFriendRequests.delete(oldest[0]);
        }
        log(`收到好友申請：${userId}${event?.comment ? `（${String(event.comment)}）` : ''}`);
      } catch (error) {
        log('處理好友申請事件出錯:', error?.message ?? error);
      }
    });
  } catch (error) {
    log(`（好友申請事件訂閱不可用：${error?.message ?? error}）`);
  }

  // ── 上游健康：任何事件包都算「SnowLuma 還活著」，心跳還額外帶接收鏈路健康度 ──
  // 用 onEvent 掛一個**旁路**訂閱（不影響主鏈路）：
  //   · 任意事件包 → 記賬（證明 SnowLuma 進程 + WS 鏈路還在）；
  //   · `meta_event/heartbeat` → 讀載荷裡的 `status.good`。**這是主信號**：
  //     SnowLuma 每 30 秒無條件發一次心跳，而 good = online && receiveHealthy 是它對
  //     「QQ → hook → 我」這條接收鏈路的自評（實測核對過 1.14.9 運行時源碼）。
  //     免費、及時，且**不依賴較新的運行時**。
  // 註冊失敗不影響主鏈路（不同 SDK 版本的訂閱方法可能不同），所以整體包在 try 裡。
  try {
    bot.onEvent((event) => {
      const post = event?.post_type;
      noteUpstreamPacket(post
        ? `${post}${event.notice_type ? `/${event.notice_type}` : ''}${event.meta_event_type ? `/${event.meta_event_type}` : ''}${event.message_type ? `/${event.message_type}` : ''}`
        : 'event');
      if (post === 'meta_event' && event?.meta_event_type === 'heartbeat') {
        // status 未在 SDK 類型裡聲明（OneBotMetaEvent 只聲明 meta_event_type），
        // 但 OneBotBaseEvent 是 JsonObject，讀取合法。
        noteReceiveHealth(event.status?.good, 'heartbeat');
        if (typeof event.status?.online === 'boolean') snowlumaHealth.accountOnline = event.status.online;
        reportSnowlumaHealth();
      }
    });
  } catch (error) {
    log(`（上游事件旁路訂閱不可用，健康檢測退化：${error?.message ?? error}）`);
  }

  // SnowLuma 1.14.17 起新增 bot_status（賬號會話邊沿）。老運行時不會發這個事件，
  // 所以它只是加分項：收到就記下來，收不到不影響其它判斷。
  try {
    bot.onBotStatus((event) => {
      noteUpstreamPacket('notice/bot_status');
      const sub = String(event?.sub_type ?? '');
      snowlumaHealth.accountOnline = sub === 'online';
      if (sub === 'offline') {
        log('⚠️ SnowLuma 報告 QQ 賬號會話已離線（bot_status: offline）—— QQ 側掉線或被頂號，'
          + '在重新登錄之前群裡不會有任何消息進來。');
      } else if (sub === 'online') {
        log('SnowLuma 報告 QQ 賬號會話已上線（bot_status: online）');
      }
    });
  } catch (error) {
    log(`（bot_status 訂閱不可用（SnowLuma 運行時較舊？）：${error?.message ?? error}）`);
  }

  bot.on('open', () => {
    // 用實際連接地址（自愈後可能與 config 裡的初值不同，別打印過期的那個）
    const connectedUrl = bot.url ?? cfg.snowluma.wsUrl;
    snowlumaHealth.connected = true;
    log(`SnowLuma 已連接：${connectedUrl}`);
    // 「已連接」只說明與 SnowLuma 的 WebSocket 通了，**不說明 QQ 側收得到消息** ——
    // 這個區別見 startSnowlumaWatch 的說明。這裡順手把上游健康快照刷一次。
    void pollSnowlumaStatus();
    // 讀取機器人暱稱（用於社交模式"被提到"識別）；重連後也會刷新
    bot.getLoginInfo().then((login) => {
      if (login?.nickname) {
        selfNickname = String(login.nickname).toLowerCase();
        selfDisplayName = String(login.nickname).trim();
        log(`機器人暱稱: ${login.nickname}`);
      }
      if (login?.user_id != null) selfUserId = String(login.user_id);
    }).catch(() => {});
    // 連接成功後順手確認一下 token 是否已跟當前賬號對齊；不一致就寫回 config.json，
    // 讓 MCP 工具（另一個進程）也能拿到正確的 token。
    void syncTokenToFile();
  });

  /**
   * SnowLuma 恢復連接時自愈 accessToken。
   *
   * 為什麼需要：SnowLuma 的 OneBot 配置按賬號分文件（config/onebot_<QQ號>.json），
   * 每個賬號 token 不同。換賬號登錄後，config.json 裡的舊 token 會 401/連不上，
   * 而 SDK 的重連會一直用**構造時**那個 token 無限重試 —— 表現為"橋接活著但收發全廢"。
   * 這裡在每次重連失敗時重新發現當前賬號的 token 並熱更新，隨後自愈。
   */
  /**
   * 應用自愈結果：**HTTP token 與 WS token 是兩個不同的值**。
   *   - cfg.snowluma.accessToken → HTTP 調用（發語音、fetch_ptt_text、get_msg 等）與寫回 config.json
   *   - bot.accessToken          → WebSocket 連接（橋接的主鏈路，端口 3001）
   * 只修其中一個的話，橋接仍會以 1006 反覆重連（實測踩過）。
   */
  async function applyHealedTokens(r) {
    // ⚠️ 端點跟隨是可關的（`snowluma.followDiscoveredEndpoint: false`），默認保持原行為。
    //
    // 為什麼需要這個開關：自愈會拿 `discoverSnowLumaConnection()` **發現到的** wsUrl
    // 覆蓋掉配置裡的值，並寫回 config.json。這在"換了 QQ 賬號所以端口變了"的主場景下
    // 是對的（端口確實是 per-account 的），但它**不區分**「用戶寫的是一個過期值」和
    // 「用戶就是要指向別處」。後果：
    //   · 想跑第二個實例/指向另一份 SnowLuma 安裝（多賬號、測試、灰度）時，
    //     它會靜默把端點改回去、連到發現到的那一份 —— 表現為"消息發到了另一個賬號/群"，
    //     或者"我明明指向了 B 卻一直在收 A 的消息"，很難歸因；
    //   · 實測踩過：把 wsUrl 指向一個死端口想讓它"別連"，啟動後仍被改回真實端點並連上。
    // 關掉後僅更新與配置端點一致的 token，不能把另一實例的憑據套到用戶指定的地址。
    const followEndpoint = cfg.snowluma?.followDiscoveredEndpoint !== false;
    const sameEndpoint = (a, b) => {
      try { return new URL(String(a)).href.replace(/\/+$/, '') === new URL(String(b)).href.replace(/\/+$/, ''); }
      catch { return false; }
    };
    const acceptHttpToken = followEndpoint || sameEndpoint(r.baseUrl, cfg.snowluma.httpUrl || 'http://127.0.0.1:3000');
    const acceptWsToken = !!r.wsUrl && typeof r.wsToken === 'string'
      && (followEndpoint || sameEndpoint(r.wsUrl, cfg.snowluma.wsUrl));
    const httpToken = acceptHttpToken ? r.token : cfg.snowluma.accessToken;
    const wsToken = (acceptWsToken ? r.wsToken : bot.accessToken) || undefined;
    const wsUrl = followEndpoint && acceptWsToken ? r.wsUrl : cfg.snowluma.wsUrl;
    const wsChanged = bot.accessToken !== wsToken || bot.url !== wsUrl;
    bot.accessToken = wsToken;
    // 端口也是 per-account 的（實測：換賬號後 WS 從 3001 之類變到別的端口），
    // 只換 token 不換 URL 會一直 1006 重連。
    bot.url = wsUrl;
    if (wsChanged) log('🔄 SnowLuma WS 連接已更新');
    if (acceptHttpToken && cfg.snowluma.accessToken !== httpToken) {
      log('🔄 SnowLuma HTTP token 已更新');
      cfg.snowluma.accessToken = httpToken;
    }
    if (!acceptHttpToken || !acceptWsToken) {
      log('   已按 snowluma.followDiscoveredEndpoint=false 忽略其他端點及其憑據');
    }
    // 把確認可用的端點寫回 config.json：下次啟動直接就對了，不用再自愈一遍。
    // ⚠️ 必須在**改 cfg 之前**算出要寫什麼，但寫文件時對照的是**文件裡**的舊值 ——
    //    這裡顯式傳 wsUrl，且不依賴 cfg 的內存值來判斷"是否需要寫"。
    // 關掉端點跟隨時不寫 URL：否則"我設了別處"這件事會被自愈持久化地抹掉。
    cfg.snowluma.wsUrl = wsUrl;
    if (followEndpoint && r.baseUrl) cfg.snowluma.httpUrl = r.baseUrl;
    try {
      const w = persistSnowLumaEndpoint(path.join(ROOT, 'config.json'), {
        ...(acceptHttpToken ? { accessToken: httpToken } : {}),
        ...(followEndpoint ? { wsUrl, httpUrl: r.baseUrl } : {})
      });
      if (w.updated) log(`   已寫回 config.json：${Object.keys(w.changed).join(' / ')}`);
      else log('   config.json 端點已是最新，無需改寫');
    } catch (error) {
      log(`   ⚠️ 寫回 config.json 失敗：${error?.message ?? error}`);
    }
    // 更新了就讓 SDK 立刻用新參數重連（否則要等下一輪退避，最長要好幾秒）
    if (wsChanged) {
      try { bot.close(1000, 'token-refresh'); } catch {}
      try { bot.connect(); } catch {}
    }
    return wsChanged;
  }

  /** 只寫文件、不動物件（連接已成功時用）。 */
  async function syncTokenToFile() {
    try {
      const r = persistToken(path.join(ROOT, 'config.json'), cfg.snowluma.accessToken ?? '');
      // 只記「已寫回」，不打印 token 片段：日誌會被貼進 issue / 截圖，
      // 前 4 個字符同樣是憑據的一部分（CWE-532，見 PR #13）。
      if (r.updated) log('🔄 已把當前 token 寫回 config.json');
    } catch {}
  }

  let tokenHealAt = 0;
  async function healTokenIfStale(reason) {
    const now = Date.now();
    if (now - tokenHealAt < 10000) return;   // 節流：close 事件會連續觸發
    tokenHealAt = now;
    try {
      const r = await discoverSnowLumaConnection({ cfg, timeoutMs: 4000 });
      if (!r.ok) {
        log(`⚠️ token 自愈失敗（${reason}）：${r.error}`);
        return;
      }
      await applyHealedTokens(r);
      log(`   自愈完成：賬號 ${r.self?.user_id ?? '?'}（${reason}）`);
    } catch (error) {
      log(`⚠️ token 自愈異常：${error?.message ?? error}`);
    }
  }

  bot.on('close', (info) => {
    snowlumaHealth.connected = false;
    log(`SnowLuma 連接斷開（code=${info?.code ?? '?'}），重連中…`);
    // 連不上時最常見的原因就是換了 QQ 賬號 → token 變了；順手自愈。
    // 注意 1006 在**每次啟動**都可能出現一次：HTTP token 與 WS token 是兩個不同的值，
    // config.json 裡存的是前者，WS 需要用自愈發現的那個（詳見 bot.connect() 處的說明）。
    void healTokenIfStale(`close code=${info?.code ?? '?'}`);
  });
  bot.on('error', (error) => {
    // SDK 在 WS 升級被拒（401 / 建連失敗）時可能**只 emit error、不 emit close**，
    // 於是掛在 close 上的 token 自愈永遠不會觸發 —— 表現為「橋接活著但收發全廢」，
    // 用戶只能靠手工改 token 繞過去（issue #19）。這裡同樣嘗試一次（內部有 10s 節流）。
    const detail = error && typeof error === 'object'
      ? [error.code, error.message, error.reason, error.type].filter(Boolean).join(' | ') || JSON.stringify(error)
      : String(error ?? '');
    log(`SnowLuma 錯誤：${detail || '(無詳情)'}`);
    void healTokenIfStale(`error ${detail}`.trim().slice(0, 200));
  });

  // SnowLuma 尚未就緒時不阻塞橋接啟動：SDK 自帶後臺重連，DSH 側照常連接。
  bot.connect().catch((error) => {
    // 說明為什麼"第一次連不上"在這裡幾乎是**必然**的，避免用戶把它當成故障：
    // SnowLuma 的 **HTTP token（默認 3000）與 WS token（默認 3001）是兩個不同的值**
    // （實測：同一個賬號，兩者不同；config.json 只能存一個，存的是 HTTP 那個）。
    // 所以 WS 首次連接通常會被拒 → close(1006) → 觸發 token 自愈（重新發現 WS token）
    // → 重連成功後才是「SnowLuma 已連接」。若 homeDir 沒配/被移動/讀不到 SnowLuma 的
    // config/onebot_<QQ>.json，自愈就無從下手，這時才會一直連不上 —— 那種情況請查
    // 日誌裡的「token 自愈失敗」與 config.json 的 snowluma.homeDir。
    log(`SnowLuma 首次連接未成功（將在後臺自動重連並嘗試自愈 WS token）: ${error?.message ?? error}`);
  });
  log('橋接已啟動。按 Ctrl+C 退出。');
  // 預熱表情庫：啟動時同步一次 QQ 收藏表情，失敗不阻塞（AI 首次調用工具時還會再試）。
  if (cfg.socialV2?.sticker?.enabled !== false) {
    syncStickerLibrary(true).catch((error) => log('啟動預熱表情庫失敗:', error?.message ?? error));
  }
  startDshWatch();
  startSnowlumaWatch();
  // 每日整理輕量記憶：過期想法、超過 24 小時沒再提起的話題、30 天沒互動的群友印象。
  // 以前只在追加記憶時順帶清理；不寫記憶就永遠不清，陳舊內容會一直被注入提示詞。
  const sweepMemoriesV2 = (reason) => {
    const now = Date.now();
    let removedThought = 0;
    let removedTopic = 0;
    let removedImpression = 0;
    for (const st of socialV2.conversations.values()) {
      if (!st) continue;
      if (Array.isArray(st.pendingThoughts)) {
        const before = st.pendingThoughts.length;
        st.pendingThoughts = st.pendingThoughts.filter((t) => t && (!t.expiresAt || now < Number(t.expiresAt)));
        removedThought += before - st.pendingThoughts.length;
      }
      if (Array.isArray(st.activeTopics)) {
        const before = st.activeTopics.length;
        st.activeTopics = st.activeTopics.filter((t) => t && (!t.lastMentionAt || now - Number(t.lastMentionAt) < 24 * 3600 * 1000));
        removedTopic += before - st.activeTopics.length;
      }
      if (st.memberImpressions && typeof st.memberImpressions === 'object') {
        for (const [name, im] of Object.entries(st.memberImpressions)) {
          const seen = Number(im?.lastSeenAt) || 0;
          if (seen && now - seen > 30 * 24 * 3600 * 1000) {
            delete st.memberImpressions[name];
            removedImpression += 1;
          }
        }
      }
    }
    if (removedThought + removedTopic + removedImpression > 0) {
      saveSocialV2State();
      log(`[memory] 記憶整理(${reason})：清理過期想法 ${removedThought} 條、陳舊話題 ${removedTopic} 條、久未互動印象 ${removedImpression} 條`);
    } else {
      log(`[memory] 記憶整理(${reason})：沒有需要清理的條目`);
    }
  };
  setTimeout(() => sweepMemoriesV2('startup'), 60_000);
  setInterval(() => sweepMemoriesV2('daily'), 24 * 60 * 60 * 1000);
  startConsoleServer();

  await pumpMux();
}

process.on('SIGINT', () => {
  log('退出中…');
  saveState();
  releaseLock();
  process.exit(0);
});
process.on('SIGTERM', () => {
  saveState();
  releaseLock();
  process.exit(0);
});
process.on('unhandledRejection', (error) => {
  // 打出 stack：只記 message 的話，「偶發一次」和「已經壞了六小時」看起來一模一樣。
  log('未處理異常:', error?.stack ?? error?.message ?? error);
});
/**
 * 未捕獲異常兜底。
 *
 * 為什麼必須有：`log()` 是從 SnowLuma SDK 的 socket 事件回調裡被調用的，而 SDK 的
 * emitter 逐個調用監聽器、不做任何保護。stdout 的讀者（守護 cmd 窗口）一旦消失，
 * `console.log` 會拋 EPIPE —— 這個異常會一路穿過 log() → 監聽器 → emit → socket 回調，
 * 變成 uncaughtException。沒有兜底的話整個 24/7 進程直接死掉且不留堆棧，
 * 在 start.bat 的重啟循環裡就變成「每 5 秒崩一次」。
 */
process.on('uncaughtException', (error) => {
  try { log('致命異常（進程即將退出）:', error?.stack ?? error?.message ?? error); } catch {}
  try { saveState(); } catch {}
  releaseLock();
  process.exit(1);
});
process.on('exit', () => releaseLock());

main().catch((error) => {
  console.error('[bridge] 啟動失敗:', error);
  process.exit(1);
});
