// Node 環境的 DSH Web API 客戶端。
// 兼容 DSH 0.1.2-alpha.1 引入、並在 0.1.5-rc.1 上覆核通過的協議：
// 1. RPC 方法從點號改為斜槓（host.describe -> host/describe 等）；
// 2. payload 包裝為 { args: { <參數名>: 原payload } }（session/list 用 _request，其餘多為 request）；
// 3. 新增瀏覽器會話鑑權：先用 dsh.authToken（進程啟動 token）換取 Cookie，再帶 Cookie 訪問 API/WS；
// 4. 事件流不再是 events.mux 下行，而是 /api/remote.mux 上按 session/follow 打開的流，
//    Remote Event（提問/審批）走同一條 mux 上的 $events 邏輯流 + $events/result 回執。
// 複核記錄（DSH 0.1.5-rc.1，逐項實測）：session/{list,create,prompt,selectModel,rename},
// workspace/{create,rename,archiveSession}, settings/describe, agentPresets/list 的參數形狀與
// 返回結構均與本文件一致；session/prompt 在新版強制要求 requestId（wrapArgs 已自動補）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import YAML from 'js-yaml';
import { AbstractApiClient } from '@deepseek-ai/dsh-host-apiproxy/client';

/** DSH home：憑據文件與（歷史）啟動日誌都在這裡。 */
export function resolveDshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
}

/**
 * 自動發現 DSH 的進程啟動 token（新版 DSH 把它打印在 `dsh web` 的 URL 上）。
 *
 * 注意：0.1.7 的啟動 token 由 processLaunchToken() 現場生成（32 字節隨機數，
 * 只存在內存 WeakMap 裡，**不落盤、不可推導**），所以「讀日誌」這條路只有
 * 在啟動器把 `dsh web` 的 stdout 重定向到文件時才成立。guard 退役後
 * boot-guard.ps1 不再寫 ~/.dsh/guard/logs/server-*.out.log，日誌裡剩下的是
 * **舊進程的陳舊 token**，拿它換 Cookie 只會得到 401。
 * 因此這裡只是最後的兜底，主路徑是 {@link discoverDshSessionCookie}。
 *
 * 查找順序：環境變量 DSH_LAUNCH_TOKEN → DSH_HOME/logs（新啟動器）→
 * DSH_HOME/guard/logs（guard 時代的歷史日誌，按時間從新到舊）。
 */
export function discoverDshLaunchToken() {
  const fromEnv = process.env.DSH_LAUNCH_TOKEN;
  if (typeof fromEnv === 'string' && /^[A-Za-z0-9_-]{16,}$/.test(fromEnv)) return fromEnv;
  const home = resolveDshHome();
  // DSH_HOME/logs 是退役 guard 之後約定的啟動日誌位置；guard/logs 保留兼容。
  const dirs = [path.join(home, 'logs'), path.join(home, 'guard', 'logs')];
  for (const logsDir of dirs) {
    let files;
    try {
      files = fs.readdirSync(logsDir)
        .filter((name) => /^server-.*\.(?:out\.)?log$/.test(name))
        .map((name) => ({ name, mtime: fs.statSync(path.join(logsDir, name)).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime);
    } catch {
      continue;
    }
    for (const { name } of files) {
      try {
        const text = fs.readFileSync(path.join(logsDir, name), 'utf8');
        const match = text.match(/[?&]token=([A-Za-z0-9_-]+)/);
        if (match) return match[1];
      } catch {
        // 單個日誌文件可能正被 DSH 佔用/輪轉，跳過繼續看更早的日誌。
      }
    }
  }
  return '';
}

// ── 瀏覽器會話 Cookie 鑄造（不依賴進程啟動 token）────────────────────────────
// 背景：進程啟動 token 是現生成、只在內存裡的隨機數，進程一重啟就失效，且只有
// 「啟動器記了 stdout 日誌」時才能被發現——DSH 每升一次級、啟動方式每變一次，
// 這條鏈路就要重新適配一次。
//
// DSH 另有一份**持久化**的會話簽名密鑰：credentials 裡的
// `client-connection/browser-session`（32 字節，首次生成後長期不變）。瀏覽器
// Cookie 就是用它做 HMAC 簽名的，服務端校驗（dsh-client-connection 的
// isAuthenticated）只要求：
//   · cookie 名 = 'dsh-auth-' + base64url(sha256(authority))
//   · payload.authority === authority（Host 頭，例如 127.0.0.1:3080）
//   · issuedAt <= now < expiresAt 且 expiresAt - issuedAt <= cookieMaxAgeDays（默認 30 天）
// 所以本機同用戶進程可以**離線鑄造**一個合法 Cookie，完全繞開啟動 token。
// 權限沒有提升：橋接本來就用啟動 token 換到同等會話權限，這裡只是換了一條
// 不依賴「啟動器有沒有記日誌」的路。簽名密鑰不可用時返回空串，調用方回退到
// 啟動 token 交換。
const BROWSER_SESSION_KEY = 'client-connection/browser-session';
const COOKIE_PAYLOAD_VERSION = 1;
const COOKIE_PREFIX = 'dsh-auth-';
const SECRET_BYTES = 32;
/** 鑄造 Cookie 的有效期：遠小於 DSH 默認上限（30 天），夠用且留足餘量。 */
export const MINTED_COOKIE_LIFETIME_MS = 60 * 60 * 1000;
/** 到期前多久主動重鑄。鑄造是純本地 HMAC（無網絡往返），提前換比撞 401 再重試便宜。 */
const MINTED_COOKIE_REFRESH_MARGIN_MS = 5 * 60 * 1000;

const base64url = (buffer) => Buffer.from(buffer).toString('base64')
  .replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');

/**
 * 讀取 DSH 持久化的瀏覽器會話簽名密鑰。
 * @returns 32 字節密鑰；文件缺失/被佔用/結構不符時返回 null（調用方回退）。
 */
export function readBrowserSessionSecret() {
  try {
    const doc = YAML.load(fs.readFileSync(path.join(resolveDshHome(), '.credentials.yaml'), 'utf8'));
    const record = doc?.records?.[BROWSER_SESSION_KEY];
    if (record?.kind !== 'grant' || record?.payload?.version !== 1) return null;
    const secret = record.payload.secret;
    if (typeof secret !== 'string' || !/^[A-Za-z0-9_-]+$/.test(secret)) return null;
    const decoded = Buffer.from(secret.replaceAll('-', '+').replaceAll('_', '/'), 'base64');
    // 長度必須正好 32 字節；否則說明 DSH 換了密鑰方案，寧可回退也不發壞 Cookie。
    return decoded.byteLength === SECRET_BYTES ? decoded : null;
  } catch {
    return null;
  }
}

/**
 * 用簽名密鑰為指定 DSH 地址鑄造一個會話 Cookie。
 * @param baseUrl - DSH 基址；其 authority（host:port）會綁定進 Cookie 名與簽名載荷。
 * @param secret - {@link readBrowserSessionSecret} 返回的密鑰。
 * @param options.lifetimeMs - Cookie 有效期。
 * @returns 可直接放進 Cookie 頭的 `name=value` 串。
 */
export function mintBrowserSessionCookie(baseUrl, secret, { lifetimeMs = MINTED_COOKIE_LIFETIME_MS } = {}) {
  const authority = new URL(String(baseUrl)).host;
  if (!authority) throw new Error('DSH baseUrl has no authority');
  const issuedAt = Date.now();
  const expiresAt = issuedAt + lifetimeMs;
  const body = base64url(Buffer.from(JSON.stringify({
    version: COOKIE_PAYLOAD_VERSION, authority, issuedAt, expiresAt
  }), 'utf8'));
  const signature = base64url(createHmac('sha256', secret).update(body).digest());
  const name = COOKIE_PREFIX + base64url(createHash('sha256').update(authority).digest());
  return `${name}=v1.${body}.${signature}`;
}

/**
 * 一步到位：為本機 DSH 鑄造會話 Cookie。
 * @returns Cookie 串；密鑰不可用時返回 ''（調用方回退到啟動 token 交換）。
 */
export function discoverDshSessionCookie(baseUrl, options) {
  // 自動發現只能使用本機憑據；遠程部署必須走顯式配置的 launch token。
  if (!isLoopbackBase(baseUrl)) return '';
  const secret = readBrowserSessionSecret();
  if (!secret) return '';
  try {
    return mintBrowserSessionCookie(baseUrl, secret, options);
  } catch {
    return '';
  }
}

/**
 * baseUrl 是否指向本機迴環地址。
 *
 * 用途：DSH 的 launch token 是進程啟動憑據，換 Cookie 時必須放進 URL 查詢串，
 * 一旦發往非迴環地址就等於把憑據交給中途的任何一環（代理日誌、抓包、對端記錄）。
 * 所以默認只允許迴環，遠程部署需要顯式 opt-in。
 */
export function isLoopbackBase(baseUrl) {
  try {
    const u = new URL(String(baseUrl));
    const host = u.hostname.toLowerCase();
    if (host === 'localhost' || host.endsWith('.localhost')) return true;
    if (host === '::1' || host === '[::1]') return true;
    // 127.0.0.0/8 整個網段都是迴環
    return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
  } catch {
    return false;
  }
}

/** 新協議 RPC 的 args 包裝：舊 payload -> { <參數名>: payload }。 */
const METHOD_ARG_WRAPPERS = {
  'session/list': '_request',
  'session/create': 'request',
  'session/prompt': 'request',
  'session/cancel': 'request',
  'session/selectModel': 'request',
  'session/rename': 'request',
  'session/fork': 'request',
  'session/updateQueue': 'request',
  'session/page': 'request',
  'session/search': 'request',
  'session/follow': 'request',
  'session/projections': 'request',
  'workspace/create': 'request',
  'workspace/rename': 'request',
  'workspace/delete': 'request',
  'workspace/archiveSession': 'request',
  'workspace/insertBefore': 'request',
  'workspace/insertSessionBefore': 'request',
  'agentPresets/list': null,
  'settings/describe': null,
};

/** 點號方法名 -> 斜槓 endpoint。 */
function endpointOf(method) {
  return method.replace(/\./g, '/');
}

/**
 * `session/follow` 開場快照攜帶的歷史事件條數。
 * DSH 默認 50；調大以便控制臺能回填更長的「逐輪花費」歷史。
 * 該值只影響首幀大小，不影響後續增量事件。
 */
export const FOLLOW_SNAPSHOT_MESSAGES = 200;

/**
 * 從一份 Session 投影值裡取出待處理的 inbox 項（`next-turn` + `next-step`）。
 *
 * DSH 0.2.0 的投影形狀（`SessionProjectionValues.inbox`，見 dsh-agent 的
 * `InboxWireState`）：`{ 'next-turn': UserMessage[], 'next-step': UserMessage[] }`，
 * 每條是一個序列化後的 `UserMessage`，**帶 `id`（MessageId）** —— 這正是
 * `session/updateQueue` 的 `itemId` 需要的值。
 *
 * 與 0.1.7 的差異（這就是線上「停止舊會話失敗: invalid session/control baseline」的根因）：
 * 控制流 baseline 曾經把待處理隊列平鋪在 `value.queues[<sessionId>]`，0.2.0 起
 * 統一併入投影表 `value.projections[<sessionId>].values`，隊列本身變成 `inbox` 鍵。
 * 只認舊字段的實現會在**每一次**退役/重置會話時拋錯，隊列清不掉 ⇒ 舊任務繼續跑。
 *
 * @param values - 單個會話的投影值（`SessionProjectionValues`）。
 * @returns 待處理項數組；該項能力缺失（無 agent / 無 inbox 投影）時為空數組。
 * @throws 當 inbox 存在但結構不是兩個數組字段時——結構變了必須顯式失敗，
 *         否則會靜默漏掉待處理消息（正是上面那個缺陷的形態）。
 */
export function inboxItemsOfProjections(values) {
  if (values === null || typeof values !== 'object') return [];
  const inbox = values.inbox;
  // 能力缺失（會話沒有活動 agent / 未註冊 inbox 投影）⇒ 沒有待處理項，不是錯誤。
  if (inbox === undefined) return [];
  if (inbox === null || typeof inbox !== 'object' || Array.isArray(inbox)) {
    throw new Error('invalid session inbox projection');
  }
  const items = [];
  for (const boundary of ['next-turn', 'next-step']) {
    const list = inbox[boundary];
    if (list === undefined) continue;
    if (!Array.isArray(list)) throw new Error('invalid session inbox projection');
    items.push(...list);
  }
  return items;
}

/**
 * 校驗並抽出待處理項的 `itemId` 列表。
 * @throws 當任何一項缺少可用的字符串 id 時——`session/updateQueue` 需要 MessageId，
 *         拿不到就等於清不掉隊列，必須顯式失敗而不是靜默跳過。
 */
export function inboxItemIds(items) {
  return items.map((item) => {
    const id = item?.id;
    if (typeof id !== 'string' || !id) throw new Error('invalid session inbox item');
    return id;
  });
}

/**
 * 從 `session/control` 開場 baseline 幀裡取出指定會話的待處理項。
 *
 * 0.2.0 的幀形狀：`{ type:'baseline', value:{ projections:{ <sessionId>:{ asOfSeq, values } } } }`。
 * baseline 只包含**當前掛在宿主註冊表裡**的會話；不在其中即「沒有活動 agent」⇒ 無待處理項。
 *
 * @throws 當 baseline 的投影表結構不符時（契約變更必須顯式失敗）。
 */
export function controlBaselineInboxItems(frame, sessionId) {
  const projections = frame?.value?.projections;
  if (projections === null || typeof projections !== 'object' || Array.isArray(projections)) {
    throw new Error('invalid session/control baseline');
  }
  if (!Object.hasOwn(projections, sessionId)) return [];
  return inboxItemsOfProjections(projections[sessionId]?.values);
}

/** 把舊 payload 包裝成新協議要求的 { args }，並補新版必填字段。 */
function wrapArgs(method, payload) {
  const endpoint = endpointOf(method);
  let body = payload ?? {};
  // 新版 SessionPromptRequest 強制要求 requestId。
  if (endpoint === 'session/prompt' && typeof body.requestId !== 'string') {
    body = { ...body, requestId: randomUUID() };
  }
  const wrapper = METHOD_ARG_WRAPPERS[endpoint];
  if (wrapper === null) return { args: {} };
  if (wrapper === undefined) return { args: body };
  return { args: { [wrapper]: body } };
}

// 鑑權交換供多個 RPC 共用；取消一個調用只停止它自己的等待，不中斷其他調用。
function waitWithSignal(promise, signal) {
  if (!signal) return promise;
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener('abort', abort); resolve(value); },
      (error) => { signal.removeEventListener('abort', abort); reject(error); }
    );
  });
}

export class NodeApiClient extends AbstractApiClient {
  constructor(baseUrl, timeoutMs, auth) {
    super(timeoutMs);
    this.baseUrl = String(baseUrl ?? 'http://127.0.0.1:3080').replace(/\/+$/, '');
    this.auth = auth ?? {};
    this.launchToken = this.auth.token || '';
    this.cookie = null;
    this.cookiePromise = null;
    this._authEpoch = 0;
    this._muxSendOpen = null;
    // 只緩存成功讀取的簽名密鑰；首次啟動或原子替換期間的讀取失敗必須能重試。
    this._secret = undefined;
    // token 是用戶顯式配置的（true）還是從日誌猜的（false）。猜來的不優先於離線鑄造。
    this.tokenExplicit = this.auth.tokenExplicit === true;
    // 上次用的鑑權策略（'minted' | 'token' | null）與「改用 launch token」的偏好。
    // _preferToken **只在鑄造出來的 Cookie 真的被 401 時**才置位（見 _doFetchWithAuth）：
    // invalidateAuth() 也會被 remote.mux 流結束（WS 抖動 / DSH 重啟）調用，那是常態事件，
    // 拿它當「鑄造無效」的證據會把客戶端釘死在過期 token 上。
    this._strategy = null;
    this._preferToken = false;
    // 鑄造 Cookie 的到期時刻；到期前主動重鑄，避免先撞一次 401 再重試。
    this._cookieExpiresAt = 0;
    // 期望 follow 的會話集合：**跨重連保留**。DSH 重啟或 WS 中斷後必須重放，
    // 否則已有會話再也收不到 session 事件（turn/end 丟失 → QQ 上永遠沒有回覆，且無報錯）。
    this._desiredFollows = new Set();
  }

  /** Node 沒有 location；把 base 固定為配置的 DSH 地址（迴環地址天然通過 /api 信任柵欄）。 */
  resolveBase() {
    return this.baseUrl;
  }

  /**
   * 換一個 DSH 基址（桌面版每次啟動都會換端口，見 src/dsh-endpoint.js）。
   *
   * Cookie 的簽名載荷裡綁定了 authority（host:port），所以換地址必須同時作廢
   * 已鑄造/已交換的 Cookie，否則新地址會收到 401 而舊 Cookie 看著「還沒過期」。
   * follow 集合（`_desiredFollows`）是會話級、與地址無關，刻意保留：重連後要重放。
   * @param baseUrl - 新的 DSH 基址。
   * @returns 是否真的換了地址。
   */
  rebind(baseUrl) {
    const next = String(baseUrl ?? '').replace(/\/+$/, '');
    if (!next || next === this.baseUrl) return false;
    this.baseUrl = next;
    this.invalidateAuth();
    return true;
  }

  /** 使當前 Cookie/launch token 失效；DSH 重啟或 401 後會自動重新發現最新 token。 */
  invalidateAuth() {
    this._authEpoch += 1;
    this.cookie = null;
    this.cookiePromise = null;
    this._cookieExpiresAt = 0;
    // 密鑰文件可能剛被 DSH 重建（首次啟動寫入憑據），重探一次。
    this._secret = undefined;
    // 這裡**刻意不碰 _preferToken**：本方法也被 endStream()（remote.mux 流結束）調用，
    // 而 WS 抖動/DSH 重啟都會走到那裡——那是常態事件，不是「鑄造的 Cookie 無效」的證據。
    // 策略切換只在 _doFetchWithAuth 真正收到 401 時決定。
    this._strategy = null;
    const discovered = discoverDshLaunchToken();
    if (discovered) this.launchToken = discovered;
  }

  /** 持久化簽名密鑰（惰性探測 + 記憶）。 */
  browserSessionSecret() {
    if (this._secret === undefined || this._secret === null) {
      const secret = readBrowserSessionSecret();
      if (secret !== null) this._secret = secret;
      return secret;
    }
    return this._secret;
  }

  /**
   * 是否具備至少一種鑑權手段：顯式配置/可發現的 launch token，或持久化簽名密鑰。
   * 兩者都沒有時請求按匿名發出——由服務端回 401，而不是在客戶端提前拋錯。
   */
  hasAuth() {
    return Boolean(this.launchToken) || this.browserSessionSecret() !== null;
  }

  /**
   * 換取或鑄造一個會話 Cookie。
   *
   * 兩條路：
   * 1. 有 launch token（config.json 的 dsh.authToken，或從日誌發現）→ 走 DSH 的
   *    官方 token 交換；token 是進程啟動憑據，只能放進 URL 查詢串。
   * 2. 沒有 launch token → 用持久化簽名密鑰**離線鑄造** Cookie
   *    （見文件頭的說明）。這條路不依賴啟動器是否把 stdout 記進日誌，
   *    所以 DSH 換啟動方式/升級都不再需要重新適配。
   * @param signal - 取消信號。
   * @returns 可直接放進 Cookie 頭的串。
   */
  /** 鑄造並緩存一個會話 Cookie，同時記下到期時刻。 */
  _mintCookie(secret) {
    this.cookie = mintBrowserSessionCookie(this.baseUrl, secret);
    this._cookieExpiresAt = Date.now() + MINTED_COOKIE_LIFETIME_MS;
    this._strategy = 'minted';
    return this.cookie;
  }

  async ensureAuth(signal) {
    signal?.throwIfAborted();
    // 鑄造來的 Cookie 到期前主動重鑄：鑄造是純本地 HMAC、沒有網絡往返，
    // 比「用到 401 再重試」便宜，也不會在重試窗口裡丟掉一次 RPC。
    if (this.cookie && this._strategy !== 'minted') return this.cookie;
    if (this.cookie && Date.now() < this._cookieExpiresAt - MINTED_COOKIE_REFRESH_MARGIN_MS) return this.cookie;
    this.cookie = null;
    const secret = this.browserSessionSecret();
    // 鑄造只對迴環地址成立：簽名密鑰取自本機 DSH_HOME，遠程 DSH 用的是另一份密鑰，
    // 拿本機密鑰去籤只會換來 401。
    const canMint = secret !== null && isLoopbackBase(this.baseUrl);
    // 優先級：默認**鑄造優先**——它不依賴「啟動器有沒有把 stdout 記進日誌」，也不隨
    // DSH 重啟失效，是唯一不需要每次升級重新適配的一條路。兩個例外：
    // 用戶在 config.json 裡顯式填了 dsh.authToken（那是明確意圖，尊重它），
    // 或鑄造剛被 401（_preferToken，見 _doFetchWithAuth）。
    if (canMint && !this._preferToken && !this.tokenExplicit) return this._mintCookie(secret);
    if (!this.launchToken) {
      if (canMint) return this._mintCookie(secret);
      throw new Error(
        'DSH 鑑權不可用：沒有可用的 launch token（config.json 的 dsh.authToken 為空，日誌裡也沒發現），'
        + `也讀不到 ${path.join(resolveDshHome(), '.credentials.yaml')} 裡的 `
        + `${BROWSER_SESSION_KEY} 簽名密鑰。請在 config.json 裡顯式設置 dsh.authToken，`
        + '或確認 DSH_HOME 指向真正的 .dsh 目錄。'
      );
    }
    // launch token 是**進程啟動憑據**，交換時只能放進 URL 查詢串（DSH 的協議就這麼定的）。
    // 因此絕不能把它發往非迴環地址：那會把憑據交給中間人、寫進對端訪問日誌、
    // 也可能落在代理/CDN 的請求行日誌裡。要連遠程 DSH 請顯式聲明 dsh.allowRemote。
    if (!this.auth.allowRemote && !isLoopbackBase(this.baseUrl)) {
      throw new Error(`拒絕把 DSH launch token 發往非本機地址（${this.baseUrl}）：那是進程啟動憑據，只應交給 127.0.0.1。確實要連遠程 DSH 時請在 config.json 裡顯式設置 dsh.allowRemote: true`);
    }
    if (this.cookiePromise) return waitWithSignal(this.cookiePromise, signal);
    const promise = (async () => {
      const epoch = this._authEpoch;
      const url = new URL(this.baseUrl);
      url.pathname = '/';
      url.search = '';
      url.hash = '';
      url.searchParams.set('token', this.launchToken);
      const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(this.timeoutMs) });
      const setCookie = res.headers.get('set-cookie');
      await res.body?.cancel();
      if (!setCookie) throw new Error(`DSH token exchange failed: HTTP ${res.status}`);
      if (epoch !== this._authEpoch) throw new Error('DSH auth session invalidated during token exchange');
      this.cookie = setCookie.split(';')[0];
      this._strategy = 'token';
      return this.cookie;
    })();
    this.cookiePromise = promise;
    const clearPromise = () => {
      if (this.cookiePromise === promise) this.cookiePromise = null;
    };
    // 不丟棄 finally 返回的 rejected Promise，否則調用方已 catch 仍會觸發進程級未處理拒絕。
    promise.then(clearPromise, clearPromise);
    return waitWithSignal(promise, signal);
  }

  async doFetch(input, init) {
    return this._doFetchWithAuth(input, init, false);
  }

  /**
   * 退役會話前先移除 pending inbox，再取消正在運行的 turn。
   * DSH 的 session/cancel 保留 inbox，archiveSession 只隱藏會話，均不能代替清隊列。
   */
  async stopSessionWork(sessionId, { signal, timeoutMs = 8000 } = {}) {
    if (typeof sessionId !== 'string' || !sessionId) throw new Error('sessionId is required');
    const deadline = AbortSignal.timeout(timeoutMs);
    const sig = signal ? AbortSignal.any([signal, deadline]) : deadline;
    let removed = 0;
    let failure;
    try {
      // 為取消當前 turn 留出時間，即使 control 流沒有及時返回 baseline。
      const queueSignal = AbortSignal.any([sig, AbortSignal.timeout(Math.min(5000, timeoutMs))]);
      // _readSessionQueue 已把 inbox 項校驗成 MessageId 列表（取不到 id 會直接拋錯）。
      const itemIds = await this._readSessionQueue(sessionId, queueSignal);
      for (const itemId of new Set(itemIds)) {
        const response = await this.callUnary('session/updateQueue', {
          sessionId, itemId, action: { kind: 'remove' }
        }, sig);
        if (response.result?.ok) removed += 1;
        else if (response.result?.error?.code !== 'session/queue-item-not-found') unwrap(response, 'session/updateQueue');
        // 已被 agent 取走的隊列項不再存在；接下來的 cancel 會取消當前 turn。
      }
    } catch (error) {
      failure = error;
    }
    try {
      const response = await this.callUnary('session/cancel', { sessionId }, sig);
      if (!response.result?.ok && response.result?.error?.code !== 'session/not-found') unwrap(response, 'session/cancel');
    } catch (error) {
      failure ??= error;
    }
    if (failure) throw failure;
    return { removed };
  }

  /**
   * 讀取一個會話的待處理 inbox 項（退役/重置前要清掉的隊列）。
   *
   * 兩條路，都解析同一份 `inbox` 投影（見 {@link inboxItemsOfProjections}）：
   * 1. **主路徑 `session/projections`**（DSH 0.2.0 起的一元 RPC，非激活讀取）：
   *    `{request:{sessionId}}` → `{ asOfSeq, values } | null`。一條普通 HTTP RPC，
   *    可取消、可超時、可單測，不需要為「看一眼隊列」開一條 WebSocket。
   * 2. **回退 `session/control`**：該 endpoint 不存在（更早的 DSH）時，退回全宿主
   *    控制流的開場 baseline，從 `value.projections[sessionId].values` 取同一份數據。
   *
   * 歷史教訓：這裡曾經只認 `value.queues[sessionId]`（0.1.7 的形狀），0.2.0 把它併入
   * 投影表之後，每次退役會話都拋 "invalid session/control baseline"，隊列清不掉、
   * 舊任務繼續燒 token。所以現在的解析放在**具名導出**裡，由 test-dsh-client-* 直接釘住。
   */
  async _readSessionQueue(sessionId, signal) {
    await this.ensureAuth(signal);
    signal?.throwIfAborted();
    try {
      const response = await this.callUnary('session/projections', { sessionId }, signal);
      if (response.result?.ok) {
        // value === null ⇒ 會話不在宿主註冊表裡（已歸檔/從未掛載）⇒ 沒有待處理項。
        return inboxItemIds(inboxItemsOfProjections(response.result.value?.values));
      }
      // `session/not-found` 同樣意味著沒有隊列可清；其餘錯誤交給回退路徑判定。
      if (response.result?.error?.code === 'session/not-found') return [];
      // endpoint 不存在之類的協議級錯誤 ⇒ 走 control 流回退。
    } catch (error) {
      signal?.throwIfAborted();
      // 一元 RPC 失敗（舊 DSH 不認這個 endpoint / 網關拒絕）時回退，不把異常當結論。
      void error;
    }
    return this._readSessionQueueViaControl(sessionId, signal);
  }

  /** 回退路徑：全宿主 `session/control` 流的開場 baseline。 */
  async _readSessionQueueViaControl(sessionId, signal) {
    signal?.throwIfAborted();
    const url = new URL('/api/remote.mux', this.baseUrl);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(url, { headers: { cookie: this.cookie } });
    const streamId = randomUUID();
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error, items) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', abort);
        socket.removeEventListener('open', open);
        socket.removeEventListener('message', message);
        socket.removeEventListener('error', failed);
        socket.removeEventListener('close', failed);
        if (socket.readyState === WebSocket.CONNECTING || socket.readyState === WebSocket.OPEN) socket.close();
        if (error) reject(error); else resolve(items);
      };
      const abort = () => finish(signal.reason);
      const failed = () => finish(new Error('session/control connection closed before baseline'));
      const open = () => {
        try { socket.send(JSON.stringify({ type: 'open', streamId, endpoint: 'session/control', payload: { args: {} } })); }
        catch (error) { finish(error); }
      };
      const message = (event) => {
        try {
          const frame = JSON.parse(event.data);
          if (frame.streamId !== streamId) return;
          if (frame.type === 'error' || frame.type === 'end') {
            finish(new Error(`session/control ended before baseline${frame.error?.code ? ` (${frame.error.code})` : ''}`));
          } else if (frame.type === 'item' && frame.value?.type === 'baseline') {
            finish(null, inboxItemIds(controlBaselineInboxItems(frame.value, sessionId)));
          }
        } catch (error) { finish(error); }
      };
      socket.addEventListener('open', open);
      socket.addEventListener('message', message);
      socket.addEventListener('error', failed);
      socket.addEventListener('close', failed);
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
    });
  }

  async _doFetchWithAuth(input, init, isRetry) {
    const authEpoch = this._authEpoch;
    init?.signal?.throwIfAborted();
    const headers = new Headers(init?.headers);
    if (this.hasAuth()) {
      try {
        const cookie = await this.ensureAuth(init?.signal);
        headers.set('cookie', cookie);
      } catch (error) {
        if (!isRetry && this.launchToken && /token exchange failed|invalidated during token exchange/i.test(error?.message ?? '')) {
          // 交換失敗通常意味著那個 launch token 已經過期（DSH 重啟過，日誌裡的是上一個
          // 進程的）。解除「改用 token」的偏好，否則客戶端會一直抱著一個死 token 不放 ——
          // 這正是「一次 401 之後所有 RPC 永久失敗」的成因。
          this._preferToken = false;
          if (authEpoch === this._authEpoch) this.invalidateAuth();
          return this._doFetchWithAuth(input, init, true);
        }
        throw error;
      }
    }
    init?.signal?.throwIfAborted();
    // RPC 主體包含聊天內容，不能隨服務端重定向轉交給另一端點。
    const response = await fetch(input, { ...init, headers, redirect: 'error' });
    if (!isRetry && response.status === 401 && this.hasAuth()) {
      await response.body?.cancel();
      // 策略切換只在**真的收到 401** 時決定（不能放在 invalidateAuth 裡：那裡也會被
      // WS 流結束調用）。鑄造的 Cookie 被 401 ⇒ 本機密鑰對不上（典型：DSH_HOME 指向了
      // 另一個 .dsh），改用 launch token；token 交換被 401 ⇒ 那個 token 已死，改回鑄造。
      if (this._strategy === 'minted' && this.launchToken) this._preferToken = true;
      else if (this._strategy === 'token') this._preferToken = false;
      // 同一舊 Cookie 的併發 401 只能觸發一次換票，不能使已開始的新換票失效。
      if (authEpoch === this._authEpoch) this.invalidateAuth();
      return this._doFetchWithAuth(input, init, true);
    }
    return response;
  }

  /**
   * 覆寫 unary RPC：適配 DSH 0.1.2 起、0.1.5 仍沿用的斜槓 endpoint 和 { args } 包裝，
   * 並且只解析最外層信封，不依賴官方包的 value schema
   * （橋接依賴的 @deepseek-ai/dsh-host-apiproxy 是獨立的舊版客戶端包，DSH 升級不影響它）。
   * 注意：新版基類裡 callUnary 是 protected/private，這裡用同名 public 方法覆寫即可，
   * 業務側一律走橋接自己的 sessions/workspace/settings 門面，不依賴基類的域方法。
   */
  async callUnary(method, payload, signal, timeoutPolicy = 'default') {
    const endpoint = endpointOf(method);
    const message = {
      type: 'client-request',
      rpcId: this.mintRpcId(),
      method: endpoint,
      payload: wrapArgs(method, payload)
    };
    this.onEnvelope(message);
    const response = await this.postJson(`/api/${endpoint}`, message, signal, timeoutPolicy);
    const full = await response.json();
    if (!full || full.type !== 'server-response' || full.rpcId !== message.rpcId || !full.result) {
      throw new Error(`invalid server-response for ${endpoint}`);
    }
    this.onEnvelope(full);
    return { rpcId: full.rpcId, result: full.result };
  }

  /**
   * respond 在新版 DSH 中由 Remote Event 結果通道承擔：POST /api/$events/result。
   * 調用方傳 { clientId, eventId, outcome }；舊版 { type:'client-response', ... } 仍保留舊路徑，
   * 若舊路徑 404 會由上層捕獲並記錄，不會影響新版鏈路。
   */
  async respond(message, signal) {
    if (message?.clientId && message?.eventId && message?.outcome) {
      const response = await this.callUnary('$events/result', {
        clientId: message.clientId,
        eventId: message.eventId,
        outcome: message.outcome
      }, signal);
      if (!response.result?.ok) {
        const { code, message: errMsg } = response.result?.error ?? {};
        throw new Error(`$events/result rejected${code ? ` (${code})` : ''}: ${errMsg ?? 'unknown error'}`);
      }
      return response;
    }
    this.onEnvelope(message);
    const response = await this.postJson('/api/respond', message, signal);
    return response.json();
  }

  /** 新版 DSH 的 agentPresets 命名空間是複數；舊版基類仍映射到 agentPreset.list。 */
  agentPresets = {
    list: (payload, signal) => this.callUnary('agentPresets.list', payload, signal),
  };

  /**
   * 新版事件流：連接 /api/remote.mux，自動 follow 所有 session，並把
   * session/follow 的 event 幀映射成舊 pumpMux 能消費的 session/event 信封。
   */
  events = {
    mux: (_payload, signal, onOpen) => this.openRemoteEventStream(signal, onOpen),
    host: (_payload, signal, onOpen) => this.openRemoteEventStream(signal, onOpen),
    follow: (sessionId) => this._followSession(sessionId),
    /**
     * 取消一個會話的訂閱（會話被退役/重置時調用）。
     *
     * 不做這件事的話 `_desiredFollows` 只增不減：每次重連都會為一個早已不存在的會話
     * 重開一條 follow 流，並讓 DSH 回一整份歷史快照 —— 內存、重連延遲和賬本基線行數
     * 都會隨「歷史上創建過的會話數」線性增長。
     * 已經打開的流由 DSH 在會話消失時自行結束。
     */
    forget: (sessionId) => {
      if (!sessionId) return;
      this._desiredFollows.delete(String(sessionId));
    },
  };

  openRemoteEventStream(signal, onOpen) {
    const gen = this._remoteMuxGenerator(signal, onOpen);
    return {
      [Symbol.asyncIterator]: () => gen,
      follow: (sessionId) => this._followSession(sessionId),
      forget: (sessionId) => { if (sessionId) this._desiredFollows.delete(String(sessionId)); }
    };
  }

  _followSession(sessionId) {
    if (!sessionId) return;
    const sid = String(sessionId);
    // 先記賬再發送：即使此刻沒有連接（或正處在重連窗口內），重連時也會重放。
    this._desiredFollows.add(sid);
    if (this._muxSendOpen) this._muxSendOpen(sid);
  }

  async *_remoteMuxGenerator(signal, onOpen) {
    const own = signal === undefined ? new AbortController() : undefined;
    const sig = signal ?? own.signal;
    sig.throwIfAborted();
    await this.ensureAuth(sig);
    sig.throwIfAborted();
    const url = new URL('/api/remote.mux', this.baseUrl);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(url, { headers: { cookie: this.cookie } });
    const inbox = [];
    let wake;
    let socketOpen = false;
    let eventStreamId = null;
    let eventClientId = null;
    let ended = false;
    const followed = new Set();
    const streamToSession = new Map();
    const sessionToStream = new Map();
    const enqueue = (item) => {
      inbox.push(item);
      wake?.();
      wake = undefined;
    };
    const endStream = () => {
      if (ended) return;
      ended = true;
      if (this._muxSendOpen === sendOpen) this._muxSendOpen = null;
      // 連接斷開（含鑑權失敗/DSH 重啟）時丟棄舊 Cookie，重連會重新 token exchange。
      if (!sig.aborted) this.invalidateAuth();
      enqueue({ kind: 'end' });
    };
    const sendOpen = (sessionId) => {
      if (ended || !socketOpen || sessionToStream.has(sessionId) || followed.has(sessionId)) return;
      const streamId = randomUUID();
      streamToSession.set(streamId, sessionId);
      sessionToStream.set(sessionId, streamId);
      followed.add(sessionId);
      try {
        socket.send(JSON.stringify({
          type: 'open',
          streamId,
          endpoint: 'session/follow',
          payload: {
            args: {
              request: {
                address: { kind: 'session', sessionId },
                // DSH 0.2.1-rc.3 起，session.follow **不再**默認激活冷會話：
                // 省略 activate 只讀歷史、不 promote Agent。橋接啟動時會重放
                // state.sessions 裡全部會話的 follow；DSH 重啟後它們都是冷會話，
                // 若還有 pending inbox（例如斷線前排隊的兩條消息），不激活就會
                // 一直停在那裡，QQ 上表現為「它不理我了」。顯式激活恢復 0.2.1-rc.2
                // 之前的語義，也是 DSH Web 客戶端的做法。
                activate: true,
                // 開場快照的歷史深度。默認只有 50 條，不足以回填逐輪花費；
                // 調大只影響首幀體積（每個已 follow 的會話一幀），不改變事件通道語義。
                maxMessages: FOLLOW_SNAPSHOT_MESSAGES
              }
            }
          }
        }));
      } catch (error) {
        console.error('[dsh-client] failed to open session/follow:', error?.message ?? error);
        // 發送失敗時不能把該會話永久記為已訂閱；結束傳輸，讓上層重連並重放。
        sessionToStream.delete(sessionId);
        streamToSession.delete(streamId);
        followed.delete(sessionId);
        endStream();
      }
    };
    const sendOpenEvents = () => {
      if (ended || !socketOpen || eventStreamId) return;
      const streamId = randomUUID();
      eventStreamId = streamId;
      try {
        socket.send(JSON.stringify({
          type: 'open',
          streamId,
          endpoint: '$events',
          payload: { args: {} }
        }));
      } catch (error) {
        console.error('[dsh-client] failed to open $events stream:', error?.message ?? error);
        eventStreamId = null;
        endStream();
      }
    };
    const handleOpen = () => {
      if (ended || sig.aborted) return;
      socketOpen = true;
      this._muxSendOpen = sendOpen;
      // 重放**全部**期望 follow（跨重連保留），而不只是本次連接排隊的那些。
      // 少了這一步，DSH 一重啟，所有已存在的 QQ 會話就會靜默失聯。
      for (const sid of this._desiredFollows) sendOpen(sid);
      sendOpenEvents();
      if (!ended) onOpen?.();
    };
    const handleMessage = (event) => {
      let msg;
      try {
        if (typeof event.data !== 'string') throw new Error('binary frame');
        msg = JSON.parse(event.data);
        if (!msg || typeof msg.type !== 'string' || typeof msg.streamId !== 'string') throw new Error('unexpected remote stream frame');
      } catch (error) {
        console.error('[dsh-client] dropping malformed remote.mux frame:', error?.message ?? error);
        return;
      }
      const sessionId = streamToSession.get(msg.streamId);
      const isEventStream = msg.streamId === eventStreamId;
      if (msg.type === 'item') {
        if (isEventStream && msg.value) {
          const value = msg.value;
          if (value.type === 'ready') {
            eventClientId = value.clientId;
          } else if (value.type === 'waterfall' && eventClientId) {
            if (value.event === 'approval/request') {
              enqueue({
                kind: 'frame',
                envelope: {
                  rpcId: value.eventId,
                  payload: {
                    type: 'approval/requested',
                    sessionId: value.agentId,
                    clientId: eventClientId,
                    eventId: value.eventId,
                    toolName: value.request?.toolName,
                    callId: value.request?.callId,
                    reason: value.request?.reason
                  }
                }
              });
            } else if (value.event === 'user-questions/request') {
              enqueue({
                kind: 'frame',
                envelope: {
                  rpcId: value.eventId,
                  payload: {
                    type: 'question/requested',
                    sessionId: value.agentId,
                    clientId: eventClientId,
                    eventId: value.eventId,
                    questions: value.request?.questions
                  }
                }
              });
            }
            // 其他 emit/waterfall 事件當前橋接不需要，保持忽略。
          }
          // emit/cancel 幀忽略
        } else if (sessionId && msg.value?.type === 'event') {
          enqueue({
            kind: 'frame',
            envelope: {
              rpcId: msg.streamId,
              payload: { type: 'session/event', sessionId, event: msg.value.event }
            }
          });
        } else if (sessionId && msg.value?.type === 'snapshot') {
          // 打開/重連單會話流時的開場快照：帶 projections（整條日誌的權威 token 累計）
          // 與 records（最多 maxMessages 條歷史事件）。
          // **單獨一種幀類型**下發，絕不混進 session/event：快照裡含歷史 turn 的
          // turn/end，若走事件通道會讓橋接把「早已結束的回合」當成新的回合去發 QQ 回覆。
          enqueue({
            kind: 'frame',
            envelope: {
              rpcId: msg.streamId,
              payload: { type: 'session/snapshot', sessionId, snapshot: msg.value }
            }
          });
        }
        // 其餘 snapshot 之外的幀（assistant-stream 等）當前橋接不需要，保持忽略。
      } else if (msg.type === 'end') {
        if (isEventStream) {
          eventStreamId = null;
          eventClientId = null;
          // 僅清掉 id 會讓提問/審批通道永久失聯；結束 mux 由橋接重連並重開。
          endStream();
        } else if (sessionId) {
          sessionToStream.delete(sessionId);
          streamToSession.delete(msg.streamId);
          followed.delete(sessionId);
          // DSH 正常結束了單條會話流（follow 被回收 / 會話被歸檔 / 服務端空閒清理）。
          // 舊代碼在這裡什麼都不做：不重訂閱、不打日誌，而重放只在 socket 'open' 時發生，
          // 於是這個會話**永久失聯**且毫無提示。更糟的是若它斷在回合中間，
          // collectors/v2TurnStartAt 會一直留著 → isConversationBusyV2 永遠為真 →
          // 該群所有喚醒都被塞進 pendingWakeReasons，群徹底啞掉且沒有租約能救。
          // 這裡主動重開一次訂閱；仍然想訂閱的會話才重開（forget 過的就讓它走）。
          if (this._desiredFollows.has(sessionId)) {
            console.error(`[dsh-client] session/follow 已被服務端結束，重新訂閱：${sessionId}`);
            setTimeout(() => {
              if (!ended && this._desiredFollows.has(sessionId)) sendOpen(sessionId);
            }, 2000);
          }
        }
      } else if (msg.type === 'error') {
        if (isEventStream) {
          console.error('[dsh-client] $events stream failed:', msg.error?.code || 'unknown error');
          eventStreamId = null;
          eventClientId = null;
          endStream();
        } else if (sessionId) {
          sessionToStream.delete(sessionId);
          streamToSession.delete(msg.streamId);
          followed.delete(sessionId);
          // 只有已不存在的會話才永久取消訂閱；臨時服務錯誤必須在重連後重試。
          if (msg.error?.code === 'session/not-found') this._desiredFollows.delete(sessionId);
          enqueue({
            kind: 'frame',
            envelope: { rpcId: msg.streamId, payload: { type: 'stream/error', error: msg.error } }
          });
          if (msg.error?.code !== 'session/not-found') endStream();
        }
      }
    };
    const handleClose = () => endStream();
    const handleError = () => endStream();
    const handleAbort = () => {
      endStream();
      if (socket.readyState === WebSocket.CONNECTING || socket.readyState === WebSocket.OPEN) socket.close();
    };
    socket.addEventListener('open', handleOpen);
    socket.addEventListener('message', handleMessage);
    socket.addEventListener('close', handleClose, { once: true });
    socket.addEventListener('error', handleError, { once: true });
    sig.addEventListener('abort', handleAbort, { once: true });
    if (sig.aborted) handleAbort();
    try {
      while (true) {
        while (inbox.length > 0) {
          const item = inbox.shift();
          if (item.kind === 'end') return;
          yield item.envelope;
        }
        await new Promise((resolve) => { wake = resolve; });
      }
    } finally {
      if (this._muxSendOpen === sendOpen) this._muxSendOpen = null;
      sig.removeEventListener('abort', handleAbort);
      socket.removeEventListener('open', handleOpen);
      socket.removeEventListener('message', handleMessage);
      socket.removeEventListener('close', handleClose);
      socket.removeEventListener('error', handleError);
      own?.abort();
      handleAbort();
    }
  }
}

/** 把 RpcResponse 的結果槽解出來；業務錯誤直接拋出。 */
export function unwrap(response, label) {
  if (response.result.ok) return response.result.value;
  const { code, message } = response.result.error;
  throw new Error(`${label} failed: ${code}: ${message}`);
}

/** 在會話事件流裡收集一次 turn 的 assistant 文本（按 turn 分組）。 */
export function createTurnCollector() {
  const turns = new Map(); // turn -> { text }
  return {
    /** 處理一條 session/event，返回該事件是否終結了一個 turn（此時可取最終文本）。 */
    push(event) {
      if (event.type === 'turn/start') {
        turns.set(event.data.turn, { text: '' });
        return null;
      }
      if (event.type === 'assistant/chunk') {
        // 忽略流式分塊：assistant/message 攜帶同一內容的完整組裝文本，
        // 兩者都累加會導致回覆文本翻倍（曾因此把「收到」發成「收到收到」）。
        return null;
      }
      if (event.type === 'assistant/message') {
        const t = turns.get(event.data.turn);
        if (!t) return null;
        for (const block of event.data.message?.content ?? []) {
          if (block?.type === 'text' && typeof block.text === 'string') t.text += block.text;
        }
        return null;
      }
      if (event.type === 'turn/end') {
        const t = turns.get(event.data.turn);
        turns.delete(event.data.turn);
        if (!t) return null;
        return { turn: event.data.turn, reason: event.data.reason, text: t.text };
      }
      return null;
    },
    has(turn) {
      return turns.has(turn);
    },
    /** 當前仍在跟蹤（有 start 無 end）的回合數。供調用方判斷 collector 是否已成空殼。 */
    size() {
      return turns.size;
    }
  };
}

/** 從 assistant 消息的 ContentBlock[] 中提取純文本。 */
export function blocksToText(content) {
  return (content ?? [])
    .filter((b) => b?.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('');
}
