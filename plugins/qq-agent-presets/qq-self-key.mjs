// 會話綁定（SELF_KEY）的**唯一**編解碼權威實現，由 qq-tool-restrict.mjs 使用
// （一份實現，避免兩處漂移後出現「一個攔一個不攔」）。
//
// ── 為什麼需要它 ────────────────────────────────────────────────────────────
//
// DSH 的 MCP 橋（dsh-mcp-client 的 syncTools → tools/call）**只傳 name + arguments**，
// 協議裡沒有任何「這次調用來自哪個會話」的字段。於是橋接的 MCP server 只能按
// **模型給的 key** 去解析會話令牌（src/mcp-snowluma-safe.js 的 resolveAgentTokenFor(key)）——
// 模型（或被注入的群友文本）只要把 key 換成別的群號，就能讀到那個群的會話狀態。
//
// 但 DSH 的**插件側**是知道身份的：工具執行記錄 exec 上掛著 exec.agent，
// 而 exec.agent.id 就是當前這次調用所屬的 DSH 會話 id（見 @deepseek-ai/dsh-agent 的
// `Agent.id: SessionId` 與 dsh-tools 的 `ToolExecutionInput.agent?: Agent`）。
//
// 因此橋接在建會話時**預分配**一個把 QQ 會話 key 編碼進去的 sessionId；插件側把它
// 解回來就是可信的「我是誰」，再與模型給的 key 比對即可，完全不依賴模型自律。
//
// ⚠️ 安全前提：模型**無法**選擇或影響 sessionId —— 它由橋接在 session/create 時傳入
//    （dsh-host-apiproxy：`request.payload.sessionId ?? session-${randomUUID()}`），
//    模型既看不到也改不了。這正是本方案與「信任 arguments.key」的本質區別。

/** sessionId 前綴：`qqb-<g|p>-<id>`（qq bridge bound）。 */
const BOUND_ID_RE = /^qqb-([gp])-(\d{1,20})(?:-[a-f0-9]{32})?$/;

/**
 * 把 QQ 會話 key 編碼成橋接預分配的 DSH sessionId。
 * @param {string} key - `group:群號` 或 `private:QQ號`。
 * @returns {string} 可安全用作單一路徑段的 sessionId；key 不合法時返回 ''。
 */
export function encodeSelfKey(key) {
  const m = /^(group|private):(\d{1,20})$/.exec(String(key ?? '').trim());
  if (!m) return '';
  const id = Number(m[2]);
  // 與橋接的 canonicalKey 同口徑：必須是正的 safe integer，否則 `group:0001` 之類
  // 會編碼成與 `group:1` 不同的字符串，繞開「同一個會話」的判定。
  if (!Number.isSafeInteger(id) || id <= 0) return '';
  return `qqb-${m[1] === 'group' ? 'g' : 'p'}-${id}`;
}

/**
 * 從 sessionId 解回可信的 QQ 會話 key。
 * @param {string} sessionId - 任意 sessionId（含 DSH 自己生成的 `session-…`）。
 * @returns {string} `group:群號` / `private:QQ號`；不是橋接綁定的 id 時返回 ''。
 */
export function decodeSelfKey(sessionId) {
  const m = BOUND_ID_RE.exec(String(sessionId ?? '').trim());
  if (!m) return '';
  const id = Number(m[2]);
  if (!Number.isSafeInteger(id) || id <= 0) return '';
  return `${m[1] === 'g' ? 'group' : 'private'}:${id}`;
}

/**
 * 統一「會話不可用」文案。
 *
 * 所有「非當前會話」的拒絕都必須**不可區分**，否則攻擊者能從文案差異裡反推
 * 「這個群有沒有會話狀態」（群號枚舉 oracle）。因此這裡刻意不說明是「沒綁定」
 * 還是「綁定了別的會話」。
 */
export const SESSION_UNAVAILABLE = '該會話不可用';

/**
 * 從一次工具執行記錄裡讀出可信會話 key。
 *
 * 取 exec.agent.id（DSH 裡 Agent.id 就是 SessionId），退回 exec.agent.session.id
 * 以兼容可能的結構變化。
 * @param {{agent?: {id?: string, session?: {id?: string}}}} exec - DSH 的工具執行記錄。
 * @returns {string} 可信 key；無 agent / 未綁定 / id 不可解時返回 ''。
 */
export function trustedSelfKeyOf(exec) {
  const id = exec?.agent?.id ?? exec?.agent?.session?.id;
  return decodeSelfKey(id);
}

/** 歸一化 QQ 會話 key（與橋接 canonicalV2Key 同口徑：去掉前導零、校驗正整數）。 */
export function canonicalKeyOf(value) {
  const m = /^(group|private):(\d{1,20})$/.exec(String(value ?? '').trim());
  if (!m) return '';
  const id = Number(m[2]);
  if (!Number.isSafeInteger(id) || id <= 0) return '';
  return `${m[1]}:${id}`;
}

// 只有這些既有只讀工具無需 key。發送工具必須從真實目標參數派生身份；
// 新 QQ 工具默認要求可信會話，不能因模型省略 key 而跳過守衛。
const QQ_TOOLS_WITHOUT_SESSION_KEY = new Set(['qq_status', 'qq_list_groups', 'qq_get_group_history']);
const QQ_LEGACY_SEND_TARGETS = {
  qq_send_group_message: ['group', 'groupId'], qq_reply: ['group', 'groupId'],
  qq_send_private_message: ['private', 'userId'], qq_send_burst: ['group', 'groupId']
};
const QQ_TARGET_ALIAS_TOOLS = new Set(['qq_send_message', 'qq_get_message_detail']);

/**
 * 執行期會話綁定判定：這次工具調用是否指向**當前會話**。
 *
 * 按 QQ 工具聲明判定是否必須攜帶 key，不能因為運行時 arguments 缺 key 就跳過。
 * qq_send_message / qq_get_message_detail 的 target 是 key 的顯式別名，同樣受限。
 * 返回空串表示放行；否則返回統一文案。
 *
 * **未綁定的會話一律拒絕**：如果這裡放行，攻擊者只要讓調用落在一個解不出身份的會話裡
 * （例如舊版本留下的 session-… 映射）就能恢復跨會話讀取。升級時橋接會把這些舊映射
 * 一次性退役重建，所以正常部署不會走到「未綁定」這條分支。
 *
 * @param {object} exec - DSH 的工具執行記錄（含 agent）。
 * @param {object} args - 本次調用的參數（含 key）。
 * @returns {string} 拒絕理由；空串表示放行。
 */
export function sessionBindingDenial(exec, args) {
  const name = /^mcp__snowluma__(.+)$/.exec(String(exec?.name ?? ''))?.[1] ?? '';
  const requiresKey = name !== '' && !QQ_TOOLS_WITHOUT_SESSION_KEY.has(name);
  const input = args && typeof args === 'object' ? args : {};
  const hasKey = Object.prototype.hasOwnProperty.call(input, 'key');
  const hasTarget = QQ_TARGET_ALIAS_TOOLS.has(name) && Object.prototype.hasOwnProperty.call(input, 'target');
  const legacyTarget = Object.prototype.hasOwnProperty.call(QQ_LEGACY_SEND_TARGETS, name) ? QQ_LEGACY_SEND_TARGETS[name] : null;
  if (legacyTarget) {
    const [kind, field] = legacyTarget;
    const canonical = canonicalKeyOf(`${kind}:${String(input[field] ?? '').trim()}`);
    const self = trustedSelfKeyOf(exec);
    if (!self || !canonical || canonical !== self) return SESSION_UNAVAILABLE;
    if (hasKey && canonicalKeyOf(input.key) !== canonical) return SESSION_UNAVAILABLE;
    if (Object.prototype.hasOwnProperty.call(input, 'target') && canonicalKeyOf(input.target) !== canonical) return SESSION_UNAVAILABLE;
    return '';
  }
  if (!hasKey && !hasTarget) return requiresKey ? SESSION_UNAVAILABLE : '';
  const self = trustedSelfKeyOf(exec);
  const canonical = canonicalKeyOf(hasKey ? input.key : input.target);
  if (hasKey && hasTarget && canonical !== canonicalKeyOf(input.target)) return SESSION_UNAVAILABLE;
  if (!self || !canonical || canonical !== self) return SESSION_UNAVAILABLE;
  return '';
}
