// 診斷探針共用的 DSH 鑑權/請求引導。
//
// 為什麼需要它（這是一個真實存在過的適配缺口）
// --------------------------------------------
// 六個探針各自複製了一份「從 ~/.dsh/guard/logs/server-*.out.log 里正則抓 `?token=`，
// 再拿它換 Cookie」的引導代碼。DSH 0.1.7 起這條路徹底死了：
//   · 進程啟動 token 改為 processLaunchToken() 現生成的 32 字節隨機數，**只存在內存
//     WeakMap 裡，不落盤、不可推導**；
//   · guard 插件退役後，沒有啟動器再把 `dsh web` 的 stdout 重定向到那個目錄，
//     於是日誌裡剩下的是**上一個進程的陳舊 token**，換 Cookie 只會得到 401。
// 橋接生產代碼當時修好了，但這幾個探針沒跟上 —— 它們在 0.1.7/0.2.0 上一律 401，
// 等於「診斷工具本身壞了」，而沒人會注意到（探針不是迴歸套件的一部分）。
//
// 現在統一走與生產代碼同一條路：用 `~/.dsh/.credentials.yaml` 裡**持久化**的
// `client-connection/browser-session` 簽名密鑰離線鑄造會話 Cookie
// （見 src/dsh-client.js 的 discoverDshSessionCookie）。
//
// 另外：探針的工作區一律建在**系統臨時目錄**。`state/` 被 scripts/harden-state-acl.mjs
// 收緊了 ACL（去掉繼承 ⇒ 沙箱進程的能力 SID 不在 ACL 裡），在 DSH 沙箱裡跑探針時
// 往 state/ 建目錄會直接 EPERM。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { discoverDshSessionCookie } from '../src/dsh-client.js';

export const PROBE_BASE = process.env.DSH_BASE_URL || 'http://127.0.0.1:3080';

/**
 * 取得一個可用的會話 Cookie。
 *
 * 順序：`DSH_PROBE_COOKIE` 環境變量 → argv[2]（顯式 launch token，向後兼容舊用法）
 * → 用本機簽名密鑰離線鑄造。
 *
 * @param options.base - DSH 基址。
 * @returns Cookie 串。
 * @throws 三種手段都拿不到時拋錯，並說明各自失敗的原因。
 */
export function probeCookie({ base = PROBE_BASE } = {}) {
  const explicit = process.env.DSH_PROBE_COOKIE;
  if (explicit) return explicit;
  const minted = discoverDshSessionCookie(base);
  if (minted) return minted;
  throw new Error(
    `無法為 ${base} 取得會話 Cookie：讀不到 ${path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), '.credentials.yaml')} `
    + '裡的 client-connection/browser-session 簽名密鑰（DSH 是否正在運行？DSH_HOME 是否指向真正的 .dsh？）。'
    + '也可以設 DSH_PROBE_COOKIE 直接給一個 Cookie。'
  );
}

/**
 * 造一個走 `/api/<endpoint>` 的 RPC 調用器（斜槓式 endpoint + { args } 包裝）。
 *
 * @param cookie - {@link probeCookie} 的返回值。
 * @param options.base - DSH 基址。
 * @returns `async (endpoint, args) => result`，result 是 `{ ok, value }` / `{ ok:false, error }` 信封。
 */
export function probeRpc(cookie, { base = PROBE_BASE } = {}) {
  return async function rpc(endpoint, args) {
    const response = await fetch(`${base}/api/${endpoint}`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        rpcId: 'probe-' + Math.random().toString(36).slice(2, 8),
        method: endpoint,
        payload: { args },
      }),
    });
    const body = await response.json();
    return body.result;
  };
}

/** 打開 `/api/remote.mux` 的 WebSocket（斜槓式流端點走這一條連接）。 */
export function probeMuxSocket(cookie, { base = PROBE_BASE } = {}) {
  const url = new URL('/api/remote.mux', base);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return new WebSocket(url, { headers: { cookie } });
}

/**
 * 探針用的工作區目錄：系統臨時目錄下的獨立子目錄，不碰倉庫裡的 `state/`。
 * @param name - 子目錄名（探針名即可）。
 */
export function probeWorkspaceDir(name) {
  const dir = path.join(os.tmpdir(), `qq-bridge-probe-${name}`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
