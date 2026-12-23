// 仿真提示詞改寫（src/preset-prompt.js）的離線單測。
// 這些檢查保證「控制臺改仿真提示詞」不會破壞 YAML、不會丟別的條目、不會改變提示詞語義。
// 不連 DSH、不連 QQ、不寫任何生產文件。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import yaml from 'js-yaml';
import {
  PRESET_BLOCKING_SUBSTRINGS,
  PRESET_REQUIRED_MARKERS,
  extractPresetPrefix,
  locatePresetPromptBlock,
  presetBlockingSubstrings,
  presetPromptBlockers,
  presetPromptWarnings,
  renderPresetPromptYaml,
} from '../src/preset-prompt.js';

const PRESET_PATH = new URL('../dsh/agent-presets/qq-chat-v2/agent.cordis.yml', import.meta.url);
const source = fs.readFileSync(PRESET_PATH, 'utf8');
const originalPrefix = extractPresetPrefix(source);

// 迴歸：內置預設必須滿足**它自己那一代**的硬性不變量。
//
// 背景：保存/還原的校驗曾經對兩代預設用同一份清單（那份清單是照二代寫的），
// 結果一代預設（qq-chat）在控制臺裡 100% 存不進去、也還原不了 ——
// 報錯還說它「缺少安全不變量」，而它從來就沒打算有那些工具面表述。
// 這條測試同時釘住兩件事：① 每代預設都能通過自己的清單；② 清單本身沒寫錯字。
test('每代內置預設都滿足自己那一代的安全不變量', () => {
  for (const [name, gen] of [['qq-chat', 'v1'], ['qq-chat-v2', 'v2']]) {
    const text = fs.readFileSync(new URL(`../dsh/agent-presets/${name}/agent.cordis.yml`, import.meta.url), 'utf8');
    const prefix = extractPresetPrefix(text);
    assert.equal(typeof prefix, 'string', `${name} 應能抽出 persona.prefix`);
    const blockers = presetPromptBlockers(prefix, gen);
    assert.deepEqual(blockers, [], `${name}（${gen}）不應有阻斷項，實際：${blockers.join('；')}`);
  }
});

test('一代與二代的硬性不變量清單確實不同（防止又合併成一份）', () => {
  assert.notDeepEqual(presetBlockingSubstrings('v1'), presetBlockingSubstrings('v2'));
  // 二代的工具面不變量不應該出現在一代清單裡
  assert.ok(!presetBlockingSubstrings('v1').includes('你沒有本地工具'));
});

test('真實預設能定位到 persona 的 prefix 塊', () => {
  const loc = locatePresetPromptBlock(source);
  assert.ok(loc, '應能定位 prefix 塊');
  assert.equal(loc.lines[loc.keyLine].trim(), 'prefix: >-');
  assert.ok(loc.blockEnd > loc.keyLine + 1, 'prefix 塊應包含內容行');
  assert.ok(loc.entryEnd > loc.blockEnd, 'persona 條目應在 prefix 塊之後還有內容');
});

test('抽出的是 YAML 解析後的真實字符串（摺疊標量已展開）', () => {
  assert.equal(typeof originalPrefix, 'string');
  assert.ok(originalPrefix.length > 2000, `提示詞應有實質內容，實際 ${originalPrefix.length} 字符`);
  for (const marker of PRESET_REQUIRED_MARKERS) {
    assert.ok(originalPrefix.includes(marker), `內置提示詞應包含安全基線段落：${marker}`);
  }
  assert.ok(originalPrefix.includes('{{model}}'), '應保留模板變量');
});

test('原樣寫回是冪等的，且不改變提示詞語義', () => {
  const rewritten = renderPresetPromptYaml(source, originalPrefix);
  assert.equal(extractPresetPrefix(rewritten), originalPrefix, '讀回應與原提示詞逐字一致');
  // 再寫一次仍穩定
  assert.equal(renderPresetPromptYaml(rewritten, originalPrefix), rewritten);
});

test('改寫只動 prefix，其它條目與文件頭註釋原樣保留', () => {
  const next = renderPresetPromptYaml(source, `${originalPrefix}\n\n【新增段落】測試內容。`);
  const before = yaml.load(source);
  const after = yaml.load(next);
  assert.deepEqual(after.map((row) => row.id), before.map((row) => row.id), '條目 id 順序不變');
  for (const id of before.map((row) => row.id)) {
    if (id === 'persona') continue;
    assert.deepEqual(after.find((row) => row.id === id), before.find((row) => row.id === id), `條目 ${id} 不應被改動`);
  }
  assert.deepEqual(
    after.find((row) => row.id === 'persona').config.suffix,
    before.find((row) => row.id === 'persona').config.suffix,
    'persona 的 suffix 不應被改動',
  );
  // 文件頭註釋（前 6 行）必須原樣保留
  assert.deepEqual(next.split('\n').slice(0, 6), source.split('\n').slice(0, 6), '文件頭註釋應保留');
  assert.ok(next.includes('prefix: |-'), '應使用字面量塊寫回');
});

test('特殊內容可安全往返（空行、縮進、Markdown、模板變量、CJK 標點）', () => {
  const tricky = [
    '# 標題',
    '',
    '- 列表項：含冒號: 和 # 井號',
    '    - 縮進 4 空格的子項',
    '',
    '```js',
    'const a = 1; // { 括號 } 也不能破壞 YAML',
    '```',
    '',
    '【中文段落】含全角標點：，。！？——以及 {{model}} / {{cwd}} 變量',
    '結尾不留多餘空行',
  ].join('\n');
  // 必須在保留安全不變量的前提下追加特殊內容，否則會被阻斷校驗攔下
  const next = renderPresetPromptYaml(source, `${originalPrefix}\n\n${tricky}`);
  assert.equal(extractPresetPrefix(next), `${originalPrefix}\n\n${tricky}`);
  const rows = yaml.load(next);
  assert.equal(rows.length, yaml.load(source).length, '其它條目數量不變');
});

test('危險輸入被拒絕，且不產生半截結果', () => {
  assert.throws(() => renderPresetPromptYaml(source, ''), /不能為空/);
  assert.throws(() => renderPresetPromptYaml(source, '   \n  \n'), /不能為空/);
  assert.throws(() => renderPresetPromptYaml(source, 'x'.repeat(200 * 1024)), /過長/);
  assert.throws(() => renderPresetPromptYaml('foo: bar\n', 'x'), /無法定位/);
  assert.throws(() => renderPresetPromptYaml('- id: other\n  config:\n    prefix: >-\n      x\n', 'x'), /無法定位/);
});

test('刪掉安全不變量或正文過短時阻斷保存（保護 AI 效果與自家測試）', () => {
  // 正文過短
  assert.throws(() => renderPresetPromptYaml(source, '太短了'), /過短/);
  // 逐條移除安全不變量，必須被攔住
  for (const needle of PRESET_BLOCKING_SUBSTRINGS) {
    const tampered = originalPrefix.replace(needle, '（已刪除）');
    assert.throws(
      () => renderPresetPromptYaml(source, tampered),
      new RegExp(`缺少安全不變量「${needle}」`),
      `刪除「${needle}」後仍被允許保存`,
    );
  }
  // 只做無損追加則應當通過
  assert.doesNotThrow(() => renderPresetPromptYaml(source, `${originalPrefix}\n\n【補充】一句新規則。`));
  const clean = presetPromptBlockers(originalPrefix);
  assert.deepEqual(clean, [], `內置提示詞不應有阻斷項，實際：${clean.join('；')}`);
});

test('寫回沿用文件主導行尾，且不吞掉塊尾空行', () => {
  // 行尾不能假設檢出形態：git 裡 yml 以 LF 存儲，作者機器的檢出經 git 的
  // autocrlf 轉成 CRLF，而 GitHub 的 zip 存檔/下載**不做**轉換、拿到的是 LF。
  // 要釘住的是「寫回沿用**文件當時**的主導行尾」這一行為本身 —— 所以 CRLF 夾具
  // 由測試自己構造（先歸一成 LF 再統一換成 CRLF），不依賴檢出來的文件是什麼行尾。
  const crlfSource = source.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n');
  const next = renderPresetPromptYaml(crlfSource, originalPrefix);
  const crlf = (next.match(/\r\n/g) ?? []).length;
  const lfOnly = (next.match(/\n/g) ?? []).length - crlf;
  assert.ok(crlf > 0, 'CRLF 文件寫回後應仍使用 CRLF');
  assert.equal(lfOnly, 0, '寫回後不應殘留/新增 LF-only 行');
  assert.ok(next.includes('prefix: |-\r\n'), '新增行應使用 CRLF');
  // 塊之後的內容（空行、註釋、後續條目）必須逐字保留
  const before = locatePresetPromptBlock(crlfSource);
  const after = locatePresetPromptBlock(next);
  assert.deepEqual(
    next.split('\n').slice(after.blockEnd),
    crlfSource.split('\n').slice(before.blockEnd),
    'prefix 塊之後的內容應逐字不變（含塊尾空行與註釋）',
  );
  assert.ok(crlfSource.split('\n').slice(before.blockEnd).some((l) => l.trim() === ''), '樣本應確實包含塊尾空行，否則該斷言無意義');
});

test('LF 文件（zip/公開倉庫形態）寫回後仍使用 LF', () => {
  // 與上一條對偶：公開 clone / zip 下載拿到的 yml 是 LF。寫回必須沿用 LF，
  // 否則控制臺保存一次仿真提示詞就會把整個文件寫成混合行尾（下一臺 Windows
  // 機器檢出後語義不受影響，但 diff 噪聲與行尾漂移都從這裡來）。
  const lfSource = source.replace(/\r\n/g, '\n');
  const next = renderPresetPromptYaml(lfSource, originalPrefix);
  assert.equal((next.match(/\r\n/g) ?? []).length, 0, 'LF 文件寫回後不應出現 CRLF');
  assert.ok(next.includes('prefix: |-\n'), '新增行應使用 LF');
  const before = locatePresetPromptBlock(lfSource);
  const after = locatePresetPromptBlock(next);
  assert.deepEqual(
    next.split('\n').slice(after.blockEnd),
    lfSource.split('\n').slice(before.blockEnd),
    'prefix 塊之後的內容應逐字不變',
  );
});

test('只含空格/Tab 的行也能安全往返（不會被當成空行讀丟）', () => {
  // 取**夠用的**頭部行而不是固定前 3 行：預設正文會隨迭代增刪段落，
  // 寫死行數會讓"改預設"順手把這條測試弄掛，而它想驗證的其實是空白行往返。
  const head = originalPrefix.split('\n');
  const needed = presetBlockingSubstrings('v2');
  let take = 0;
  for (let i = 0; i < head.length && take === 0; i += 1) {
    if (needed.every((s) => head.slice(0, i + 1).join('\n').includes(s))) take = i + 1;
  }
  assert.ok(take > 0, '前置條件：內置預設的頭部若干行裡應當已經覆蓋全部安全不變量');
  const spaced = [
    ...head.slice(0, take),
    '   ',
    '\t',
    ' 帶前後空格的正文 ',
    '正常一行',
  ].join('\n');
  const next = renderPresetPromptYaml(source, spaced);
  assert.equal(extractPresetPrefix(next), spaced, '空白行必須原樣保留');
});

test('缺少安全基線段落時給出警告（但不阻斷保存）', () => {
  assert.deepEqual(presetPromptWarnings(originalPrefix), [], '內置提示詞不應有警告');
  const stripped = originalPrefix.replace(/【二代仿真模式 —— 安全規則[^\n]*\n/, '');
  const warnings = presetPromptWarnings(stripped);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /安全規則/);
  assert.ok(presetPromptWarnings('').some((w) => /內容為空/.test(w)));
});
