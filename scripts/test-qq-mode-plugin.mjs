// qq-mode-console 插件的登記期靜態檢驗。
//
// 釘住的東西（這些是 `qq-mode` 命名空間**可讀寫**的全部前提，缺一即失敗）：
//   ① entry id 恰好等於命名空間名（在 cordis.patch.yml 裡，不是插件模塊裡）；
//   ② 插件模塊導出 `Config`，且它是可用的 schemastery schema；
//   ③ `Config` 至少有一個帶 `volatile` 標記的字段（否則 settings 寫入會拋
//      "Plugin entry ... has no volatile fields"）；
//   ④ 插件**不再**調用 0.2.0 已刪除的 `ctx.settings.register()`。
//
// 為什麼第 ④ 條要斷言：0.1.x 的 `register(ns, schema, {base, applies})` 是當時的
// 註冊路徑，0.2.0 把它整條刪掉了（命名空間改為從 loader entry 推導）。
// 舊代碼在 0.2.0 下會被早退擋住而不報錯，**看起來一切正常**——所以只有靜態斷言
// 能防止有人照著舊註釋把那條死路加回來（一旦加回，日誌就會開始說謊）。
//
// 不接觸真實 DSH 進程；真實契約（describe 能列出 qq-mode、update 能寫成功）
// 由 scripts/verify-dsh-022-adaptation.mjs 在活 DSH 上實測。
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PLUGIN_DIR = path.join(ROOT, 'plugins', 'qq-mode-console');
const NS = 'qq-mode';

const mod = await import(pathToFileURL(path.join(PLUGIN_DIR, 'lib', 'index.js')).href);
const patchText = fs.readFileSync(path.join(PLUGIN_DIR, 'cordis.patch.yml'), 'utf8');
const source = fs.readFileSync(path.join(PLUGIN_DIR, 'lib', 'index.js'), 'utf8');

// schemastery 的 volatile 字段解析有兩種表示，本倉庫依賴範圍（^3.18.1）兩種都會裝到：
//   · 3.18.1~3.18.4：解析出原始值（r.mode === 'chat'）；
//   · 3.18.5-alpha / 3.18.5（DSH 0.2.1 打包的那一代，見 npm dist-tags 的
//     dsh-0-2-1-alpha-*）：解析出 cosmokit 可觀察對象，真實值要 .get()。
// 斷言應當釘「字段值確實等於輸入」，而不是「碰巧用哪一種內部表示」——
// 否則測試與 DSH 0.2.1 實際裝載的 schemastery 行為相反，等於在測一個不存在的契約。
const unwrapValue = (value) => (
  value && typeof value === 'object' && typeof value.get === 'function' ? value.get() : value
);

test('插件導出 name / inject / Config / apply', () => {
  assert.equal(mod.name, 'qq-mode-console');
  assert.deepEqual(mod.inject, ['settings'], 'inject 必須聲明 settings，命名空間才隨 settings seam 就緒');
  assert.ok(mod.Config, '必須導出 Config —— 0.2.0 裡這就是命名空間的 schema 來源');
  assert.equal(typeof mod.apply, 'function');
});

test('cordis.patch.yml 的 entry id 恰好等於命名空間名', () => {
  // ① 是三點契約裡最容易寫錯的一條：id 寫成插件包名（qq-mode-console）會讓
  //    settings 定位失敗並拋 No configurable plugin entry "qq-mode"。
  const ids = [...patchText.matchAll(/^\s*-\s*id:\s*(\S+)\s*$/gm)].map((m) => m[1]);
  assert.ok(ids.includes(NS), `patch 裡應有 id: ${NS}，實際 ${ids.join(', ')}`);
  assert.ok(!ids.includes('qq-mode-console'), 'entry id 不應是插件包名');
});

test('Config 是可用的 schemastery schema，且帶 volatile 字段', () => {
  const resolved = mod.Config({});
  assert.equal(unwrapValue(resolved.mode), 'reserved2', 'Config 默認 mode 應為 reserved2');

  // ③ volatile 標記。注意 schemastery 的 toJSON() 是**引用表**形狀：
  //    頂層可能是 { uid, refs: { '<uid>': <node> } }，真正的 dict/字段在 refs 裡，
  //    而不是頂層直接掛 dict。所以要先把頂層 uid 解析回節點。
  const json = mod.Config.toJSON();
  const refs = json.refs ?? {};
  const root = refs[String(json.uid)] ?? json;
  const volatileFields = [];
  for (const [key, node] of Object.entries(root.dict ?? {})) {
    if (refs[String(node)]?.meta?.volatile === true) volatileFields.push(key);
  }
  assert.ok(
    volatileFields.length > 0,
    'Config 至少一個字段必須帶 .extra(\'volatile\', true)，否則 settings 寫入會拋 "has no volatile fields"；'
    + `實際 volatile 字段：${volatileFields.join(', ') || '(無)'}`,
  );
  assert.ok(volatileFields.includes('mode'), `mode 字段應帶 volatile，實際：${volatileFields.join(', ')}`);
});

test('schema 接受全部規範/歷史 mode 拼寫，拒絕非法值', () => {
  for (const mode of ['chat', 'closed-agent', 'reserved', 'reserved2', 'simulation']) {
    assert.equal(unwrapValue(mod.Config({ mode }).mode), mode, `${mode} 應被接受`);
  }
  assert.throws(() => mod.Config({ mode: 'bogus' }), '非法 mode 必須被拒絕');
});

test('不再調用 0.2.0 已刪除的 ctx.settings.register', () => {
  // 只看可執行代碼：註釋裡會提到 register 做歷史說明。
  const code = source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split(/\r?\n/).map((l) => l.replace(/\/\/.*$/, '')).join('\n');
  assert.ok(
    !/settings\s*\.\s*register\s*\(/.test(code),
    'ctx.settings.register() 在 DSH 0.2.0 已不存在：調用它會讓 apply 拋 TypeError。'
    + '命名空間由 entry id + 導出的 Config 推導，無需註冊。',
  );
  // configure() 也要謹慎：auto:false 會關掉自動設置頁策略，與默認行為相反。
  assert.ok(!/settings\s*\.\s*configure\s*\(/.test(code), 'apply 不應調用 settings.configure()');
});

test('apply 在缺少 settings 服務時也不拋（靜默降級）', () => {
  assert.doesNotThrow(() => mod.apply({}), 'apply 必須容忍沒有 ctx.settings 的環境');
});
