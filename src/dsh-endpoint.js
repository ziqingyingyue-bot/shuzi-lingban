// DSH Web 端點自愈：桌面版每次啟動都會換端口。
//
// 為什麼需要這個文件（這是本機實測出來的一條適配缺口，不是理論問題）：
//   · 桌面版（Electron）用 `@deepseek-ai/dsh-desktop-host` 啟動 Web 宿主，命令行固定帶
//     `--port 0`（見 app.asar 內 dsh-desktop-host/lib/index.js）——**由操作系統挑空閒端口**。
//     實測同一臺機器四次啟動分別是 65292 / 55279 / 61981 / 50996。
//   · 而 config.json 的 `dsh.baseUrl` 是固定值，橋接的 5 秒探活只連這個固定地址。
//     於是用戶只要重啟一次 DSH，橋接就會永遠停在「⚠️ DSH 不可用（重啟中？）」，
//     QQ 側表現為完全不回消息（且日誌裡不會出現任何 401/連接錯誤，因為地址是死的）。
//   · CLI 啟動的 `dsh web` 可以用 `--port` 固定端口，所以這條路只在「配置的地址探活
//     失敗時」才走；成功時一個額外請求都不會發。
//
// 判定方式：候選地址必須能用**同一套離線鑄造 Cookie**跑通一次真實的
// `settings/describe` 才認賬。絕不因為「這個本地端口開著」就切過去——
// 那會把橋接的請求送給用戶機器上任何一個恰好佔著端口的本地服務。
import { readFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { discoverDshSessionCookie, isLoopbackBase } from './dsh-client.js';

const execFileAsync = promisify(execFile);

/** 單個候選端點的探測上限。探測發生在 5 秒探活循環裡，必須短。 */
const PROBE_TIMEOUT_MS = 1500;
/** 單次枚舉最多探測多少個端口，避免用戶機器上開了一堆服務時掃太久。 */
const MAX_CANDIDATES = 12;
const IS_WINDOWS = process.platform === 'win32';

/** 規範化 DSH 基址：去掉尾部斜槓；不是合法 http(s) 地址時返回 ''。 */
export function normalizeDshBaseUrl(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    if (url.username || url.password) return '';
    url.search = '';
    url.hash = '';
    url.pathname = url.pathname.replace(/\/+$/, '');
    return url.toString().replace(/\/+$/, '');
  } catch {
    return '';
  }
}

/**
 * 探測一個地址是不是「活著的、且認我們的 Cookie 的」DSH。
 *
 * 只發一次 `settings/describe`（橋接每個探活週期本來就在調它），
 * 因此嚴格來說這是「把同一個探活請求發給另一個候選地址」。
 * @param baseUrl - 候選 DSH 基址。
 * @param options.timeoutMs - 超時上限。
 * @returns 該地址是否返回 ok 的 server-response。
 */
export async function probeDshBaseUrl(baseUrl, { timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  const base = normalizeDshBaseUrl(baseUrl);
  if (!base || !isLoopbackBase(base)) return false;
  // 沒有簽名密鑰就沒有離線鑄造 Cookie；此時不探測（否則每個端口都會 401，白白掃一遍）。
  const cookie = discoverDshSessionCookie(base);
  if (!cookie) return false;
  const endpoint = 'settings/describe';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  try {
    response = await fetch(`${base}/api/${endpoint}`, {
      method: 'POST',
      redirect: 'manual',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        rpcId: `probe-${Math.random().toString(36).slice(2, 8)}`,
        method: endpoint,
        payload: { args: {} }
      }),
      signal: controller.signal
    });
    if (!response.ok) return false;
    const body = await response.json();
    return body?.type === 'server-response' && body?.result?.ok === true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
    try { await response?.body?.cancel(); } catch {}
  }
}

/**
 * 列出值得一試的候選地址。
 *
 * 順序即優先級：`DSH_WEB_URL`（DSH 會把它注入給子進程，從 DSH 裡啟動橋接時最準）
 * → 配置裡的地址 → 本機監聽端口（按進程名篩）。
 * @param options.current - 配置裡的 baseUrl。
 * @returns 去重後的候選基址數組。
 */
export async function listDshCandidateBaseUrls({ current } = {}) {
  const candidates = [];
  const push = (value) => {
    const base = normalizeDshBaseUrl(value);
    if (base && !candidates.includes(base)) candidates.push(base);
  };
  push(process.env.DSH_WEB_URL);
  push(current);
  if (IS_WINDOWS) for (const port of await windowsListeningPorts()) push(`http://127.0.0.1:${port}`);
  return candidates.slice(0, MAX_CANDIDATES);
}

/**
 * 本機監聽中的、像 harness 的端口。
 *
 * 只認進程名是 DeepSeek Harness / dsh / electron 的（桌面版就是
 * "DeepSeek Harness.exe"）；`node.exe` 兜底墊後——CLI 方式跑起來的 `dsh web`
 * 是 node.exe，但 node.exe 也可能是任何開發服務器，所以排在最後。
 * @returns 端口號數組（去重、按「像 harness」優先排序）。
 */
async function windowsListeningPorts() {
  let netstatOut = '';
  let tasklistOut = '';
  try {
    const [netstat, tasklist] = await Promise.all([
      execFileAsync('netstat', ['-ano'], { windowsHide: true, timeout: 5000, maxBuffer: 8 * 1024 * 1024 }),
      execFileAsync('tasklist', ['/FO', 'CSV', '/NH'], { windowsHide: true, timeout: 5000, maxBuffer: 8 * 1024 * 1024 })
    ]);
    netstatOut = netstat.stdout;
    tasklistOut = tasklist.stdout;
  } catch {
    return [];
  }
  const imageByPid = new Map();
  for (const line of tasklistOut.split(/\r?\n/)) {
    const match = line.match(/^"([^"]+)","(\d+)"/);
    if (match) imageByPid.set(match[2], match[1]);
  }
  const harness = new Set();
  const node = new Set();
  for (const line of netstatOut.split(/\r?\n/)) {
    // TCP    127.0.0.1:50996    0.0.0.0:0    LISTENING    5328
    const match = line.match(/^\s*TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/i);
    if (!match) continue;
    const port = Number(match[1]);
    const image = imageByPid.get(match[2]) ?? '';
    if (!Number.isInteger(port) || port <= 0) continue;
    if (/deepseek|harness|dsh|electron/i.test(image)) harness.add(port);
    else if (/^node(\.exe)?$/i.test(image)) node.add(port);
  }
  return [...harness, ...node];
}

/**
 * 找到真正在跑的 DSH。
 * @param options.current - 配置裡的 baseUrl（作為候選之一）。
 * @param options.log - 診斷日誌回調。
 * @returns 探通的基址；找不到返回 null。
 */
export async function discoverDshBaseUrl({ current, log = () => {} } = {}) {
  const candidates = await listDshCandidateBaseUrls({ current });
  for (const base of candidates) {
    if (await probeDshBaseUrl(base)) return base;
  }
  if (candidates.length > 1) {
    log(`DSH 端點自愈：試過 ${candidates.length} 個候選地址，沒有一個響應 settings/describe`);
  }
  return null;
}

// 手動排障入口：`node src/dsh-endpoint.js` 打印「現在真正在跑的 DSH 地址」。
// 用途：桌面版重啟後想確認 config.json 裡的 dsh.baseUrl 是不是過期了。
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const configured = (() => {
    try {
      const file = JSON.parse(readFileSync(new URL('../config.json', import.meta.url), 'utf8'));
      return file?.dsh?.baseUrl ?? '';
    } catch {
      return '';
    }
  })();
  const found = await discoverDshBaseUrl({ current: configured, log: (message) => console.error(message) });
  console.log(found ?? '');
  process.exitCode = found ? 0 : 1;
}
