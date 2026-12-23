// 定位「DSH 安裝目錄下的 node_modules」—— 供倉庫腳本加載 DSH 自身的模塊做校驗。
//
// 解析順序：
//   1. 環境變量 DSH_INSTALL_MODULES / DSH_MODULES（應指向 <DSH>/node_modules）
//   2. 從 $DSH_HOME/profiles/<profile>/package.json 用 Node 模塊解析反查真實安裝位置
//      （profile 依次嘗試 DSH_PROFILE、web、default，再兜底掃 profiles 下的其它目錄）
// 全部失敗時拋出帶指引的錯誤，不做任何寫死路徑的回退 —— 寧可顯式報錯，也不要靜默用錯版本。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

export function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
}

// 這些腳本需要加載的包，任意一個能解析成功即可反推出 node_modules 位置。
const PROBE_SPECIFIERS = ['@deepseek-ai/dsh-persona', 'js-yaml'];

function findNodeModules(resolvedFile) {
  let dir = path.dirname(resolvedFile);
  for (;;) {
    if (path.basename(dir) === 'node_modules') return dir;
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

function candidateProfiles(home) {
  const names = [];
  const add = (n) => { if (n && !names.includes(n)) names.push(n); };
  add(process.env.DSH_PROFILE);
  add('web');
  add('default');
  try {
    for (const e of fs.readdirSync(path.join(home, 'profiles'), { withFileTypes: true })) {
      if (e.isDirectory()) add(e.name);
    }
  } catch { /* profiles 目錄不存在時忽略 */ }
  return names;
}

export function dshModulesDir() {
  const override = process.env.DSH_INSTALL_MODULES || process.env.DSH_MODULES;
  if (override) return override;

  const home = dshHome();
  for (const profile of candidateProfiles(home)) {
    const anchor = path.join(home, 'profiles', profile, 'package.json');
    if (!fs.existsSync(anchor)) continue;
    const req = createRequire(anchor);
    for (const spec of PROBE_SPECIFIERS) {
      try {
        const dir = findNodeModules(req.resolve(spec));
        if (dir) return dir;
      } catch { /* 換下一個 specifier，再換下一個 profile */ }
    }
  }

  const err = new Error(
    '無法定位 DSH 安裝目錄下的 node_modules。\n'
    + '  請設置 DSH_INSTALL_MODULES=<DSH 安裝目錄>/node_modules 後重試；\n'
    + `  或設置 DSH_HOME 指向 DSH 根目錄（當前解析為 ${home}）。`
  );
  // 給調用方一個可判定信號：這是"前提不滿足"，不是"實現有 bug"。
  // 乾淨 clone / CI 上沒裝 DSH 時應當跳過相關斷言，而不是整套變紅。
  err.code = 'DSH_MODULES_NOT_FOUND';
  throw err;
}
