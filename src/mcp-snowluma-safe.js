// 安全版 QQ MCP server（stdio）。由 DSH 的 MCP 客戶端 spawn。
//
// 安全設計：
// - 只暴露聊天所需的**安全動作子集**（查狀態/查群/查消息/發消息），
//   不暴露任何管理類動作（禁言、踢人、改群設置、文件上傳下載等）。
// - 發送類工具強制校驗白名單：目標群/私聊必須命中 config.json 的
//   allow.groups / allow.private，否則拒絕 —— agent 只能往被允許的地方發消息。
// - 所有調用走 OneBot HTTP API（httpUrl + accessToken）。
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
// 出站文本的敏感信息攔截**統一由橋接負責**（bridge.js 的 auditAndSend / 各發送端點的
// SENSITIVE_RE 校驗）：所有 QQ 發送都經由橋接 HTTP API，因此 MCP 側不再重複實現一遍。
// 這裡 import 只用於「出站審計口徑一致」的說明，不在 MCP 內做攔截——
// 在 MCP 裡攔會連「安全拒絕理由」都拿不到，反而讓模型無法把話說清楚。
import { SENSITIVE_RE } from './sensitive.js';
import { serializeModelData } from './qq-model-view.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

// ── 會話綁定（SELF_KEY）──────────────────────────────────────────────────────
//
// 橋接為每個 QQ 會話派生一個 MCP 進程，spawn 時注入 `QQ_BRIDGE_SELF_KEY=<該會話 key>`。
// 這個值**不由模型決定**（模型既看不到也改不了），因此可以當作可信身份。
//
// 為什麼必須有這道門：MCP 協議裡沒有「這次調用來自哪個會話」的字段，所有帶 `key`
// 參數的工具本來只能按**模型給的 key** 去解析會話令牌 —— 模型（或被注入的群友文本）
// 只要把 key 換成別的群號，就能讀到那個群的會話狀態。有了 SELF_KEY，凡帶 key 的調用
// 都先與它比對，不一致一律拒絕。
//
// 未注入 SELF_KEY 時（例如手動直跑本文件調試）**保持既有行為**，不因為缺少這個
// 環境變量而把整個 MCP 變成不可用 —— 那樣會讓部署升級變成一次硬故障。
const SELF_KEY = canonicalKey(process.env.QQ_BRIDGE_SELF_KEY) || '';
/** 所有「非當前會話」的拒絕共用同一句文案：不可區分，避免群號枚舉 oracle。 */
const SELF_KEY_DENIAL = '該會話不可用';

/** 歸一化會話 key（與橋接 canonicalKey 同口徑：去掉前導零、校驗正整數）。 */
function canonicalKey(value) {
  const m = /^(group|private):(\d{1,20})$/.exec(String(value ?? '').trim());
  if (!m) return '';
  const id = Number(m[2]);
  if (!Number.isSafeInteger(id) || id <= 0) return '';
  return `${m[1]}:${id}`;
}

/**
 * 校驗一次帶 key 的調用是否指向當前會話。
 * @returns {string} 拒絕理由；空串表示放行。
 */
function selfKeyGuard(key) {
  if (!SELF_KEY) return '';
  const canonical = canonicalKey(key);
  if (!canonical || canonical !== SELF_KEY) return SELF_KEY_DENIAL;
  return '';
}

function loadConfig() {
  try {
    let text = fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return JSON.parse(text);
  } catch {
    return {};
  }
}

const cfg = loadConfig();

function getConfig() {
  return loadConfig();
}

function getAccess() {
  const c = getConfig();
  return {
    allowGroups: (c.allow?.groups ?? []).map(String),
    allowPrivate: (c.allow?.private ?? []).map(String),
    denyGroups: (c.deny?.groups ?? []).map(String),
    denyPrivate: (c.deny?.private ?? []).map(String),
    allowAllWhenEmpty: c.allowAllWhenEmpty === true
  };
}

function getOneBotConfig() {
  const c = getConfig();
  return {
    httpUrl: (c.snowluma?.httpUrl ?? 'http://127.0.0.1:3000').replace(/\/+$/, ''),
    token: c.snowluma?.accessToken ?? ''
  };
}

// 與 bridge.allowed 保持一致：allow 列表為空時按 allowAllWhenEmpty 放行
function isAllowed(allowList, denyList, id, allowAllWhenEmpty) {
  const s = String(id);
  if (denyList.includes(s)) return false;
  if (allowList.length > 0) return allowList.includes(s);
  return allowAllWhenEmpty;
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

// 說明：本文件曾經有一對 escapeCqText() / messageSegments()，用於在 MCP 側構造消息段。
// 它們從來沒有被任何工具調用（發送一律走橋接的 /api/send/*，由橋接統一構造文本段並做
// CQ 轉義，見 bridge.js 的 onebotSend），屬於"看起來在防護、實際是死代碼"的假安全。
// 這裡直接刪除，避免以後有人以為 MCP 側還有一道 CQ 轉義而放鬆橋接那一層。

async function onebot(action, params = {}) {
  const { httpUrl, token } = getOneBotConfig();
  const res = await fetch(`${httpUrl}/${action}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(params),
    signal: AbortSignal.timeout(15000)
  });
  if (!res.ok) {
    const hint = res.status === 426 ? '；HTTP 426 通常表示 httpUrl 指向了 WebSocket 端口，請檢查 config.json 的 snowluma.httpUrl 是否為 OneBot HTTP API 地址' : '';
    throw new Error(`HTTP ${res.status}${hint}`);
  }
  const body = await res.json();
  if (body.status !== 'ok' || body.retcode !== 0) {
    throw new Error(`OneBot ${action} 失敗: retcode=${body.retcode} ${body.wording ?? ''}`);
  }
  return body.data;
}

// 橋接控制臺/內部 Agent API 訪問：二代仿真模式的狀態工具都通過這裡讀寫橋接內存態。
function agentApiBase() {
  const port = Number(getConfig().consolePort) || 3100;
  return `http://127.0.0.1:${port}`;
}
function readConsoleToken() {
  // 每次請求都重新讀取，優先 config.json 裡的 consoleToken，其次 state/console-token，
  // 避免 token 變化後 MCP 仍使用啟動時緩存的舊值導致一直 401。
  //
  // 必須與橋接的校驗口徑**完全一致**（bridge.js 的 startConsoleServer：長度 16~128、
  // 只允許 [A-Za-z0-9_-]，不合法就忽略並回退 state/console-token）。否則用戶手填一個
  // 短令牌時橋接會正常運行，而 MCP 拿著這個橋接根本不認的值去請求 —— 每個工具都 401，
  // 且錯誤信息裡看不出原因是"config.json 裡的令牌格式不合法"。
  try {
    const c = getConfig();
    const configured = String(c.consoleToken ?? '').trim();
    if (/^[A-Za-z0-9_-]{16,128}$/.test(configured)) return configured;
  } catch {}
  try {
    const tokenFile = path.join(ROOT, 'state', 'console-token');
    return fs.readFileSync(tokenFile, 'utf8').trim();
  } catch {
    return '';
  }
}

/**
 * 把橋接返回的 `error` 變成可讀文本。
 *
 * 為什麼必須有：橋接個別分支會回一個**對象**（例如 `{code, message}`），直接
 * `new Error(obj)` 會把它 String 成 "[object Object]" —— 模型和運維都讀不到任何信息。
 * r3 的已知未修項裡就記著 `qq_wait_for_messages` 出現過 `error: "\"Error: [object Object]\""`。
 */
function errorText(value, fallback) {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (value && typeof value === 'object') {
    try {
      const text = JSON.stringify(value);
      if (text && text !== '{}') return text.slice(0, 500);
    } catch {}
    const message = value.message ?? value.msg ?? value.error;
    if (typeof message === 'string' && message.trim()) return message.trim().slice(0, 500);
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return fallback;
}

async function agentApi(path, init = {}) {
  const timeoutMs = init.timeoutMs || 15000;
  const { timeoutMs: _omit, ...rest } = init;
  const headers = agentHeaders(rest.headers);
  const res = await fetch(`${agentApiBase()}${path}`, { ...rest, headers, signal: AbortSignal.timeout(timeoutMs) });
  let body = null;
  try { body = await res.json(); } catch { body = null; }
  if (!res.ok) {
    throw new Error(errorText(body?.error, `橋接 API HTTP ${res.status}`));
  }
  // 橋接的部分端點會用 200 + {ok:false,error} 表達業務失敗（例如發送被審計攔截）。
  // 不檢查 body.ok 會把「被攔截」當成「發送成功」上報給模型 —— 模型據此認為消息已發出，
  // 於是不再重試也不告訴用戶，是典型的靜默錯誤。
  if (body && typeof body === 'object' && body.ok === false) {
    throw new Error(errorText(body.error, '橋接 API 返回 ok:false（未說明原因）'));
  }
  return body;
}

/**
 * 橋接 API 請求頭（含控制臺令牌、x-agent-call 與調用方附加頭）。
 * 拆出來是為了長輪詢通道複用同一套鑑權，避免兩條通路口徑漂移。
 */
function agentHeaders(extra = {}) {
  const consoleToken = readConsoleToken();
  const headers = {
    'content-type': 'application/json',
    ...(consoleToken ? { 'x-console-token': consoleToken } : {}),
    ...(extra ?? {})
  };
  // 聲明「這是一次智能體調用」。橋接據此把「沒帶會話令牌」判定為**拒絕**，而不是
  // 退化成「管理端全權」——所以這個頭絕不能隨 token 一起被省略。歷史上 331/355/379/877
  // 行用 `...(token ? {headers:{...}} : {})` 把整個頭省掉了，於是「模型漏傳 token」
  // 不是被拒絕，反而提權成控制臺權限（confused deputy）。
  // 令牌本身仍然只在真有時才發：/api/status 的模式探測（legacyReadToolAllowed）本來就是
  // 無令牌調用，橋接對它單獨放行並按最小對象返回。
  headers['x-agent-call'] = '1';
  return headers;
}

/**
 * 長輪詢專用 POST（`node:http`，不經過 undici）。
 *
 * 為什麼必須單獨一條：Node 的全局 `fetch` 是 undici，自帶 300 秒 `headersTimeout`。
 * 而 `qq_wait_for_messages` 的常規用法就是 `timeoutMs=300000` 的沉睡前觀察 ——
 * 客戶端會在第 301 秒以 `fetch failed / Headers Timeout Error` 斷掉，橋接側的
 * 長輪詢卻還在跑滿自己的預算：AI 拿不到結果只能重試，而 `activeWaits` 仍佔著會話
 * （重新等待被 429），於是空轉燒 token（見 issue #24）。`node:http` 沒有默認響應超時，
 * 超時完全由這裡的計時器按調用方預算控制。
 */
function agentApiLongPoll(path, init = {}) {
  const timeoutMs = Math.max(1000, Number(init.timeoutMs) || 15000);
  const url = new URL(`${agentApiBase()}${path}`);
  const body = init.body == null ? '' : String(init.body);
  const headers = agentHeaders(init.headers);
  headers['content-length'] = Buffer.byteLength(body);
  return new Promise((resolve, reject) => {
    let settled = false;
    let req;
    let res;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(() => {
      const error = new Error(`等待超時（${Math.round(timeoutMs / 1000)}s）`);
      finish(error);
      req?.destroy(error);
      res?.destroy();
    }, timeoutMs);
    timer.unref?.();
    try {
      req = http.request({
        hostname: url.hostname,
        port: url.port || 80,
        path: url.pathname + url.search,
        method: init.method || 'GET',
        headers,
        timeout: 0
      }, (response) => {
        res = response;
        const chunks = [];
        let size = 0;
        response.on('data', (chunk) => {
          if (settled) return;
          size += chunk.length;
          // 橋接的 wait 響應本來就是小 JSON；超過 4MB 說明對端異常，別把內存吃光。
          if (size > 4 * 1024 * 1024) {
            finish(new Error('等待響應體過大，已中止'));
            response.destroy();
            return;
          }
          chunks.push(chunk);
        });
        response.on('error', (error) => finish(error));
        response.on('aborted', () => finish(new Error('等待響應中斷')));
        response.on('close', () => { if (!response.complete) finish(new Error('等待響應中斷')); });
        response.on('end', () => {
          if (settled) return;
          let parsed = null;
          try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { parsed = null; }
          const status = response.statusCode || 0;
          if (status < 200 || status >= 300) {
            finish(new Error(errorText(parsed?.error, `橋接 API HTTP ${status}`)));
            return;
          }
          if (parsed && typeof parsed === 'object' && parsed.ok === false) {
            finish(new Error(errorText(parsed.error, '橋接 API 返回 ok:false（未說明原因）')));
            return;
          }
          finish(null, parsed);
        });
      });
      req.on('error', (error) => finish(error));
      req.end(body);
    } catch (error) {
      finish(error);
      req?.destroy();
    }
  });
}

async function authorizeRead(key) {
  // 會話令牌必須顯式攜帶：橋接已把空令牌的請求一律拒絕（避免把該端點變成免鑑權入口）。
  // 舊只讀工具沒有令牌，因此它們改由 legacyReadToolAllowed() 做模式判定，不再調用本函數。
  throw new Error('舊只讀工具沒有會話令牌；請使用帶會話令牌的 v2 讀工具');
}

// 舊只讀工具（qq_status 之外的 qq_list_groups / qq_get_group_members / qq_get_group_history）
// 沒有會話令牌，因此**只能在封閉 agent（管理員私聊）裡使用**。
//
// 這裡用「確認是 closed-agent 才放行」的白名單寫法，而不是「看到 reserved2 就拒絕」的黑名單寫法：
// 橋接的 /api/status 在「帶 agent 令牌」時返回的是最小狀態對象（不含 mode 字段），
// 用 `status?.mode === 'reserved2'` 判斷會得到 undefined ⇒ 黑名單判定為假 ⇒ 舊工具被放行，
// 等於在二代仿真模式下把白名單群名、群成員名單注入模型上下文。
async function legacyReadToolAllowed() {
  const status = await agentApi('/api/status');
  return String(status?.mode ?? '') === 'closed-agent';
}

const server = new McpServer({ name: 'snowluma-safe', version: '0.2.2-rc1' });

// ── 工具開關必須在**註冊期**生效，而不是只在校驗期 ──────────────────────────
//
// 為什麼：每個工具的描述 + 參數 schema 都會隨 system prompt 在**每一次**請求裡重發
// （實測 41 個工具約 8.8k token）。只在校驗時 403 的話，被關掉的工具依然佔著上下文、
// 依然會讓模型看見並調用它（然後拿到一個錯誤），等於「關了個寂寞」。
//
// 這裡用一個註冊過濾器統一處理：開關關閉 ⇒ 該工具根本不註冊 ⇒ 既省 token 又不給模型誤調的機會。
// DSH 在啟動時讀取工具清單，所以關掉/打開後需要重啟 DSH 才會刷新（控制臺面板已註明）。
//
// 只列**各模式共用的工具不在其中**：qq_send_group_message / qq_send_private_message / qq_reply
// 同時服務 chat / reserved / closed-agent 模式，用 v2 的開關去決定它們是否註冊會誤傷其它模式，
// 所以這三個仍然只在調用時由橋接校驗。
const TOOL_CONFIG_FLAGS = {
  qq_get_prompt: 'getPrompt',
  qq_get_unread_messages: 'getUnread',
  qq_get_recent_messages: 'getRecent',
  qq_social_state: 'socialState',
  qq_mark_read: 'markRead',
  qq_set_wake_config: 'setWakeConfig',
  qq_send_burst: 'sendBurst',
  qq_send_message: 'sendMessage',
  qq_wait_for_messages: 'waitMessages',
  qq_report_feedback: 'feedback',
  qq_get_my_recent_messages: 'getMyRecent',
  qq_get_message_detail: 'getMessageDetail',
  qq_get_active_members: 'getActiveMembers',
  qq_get_group_members: 'getGroupMembers',
  qq_memory_append: 'memory',
  qq_memory_query: 'memory',
  qq_memory_remove: 'memory',
  qq_memory_clear: 'memory',
  qq_slang_query: 'slangQuery',
  qq_slang_submit: 'slangSubmit',
  qq_send_voice: 'sendVoice',
  qq_list_voices: 'sendVoice',
  // 下面這些曾經漏登記。漏一個不是"多註冊一個工具"那麼輕：橋接那邊按 `v2ToolEnabled(flag)`
  // 在**調用期**一律 403，而這裡不登記就等於"控制臺顯示已關閉、模型每次請求仍收到它的完整
  // 描述與參數 schema，然後調用它、再拿到 403"——既白燒 token（本文件開頭 176 行起就是為省這份
  // token 才改註冊期過濾的），又誘導模型誤調。`qq_set_sticker_remark` 默認就是 `false`
  // （見 bridge.js 的 socialV2.tools 默認表），所以此前它一直是"默認關閉卻仍然可見"。
  qq_send_poke: 'sendPoke',
  qq_get_message_images: 'getImages',
  qq_get_forward_msg: 'getForwardMsg',
  qq_list_stickers: 'listStickers',
  qq_get_sticker_image: 'getStickerImage',
  qq_send_sticker: 'sendSticker',
  qq_collect_sticker: 'collectSticker',
  qq_get_self_image: 'getSelfImage',
  qq_sticker_note: 'stickerNote',
  qq_set_sticker_remark: 'setStickerRemark',
};
const disabledTools = [];
// 別名必須同時出現在 schema 與規範化入口中，否則 Zod 會先把它丟棄。
// 只兼容已有的等價參數，不把消息裡的空格解釋成分條。
const TOOL_ARGUMENT_ALIASES = {
  qq_send_message: { key: ['target'], messages: ['message', 'text', 'content'] },
  qq_get_message_detail: { key: ['target'] }
};

function foldArgumentAliases(args, aliases, required = new Set()) {
  const next = { ...args };
  for (const [canonical, alternatives] of Object.entries(aliases)) {
    const supplied = [canonical, ...alternatives].filter((field) => args[field] !== undefined);
    if (!supplied.length) {
      if (required.has(canonical)) throw new Error(`缺少參數 ${canonical}（也可使用 ${alternatives.join('/')}）`);
      continue;
    }
    const comparable = (value) => canonical === 'key' ? (canonicalKey(value) || String(value)) : JSON.stringify(value);
    if (supplied.some((field) => comparable(args[field]) !== comparable(args[supplied[0]]))) {
      throw new Error(`參數 ${canonical} 與其別名 ${alternatives.join('/')} 衝突，請只傳一種寫法`);
    }
    next[canonical] = canonical === 'key' ? (canonicalKey(args[supplied[0]]) || args[supplied[0]]) : args[supplied[0]];
    for (const field of alternatives) delete next[field];
  }
  return next;
}

function normalizeWakeArguments(config) {
  const next = { ...config };
  if (next.mode !== undefined) {
    const mode = String(next.mode).trim().toLowerCase();
    if (['diving', 'silent', 'quiet', 'sleep', 'normal', '潛水', '安靜', '正常'].includes(mode)) next.mode = 'diving';
    else if (['active', 'chat', 'talking', '活躍'].includes(mode)) next.mode = 'active';
    else throw new Error('mode 無效：請使用 diving（潛水/安靜）或 active（活躍）');
  }
  if (next.triggers) {
    const triggers = { ...next.triggers };
    for (const field of ['keywords', 'keyword']) {
      if (triggers[field] === undefined) continue;
      if (typeof triggers[field] === 'boolean') {
        throw new Error('keyword/keywords 需要關鍵詞字符串或數組；不能用布爾值開啟，保留原關鍵詞時請省略該字段');
      }
      triggers[field] = (Array.isArray(triggers[field]) ? triggers[field] : triggers[field].split(/[,，、\s]+/))
        .map((value) => String(value).trim()).filter(Boolean);
    }
    next.triggers = foldArgumentAliases(triggers, {
      atMention: ['at'], nameMention: ['name'], keywords: ['keyword'], probability: ['prob']
    });
  }
  return next;
}

{
  const registerTool = server.registerTool.bind(server);
  server.tool = (name, ...rest) => {
    const flag = TOOL_CONFIG_FLAGS[name];
    if (flag && cfg.socialV2?.tools?.[flag] === false) {
      disabledTools.push(`${name}(${flag})`);
      return undefined;
    }
    // ── 會話綁定閘門（SELF_KEY）──────────────────────────────────────────────
    //
    // 在**統一註冊點**包一層，而不是逐個改 31 個帶 key 的工具 —— 逐改容易漏
    // （新增工具時忘了加），而這裡是所有工具必經之路。
    //
    // 判據是「參數表裡**聲明**了 key」，不是「運行時 arguments 裡有沒有 key」：
    // 聲明才是工具的身份，運行時 arguments 是模型可控的 —— 用它來判斷
    // 「該不該校驗」等於讓攻擊者自己選考卷。
    const schema = rest.length >= 2 ? rest[rest.length - 2] : undefined;
    const handler = rest[rest.length - 1];
    const shape = { ...schema };
    const aliases = TOOL_ARGUMENT_ALIASES[name] || {};
    const required = new Set();
    for (const [canonical, alternatives] of Object.entries(aliases)) {
      if (!schema[canonical].isOptional()) required.add(canonical);
      shape[canonical] = schema[canonical].optional();
      for (const alias of alternatives) shape[alias] = schema[canonical].optional().describe(`${canonical} 的別名；請只使用一種寫法`);
    }
    const guarded = async (args, ...tail) => {
      let canonicalArgs;
      try { canonicalArgs = foldArgumentAliases(args, aliases, required); }
      catch (error) { return { content: [{ type: 'text', text: `參數錯誤：${error.message}` }], isError: true }; }
      if (Object.prototype.hasOwnProperty.call(schema, 'key')) {
        const denial = selfKeyGuard(canonicalArgs?.key);
        if (denial) {
          return { content: [{ type: 'text', text: denial }], isError: true };
        }
      }
      return handler(canonicalArgs, ...tail);
    };
    // 舊 tool(rawShape) 的默認策略是 strip；改用公開註冊接口保留 strict，未知鍵明確失敗。
    return registerTool(name, { description: rest[0], inputSchema: z.object(shape).strict() }, guarded);
  };
}

server.tool(
  'qq_status',
  '查詢 QQ 機器人登錄狀態與賬號信息（只讀）。',
  {},
  async () => {
    try {
      const login = await onebot('get_login_info');
      let status = {};
      try { status = await onebot('get_status'); } catch {}
      return { content: [{ type: 'text', text: serializeModelData({ ...login, online: status.online, good: status.good }) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `查詢失敗：${error?.message ?? error}` }], isError: true };
    }
  }
);

// ── 舊只讀工具：**按啟動時的橋接模式決定是否註冊** ─────────────────────────
//
// 為什麼必須在註冊期就砍掉（而不是只在調用期 403）：
//   每個工具的描述 + 參數 schema 都隨 system prompt 在**每一次**請求裡重發。
//   實測一份 reserved2 會話的請求頭是「58 個工具 / 45.5 KB schema（≈14k token/次）」，
//   其中 3 箇舊只讀工具在 reserved2 下**必然**返回 403，卻照樣佔著 2500+ 字節；
//   更要命的是它們會誘導模型誤調（實測 turn10 有一次 qq_get_group_members → 403，白燒一步）。
//   本文件開頭（TOOL_CONFIG_FLAGS 那段）已經為「關掉的工具」立過同樣的規矩，這裡補齊模式維度。
//
// 語義：舊只讀工具沒有會話令牌，`legacyReadToolAllowed()` 只放行 closed-agent。
//   所以只有在 closed-agent 下注冊它們才有意義。探測失敗（讀不到狀態文件）時按「註冊」處理：
//   那種情況下所有 QQ 工具都不可用，少註冊只會讓模型看到更少的失敗路徑，不必激進。
//
// ⚠️ 為什麼讀 `state/mode.json` 而**不**去問 `/api/status`：
//   註冊發生在模塊加載期，走網絡就得用 top-level await；而本文件會被若干離線迴歸
//   （test-audit-security-mcp.mjs）用 `vm`/`new Function` 求值，那裡沒有 TLA —— 會直接
//   `ReferenceError: await is not defined`，把整批斷言打紅。模式文件是橋接每次切換模式時
//   原子寫出的（bridge.js 的 writeMode），與 `/api/status` 同源，讀盤既準確又是同步的。
const bootBridgeMode = (() => {
  try {
    const raw = fs.readFileSync(path.join(ROOT, 'state', 'mode.json'), 'utf8');
    const parsed = JSON.parse(raw);
    return String(parsed?.mode ?? '').trim();
  } catch { return ''; }
})();
const registerLegacyReadTools = bootBridgeMode === '' || bootBridgeMode === 'closed-agent';
if (!registerLegacyReadTools) {
  console.error(`[snowluma-safe] 當前橋接模式 ${bootBridgeMode}：不註冊舊只讀工具（qq_list_groups / qq_get_group_history），改用帶令牌的 v2 讀工具`);
}

if (registerLegacyReadTools) {
server.tool(
  'qq_list_groups',
  '列出機器人所在的全部 QQ 群（只讀）：群號、群名。',
  {},
  async () => {
    // 舊只讀工具沒有 agent token：只允許在封閉 agent（管理員私聊）裡使用。
    // 判定失敗一律拒絕（fail-closed），不依賴「看到某個模式才拒絕」的黑名單寫法。
    try {
      if (!(await legacyReadToolAllowed())) {
        return { content: [{ type: 'text', text: '舊只讀工具僅在封閉 agent（管理員私聊）模式可用；其它模式請使用帶會話令牌的 v2 讀工具' }], isError: true };
      }
    } catch (error) {
      return { content: [{ type: 'text', text: `無法確認當前模式，拒絕執行：${error?.message ?? error}` }], isError: true };
    }
    try {
      const a = getAccess();
      const data = await onebot('get_group_list');
      const list = (Array.isArray(data) ? data : (data?.data ?? []))
          .filter((g) => isAllowed(a.allowGroups, a.denyGroups, g.group_id, a.allowAllWhenEmpty))
          .map((g) => ({ group_id: g.group_id, group_name: g.group_name }));
      return { content: [{ type: 'text', text: serializeModelData(list) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `查詢失敗：${error?.message ?? error}` }], isError: true };
    }
  }
);
}

// 群成員列表：**換成 v2 形態**（key + token）。
//
// 為什麼不再沿用舊的無令牌版本：它是 qq-chat-v2 預設裡唯一被點名的"拿 QQ 號"的途徑
// （見 dsh/agent-presets/qq-chat-v2/agent.cordis.yml 第 6 條），但舊版在 reserved2 下必然 403
// —— 預設教模型用一個永遠失敗的工具，等於每次都白燒一步。改成 v2 後同一個名字在兩種模式下都成立。
server.tool(
  'qq_get_group_members',
  '列出指定群的成員（只讀）：QQ 號、暱稱、群名片。等特定的人、要 @ 某個人、或需要確認誰在群裡時用；QQ 號取返回裡的 userId。只返回白名單群，且只讀取橋接允許的會話。',
  {
    key: z.string().describe('會話 key，格式 group:群號'),
    token: z.string().optional().describe('會話令牌（見喚醒提示中的【會話令牌】；closed-agent 模式不需要）'),
    limit: z.number().optional().describe('最多返回多少成員，默認 50，最大 100')
  },
  async ({ key, token, limit }) => {
    try {
      const q = new URLSearchParams({ key });
      if (limit != null) q.set('limit', String(limit));
      // token 可選：closed-agent（管理員私聊）裡代理沒有會話令牌，走的是操作者路徑；
      // 橋接那邊的白名單/模式判定對**這條**請求同樣生效（不依賴 header 是否存在）。
      const data = await agentApi(`/api/socialV2/group-members?${q.toString()}`, token ? { headers: { 'x-agent-token': token } } : {});
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `獲取群成員失敗：${error?.message ?? error}` }], isError: true };
    }
  }
);

if (registerLegacyReadTools) {
server.tool(
  'qq_get_group_history',
  '獲取指定群的最近消息歷史（只讀）。messageSeq 可選：從該消息序號往前取。注意：是否可用取決於 SnowLuma 是否實現 get_group_msg_history。',
  { groupId: z.union([z.number(), z.string()]).describe('群號'), messageSeq: z.number().optional().describe('起始消息序號（可選）') },
  async ({ groupId, messageSeq }) => {
    const g = String(groupId);
    try {
      if (!(await legacyReadToolAllowed())) {
        return { content: [{ type: 'text', text: '舊只讀工具僅在封閉 agent（管理員私聊）模式可用；其它模式請使用帶會話令牌的 v2 讀工具' }], isError: true };
      }
    } catch (error) {
      return { content: [{ type: 'text', text: `無法確認當前模式，拒絕讀取：${error?.message ?? error}` }], isError: true };
    }
    const a = getAccess();
    if (!isAllowed(a.allowGroups, a.denyGroups, g, a.allowAllWhenEmpty)) {
      return { content: [{ type: 'text', text: `拒絕：群 ${g} 不在只讀白名單中` }], isError: true };
    }
    try {
      const params = { group_id: Number(g) };
      if (messageSeq !== undefined) params.message_seq = messageSeq;
      const data = await onebot('get_group_msg_history', params);
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `查詢失敗：${error?.message ?? error}` }], isError: true };
    }
  }
);
}

server.tool(
  'qq_send_group_message',
  '向指定 QQ 群發送一條純文本消息；如需引用某條消息，可傳 replyToMessageId（非零整數，可為負數），可先用 qq_get_recent_messages / qq_get_message_detail 查詢。二代模式（reserved2）下這是可用的發送工具之一，但優先使用 qq_send_message；reserved2 下調用時必須攜帶會話令牌 token，否則會被拒絕。不要在發送後輸出“已發送”類彙報。目標群必須命中系統白名單（config.json 的 allow.groups），否則拒絕。',
  {
    groupId: z.union([z.number(), z.string()]).describe('群號（必須在白名單內）'),
    message: z.string().describe('消息文本，純文本，不要用 Markdown 或 CQ 碼'),
    replyToMessageId: z.union([z.number(), z.string()]).optional().describe('要引用/回覆的消息 id（非零整數，可為負數，可選）'),
    token: z.string().optional().describe('二代會話令牌（reserved2 模式下必填；closed-agent 模式不需要）')
  },
  async ({ groupId, message, replyToMessageId, token }) => {
    try {
      const cleanMessage = unquoteJsonString(message);
      const data = await agentApi('/api/send/group', {
        method: 'POST',
        // token 既放 body（兼容舊調用）又放 header：橋接的「agent 流量」判定基於 header，
        // 只帶 body 會讓這條請求在橋接眼裡像控制臺請求，繞過 agent 專用的閘門與審計。
        ...(token ? { headers: { 'x-agent-token': token } } : {}),
        body: JSON.stringify({ groupId: String(groupId), message: cleanMessage, replyToMessageId, token: token || undefined })
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `發送失敗：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_reply',
  '在指定 QQ 群裡引用/回覆某條消息，併發送一條文本。適合群消息很多、需要明確“我回的是哪條”時使用；replyToMessageId 是被引用消息的 id（非零整數，QQ 消息 id 可能為負數），可先用 qq_get_recent_messages / qq_get_unread_messages / qq_get_message_detail 查到具體消息內容和 id。發送前橋接會校驗該 id 存在且屬於當前會話。二代模式下這是你正常可用的引用工具，但不要每條都引用。只有以下情況才需要引用：① 你這條消息指向的人或消息並非最新一條別人的消息（也就是你在回更早的某條）；② 你連續幾句話裡不同消息指代的是不同的消息或不同的人。其他情況（上下文唯一、剛在接同一條最新消息）不要引用，別讓對方猜，也別為了用工具而用。reserved2 下調用時必須攜帶會話令牌 token。目標群必須命中系統白名單（config.json 的 allow.groups），否則拒絕。',
  {
    groupId: z.union([z.number(), z.string()]).describe('群號（必須在白名單內）'),
    replyToMessageId: z.union([z.number(), z.string()]).describe('被引用/回覆的消息 id（非零整數，可為負數）'),
    message: z.string().describe('要發送的文本，純文本，不要用 Markdown 或 CQ 碼'),
    token: z.string().optional().describe('二代會話令牌（reserved2 模式下必填；closed-agent 模式不需要）')
  },
  async ({ groupId, replyToMessageId, message, token }) => {
    try {
      const cleanMessage = unquoteJsonString(message);
      const data = await agentApi('/api/send/reply', {
        method: 'POST',
        ...(token ? { headers: { 'x-agent-token': token } } : {}),
        body: JSON.stringify({ groupId: String(groupId), replyToMessageId, message: cleanMessage, token: token || undefined })
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `發送失敗：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_send_private_message',
  '向指定 QQ 好友發送一條私聊消息。若提供 replyToMessageId，會以 QQ 引用/回覆形式發出（引用條 + 文本）。replyToMessageId 必須是非零整數消息 id（QQ 消息 id 可能為負數），可先用 qq_get_message_detail 查詢。二代模式（reserved2）下這是可用的發送工具之一，但優先使用 qq_send_message；調用時必須攜帶會話令牌 token，否則會被拒絕。不要在發送後輸出“已發送”類彙報。目標 QQ 必須命中系統白名單（config.json 的 allow.private），否則拒絕。',
  {
    userId: z.union([z.number(), z.string()]).describe('好友 QQ 號（必須在白名單內）'),
    message: z.string().describe('消息文本，純文本，不要用 Markdown 或 CQ 碼'),
    replyToMessageId: z.union([z.number(), z.string()]).optional().describe('要引用/回覆的消息 id（非零整數，可為負數，可選）'),
    token: z.string().optional().describe('二代會話令牌（reserved2 模式下必填；closed-agent 模式不需要）')
  },
  async ({ userId, message, replyToMessageId, token }) => {
    try {
      const cleanMessage = unquoteJsonString(message);
      const data = await agentApi('/api/send/private', {
        method: 'POST',
        ...(token ? { headers: { 'x-agent-token': token } } : {}),
        body: JSON.stringify({ userId: String(userId), message: cleanMessage, replyToMessageId, token: token || undefined })
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `發送失敗：${error?.message ?? error}` }], isError: true };
    }
  }
);

// ── 二代仿真模式（reserved2）工具 ─────────────────────────────────────────
server.tool(
  'qq_get_prompt',
  '查看當前二代仿真模式的提示詞/角色/推薦值/可用工具/當前喚醒配置（只讀）。',
  { key: z.string().describe('會話 key，格式 group:群號 或 private:QQ號'), token: z.string().describe('會話令牌（見喚醒提示中的【會話令牌】）') },
  async ({ key, token }) => {
    try {
      const data = await agentApi(`/api/socialV2/prompt?key=${encodeURIComponent(key)}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `獲取提示詞失敗：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_get_unread_messages',
  '查看未讀消息，不自動標記已讀。大量積壓或快照 partial=true 時，用 afterSeq=readThroughSeq 從水位後按時間順序補讀；從最早未讀開始傳 0。',
  {
    key: z.string().describe('會話 key，格式 group:群號 或 private:QQ號'),
    token: z.string().describe('會話令牌（見喚醒提示中的【會話令牌】）'),
    limit: z.number().optional().describe('最多返回條數，默認 30，最大 100'),
    afterSeq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional().describe('讀取本地 seq 大於此水位的最早一頁；省略則沿用返回最新一頁的舊行為')
  },
  async ({ key, token, limit, afterSeq }) => {
    try {
      const data = await agentApi(`/api/socialV2/unread?key=${encodeURIComponent(key)}&limit=${limit ?? 30}${afterSeq === undefined ? '' : `&afterSeq=${afterSeq}`}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `獲取未讀消息失敗：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_get_recent_messages',
  '查看指定會話的最近消息（只讀），支持 offset 擴大範圍。',
  {
    key: z.string().describe('會話 key，格式 group:群號 或 private:QQ號'),
    token: z.string().describe('會話令牌（見喚醒提示中的【會話令牌】）'),
    limit: z.number().optional().describe('最多返回條數，默認 20，最大 100'),
    offset: z.number().optional().describe('跳過最近 N 條，用於向前翻看更早消息，默認 0')
  },
  async ({ key, token, limit, offset }) => {
    try {
      const data = await agentApi(`/api/socialV2/recent?key=${encodeURIComponent(key)}&limit=${limit ?? 20}&offset=${offset ?? 0}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `獲取最近消息失敗：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_social_state',
  '查看指定會話的二代仿真狀態：WakeConfig、未讀數、上次喚醒原因、上次發言時間等（只讀）。',
  { key: z.string().describe('會話 key，格式 group:群號 或 private:QQ號'), token: z.string().describe('會話令牌（見喚醒提示中的【會話令牌】）') },
  async ({ key, token }) => {
    try {
      const data = await agentApi(`/api/socialV2/state?key=${encodeURIComponent(key)}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `獲取狀態失敗：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_mark_read',
  '將指定會話已查看的未讀消息標記為已讀。throughSeq 使用最近讀取結果的 readThroughSeq，避免清除讀取後才到達的新消息；省略 throughSeq 會按舊行為清空當前全部未讀，因此推薦始終帶上水位。注意：每次設置潛水/下一次喚醒前，橋接要求先用 qq_wait_for_messages(timeoutMs=300000) 完成一次沉睡前觀察：5 分鐘內沒人說話可 mark_read 收尾沉睡；期間有人發新消息則先查看 newMessages，判斷不需要你參與也可直接 mark_read 收尾；若你參與了回覆，則下次想睡需重新等待觀察窗口。',
  {
    key: z.string().describe('會話 key，格式 group:群號 或 private:QQ號'),
    token: z.string().describe('會話令牌（見喚醒提示中的【會話令牌】）'),
    throughSeq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional().describe('本次確認已讀的消息水位，使用已查看結果中的 readThroughSeq；不會清除更晚到達的消息')
  },
  async ({ key, token, throughSeq }) => {
    try {
      const data = await agentApi('/api/socialV2/mark-read', { method: 'POST', body: JSON.stringify({ key, throughSeq }), headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `標記已讀失敗：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_set_wake_config',
  '設置指定會話的二代喚醒配置：mode/無限期或有限時間/提前喚醒條件（@、名字、關鍵詞、提問、拍一拍、概率、anyMessage、指定成員）。triggers.speakerIds 是可選的“指定群友發言喚醒”：填一個或多個群友 QQ 號後，只要其中任意一位在群裡發言就會喚醒你；不設置則不啟用。適合在等某個人回覆、或某人反應慢怕錯過時使用。triggers.poke 開啟後，群裡有人拍一拍（包括拍你或拍別人）會喚醒你。注意：每次設置潛水/下一次喚醒前需先用 qq_wait_for_messages(timeoutMs=300000) 完成一次沉睡前觀察：5 分鐘內沒人說話可設置並沉睡；期間有人發新消息則先查看 newMessages，判斷不需要你參與可直接設置並沉睡；若你參與了回覆，則下次想睡需重新等待觀察窗口。',
  {
    key: z.string().describe('會話 key，格式 group:群號 或 private:QQ號'),
    token: z.string().describe('會話令牌（見喚醒提示中的【會話令牌】）'),
    throughSeq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional().describe('可同時確認已讀：使用已查看結果中的 readThroughSeq，省去額外 qq_mark_read；不傳則只設置喚醒配置。若 markRead 工具被關閉，該水位會被忽略，本工具只設置喚醒配置'),
    config: z.object({
      mode: z.string().optional().describe('diving=潛水，active=活躍；兼容 silent/quiet/sleep/normal/潛水/安靜/正常 表示 diving'),
      infinite: z.boolean().optional().describe('true=無限期，只有條件命中才喚醒；false=有限時間'),
      sleepMs: z.number().optional().describe('有限潛水毫秒數（從當前時間起算）'),
      sleepUntil: z.string().optional().describe('有限潛水截止時間 ISO 字符串，優先級高於 sleepMs'),
      triggers: z.object({
        atMention: z.boolean().optional().describe('被 @ 或引用自己時喚醒'),
        nameMention: z.boolean().optional().describe('被叫名字/暱稱時喚醒'),
        speakerIds: z.array(z.union([z.number(), z.string()])).max(20).optional().describe('指定群友 QQ 號數組：這些群友中任意一位發言時喚醒（可選，最多 20 個，不設置則不啟用；私聊不適用，設置會被橋接清除；可從 qq_get_active_members / qq_get_group_members / qq_get_message_detail 的 userId/user_id 獲取）'),
        keywords: z.union([z.array(z.union([z.string(), z.number()])), z.string()]).optional().describe('出現任意關鍵詞時喚醒；可傳數組或逗號/頓號/空白分隔的字符串'),
        question: z.boolean().optional().describe('被直接提問/點名挑戰時喚醒'),
        poke: z.boolean().optional().describe('有人拍一拍時喚醒（群聊包括拍你和拍別人，私聊為對方拍你）'),
        anyMessage: z.boolean().optional().describe('任意新消息都喚醒（活躍模式）'),
        probability: z.number().optional().describe('普通消息按該概率隨機喚醒（0~1）'),
        at: z.boolean().optional().describe('atMention 的別名'),
        name: z.boolean().optional().describe('nameMention 的別名'),
        keyword: z.union([z.array(z.union([z.string(), z.number()])), z.string(), z.boolean()]).optional().describe('keywords 的別名，需要具體關鍵詞；布爾值會明確拒絕'),
        prob: z.number().optional().describe('probability 的別名')
      }).strict().optional(),
      batchWindowMs: z.number().optional().describe('多條消息合併喚醒窗口（毫秒，>=1000）')
    }).strict().describe('要設置的喚醒配置，缺省字段保留原值；未知字段會明確報錯')
  },
  async ({ key, token, config, throughSeq }) => {
    try {
      const canonicalConfig = normalizeWakeArguments(config);
      const data = await agentApi('/api/socialV2/wake-config', { method: 'POST', body: JSON.stringify({ key, config: canonicalConfig, throughSeq }), headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `設置喚醒配置失敗：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_send_burst',
  '在指定 QQ 群分多條發送消息（二代仿真模式專用），橋接會按真人化隨機間隔發送。暫不支持引用，需要引用請用 qq_reply。注意：數組裡的每個字符串就是一條 QQ 消息，字符串內部不要用空格分隔中文短句，需要多條請用數組元素；每條消息要讀起來完整，不要把同一句話拆到兩條裡。',
  {
    groupId: z.union([z.number(), z.string()]).describe('群號（必須在白名單內）'),
    token: z.string().describe('會話令牌（見喚醒提示中的【會話令牌】）'),
    messages: z.union([z.array(z.string()).min(1), z.string()]).describe('要發送的消息數組，每條為純文本；也兼容傳入 JSON 數組字符串')
  },
  async ({ groupId, token, messages }) => {
    try {
      const key = `group:${groupId}`;
      let finalMessages = messages;
      if (typeof finalMessages === 'string') {
        const trimmed = finalMessages.trim();
        // 兼容模型把數組序列化成 JSON 字符串傳入的情況，例如 "[...]"。
        if (trimmed.startsWith('[')) {
          try {
            const parsed = JSON.parse(trimmed);
            if (Array.isArray(parsed)) finalMessages = parsed.map(String);
          } catch {}
        } else if (trimmed.startsWith('"')) {
          // 兼容模型把單條消息序列化成 JSON 字符串的情況，例如 "\"你好\"" → "你好"。
          try {
            const parsed = JSON.parse(trimmed);
            if (typeof parsed === 'string') finalMessages = parsed;
            else if (Array.isArray(parsed)) finalMessages = parsed.map(String);
          } catch {}
        }
      }
      const data = await agentApi('/api/socialV2/send-burst', {
        method: 'POST',
        body: JSON.stringify({ key, messages: finalMessages }),
        headers: { 'x-agent-token': token },
        timeoutMs: 300000
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `分條發送失敗：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_send_message',
  '統一發送工具：可發一條或多條，可引用某條消息，可自定義/按字數計算條間時間差。二代仿真模式專用。注意：字符串=一條消息，數組=多條消息；每個字符串內部不要用空格分隔中文短句，需要多條請用數組元素；每條消息要讀起來完整，不要把同一句話拆到兩條裡。只有以下情況才需要傳 replyToMessageId 引用：① 你這條消息指向的人或消息並非最新一條別人的消息（也就是你在回更早的某條）；② 你連續幾句話裡不同消息指代的是不同的消息或不同的人。其他情況（上下文唯一、剛在接同一條最新消息）不要引用，別讓對方猜，也別為了用工具而用。',
  {
    key: z.string().describe('會話 key，格式 group:群號 或 private:QQ號'),
    token: z.string().describe('會話令牌（見喚醒提示中的【會話令牌】）'),
    messages: z.union([z.string(), z.array(z.string()).min(1)]).describe('要發送的內容：字符串=一條；數組=分多條'),
    replyToMessageId: z.union([z.number(), z.string()]).optional().describe('要引用/回覆的消息 id（非零整數，可為負數，可選）'),
    atUserId: z.union([z.number(), z.string()]).optional().describe('要 @ 的群成員 QQ 號（群聊中用於點名某個人；與引用二選一即可，不要濫用）'),
    gapMode: z.enum(['auto', 'fixed', 'byLength']).optional().describe('auto=橋接隨機；fixed=固定間隔；byLength=按字數計算'),
    gapMs: z.number().optional().describe('fixed 模式下的統一間隔（毫秒）'),
    gaps: z.array(z.number()).optional().describe('fixed 模式下逐條間隔（長度=條數-1）')
  },
  async ({ key, token, messages, replyToMessageId, atUserId, gapMode, gapMs, gaps }) => {
    try {
      let finalMessages = messages;
      if (typeof finalMessages === 'string') {
        const trimmed = finalMessages.trim();
        // 兼容模型把數組序列化成 JSON 字符串傳入的情況，例如 "[...]"。
        if (trimmed.startsWith('[')) {
          try {
            const parsed = JSON.parse(trimmed);
            if (Array.isArray(parsed)) finalMessages = parsed.map(String);
          } catch {}
        } else if (trimmed.startsWith('"')) {
          // 兼容模型把單條消息序列化成 JSON 字符串的情況，例如 "\"你好\"" → "你好"。
          try {
            const parsed = JSON.parse(trimmed);
            if (typeof parsed === 'string') finalMessages = parsed;
            else if (Array.isArray(parsed)) finalMessages = parsed.map(String);
          } catch {}
        }
      }
      const data = await agentApi('/api/socialV2/send-message', {
        method: 'POST',
        body: JSON.stringify({ key, messages: finalMessages, replyToMessageId, atUserId: atUserId ?? null, gapMode, gapMs, gaps }),
        headers: { 'x-agent-token': token },
        timeoutMs: 300000
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `發送失敗：${error?.message ?? error}` }], isError: true };
    }
  }
);

if (cfg.socialV2?.tools?.sendPoke !== false) {
  server.tool(
    'qq_send_poke',
    '發送 QQ 拍一拍（群聊/私聊）。適合用“戳一下”代替一句廢話、提醒對方、自然回應別人的拍一拍，或偶爾主動戳一下正在聊的人/熟人——這樣更擬真；但別頻繁，真人不會一直戳人。群聊必須傳 targetUserId（要拍的群友 QQ 號，可從 qq_get_active_members / qq_get_message_detail 的 userId 獲取）；私聊可不傳 targetUserId（默認拍當前私聊對象）。reserved2 下必須攜帶會話令牌 token，發送會受橋接白名單與發送頻率限制。',
    {
      key: z.string().describe('會話 key，格式 group:群號 或 private:QQ號'),
      token: z.string().describe('會話令牌（見喚醒提示中的【會話令牌】）'),
      targetUserId: z.union([z.number(), z.string()]).optional().describe('要拍的群友 QQ 號（群聊必填；私聊可選）')
    },
    async ({ key, token, targetUserId }) => {
      try {
        const data = await agentApi('/api/socialV2/send-poke', {
          method: 'POST',
          body: JSON.stringify({ key, targetUserId: targetUserId != null ? String(targetUserId) : '' }),
          headers: { 'x-agent-token': token },
          timeoutMs: 60000
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `拍一拍失敗：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

server.tool(
  'qq_friend_request',
  '處理 QQ 好友申請，僅限管理員私信（ownerQQ 的 private 會話）調用，其它會話調用會被拒絕。action="list" 查看待處理申請（含申請人 QQ 與附言）；action="approve" 或 "reject" 配合 userId 同意/拒絕。注意：QQ 後端沒有“主動添加陌生人”的接口，只能處理對方發來的申請。管理員明確指示時才操作，不要自行批量同意陌生人。',
  {
    key: z.string().describe('會話 key；必須是管理員私聊 private:<ownerQQ>'),
    token: z.string().describe('會話令牌（見喚醒提示中的【會話令牌】）'),
    action: z.enum(['list', 'approve', 'reject']).describe('list 查看待處理申請；approve 同意；reject 拒絕'),
    userId: z.union([z.number(), z.string()]).optional().describe('申請人的 QQ 號（approve/reject 時必填）')
  },
  async ({ key, token, action, userId }) => {
    try {
      if (action === 'list') {
        const data = await agentApi('/api/socialV2/friend-request', {
          method: 'GET',
          headers: { 'x-agent-token': token },
          timeoutMs: 30000
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      }
      const data = await agentApi('/api/socialV2/friend-request', {
        method: 'POST',
        body: JSON.stringify({ userId: userId != null ? String(userId) : '', approve: action === 'approve' }),
        headers: { 'x-agent-token': token },
        timeoutMs: 60000
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `處理好友申請失敗：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_wait_for_messages',
  '等待分兩種用途。首答前已讀消息、只想確認有沒有補充：用 purpose="reply"，按最後來信時間補足 quietMs 靜默，已安靜足夠就立即返回；讀取/思考時新到的消息也會返回，新消息重算靜默。timeoutMs 是最長預算，不要求等滿；預算到但 quiet=false 不代表對方已說完。此用途絕不代替沉睡前觀察。等對方繼續說、等回覆或睡前觀察：用默認 purpose="messages"；先等新消息，收到後才按 quietMs 等靜默，沒有新消息會等到 timeoutMs，單傳 quietMs 不會縮短總等待。靜默下限由後臺配置，默認 10000ms。**返回裡的 canSleepNow / countsAsObservation / hint 直接告訴你現在能不能收尾、該用多大的 timeoutMs——照它做，不要反覆試**：canSleepNow=true 就可以直接 mark_read / set_wake_config；false 時按 hint 給的 timeoutMs 一次等滿（更短的等待不算沉睡前觀察，滿足不了閘門）。直接看 newMessages、unreadCount 和 readThroughSeq，返回消息無需重複查詢；仍有未展示未讀才補讀。決定潛水/收尾時才用默認用途加 timeoutMs=300000 完成沉睡前觀察，不能把 5 分鐘觀察放在首答之前；短等待不能代替。全程無人說話返回 preSleepWaitSatisfied=true；觀察期間來了新消息返回 preSleepWaitObserved=true，讀後不需參與可收尾，參與回覆則下次收尾重新觀察。',
  {
    key: z.string().describe('會話 key，格式 group:群號 或 private:QQ號'),
    token: z.string().describe('會話令牌（見喚醒提示中的【會話令牌】）'),
    purpose: z.enum(['messages', 'reply']).optional().describe('默認 messages：等新消息/回覆/睡前觀察；reply：回覆前短靜默，計入最後來信後已過去的時間，絕不授予睡前觀察資格'),
    timeoutMs: z.number().optional().describe('等待預算毫秒數，默認 30000、最大 600000；reply 達到靜默即返回，不必等滿；沉睡前觀察用 messages 並傳 300000'),
    minNewMessages: z.number().optional().describe('僅 messages 用途：至少等到多少條新消息才進入靜默窗口，默認 1；reply 用途會忽略它'),
    quietMs: z.number().optional().describe('靜默窗口毫秒數，建議 10000~12000；reply 從最後來信開始計時，messages 只在等到新消息後計時；後臺默認至少 10000')
  },
  async ({ key, token, purpose, timeoutMs, minNewMessages, quietMs }) => {
    try {
      // 必須走長輪詢通道：全局 fetch（undici）有 300s headersTimeout，
      // 而沉睡前觀察的預算就是 300s（見 agentApiLongPoll 的說明）。
      const data = await agentApiLongPoll('/api/socialV2/wait', {
        method: 'POST',
        body: JSON.stringify({ key, purpose, timeoutMs, minNewMessages, quietMs }),
        headers: { 'x-agent-token': token },
        timeoutMs: Math.min(725000, (Number(timeoutMs) || 30000) + Math.max(Number(quietMs) || 0, 10000) + 20000)
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `等待失敗：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_report_feedback',
  '向控制臺/管理端反饋 AI 遇到的問題、困惑或需要管理員介入的情況。',
  {
    key: z.string().describe('會話 key，格式 group:群號 或 private:QQ號'),
    token: z.string().describe('會話令牌（見喚醒提示中的【會話令牌】）'),
    level: z.enum(['info', 'warning', 'error']).optional().describe('反饋級別，默認 info'),
    message: z.string().describe('反饋內容')
  },
  async ({ key, token, level, message }) => {
    try {
      const data = await agentApi('/api/socialV2/feedback', {
        method: 'POST',
        body: JSON.stringify({ key, level, message }),
        headers: { 'x-agent-token': token }
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `反饋失敗：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_get_my_recent_messages',
  '查看自己最近發過的消息（只讀），避免重複/保持人設。',
  {
    key: z.string().describe('會話 key，格式 group:群號 或 private:QQ號'),
    token: z.string().describe('會話令牌（見喚醒提示中的【會話令牌】）'),
    limit: z.number().optional().describe('最多返回條數，默認 10，最大 50')
  },
  async ({ key, token, limit }) => {
    try {
      const data = await agentApi(`/api/socialV2/my-recent?key=${encodeURIComponent(key)}&limit=${limit ?? 10}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `獲取自己消息失敗：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_get_message_detail',
  '按 message_id / 本地 seq 查看單條消息的發送者、引用信息與正文（只讀）。注意：正文最多返回 200 字符，textTruncated=true 表示被截斷，這裡不是讀取長消息全文的入口。',
  {
    key: z.string().describe('會話 key，格式 group:群號 或 private:QQ號'),
    token: z.string().describe('會話令牌（見喚醒提示中的【會話令牌】）'),
    messageId: z.union([z.number(), z.string()]).describe('要查看的消息 id（QQ 消息 id 可能為負數）')
  },
  async ({ key, token, messageId }) => {
    try {
      const data = await agentApi(`/api/socialV2/message-detail?key=${encodeURIComponent(key)}&messageId=${encodeURIComponent(String(messageId))}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `獲取消息詳情失敗：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_get_active_members',
  '查看最近活躍成員列表（只讀），幫助判斷話題參與者。',
  {
    key: z.string().describe('會話 key，格式 group:群號 或 private:QQ號'),
    token: z.string().describe('會話令牌（見喚醒提示中的【會話令牌】）'),
    limit: z.number().optional().describe('最多返回人數，默認 10，最大 20')
  },
  async ({ key, token, limit }) => {
    try {
      const data = await agentApi(`/api/socialV2/active-members?key=${encodeURIComponent(key)}&limit=${limit ?? 10}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `獲取活躍成員失敗：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_memory_append',
  '記錄一條輕量記憶：activeTopic=進行中的話題；pendingThought=你想說但還沒說的話；memberImpression=對某位群友的印象。記憶會持久化，並在後續喚醒/qq_get_prompt 中自動出現。',
  {
    key: z.string().describe('會話 key，格式 group:群號 或 private:QQ號'),
    token: z.string().describe('會話令牌（見喚醒提示中的【會話令牌】）'),
    category: z.enum(['activeTopic', 'pendingThought', 'memberImpression']).describe('記憶類別'),
    content: z.string().describe('記憶內容，例如話題、想說的話、對某人的印象標籤'),
    extra: z.object({
      target: z.string().optional().describe('memberImpression 時的群友名字/暱稱'),
      participants: z.array(z.string()).optional().describe('activeTopic 的參與者列表'),
      pendingQuestion: z.string().optional().describe('activeTopic 裡還沒問出口的問題'),
      motivation: z.string().optional().describe('pendingThought 的動機，如 curiosity/sociability'),
      expiresAtMs: z.number().optional().describe('pendingThought 過期毫秒數，默認 2 小時')
    }).optional().describe('附加信息')
  },
  async ({ key, token, category, content, extra }) => {
    try {
      const data = await agentApi('/api/socialV2/memory-append', {
        method: 'POST',
        body: JSON.stringify({ key, category, content, extra: extra || {} }),
        headers: { 'x-agent-token': token }
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `記憶寫入失敗：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_memory_query',
  '查看當前會話的輕量記憶：進行中的話題、你想說但還沒說的話、對群友的印象（只讀）。',
  {
    key: z.string().describe('會話 key，格式 group:群號 或 private:QQ號'),
    token: z.string().describe('會話令牌（見喚醒提示中的【會話令牌】）'),
    category: z.enum(['activeTopic', 'pendingThought', 'memberImpression']).optional().describe('可選：只看某一類記憶')
  },
  async ({ key, token, category }) => {
    try {
      const q = new URLSearchParams({ key });
      if (category) q.set('category', category);
      const data = await agentApi(`/api/socialV2/memory?${q.toString()}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `記憶讀取失敗：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_memory_remove',
  '刪除一條輕量記憶：activeTopic/pendingThought 用 content 匹配原文刪除；memberImpression 用 target 參數指定群友名字刪除。',
  {
    key: z.string().describe('會話 key，格式 group:群號 或 private:QQ號'),
    token: z.string().describe('會話令牌（見喚醒提示中的【會話令牌】）'),
    category: z.enum(['activeTopic', 'pendingThought', 'memberImpression']).describe('記憶類別'),
    content: z.string().optional().describe('要刪除的話題/想法原文（memberImpression 不需要）'),
    target: z.string().optional().describe('memberImpression 時要刪除的群友名字')
  },
  async ({ key, token, category, content, target }) => {
    try {
      const data = await agentApi('/api/socialV2/memory-remove', {
        method: 'POST',
        body: JSON.stringify({ key, category, content: content || '', target: target || '' }),
        headers: { 'x-agent-token': token }
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `記憶刪除失敗：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_memory_clear',
  '清空輕量記憶：不傳 category 清空全部；傳 activeTopic/pendingThought/memberImpression 只清空對應類別。',
  {
    key: z.string().describe('會話 key，格式 group:群號 或 private:QQ號'),
    token: z.string().describe('會話令牌（見喚醒提示中的【會話令牌】）'),
    category: z.enum(['activeTopic', 'pendingThought', 'memberImpression']).optional().describe('要清空的類別，缺省清空全部')
  },
  async ({ key, token, category }) => {
    try {
      const data = await agentApi('/api/socialV2/memory-clear', {
        method: 'POST',
        body: JSON.stringify({ key, category: category || '' }),
        headers: { 'x-agent-token': token }
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `記憶清空失敗：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_slang_query',
  '查看當前已確認的群聊黑話/梗/網絡表達（只讀）。返回已確認詞條列表和格式化黑話表；遇到不熟悉的詞可先查這裡，再決定是否搜索/使用。',
  {
    key: z.string().describe('會話 key，格式 group:群號 或 private:QQ號'),
    token: z.string().min(1).describe('會話令牌（見喚醒提示中的【會話令牌】）'),
    q: z.string().optional().describe('可選搜索詞，按詞條/含義/用法/示例過濾')
  },
  async ({ key, token, q }) => {
    try {
      const query = q ? `&q=${encodeURIComponent(String(q))}` : '';
      const data = await agentApi(`/api/socialV2/slang/query?key=${encodeURIComponent(key)}${query}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `查詢黑話失敗：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_slang_submit',
  '把你在群裡經常看到但不確定含義/用法的陌生詞、黑話、梗或網絡表達提交給管理員篩選。提交後進入候選庫，管理員確認後會被寫入黑話提示詞，成為你後續可查詢和使用的記憶。',
  {
    key: z.string().describe('會話 key，格式 group:群號 或 private:QQ號'),
    token: z.string().describe('會話令牌（見喚醒提示中的【會話令牌】）'),
    content: z.string().describe('要提交的陌生詞/黑話/梗（最多 50 字）'),
    context: z.string().optional().describe('可選：你是在什麼語境/哪條消息裡看到的，幫助管理員判斷')
  },
  async ({ key, token, content, context }) => {
    try {
      const data = await agentApi('/api/socialV2/slang/submit', {
        method: 'POST',
        body: JSON.stringify({ key, content, context: context || '' }),
        headers: { 'x-agent-token': token }
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `提交黑話失敗：${error?.message ?? error}` }], isError: true };
    }
  }
);

// ── 圖片/表情查看工具（一代/二代仿真共用） ─────────────────────────────────
if (cfg.socialV2?.tools?.getImages !== false) {
  server.tool(
    'qq_get_message_images',
    '獲取指定 QQ 消息中的圖片/表情，並直接以圖像內容返回給模型（視覺模型可“看懂”）。當消息文本里出現 [圖片]、[表情] 或 hasMedia=true 時調用。支持一條消息裡的多張圖片/表情；二代模式下必須攜帶會話令牌。**動圖（GIF/動態表情）會被橋接抽幀拼成多格圖再給你**：說明裡會寫「動圖 N 幀/…s，已抽 X 幀拼成 A×B 網格，行優先 左上→右下」——按格子順序理解動作即可，不要把它當成一張九宮格照片；沒有這類說明就是靜態圖。體積過大的圖會被自動縮放/重編碼，說明裡會給出原始尺寸與體積；如果真的壓不到可用體積，返回裡會直接寫明原因（例如「超過上限」），此時如實告訴對方你看不到，不要編造畫面。',
    {
      key: z.string().describe('會話 key，格式 group:群號 或 private:QQ號'),
      messageId: z.union([z.number(), z.string()]).describe('要查看的消息 id（QQ 消息 id 可為負數；二代也可用本地 seq）'),
      token: z.string().optional().describe('二代會話令牌（reserved2 下必填，見喚醒提示中的【會話令牌】）')
    },
    async ({ key, messageId, token }) => {
      try {
        const q = new URLSearchParams({ key, messageId: String(messageId) });
        const data = await agentApi(`/api/images/message?${q.toString()}`, {
          headers: token ? { 'x-agent-token': token } : {},
          timeoutMs: 180000
        });
        const images = Array.isArray(data?.images) ? data.images : [];
        if (!images.length) {
          return { content: [{ type: 'text', text: `消息 ${messageId} 沒有可返回的圖片/表情：${data?.note || '未找到'}` }] };
        }
        const content = [];
        const textParts = [];
        for (const img of images) {
          if (img?.data && img?.mimeType) {
            textParts.push(`[${img.kind === 'face' ? '表情' : '圖片'}${img.index ?? ''}${img.text ? ' ' + img.text : ''}]`);
            content.push({ type: 'image', mimeType: img.mimeType, data: img.data });
          } else {
            textParts.push(`[${img.kind === 'face' ? '表情' : '圖片'}${img.index ?? ''}${img.text ? ' ' + img.text : '（獲取失敗）'}]`);
          }
        }
        if (textParts.length) {
          content.unshift({ type: 'text', text: `消息 ${messageId} 的媒體內容（${images.length} 項）：\n${textParts.join('\n')}` });
        }
        return { content };
      } catch (error) {
        return { content: [{ type: 'text', text: `獲取圖片失敗：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

// ── 表情包體系工具（二代仿真模式） ─────────────────────────────────────────
if (cfg.socialV2?.sticker?.enabled !== false && cfg.socialV2?.tools?.listStickers !== false) {
  server.tool(
    'qq_list_stickers',
    '查看 QQ 賬號上已收藏的表情包（自定義表情）列表：包含 emoji_id、備註 desc、本地筆記 localNote、標籤 tags、使用次數等。可通過 query 按備註/筆記/標籤搜索；無備註的表情可以先調用 qq_get_sticker_image 看圖理解，再用 qq_sticker_note 記下含義。剛新增/刪除表情後如需立即同步，請傳 refresh=true。',
    {
      key: z.string().describe('會話 key，格式 group:群號 或 private:QQ號'),
      token: z.string().describe('會話令牌（見喚醒提示中的【會話令牌】）'),
      query: z.string().optional().describe('可選搜索詞，按備註/本地筆記/標籤/用法過濾'),
      count: z.number().optional().describe('最多返回條數，默認 48，受 socialV2.sticker.maxListCount 配置上限約束（當前通常 100）'),
      refresh: z.boolean().optional().describe('是否強制從 QQ 重新同步收藏表情，默認 false（走緩存）')
    },
    async ({ key, token, query, count, refresh }) => {
      try {
        // 強制同步走 POST：GET 上的 refresh 參數會讓「讀接口」產生寫副作用
        // （真的去問 OneBot 拉收藏表情並落盤 state/stickers.json），
        // 從而繞開控制臺對所有非 GET 請求的 CSRF 防護（一個 <img src=...> 就能觸發）。
        const data = await agentApi('/api/socialV2/sticker-list', {
          method: 'POST',
          headers: { 'x-agent-token': token },
          body: JSON.stringify({ key, query: query ? String(query) : '', count, refresh: refresh === true, token })
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `獲取表情列表失敗：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.sticker?.enabled !== false && cfg.socialV2?.tools?.getStickerImage !== false) {
  server.tool(
    'qq_get_sticker_image',
    '獲取指定收藏表情的圖片內容並直接以圖像返回給模型（視覺模型可“看懂”）。當 qq_list_stickers 返回的表情 desc/localNote 為空、或你想確認表情實際長什麼樣時調用。stickerId 可用 qq_list_stickers 返回的 id / md5 / url。動圖表情會被抽幀拼成多格圖（行優先：左上→右下），說明裡會寫幀數與網格尺寸；體積過大時會自動縮放，說明裡會給出原始尺寸。',
    {
      key: z.string().describe('會話 key，格式 group:群號 或 private:QQ號'),
      token: z.string().describe('會話令牌（見喚醒提示中的【會話令牌】）'),
      stickerId: z.string().describe('表情標識：emoji_id / md5 / 圖片 URL（來自 qq_list_stickers）')
    },
    async ({ key, token, stickerId }) => {
      try {
        const q = new URLSearchParams({ key, stickerId: String(stickerId) });
        const data = await agentApi(`/api/socialV2/sticker-image?${q.toString()}`, { headers: { 'x-agent-token': token }, timeoutMs: 180000 });
        if (!data?.image?.data || !data?.image?.mimeType) {
          return { content: [{ type: 'text', text: `表情沒有可返回的圖片：${errorText(data?.error, '未知')}` }], isError: true };
        }
        const content = [
          { type: 'text', text: `表情 ${data.sticker?.id || stickerId}${data.sticker?.desc ? '（備註：' + data.sticker.desc + '）' : ''} 的圖片內容：${data.note ? '（' + data.note + '）' : ''}` },
          { type: 'image', mimeType: data.image.mimeType, data: data.image.data }
        ];
        return { content };
      } catch (error) {
        return { content: [{ type: 'text', text: `獲取表情圖片失敗：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.sticker?.enabled !== false && cfg.socialV2?.tools?.sendSticker !== false) {
  server.tool(
    'qq_send_sticker',
    '在指定會話發送一個 QQ 收藏表情包（自定義表情）。stickerId 用 qq_list_stickers 返回的 id / md5 / url。注意：一條消息只能是一張表情，不能在同一氣泡裡附帶文字；想說的話請先用 qq_send_message / qq_reply 作為單獨氣泡發送，再單獨發這張表情。需要引用/點名時可用 replyToMessageId / atUserId（群聊）。真人偶爾用表情包很自然，但別刷屏。',
    {
      key: z.string().describe('會話 key，格式 group:群號 或 private:QQ號'),
      token: z.string().describe('會話令牌（見喚醒提示中的【會話令牌】）'),
      stickerId: z.string().describe('表情標識：emoji_id / md5 / 圖片 URL（來自 qq_list_stickers）'),
      replyToMessageId: z.union([z.number(), z.string()]).optional().describe('要引用/回覆的消息 id（非零整數，可為負數，可選）'),
      atUserId: z.union([z.number(), z.string()]).optional().describe('要 @ 的群成員 QQ 號（群聊中可選，私聊不可用）')
    },
    async ({ key, token, stickerId, replyToMessageId, atUserId }) => {
      try {
        const data = await agentApi('/api/socialV2/send-sticker', {
          method: 'POST',
          body: JSON.stringify({ key, stickerId: String(stickerId), replyToMessageId, atUserId: atUserId ?? null }),
          headers: { 'x-agent-token': token },
          timeoutMs: 300000
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `發送表情失敗：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.sticker?.enabled !== false && cfg.socialV2?.tools?.collectSticker !== false) {
  server.tool(
    'qq_collect_sticker',
    '收藏當前會話裡別人發的一張表情/圖片到你的 QQ 收藏表情，並可寫一句簡短備註（如“好圖偷了，兄弟”）。messageId 用 qq_get_unread_messages / qq_get_recent_messages 返回的 messageId 或 seq。注意：不要頻繁收藏，只在真的覺得有意思/好用/戳中你時才偷圖；收藏後你可以在 qq_list_stickers 裡看到並繼續使用。',
    {
      key: z.string().describe('會話 key，格式 group:群號 或 private:QQ號'),
      token: z.string().describe('會話令牌（見喚醒提示中的【會話令牌】）'),
      messageId: z.string().describe('要收藏的那條消息的 messageId 或 seq（來自 qq_get_unread_messages / qq_get_recent_messages）'),
      remark: z.string().optional().describe('簡短備註，最多 20 字，例如“好圖偷了，兄弟”')
    },
    async ({ key, token, messageId, remark }) => {
      try {
        const data = await agentApi('/api/socialV2/collect-sticker', {
          method: 'POST',
          body: JSON.stringify({ key, messageId: String(messageId), remark: remark || '' }),
          headers: { 'x-agent-token': token },
          timeoutMs: 60000
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `收藏表情失敗：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.voice?.enabled !== false && cfg.socialV2?.tools?.sendVoice !== false) {
  server.tool(
    'qq_send_voice',
    '在指定會話發一條 QQ 語音（把語音庫裡準備好的音頻當語音條發出去）。voice 傳 qq_list_voices 返回的 name（文件名，可帶子目錄），也可以直接傳語音庫裡的文件名（不帶擴展名也能匹配）。注意：① 只能發語音庫（專案根目錄下的 audio/）裡的文件，不能發任意本地路徑，也不能發 URL/base64；② 受時長與頻率上限約束（見 qq_list_voices 的 limits），超限會被拒絕；③ 語音是「開口說話」的強表達，別濫用，閒聊裡偶爾發一條即可；④ 返回的 verified=true 表示已經用 get_msg 回讀到這條消息的 record 段（語音確實落地了）—— 只有 verified=true 才能對用戶說你發了語音；⑤ readback 只對「收到的」語音有意義（QQ 會轉寫別人的語音），自己發的語音一般拿不到轉寫文本，默認關閉，別依賴它。',
    {
      key: z.string().describe('會話 key，格式 group:群號 或 private:QQ號'),
      token: z.string().describe('會話令牌（見喚醒提示中的【會話令牌】）'),
      voice: z.string().describe('語音庫裡的文件名（來自 qq_list_voices 的 name，可帶子目錄/可省略擴展名）'),
      label: z.string().optional().describe('可選：寫進會話記錄裡的說明，如「說了句晚安」'),
      verify: z.boolean().optional().describe('是否回讀校驗語音已落地（默認 true，建議保持開啟）'),
      readback: z.boolean().optional().describe('是否額外索取 QQ 轉寫文本（自己發的語音通常沒有，默認 false）')
    },
    async ({ key, token, voice, label, verify, readback }) => {
      try {
        const data = await agentApi('/api/socialV2/send-voice', {
          method: 'POST',
          body: JSON.stringify({
            key,
            voice: String(voice),
            label: label || '',
            verify: verify !== false,
            readback: readback === true,
            token
          }),
          headers: { 'x-agent-token': token },
          timeoutMs: 300000
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `發送語音失敗：${error?.message ?? error}` }], isError: true };
      }
    }
  );

  server.tool(
    'qq_list_voices',
    '查看可用的語音庫（qq-bridge 的 audio 目錄裡準備好的音頻文件）：文件名、時長、大小。想發語音前先調用這個看有哪些能發（名字用返回的 name）。返回裡 limits 是時長/體積/頻率上限。語音庫裡沒有合適內容時不要硬發，也不要假裝發了語音。',
    {
      key: z.string().describe('會話 key，格式 group:群號 或 private:QQ號'),
      token: z.string().describe('會話令牌（見喚醒提示中的【會話令牌】）'),
      probe: z.boolean().optional().describe('是否逐個探測時長（默認 true；文件多時可傳 false 加快）')
    },
    async ({ key, token, probe }) => {
      try {
        const q = new URLSearchParams({ key });
        if (probe === false) q.set('probe', '0');
        const data = await agentApi(`/api/socialV2/voices?${q.toString()}`, { headers: { 'x-agent-token': token } });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `獲取語音庫失敗：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.tools?.getSelfImage !== false) {
  server.tool(
    'qq_get_self_image',
    '查看你自己的默認 Q 版形象圖片（DeepSeek 小鯨魚形象）。當你被問“你長什麼樣/發張自拍/你是什麼形象”時，可以調用這個工具看自己的樣子；返回的圖片會直接進入你的視覺上下文。',
    {
      key: z.string().describe('會話 key，格式 group:群號 或 private:QQ號'),
      token: z.string().describe('會話令牌（見喚醒提示中的【會話令牌】）')
    },
    async ({ key, token }) => {
      try {
        const q = new URLSearchParams({ key });
        const data = await agentApi(`/api/socialV2/self-image?${q.toString()}`, { headers: { 'x-agent-token': token } });
        if (!data?.image?.data || !data?.image?.mimeType) {
          return { content: [{ type: 'text', text: `沒有可返回的形象圖片：${errorText(data?.error, '未知')}` }], isError: true };
        }
        return {
          content: [
            { type: 'text', text: '這是你的默認 Q 版形象：' },
            { type: 'image', mimeType: data.image.mimeType, data: data.image.data }
          ]
        };
      } catch (error) {
        return { content: [{ type: 'text', text: `獲取形象圖片失敗：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.sticker?.enabled !== false && cfg.socialV2?.tools?.stickerNote !== false) {
  server.tool(
    'qq_sticker_note',
    '給一個收藏表情記錄你自己的理解/備註/標籤/用法，供以後選擇表情時參考。這是本地記憶，不會修改 QQ 賬號的官方備註；適合對沒有備註的表情看圖後記住含義。',
    {
      key: z.string().describe('會話 key，格式 group:群號 或 private:QQ號'),
      token: z.string().describe('會話令牌（見喚醒提示中的【會話令牌】）'),
      stickerId: z.string().describe('表情標識：emoji_id / md5 / 圖片 URL（來自 qq_list_stickers）'),
      note: z.string().optional().describe('你理解的表情含義/適合場景，最多 200 字'),
      tags: z.array(z.string()).optional().describe('可選標籤，如 ["嘲諷","笑哭","懟人"]'),
      usage: z.string().optional().describe('可選用法說明，最多 200 字')
    },
    async ({ key, token, stickerId, note, tags, usage }) => {
      try {
        const payload = { key, stickerId: String(stickerId) };
        if (note !== undefined && note !== null) payload.note = String(note);
        if (tags !== undefined && tags !== null) payload.tags = Array.isArray(tags) ? tags.map(String) : [];
        if (usage !== undefined && usage !== null) payload.usage = String(usage);
        const data = await agentApi('/api/socialV2/sticker-note', {
          method: 'POST',
          body: JSON.stringify(payload),
          headers: { 'x-agent-token': token }
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `記錄表情備註失敗：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.sticker?.enabled !== false && cfg.socialV2?.tools?.setStickerRemark !== false) {
  server.tool(
    'qq_set_sticker_remark',
    '修改 QQ 賬號裡收藏表情的官方備註（desc）。這是寫操作，會直接影響 QQ 賬號的表情備註；僅在管理員明確允許（socialV2.tools.setStickerRemark=true）時可用。一般優先用 qq_sticker_note 記錄自己的理解，不要隨意改官方備註。',
    {
      key: z.string().describe('會話 key，格式 group:群號 或 private:QQ號'),
      token: z.string().describe('會話令牌（見喚醒提示中的【會話令牌】）'),
      stickerId: z.string().describe('表情標識：emoji_id / md5 / 圖片 URL（來自 qq_list_stickers）'),
      remark: z.string().describe('新的表情備註，最多 50 字')
    },
    async ({ key, token, stickerId, remark }) => {
      try {
        const data = await agentApi('/api/socialV2/sticker-remark', {
          method: 'POST',
          body: JSON.stringify({ key, stickerId: String(stickerId), remark: String(remark || '') }),
          headers: { 'x-agent-token': token }
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `修改表情備註失敗：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

// ── 合併轉發消息查看工具（二代仿真模式） ────────────────────────────────────
if (cfg.socialV2?.tools?.getForwardMsg !== false) {
  server.tool(
    'qq_get_forward_msg',
    '查看當前會話中出現的合併轉發消息/聊天記錄內容（只讀）。當消息文本里出現 `[轉發消息 id=...]`，或 `qq_get_unread_messages` / `qq_get_recent_messages` / `qq_get_message_detail` 返回的某條消息帶 `forwardIds` / `hasForward: true` 時調用。只能查看當前會話確實收到過的轉發消息 id，不能任意讀取。返回內容會包含每條消息的 text、media（圖片/表情元數據）與 nestedForwardIds；如果合併轉發裡有圖片，工具會直接把最多 5 張圖片以圖像內容返回給視覺模型；如果裡面有嵌套合併轉發，會附帶嵌套轉發 id 和前幾條預覽，必要時可繼續用本工具查看嵌套 id。',
    {
      key: z.string().describe('會話 key，格式 group:群號 或 private:QQ號'),
      token: z.string().describe('會話令牌（見喚醒提示中的【會話令牌】）'),
      id: z.string().describe('合併轉發消息 id（來自消息裡的 [轉發消息 id=...] 或 forwardIds 數組）')
    },
    async ({ key, token, id }) => {
      try {
        const q = new URLSearchParams({ key, id: String(id) });
        const data = await agentApi(`/api/socialV2/forward-message?${q.toString()}`, {
          headers: { 'x-agent-token': token },
          timeoutMs: 120000
        });
        const content = [{ type: 'text', text: serializeModelData(data) }];
        // 收集所有層級的圖片/表情元數據（含嵌套預覽），最多返回 5 張。
        const images = [];
        const seen = new Set();
        const collectMedia = (msgs) => {
          if (!Array.isArray(msgs)) return;
          for (const m of msgs) {
            if (!m || typeof m !== 'object') continue;
            for (const media of Array.isArray(m.media) ? m.media : []) {
              if (!media || typeof media !== 'object') continue;
              const keyId = media.url || media.file || media.faceId || '';
              if (!keyId || seen.has(keyId)) continue;
              seen.add(keyId);
              images.push(media);
            }
          }
        };
        collectMedia(data?.messages);
        if (Array.isArray(data?.nestedPreviews)) {
          for (const np of data.nestedPreviews) collectMedia(np?.messages);
        }
        const MAX_IMAGES = 5;
        const imageTexts = [];
        if (images.length) {
          try {
            const mediaRes = await agentApi('/api/socialV2/forward-media', {
              method: 'POST',
              body: JSON.stringify({ key, media: images.slice(0, MAX_IMAGES) }),
              headers: { 'x-agent-token': token },
              timeoutMs: 180000
            });
            const mediaImages = Array.isArray(mediaRes?.images) ? mediaRes.images : [];
            for (const img of mediaImages) {
              if (img?.data && img?.mimeType) {
                content.push({ type: 'image', mimeType: img.mimeType, data: img.data });
                imageTexts.push(`[轉發內圖片${img.index != null ? ' ' + img.index : ''}${img.text ? ' ' + img.text : ''}]`);
              } else {
                imageTexts.push(`[轉發內圖片${img.index != null ? ' ' + img.index : ''}（${img.text || '獲取失敗'}）]`);
              }
            }
          } catch (error) {
            imageTexts.push(`[轉發內圖片（批量獲取失敗：${error?.message ?? error}）]`);
          }
        }
        if (imageTexts.length) {
          content.unshift({ type: 'text', text: `合併轉發 ${id} 的圖片內容（${imageTexts.length} 項）：\n${imageTexts.join('\n')}` });
        }
        return { content };
      } catch (error) {
        return { content: [{ type: 'text', text: `查看合併轉發失敗：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

await server.connect(new StdioServerTransport());
