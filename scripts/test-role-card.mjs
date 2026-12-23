// 人格卡按仿真模式取用（src/role-card.js）的離線單測。
// 保證：模式標記能被正確識別與剝離、未標記的老卡片行為不變、真實人格卡可用。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { parseRoleSections, roleCharStats, roleSectionReport, selectRoleText } from '../src/role-card.js';

const CARD = [
  '# 角色卡：測試',
  '',
  '## 一、你是誰',
  '- 你是群裡的測試角色。',
  '',
  '## 二、分條方式 〔一代〕',
  '- 想分條就用空格分隔；想沉默就輸出 [SILENT]。',
  '',
  '## 三、發言方式 〔二代〕',
  '- 用 qq_send_message 的數組分條，潛水走 qq_mark_read。',
  '',
  '## 四、說話風格',
  '- 簡短、口語化。',
].join('\n');

test('模式標記能被識別，未標記的小節兩種模式都注入', () => {
  const sections = parseRoleSections(CARD);
  const byHeading = Object.fromEntries(sections.filter((s) => s.heading).map((s) => [s.heading, s.mode]));
  assert.equal(byHeading['一、你是誰'], 'all');
  assert.equal(byHeading['二、分條方式'], 'v1');
  assert.equal(byHeading['三、發言方式'], 'v2');
  assert.equal(byHeading['四、說話風格'], 'all');
});

test('按模式篩選：只保留公共小節 + 該模式專屬小節', () => {
  const v1 = selectRoleText(CARD, 'v1');
  const v2 = selectRoleText(CARD, 'v2');
  // 公共內容兩邊都有
  for (const text of [v1, v2]) {
    assert.match(text, /你是群裡的測試角色/);
    assert.match(text, /簡短、口語化/);
  }
  // 專屬內容互不串場
  assert.match(v1, /空格分隔/);
  assert.doesNotMatch(v1, /qq_send_message/);
  assert.match(v2, /qq_send_message/);
  assert.doesNotMatch(v2, /\[SILENT\]/);
});

test('注入文本里不再殘留模式標記', () => {
  assert.doesNotMatch(selectRoleText(CARD, 'v1'), /〔一代〕|〔二代〕/);
  assert.doesNotMatch(selectRoleText(CARD, 'v2'), /〔一代〕|〔二代〕/);
  // 標題保留但已清洗
  assert.match(selectRoleText(CARD, 'v2'), /## 三、發言方式\n/);
});

test('多種標記寫法都認（[v1] / （reserved2） / 2 代）', () => {
  const card = [
    '## A [v1]', '- a',
    '## B （reserved2）', '- b',
    '## C 〔2 代〕', '- c',
    '## D [一代]', '- d',
  ].join('\n');
  const v1 = selectRoleText(card, 'v1');
  const v2 = selectRoleText(card, 'v2');
  assert.match(v1, /- a/); assert.match(v1, /- d/);
  assert.doesNotMatch(v1, /- b/); assert.doesNotMatch(v1, /- c/);
  assert.match(v2, /- b/); assert.match(v2, /- c/);
  assert.doesNotMatch(v2, /- a/); assert.doesNotMatch(v2, /- d/);
});

test('沒有模式標記的老卡片：兩種模式都完整注入（向後兼容）', () => {
  const legacy = '# 老卡\n\n- 性格：傲嬌\n- 說話風格：簡短';
  assert.equal(selectRoleText(legacy, 'v1'), legacy);
  assert.equal(selectRoleText(legacy, 'v2'), legacy);
});

test('標題之外的內容（前言）不受影響', () => {
  const card = '開頭一句話\n\n## X 〔一代〕\n- x\n\n## Y\n- y';
  assert.match(selectRoleText(card, 'v2'), /開頭一句話/);
  assert.doesNotMatch(selectRoleText(card, 'v2'), /- x/);
  assert.match(selectRoleText(card, 'v2'), /- y/);
});

test('統計與小節報告可用於控制臺預覽', () => {
  const stats = roleCharStats(CARD);
  assert.ok(stats.v1Only > 0 && stats.v2Only > 0, '應能統計出兩代各自專屬的字符數');
  assert.ok(stats.v1 < stats.total && stats.v2 < stats.total, '篩選後應短於原文');
  assert.notEqual(stats.v1, stats.v2, '兩代內容不同，長度不應相等');
  const report = roleSectionReport(CARD, 'v1');
  const v2Section = report.find((r) => r.heading === '三、發言方式');
  assert.equal(v2Section.injected, false, '二代專屬小節在一代下應標為不注入');
  const common = report.find((r) => r.heading === '一、你是誰');
  assert.equal(common.injected, true);
});

test('真實人格卡可用，且篩選不丟公共內容', (t) => {
  const file = new URL('../roles/小鯨魚.md', import.meta.url);
  // 發佈副本按隱私要求不隨附任何角色卡；純函數覆蓋仍由上面的夾具完成。
  if (!fs.existsSync(file)) {
    t.skip('角色卡屬於私有內容，未隨脫敏發佈包提供');
    return;
  }
  const raw = fs.readFileSync(file, 'utf8');
  const v2 = selectRoleText(raw, 'v2');
  const v1 = selectRoleText(raw, 'v1');
  assert.ok(v2.length > 0 && v1.length > 0);
  // 人設部分兩種模式都必須保留
  for (const text of [v1, v2]) {
    assert.match(text, /小鯨魚/);
    assert.match(text, /AI 味|去 AI 味/);
  }
  // 二代注入的文本里不應再出現一代的分條機制
  assert.doesNotMatch(v2, /空格分隔（例如|\[SILENT\]/);
});
