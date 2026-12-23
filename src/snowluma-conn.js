// SnowLuma 連接自發現：解決「換 QQ 賬號後 token 變了，工具就 401」的問題。
//
// 背景（實測確認）：
//   SnowLuma 的 OneBot 配置是**按賬號分文件**的：<SnowLuma>/config/onebot_<QQ號>.json，
//   每個賬號有各自的 httpServers[].accessToken（**HTTP 與 WebSocket 的 token 還是不同的**）。
//   換賬號登錄後，舊的 accessToken 直接 401（retcode 1401），
//   於是任何把它硬編碼在 config.json 裡的工具（獨立工具、圖形界面、甚至 qq-bridge）全部失效。
//
// 本模塊的做法：**不猜**，而是拿候選 token 真去問一次 get_login_info，誰通就用誰，
// 並把"當前是哪個賬號"一併回報出來。候選來源：
//   1) 顯式傳入的 token / 環境變量
//   2) config.json 裡已配置的 token（保持兼容）
//   3) SnowLuma config 目錄下所有 onebot_*.json 裡的 HTTP token（真實來源）
//
// 這樣換賬號後無需手改任何配置，工具自動跟上。
import fs from 'node:fs';
import path from 'node:path';

/**
 * SnowLuma 主目錄的常見位置。
 *
 * 同時接受兩種 cfg 形狀（踩過坑：圖形界面傳的是"窄對象"，沒有 snowluma 這一層，
 * 於是 homeDir 被忽略、per-account token 一個都掃不到 → 換賬號後界面顯示未連接）：
 *   - 完整 config：{ snowluma: { homeDir, launcherPath, httpUrl, accessToken } }
 *   - 窄對象：    { homeDir, launcherPath, httpUrl, accessToken }
 */
export function snowLumaHomeCandidates({ cfg = null } = {}) {
  const out = [];
  const push = (p) => { if (p && !out.includes(p)) out.push(p); };
  const sl = cfg?.snowluma ?? cfg ?? {};
  if (sl.homeDir) push(String(sl.homeDir));
  if (sl.launcherPath) push(path.dirname(String(sl.launcherPath)));
  if (process.env.SNOWLUMA_HOME) push(process.env.SNOWLUMA_HOME);
  return out;
}

/**
 * 從 SnowLuma 的 per-account 配置裡讀出候選 token。
 *
 * 重要：**HTTP 與 WebSocket 是兩個不同的 token**（各自的 server 配置裡各有一份），
 * 橋接用 WS 連 3001、工具用 HTTP 連 3000，所以兩邊都要能取到。
 *
 * 返回 [{ uin, file, http: {token,host,port}, ws: {token,host,port} }]，按 uin 排序。
 */
export function readOneBotTokens(homeDir) {
  const dir = path.join(homeDir, 'config');
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const e of entries) {
    if (!e.isFile()) continue;
    const m = /^onebot_(\d+)\.json$/i.exec(e.name);
    if (!m) continue;
    try {
      const j = JSON.parse(fs.readFileSync(path.join(dir, e.name), 'utf8'));
      const nets = j?.networks ?? {};
      const http = Array.isArray(nets.httpServers) ? nets.httpServers[0] : null;
      const ws = Array.isArray(nets.wsServers) ? nets.wsServers[0] : null;
      out.push({
        uin: m[1],
        file: path.join(dir, e.name),
        http: http ? { token: String(http.accessToken ?? ''), host: http.host || '127.0.0.1', port: Number(http.port) || 3000 } : null,
        ws: ws ? { token: String(ws.accessToken ?? ''), host: ws.host || '127.0.0.1', port: Number(ws.port) || 3001 } : null
      });
    } catch {
      // 單個文件壞了不影響其它賬號
    }
  }
  return out.sort((a, b) => a.uin.localeCompare(b.uin));
}

/** 兼容舊調用：只取 HTTP token 的扁平列表。 */
export function readOneBotHttpTokens(homeDir) {
  return readOneBotTokens(homeDir)
    .filter((a) => a.http)
    .map((a) => ({ token: a.http.token, uin: a.uin, host: a.http.host, port: a.http.port, file: a.file }));
}

/** 試一次 get_login_info；成功返回 data，失敗返回 null。 */
async function probe(baseUrl, token, timeoutMs) {
  try {
    const res = await fetch(`${baseUrl}/get_login_info`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {})
      },
      body: '{}',
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!res.ok) return { ok: false, status: res.status };
    const body = await res.json().catch(() => ({}));
    if (body.status !== 'ok' || body.retcode !== 0) return { ok: false, status: res.status, retcode: body.retcode, wording: body.wording };
    return { ok: true, data: body.data };
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) };
  }
}

/**
 * 自動找出一條**能用**的連接（token + baseUrl + 賬號信息）。
 *
 * @returns {Promise<{ok:boolean, token?:string, baseUrl?:string, self?:object,
 *                    tried?:Array, error?:string, source?:string}>}
 */
export async function discoverSnowLumaConnection({
  cfg = null,
  baseUrl = null,
  token = null,
  homeDirs = null,
  timeoutMs = 6000
} = {}) {
  const sl = cfg?.snowluma ?? cfg ?? {};
  const base = String(baseUrl || process.env.SNOWLUMA_HTTP_URL || sl.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
  const homes = homeDirs ?? snowLumaHomeCandidates({ cfg });
  const explicit = token || process.env.SNOWLUMA_TOKEN || sl.accessToken || '';

  // 候選順序：顯式配置優先（尊重用戶選擇），然後才是 per-account 文件裡的其它賬號
  const candidates = [];
  const seen = new Set();
  const add = (tk, source, url) => {
    const key = `${url}|${tk}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({ token: tk, source, url });
  };
  if (explicit) add(explicit, 'config/env', base);
  // per-account 文件：同時收 HTTP token（工具用）與 WS 信息（橋接用）。
  // 兩個 token 不同、端口也各自記錄，不能混用。
  const wsInfo = new Map();   // uin -> { token, url }
  for (const home of homes) {
    for (const entry of readOneBotTokens(home)) {
      if (entry.http) add(entry.http.token, `onebot_${entry.uin}.json`, `http://${entry.http.host}:${entry.http.port}`);
      if (entry.ws?.token) wsInfo.set(entry.uin, { token: entry.ws.token, url: `ws://${entry.ws.host}:${entry.ws.port}` });
    }
  }
  if (!explicit && candidates.length === 0) add('', 'no-token', base);

  const tried = [];
  for (const c of candidates) {
    const r = await probe(c.url, c.token, timeoutMs);
    tried.push({ source: c.source, url: c.url, token: c.token ? '(已配置)' : '(未配置)', ok: r.ok, status: r.status, wording: r.wording });
    if (r.ok) {
      // 找到有效 HTTP token 後，把**同一個賬號**的 WS 信息也帶回去：
      // 橋接走 WebSocket，用另一個 token、另一個端口 —— 只修 HTTP 的話橋接仍然 1006 重連。
      const uin = /onebot_(\d+)\.json/.exec(c.source)?.[1] ?? String(r.data?.user_id ?? '');
      const w = wsInfo.get(uin) ?? null;
      return {
        ok: true,
        token: c.token,
        baseUrl: c.url,
        self: r.data,
        source: c.source,
        wsToken: w?.token ?? null,
        wsUrl: w?.url ?? null,
        tried
      };
    }
  }
  const last = tried[tried.length - 1];
  return {
    ok: false,
    tried,
    baseUrl: base,
    error: last?.status === 401
      ? `所有候選 token 都被拒絕（401）。當前賬號的 token 可能還沒寫進 SnowLuma 的 config：請確認 SnowLuma 已登錄目標 QQ，且 OneBot HTTP 服務已開啟。`
      : `連不上 OneBot HTTP API（${base}）：${last?.wording ?? last?.status ?? '未知錯誤'}`
  };
}

/**
 * 把當前有效的 token 寫回 config.json（可選動作，供 qq-bridge 這類"必須持久化 token"的組件用）。
 * 只在真的換過賬號時才寫，避免無謂改動。
 * 返回 { updated, from, to }。
 */
/**
 * 只寫 accessToken（兼容舊調用）。返回 { updated, from, to } —— 保留 from/to 是因為
 * 既有調用方與測試按這個形狀斷言（重構時改成 changed 曾把測試打紅）。
 */
export function persistToken(cfgPath, newToken) {
  let text = fs.readFileSync(cfgPath, 'utf8');
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
  const old = String(JSON.parse(text).snowluma?.accessToken ?? '');
  const r = persistSnowLumaEndpoint(cfgPath, { accessToken: newToken });
  return { updated: r.updated, from: old, to: newToken };
}

/**
 * 把**已確認可用**的 SnowLuma 端點寫回 config.json。
 * 只寫傳進來的字段，其它配置一律不動；全部一致時不寫文件（冪等）。
 * 返回 { updated, changed: {...} }。
 */
export function persistSnowLumaEndpoint(cfgPath, { accessToken, wsUrl, httpUrl } = {}) {
  let text = fs.readFileSync(cfgPath, 'utf8');
  // 讀的時候必須吃掉 BOM，否則 JSON.parse 會拋「Unexpected token」。
  const hadBom = text.charCodeAt(0) === 0xFEFF;
  if (hadBom) text = text.slice(1);
  const cfg = JSON.parse(text);
  const cur = cfg.snowluma ?? {};
  const next = { ...cur };
  const changed = {};
  const consider = (key, value) => {
    if (value === undefined || value === null || value === '') return;
    if (String(cur[key] ?? '') === String(value)) return;
    changed[key] = { from: cur[key] ?? null, to: value };
    next[key] = value;
  };
  consider('accessToken', accessToken);
  consider('wsUrl', wsUrl);
  consider('httpUrl', httpUrl);
  if (Object.keys(changed).length === 0) return { updated: false, changed: {} };
  cfg.snowluma = next;
  // 原來 hadBom 只用於讀、沒用回寫：用戶文件帶 UTF-8 BOM 時，我們改一個 token 就把 BOM 吞掉了
  // —— 那是對用戶文件的**字節級**靜默改動（Windows 編輯器/工具常寫 BOM），會讓文件在 git 裡
  // 顯示成整文件重寫，也可能影響按字節讀它的其它程序。只改該改的字段，編碼原樣保留。
  const serialized = JSON.stringify(cfg, null, 2) + '\n';
  fs.writeFileSync(cfgPath, hadBom ? `\uFEFF${serialized}` : serialized, 'utf8');
  return { updated: true, changed };
}
