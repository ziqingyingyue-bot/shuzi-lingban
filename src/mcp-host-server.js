// SnowLuma 網關狀態查詢 MCP server（stdio）。
// 由 DSH 的 MCP 客戶端 spawn（cordis.patch.yml 裡 mcp-snowluma-host 行）。
//
// 工具：
//   snowluma_status   —— 檢查網關是否在線（只讀：HTTP get_login_info）與賬號信息
//
// ── 為什麼這裡**沒有**啟停 SnowLuma 的工具（2026-09-20 移除，不要加回來）────────────
//
// 曾經有 `start_snowluma` / `stop_snowluma`（`spawn launcher.bat` / `taskkill`），默認關閉、
// 需要 `snowluma.allowProcessControl: true` 才註冊。它們被移除，理由不是"危險"，而是**許可**：
//
//   SnowLuma EULA §5.4（中文為準）：「除事先取得著作權人的書面授權外，您僅可為 LICENSE 允許的
//   非商業用途，以專有組件隨本軟件提供的形式運行該組件；不得複製、修改、單獨再分發或再許可該組件。
//   **將其併入第三方安裝包或 Docker 鏡像、通過自動化腳本部署**，或者將其用於任何商業用途，
//   均須事先取得書面授權。」
//
// 原生組件是**專有組件**；由本程序**程序化啟動/結束**它，落在"通過自動化腳本部署"的射程內。
// 即便是"用戶已裝好、我們幫忙拉起"，也不值得為這點便利去踩一條需要書面授權的條款。
//
// 設計不變量 L6（見 NOTICE.md 與安全基線）：**qq-bridge 只探測、不部署**——
// 永不安裝、複製、打包或自動部署 SnowLuma 及其原生組件，也不程序化啟停其進程。
// 用戶在 QQ 側不可用時得到的應該是**可操作的提示**（"請自行啟動 SnowLuma"），而不是被代勞。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function loadConfig() {
  try {
    let text = fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return JSON.parse(text);
  } catch {
    return {};
  }
}

function getConfig() {
  return loadConfig();
}

function getHostConfig() {
  const c = getConfig();
  const httpUrl = (c.snowluma?.httpUrl ?? 'http://127.0.0.1:3000').replace(/\/+$/, '');
  const homeDir = c.snowluma?.homeDir ?? (c.snowluma?.launcherPath ? path.dirname(c.snowluma.launcherPath) : '');
  return { httpUrl, homeDir, token: c.snowluma?.accessToken ?? '' };
}

async function gatewayInfo() {
  const { httpUrl, token } = getHostConfig();
  try {
    const res = await fetch(`${httpUrl}/get_login_info`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      signal: AbortSignal.timeout(5000)
    });
    if (!res.ok) {
      const hint = res.status === 426 ? '（HTTP 426：snowluma.httpUrl 可能指向了 WebSocket 端口，請改為 OneBot HTTP API 地址）' : '';
      return { reachable: false, httpStatus: res.status, ...(hint ? { hint } : {}) };
    }
    const body = await res.json();
    if (body?.status === 'ok' && body?.retcode === 0) {
      return { reachable: true, online: true, user_id: body.data?.user_id, nickname: body.data?.nickname };
    }
    return { reachable: true, online: false, retcode: body?.retcode, wording: body?.wording };
  } catch (error) {
    return { reachable: false, error: String(error?.message ?? error) };
  }
}

const server = new McpServer({ name: 'snowluma-host', version: '0.2.2-rc1' });

server.registerTool(
  'snowluma_status',
  {
    description: '檢查 SnowLuma OneBot 網關是否在線（只讀探活 get_login_info）。返回網關可達性、QQ 在線狀態與賬號信息。網關不可達時返回可操作的提示（本程序不會代你啟動 SnowLuma）。',
    inputSchema: z.object({}).strict()
  },
  async () => {
    const hc = getHostConfig();
    const info = await gatewayInfo();
    // 只讀工具：不再暴露本機路徑/PID（那需要進程控制能力，而該能力已被移除）。
    const payload = { ...info };
    if (info.reachable === false) {
      payload.hint = 'SnowLuma 網關不可達。請自行啟動 SnowLuma（本程序不代裝、不代啟，原因見項目文檔的合規說明 L6）。'
        + (hc.homeDir ? '' : ' 若 config.json 的 snowluma.httpUrl 與實際端口不一致，也請一併檢查。');
    }
    return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] };
  }
);

await server.connect(new StdioServerTransport());
