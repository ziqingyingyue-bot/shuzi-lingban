// reserved2 提示詞與插件邊界的靜態契約；不調用模型，不向 QQ 發送消息。
// 這些檢查只能防止關鍵協議/能力被誤刪，不能證明聊天質量無損。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import yaml from 'js-yaml';

const preset = yaml.load(fs.readFileSync(
  new URL('../dsh/agent-presets/qq-chat-v2/agent.cordis.yml', import.meta.url), 'utf8',
));
const persona = preset.find((row) => row.id === 'persona');
const prefix = persona?.config?.prefix ?? '';

test('reserved2 YAML resolves to the expected persona and template variables', () => {
  assert.equal(persona?.name, '@deepseek-ai/dsh-persona');
  assert.match(prefix, /\{\{model\}\}/);
  // DSH 0.2.1 起 agent loop 只註冊 provider / model 兩個提示詞變量（0.2.0 還有 cwd），
  // 未知變量會讓 system prompt 裝配直接拋錯 ⇒ 每回合 error、模型一次都不跑。
  // 這裡釘住「只用已註冊變量」，而不只是「有 {{model}}」。
  const used = [...JSON.stringify(persona.config).matchAll(/\{\{([a-z][a-z0-9_]*)\}\}/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(used)].filter((v) => !['provider', 'model'].includes(v)), []);
  assert.equal(Object.hasOwn(persona.config, 'text'), false);
});

test('local/admin tool restrictions and existing compaction budgets stay intact', () => {
  assert.deepEqual(preset.map((row) => row.id), [
    'persona', 'tool-web', 'tool-ask-user', 'tool-todo', 'qq-tool-restrict', 'compaction',
  ]);
  assert.deepEqual(preset.find((row) => row.id === 'tool-web').config, { search: false, fetch: false });
  assert.equal(preset.find((row) => row.id === 'qq-tool-restrict').name, './qq-tool-restrict.mjs');
  const compaction = preset.find((row) => row.id === 'compaction');
  assert.deepEqual(compaction.isolate, { compaction: true, toolResultPruner: true });
  assert.deepEqual(compaction.config.find((row) => row.id === 'tool-result-pruner').config, {
    thresholdChars: 50000, headChars: 45000, tailChars: 2000,
  });
  for (const text of ['你沒有本地工具', '群友沒有管理權限', 'API 令牌', '角色由橋接注入']) {
    assert.ok(prefix.includes(text), `missing safety rule: ${text}`);
  }
});

test('snapshots are optional, partial snapshots require reading, and watermarks are not message IDs', () => {
  assert.match(prefix, /可能附帶【本次消息快照】/);
  assert.match(prefix, /partial=true[^。]*繼續讀取/);
  assert.match(prefix, /readThroughSeq 是橋接本地的 seq，不是 QQ messageId/);
  assert.match(prefix, /沒有水位[^。]*省略 throughSeq/);
  assert.match(prefix, /首次進入會話、角色變化[^。]*qq_get_prompt/);
});

test('one closing action can acknowledge the read watermark after the full observation', () => {
  assert.match(prefix, /qq_mark_read\(throughSeq=/);
  assert.match(prefix, /qq_set_wake_config\(config=[^)]*throughSeq=/);
  assert.match(prefix, /不需先 mark_read/);
  assert.match(prefix, /qq_wait_for_messages\(timeoutMs=300000\)/);
  assert.match(prefix, /短等待不能代替/);
  assert.match(prefix, /preSleepWaitRemainingMs[^。]*繼續等待/);
  assert.match(prefix, /若你參與回覆[^。]*重新觀察/);
});

test('pre-reply quiet checks, waiting for replies and pre-sleep observation have distinct instructions', () => {
  assert.match(prefix, /先理解並處理當前消息/);
  assert.match(prefix, /【首答前】[^\n]*qq_wait_for_messages\(purpose="reply", quietMs=10000\)/);
  assert.match(prefix, /讀取和思考花掉的時間也算，已安靜足夠就立即返回/);
  assert.match(prefix, /不要再重開一次普通長等待/);
  assert.match(prefix, /預算到但 quiet=false 不等於對方說完/);
  assert.match(prefix, /【等下文】[^\n]*purpose="messages", timeoutMs=60000~120000/);
  assert.match(prefix, /【回覆後】[^\n]*qq_wait_for_messages\(purpose="messages"\)/);
  assert.match(prefix, /短靜默不算沉睡前觀察/);
  assert.match(prefix, /5 分鐘觀察不是回覆的前置條件/);
  assert.match(prefix, /只有準備收尾時[^。]*preSleepWaitRemainingMs/);
});

test('social autonomy and visual, forwarding, sticker and web capabilities remain described', () => {
  for (const text of [
    '【反 AI 味：拒絕有求必應】', '【保持主體性】', '【學習群友策略】',
    '【不要當群管家/主持人】', '普通對話默認 1 條，最多 2 條', '不要用空格斷句',
    '不會自動發送到 QQ', 'qq_get_message_images', 'qq_get_forward_msg', 'nestedForwardIds',
    'qq_send_poke', 'qq_list_stickers', 'qq_get_sticker_image', 'qq_send_sticker',
    'qq_collect_sticker', 'qq_sticker_note', 'qq_get_self_image',
    'qq_set_sticker_remark', '只有管理端明確開啟後才能用',
    'qq_list_voices', 'qq_send_voice', 'verified=true 才代表這條語音確實落地',
    '語音**默認是關閉的**', '不要假裝發了語音',
    'mcp__web-search-safe__web_search', 'mcp__web-search-safe__web_fetch',
  ]) assert.ok(prefix.includes(text), `missing capability or voice rule: ${text}`);
});

test('autonomy limits and the observation escape hatch stay described', () => {
  // These rules were previously unguarded: deleting any of them left every test green.
  for (const text of [
    // 沉睡前觀察唯一的逃生口：明確結束語可以跳過 5 分鐘等待。
    '除非對方明確“不聊了/晚安/下了/拜拜”等結束語',
    // [SILENT] 是橋接的退出標記，誤用會靜默吞掉回覆。
    '不要用 [SILENT]',
    // 記憶面
    '【記憶衛生】', 'qq_memory_append', 'qq_memory_query', 'qq_memory_remove', 'qq_memory_clear',
    // 黑話面
    'qq_slang_query', 'qq_slang_submit', '不重複提交',
    // 頻率上限
    '普通閒聊約 3~5 輪一張', '別刷屏', '每條只能一張，不能附帶文字', '不要頻繁拍',
    // 會話令牌是硬前置，漏傳會被拒絕。
    '作為 token 參數傳入',
    // 指定成員喚醒
    'triggers.speakerIds', '不憑記憶亂填',
  ]) assert.ok(prefix.includes(text), `missing rule: ${text}`);
});

console.log(`reserved2 persona prefix: ${prefix.length} characters (not a model-token estimate)`);
