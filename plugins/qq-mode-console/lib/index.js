// QQ 橋接模式控制臺（host 插件，只暴露一個 settings 命名空間）。
//
// 這個插件**沒有 browser/client 半**，不會生成 WebUI 設置卡片；用戶通過橋接控制臺
// 切換模式，橋接進程通過 DSH settings API 讀寫。本插件不修改任何 WebUI 內核。
//
// ⚠️ DSH 0.2.0 起，命名空間**不再需要註冊**。
//   0.1.x 有 `ctx.settings.register(ns, schema, opts)`；0.2.0 已經刪掉它，
//   `SettingsForms` 的公開面只剩 configure / writable / documentPath /
//   prepareDocument / describe / update / replace / mutate。命名空間改為
//   **從 profile 的 loader entry 推導**（dsh-settings 的
//   `configEditor.configuration()` → `ns: entry.options.id`），一個命名空間要能被
//   讀寫，只需要：
//     ① 存在一個 loader entry，其 **id 恰好等於命名空間名** —— 見 cordis.patch.yml
//        的 `id: qq-mode`（不是 `qq-mode-console`）；
//     ② 該 entry 的插件模塊導出 `Config`（schema 讀的就是 fiber.runtime.Config）；
//     ③ `Config` 裡至少有一個字段帶 `volatile` 標記。
//   所以本插件的 `apply()` 在 0.2.0 下是**空操作**，命名空間照樣出現在
//   `settings/describe` 裡、照樣可寫（2026-09-29 在 0.2.0-rc.2 上實測：
//   describe 列出 `qq-mode`，update 寫回成功並返回 SettingsNamespaceView）。
//   這裡保留一個顯式空實現 + 診斷日誌，是為了讓"這個 entry 確實被裝配了"可觀測，
//   同時避免有人照著舊註釋把 `settings.register` 加回來（那會讓 apply 拋
//   TypeError，雖然會被下面這句早退擋住，但日誌會開始說謊）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import z from '@deepseek-ai/schemastery';

// 診斷日誌寫系統臨時目錄，**不要**按相對層級往上爬。
//
// 歷史坑：這裡曾經是 path.join(__dirname, '..', '..', '..', 'state', ...)。
// 插件是以 `link:<DSH_HOME>/plugins/qq-mode-console` 裝進 profile 的，往上是
// <DSH_HOME>/..，於是在任何非作者機器上都會在用戶主目錄旁憑空拉出一個 state/ 目錄，
// 只有作者機器上恰好指回倉庫時才"看起來正常"。可用 QQ_MODE_DIAG 覆蓋路徑（空字符串=關閉）。
const DIAG = process.env.QQ_MODE_DIAG ?? path.join(os.tmpdir(), 'qq-mode-plugin.log');

function diag(msg) {
  if (!DIAG) return;
  try {
    fs.mkdirSync(path.dirname(DIAG), { recursive: true });
    fs.appendFileSync(DIAG, `[${new Date().toISOString()}] ${msg}\n`);
  } catch {}
}

export const name = 'qq-mode-console';
// 命名空間屬於 settings seam：聲明依賴讓 entry 等 settings 就緒後再 activate。
export const inject = ['settings'];

export const QQMODE_NAMESPACE = 'qq-mode';

/**
 * 獨立的 schema（歷史遺留：0.1.x 的 `settings.register()` 需要它）。
 * 現在**不參與** DSH 的 settings 定位（那用的是下面導出的 `Config`），
 * 但倉庫裡的靜態測試會用它驗證非法 mode 被拒絕，故保留。
 */
export const QqModeSchema = z.object({
  // `simulation` 是規範名，`chat`/`reserved`/`reserved2` 是歷史拼寫。
  // 兩者都必須能被**存進設置**：橋接在輸入側把它們歸一到同一個內部值（見 bridge.js 的
  // MODE_INPUT_ALIASES），但這裡如果只列歷史名，用戶在 DSH 設置裡寫 `simulation` 會被
  // schema 直接拒掉，而 schema 校驗失敗會把整個命名空間一起打掉 —— 連 ownerQQ 都讀不到，
  // 橋接只能回退本地 mode.json 且**沒有任何提示**。默認值保持 `reserved2`（不改變現有用戶行為）。
  mode: z.union([
    z.const('chat'), z.const('closed-agent'), z.const('reserved'), z.const('reserved2'), z.const('simulation')
  ]).default('reserved2'),
  ownerQQ: z.string().description('管理員 QQ（ownerQQ）；留空表示不通過 DSH 設置覆蓋 config.json'),
});

/**
 * 這個插件**作為 loader entry 的 Config** 暴露出去的模式設置。
 *
 * 為什麼必須有它、而且字段必須帶 `volatile`：
 *   DSH 定位 settings 命名空間的方式（0.1.7 起成立，0.2.0 更加是唯一路徑）是
 *   （dsh-settings/lib/index.js）：
 *       const entry = configEditor.entries().find((row) => row.options.id === ns);
 *       const schema = entry?.fiber?.runtime?.Config;
 *       if (!entry || !schema) throw new Error(`No configurable plugin entry "${ns}"`);
 *       const form = volatileForm(schema);   // 只保留 meta.volatile 的字段，否則拋
 *                                            // "Plugin entry ... has no volatile fields"
 *   也就是說，一個命名空間要能被**寫入**，必須同時滿足三點：
 *     ① 存在一個 loader entry，其 **id 恰好等於命名空間名** —— 所以 cordis.patch.yml 裡
 *        這條 entry 的 id 是 `qq-mode`（不是 `qq-mode-console`）；
 *     ② 該 entry 的插件模塊導出了 `Config`（schema(entry) 讀的就是 fiber.runtime.Config）；
 *     ③ `Config` 裡至少有一個字段帶 `volatile` 標記。
 *   0.1.5 時代只有 `ctx.settings.register()`，而 entry id 與命名空間不同名 —— 於是橋接的
 *   「模式寫穿 DSH 設置」永遠拋 `No configurable plugin entry "qq-mode"`：模式只在本地生效，
 *   下一次 DSH 輪詢就把它覆蓋回滾（只在有人從控制臺改模式時才會暴露）。
 *   這裡補齊 ②③；① 在 cordis.patch.yml。
 *
 * `.extra('volatile', true)` 是 DSH 的"可熱改、不重掛載"標記。這裡**刻意不寫 `.volatile()`**：
 * 那只是 schemastery 的一個語法糖（dsh-client-ui-theme 的 client.js 裡就是
 * `Schema.prototype.volatile = function () { return this.extra('volatile', true) }`），
 * 而它只存在於 DSH 自帶的那份 schemastery；本倉庫釘的 `^3.18.1` 解析出來的
 * 那份**沒有**這個方法 —— 寫 `.volatile()` 會讓橋接自己的靜態測試直接
 * `TypeError: .volatile is not a function`（實測）。`.extra` 兩邊都有，行為完全一致。
 */
export const Config = z.object({
  mode: z.union([
    z.const('chat'), z.const('closed-agent'), z.const('reserved'), z.const('reserved2'), z.const('simulation')
  ]).default('reserved2').extra('volatile', true),
  ownerQQ: z.string().description('管理員 QQ（ownerQQ）；留空表示不通過 DSH 設置覆蓋 config.json').extra('volatile', true),
});

/**
 * 裝配鉤子。0.2.0 下**不需要做任何事**：命名空間由 entry id + `Config` 推導
 * （見文件頭註釋）。這裡只記一行診斷，證明 entry 真的被裝配過。
 *
 * 刻意不調用 `ctx.settings.register(...)`：該方法在 0.2.0 已不存在。
 * 也不要改成 `ctx.settings.configure({ auto: false })` —— 那會關掉自動設置頁策略，
 * 與我們要的默認行為相反（默認 auto=true）。本插件沒有 client 半，本來也不會渲染卡片；
 * 命名空間的可讀寫性與設置頁無關。
 */
export function apply(ctx) {
  diag(`apply called; settings service=${typeof ctx.settings}; namespace=${QQMODE_NAMESPACE} (0.2.0: no registration needed)`);
}

