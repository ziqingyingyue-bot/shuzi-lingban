// SnowLuma 賬號/token 自發現自檢。
//
// 背景（實測確認的根因）：SnowLuma 的 OneBot 配置按賬號分文件
// （<SnowLuma>/config/onebot_<QQ號>.json），每個賬號一個 token，HTTP 與 WS 還各不相同。
// 換 QQ 賬號登錄後，任何把 token 寫死在 config.json 裡的工具都會 401 ——
// 這正是"換個賬號登錄，發語音工具就不行了"的原因。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  discoverSnowLumaConnection, persistToken, readOneBotHttpTokens, readOneBotTokens, snowLumaHomeCandidates
} from '../src/snowluma-conn.js';
// 獨立發語音工具在倉庫上一級（不在本倉庫裡）：位置解析與"不在時怎麼跳過"走共享口徑。
import { hasVoiceTool, skipVoiceTool, voiceToolPath } from './voice-tool-locator.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0;
let fail = 0;
const ok = (cond, name, extra = '') => {
  if (cond) { pass += 1; console.log(`  ✅ ${name}${extra ? ' — ' + extra : ''}`); }
  else { fail += 1; console.error(`  ❌ ${name}${extra ? ' — ' + extra : ''}`); }
};
// 工具不在本倉庫裡時返回 null，讓下面幾條橋接側斷言仍能照跑（讀源碼不該因為
// 一個不在倉庫裡的目錄而整個拋掉）。
const readTool = (rel) => (hasVoiceTool() ? fs.readFileSync(voiceToolPath(rel), 'utf8') : null);

console.log('## home 目錄推斷');
{
  const homes = snowLumaHomeCandidates({ cfg: { snowluma: { homeDir: 'X:/sl', launcherPath: 'X:/sl2/launcher.bat' } } });
  ok(homes.includes('X:/sl'), '優先用 homeDir');
  ok(homes.some((h) => h.replace(/\\/g, '/') === 'X:/sl2'), '其次用 launcherPath 所在目錄');
  ok(snowLumaHomeCandidates({ cfg: {} }).length >= 0, '無配置時返回空或環境變量值（不拋錯）');
}

console.log('## per-account token 解析（用臨時目錄造多賬號場景）');
{
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sl-home-'));
  fs.mkdirSync(path.join(home, 'config'), { recursive: true });
  const write = (uin, httpToken, port = 3000, wsToken = 'ws-' + uin) => fs.writeFileSync(
    path.join(home, 'config', `onebot_${uin}.json`),
    JSON.stringify({ networks: { httpServers: [{ name: 'http-default', accessToken: httpToken, host: '127.0.0.1', port }], wsServers: [{ accessToken: wsToken, port: 3001 }] } }),
    'utf8'
  );
  write('111', 'token-aaa');
  write('222', 'token-bbb');
  fs.writeFileSync(path.join(home, 'config', 'onebot_broken.json'), '{ not json', 'utf8');
  fs.writeFileSync(path.join(home, 'config', 'runtime.json'), '{}', 'utf8');

  const toks = readOneBotTokens(home);
  ok(toks.length === 2, '只解析出 onebot_<數字>.json', `得到 ${toks.length} 個`);
  ok(toks[0].uin === '111' && toks[1].uin === '222', '按 uin 穩定排序');
  ok(toks.every((t) => t.http?.token?.startsWith('token-')), 'HTTP token 取自 httpServers');
  ok(toks.every((t) => t.ws?.token?.startsWith('ws-')), 'WS token 取自 wsServers（與 HTTP 不同！）');
  ok(toks.every((t) => t.http.token !== t.ws.token), '兩個 token 確實不同（不能混用的證據）');
  ok(toks.every((t) => t.http.port === 3000 && t.ws.port === 3001), '端口分別是 3000 / 3001');

  const flat = readOneBotHttpTokens(home);
  ok(flat.length === 2 && flat[0].token === 'token-aaa', 'readOneBotHttpTokens 兼容扁平形態');

  console.log('## 自動發現：按"誰能用"選擇，而不是猜');
  // 用一個假 fetch 模擬：只有 token-bbb 有效
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const tk = String(init?.headers?.authorization ?? '').replace('Bearer ', '');
    if (tk === 'token-bbb') {
      return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: { user_id: 222, nickname: '第二賬號' } }) };
    }
    return { ok: false, status: 401, json: async () => ({ status: 'failed', retcode: 1401, wording: 'unauthorized' }) };
  };
  try {
    const r = await discoverSnowLumaConnection({ cfg: {}, baseUrl: 'http://127.0.0.1:3000', homeDirs: [home], timeoutMs: 500 });
    ok(r.ok === true, '發現成功');
    ok(r.token === 'token-bbb', '選中了有效的那個 token', r.token);
    ok(r.self?.user_id === 222, '回報當前賬號', String(r.self?.user_id));
    ok(r.source === 'onebot_222.json', '標明 token 來源', r.source);
    ok(r.tried.length === 2, '記錄了嘗試過的候選', `${r.tried.length} 個`);

    // 全部無效時要給出可操作錯誤
    globalThis.fetch = async () => ({ ok: false, status: 401, json: async () => ({ status: 'failed', retcode: 1401 }) });
    const bad = await discoverSnowLumaConnection({ cfg: {}, baseUrl: 'http://127.0.0.1:3000', homeDirs: [home], timeoutMs: 300 });
    ok(bad.ok === false, '全部失效時失敗');
    ok(/401|token/.test(bad.error), '錯誤信息指出 token 問題', bad.error.slice(0, 40));
  } finally {
    globalThis.fetch = realFetch;
    fs.rmSync(home, { recursive: true, force: true });
  }
}

console.log('## token 寫回 config.json');
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sl-cfg-'));
  const cfgPath = path.join(dir, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ snowluma: { httpUrl: 'http://127.0.0.1:3000', accessToken: 'old-token' }, allow: { groups: [1] } }, null, 2), 'utf8');
  const r1 = persistToken(cfgPath, 'new-token');
  ok(r1.updated === true && r1.from === 'old-token', '換 token 時寫入');
  const after = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  ok(after.snowluma.accessToken === 'new-token', 'config.json 已更新');
  ok(after.allow.groups[0] === 1, '其它配置字段未被破壞');
  const r2 = persistToken(cfgPath, 'new-token');
  ok(r2.updated === false, 'token 未變時不重複寫（冪等）');
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log('## 獨立工具確實用它（源碼級）');
{
  // 獨立工具的入口文件在倉庫上一級的 voice-tool/；共享內核仍是本倉庫 src/snowluma-conn.js
  for (const rel of ['voice-cli.mjs', 'voice-gui.mjs']) {
    const src = readTool(rel);
    if (src === null) { skipVoiceTool(`${rel} 是否引入自發現模塊（snowluma-conn.js / discoverSnowLumaConnection）`); continue; }
    ok(/snowluma-conn\.js/.test(src), `${rel} 引入自發現模塊`);
    ok(/discoverSnowLumaConnection/.test(src), `${rel} 調用自動發現`);
  }
  // ↓ 下面兩條查的是本倉庫的 bridge.js，與工具在不在無關，照跑。
  const bridge = fs.readFileSync(path.join(ROOT, 'src', 'bridge.js'), 'utf8');
  ok(/healTokenIfStale/.test(bridge), 'bridge 有 token 自愈');
  ok(/persistToken/.test(bridge), 'bridge 會把有效 token 寫回 config.json');
}

console.log(`\n結果：${pass} 通過，${fail} 失敗`);
if (fail > 0) process.exit(1);
