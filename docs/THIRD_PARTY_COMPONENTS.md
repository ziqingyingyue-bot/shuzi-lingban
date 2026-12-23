<!-- SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 -->

# 第三方組件清單

本清單由「數字靈伴」發佈包內的 `package-lock.json`（lockfileVersion 3）與打包時已安裝組件的 `package.json` 元數據生成，整理日期：2026-12-23。僅列出第三方 npm 包，不含 qq-bridge 上游本身及本地專案自有代碼。

隨包的 SnowLuma `2.4.2` 運行時、Node.js `24.22.1` 可執行文件及自建啟動腳本不通過 npm 鎖文件安裝，未計入下表的 128 個條目；運行時許可與腳本說明見 [`vendor/README.md`](../vendor/README.md)。

- 鎖文件中的第三方安裝條目：**128** 個（含重複版本與嵌套副本）。
- 去重後的包名：**126** 個；其中 `content-type` 同時存在 `2.1.0` 與 `1.0.5` 兩個已安裝版本。
- 按包名去重後的許可聲明：`MIT` 113 個、`ISC` 7 個、`BSD-3-Clause` 2 個、`BSD-2-Clause` 1 個、`Python-2.0` 1 個、`SEE LICENSE IN LICENSE` 2 個。
- **直接依賴**：`package.json` 中 `dependencies` 聲明的 7 個包；其餘為傳遞依賴。

> 說明：表中的「聲明許可」取自各包 `package.json` 的 `license` 字段。`@snowluma/sdk` 與 `@snowluma/mcp` 聲明為 `SEE LICENSE IN LICENSE`，且發佈包內未附許可文件，具體狀態與處理見倉庫根目錄 [`NOTICE.md`](../NOTICE.md) 第二節。

## 完整清單

| 包名 | 已安裝版本 | 聲明許可 | 依賴類型 | 來源 |
| --- | --- | --- | --- | --- |
| `@deepseek-ai/cosmokit` | 1.8.2 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/@deepseek-ai/cosmokit) |
| `@deepseek-ai/dsh-agent` | 0.1.1-rc.2 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/@deepseek-ai/dsh-agent) |
| `@deepseek-ai/dsh-agent-default-model` | 0.1.1-rc.2 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/@deepseek-ai/dsh-agent-default-model) |
| `@deepseek-ai/dsh-api-remotes` | 0.1.1-rc.2 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/@deepseek-ai/dsh-api-remotes) |
| `@deepseek-ai/dsh-attachment` | 0.1.1-rc.2 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/@deepseek-ai/dsh-attachment) |
| `@deepseek-ai/dsh-brand` | 0.1.1-rc.2 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/@deepseek-ai/dsh-brand) |
| `@deepseek-ai/dsh-commands` | 0.1.1-rc.2 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/@deepseek-ai/dsh-commands) |
| `@deepseek-ai/dsh-credentials` | 0.1.1-rc.2 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/@deepseek-ai/dsh-credentials) |
| `@deepseek-ai/dsh-goal` | 0.1.1-rc.2 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/@deepseek-ai/dsh-goal) |
| `@deepseek-ai/dsh-host-apiproxy` | 0.1.1-rc.2 | `MIT` | 直接 | [npm](https://www.npmjs.com/package/@deepseek-ai/dsh-host-apiproxy) |
| `@deepseek-ai/dsh-host-directory-picker` | 0.1.1-rc.2 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/@deepseek-ai/dsh-host-directory-picker) |
| `@deepseek-ai/dsh-jobs` | 0.1.1-rc.2 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/@deepseek-ai/dsh-jobs) |
| `@deepseek-ai/dsh-llm` | 0.1.1-rc.2 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/@deepseek-ai/dsh-llm) |
| `@deepseek-ai/dsh-native-command` | 0.1.1-rc.2 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/@deepseek-ai/dsh-native-command) |
| `@deepseek-ai/dsh-session` | 0.1.1-rc.2 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/@deepseek-ai/dsh-session) |
| `@deepseek-ai/dsh-session-persistence` | 0.1.1-rc.2 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/@deepseek-ai/dsh-session-persistence) |
| `@deepseek-ai/dsh-session-projection` | 0.1.1-rc.2 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/@deepseek-ai/dsh-session-projection) |
| `@deepseek-ai/dsh-session-projection-cache` | 0.1.1-rc.2 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/@deepseek-ai/dsh-session-projection-cache) |
| `@deepseek-ai/dsh-session-query` | 0.1.1-rc.2 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/@deepseek-ai/dsh-session-query) |
| `@deepseek-ai/dsh-session-title` | 0.1.1-rc.2 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/@deepseek-ai/dsh-session-title) |
| `@deepseek-ai/dsh-settings` | 0.1.1-rc.2 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/@deepseek-ai/dsh-settings) |
| `@deepseek-ai/dsh-skill` | 0.1.1-rc.2 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/@deepseek-ai/dsh-skill) |
| `@deepseek-ai/dsh-subagent` | 0.1.1-rc.2 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/@deepseek-ai/dsh-subagent) |
| `@deepseek-ai/dsh-tools` | 0.1.1-rc.2 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/@deepseek-ai/dsh-tools) |
| `@deepseek-ai/dsh-typert-protocol` | 0.1.1-rc.2 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/@deepseek-ai/dsh-typert-protocol) |
| `@deepseek-ai/dsh-user-approval` | 0.1.1-rc.2 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/@deepseek-ai/dsh-user-approval) |
| `@deepseek-ai/dsh-user-questions` | 0.1.1-rc.2 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/@deepseek-ai/dsh-user-questions) |
| `@deepseek-ai/dsh-workspace` | 0.1.1-rc.2 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/@deepseek-ai/dsh-workspace) |
| `@deepseek-ai/schemastery` | 3.18.1 | `MIT` | 直接 | [npm](https://www.npmjs.com/package/@deepseek-ai/schemastery) |
| `@hono/node-server` | 2.1.5 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/@hono/node-server) |
| `@modelcontextprotocol/sdk` | 1.32.2 | `MIT` | 直接 | [npm](https://www.npmjs.com/package/@modelcontextprotocol/sdk) |
| `@snowluma/mcp` | 1.14.20 | `SEE LICENSE IN LICENSE` | 直接 | [npm](https://www.npmjs.com/package/@snowluma/mcp) |
| `@snowluma/sdk` | 1.14.20 | `SEE LICENSE IN LICENSE` | 直接 | [npm](https://www.npmjs.com/package/@snowluma/sdk) |
| `@standard-schema/spec` | 1.1.0 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/@standard-schema/spec) |
| `accepts` | 2.0.0 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/accepts) |
| `ajv` | 8.20.0 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/ajv) |
| `ajv-formats` | 3.0.1 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/ajv-formats) |
| `argparse` | 2.0.1 | `Python-2.0` | 傳遞 | [npm](https://www.npmjs.com/package/argparse) |
| `body-parser` | 2.4.0 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/body-parser) |
| `bytes` | 3.1.2 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/bytes) |
| `call-bind-apply-helpers` | 1.0.2 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/call-bind-apply-helpers) |
| `call-bound` | 1.0.4 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/call-bound) |
| `content-disposition` | 1.1.0 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/content-disposition) |
| `content-type` | 1.0.5<br>2.1.0 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/content-type) |
| `cookie` | 0.7.2 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/cookie) |
| `cookie-signature` | 1.2.2 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/cookie-signature) |
| `cors` | 2.8.6 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/cors) |
| `cross-spawn` | 7.0.6 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/cross-spawn) |
| `debug` | 4.4.3 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/debug) |
| `depd` | 2.0.0 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/depd) |
| `dunder-proto` | 1.0.1 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/dunder-proto) |
| `ee-first` | 1.1.1 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/ee-first) |
| `encodeurl` | 2.0.0 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/encodeurl) |
| `es-define-property` | 1.0.1 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/es-define-property) |
| `es-errors` | 1.3.0 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/es-errors) |
| `es-object-atoms` | 1.1.2 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/es-object-atoms) |
| `escape-html` | 1.0.3 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/escape-html) |
| `etag` | 1.8.1 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/etag) |
| `eventsource` | 3.0.7 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/eventsource) |
| `eventsource-parser` | 3.1.1 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/eventsource-parser) |
| `express` | 5.2.1 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/express) |
| `express-rate-limit` | 8.6.2 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/express-rate-limit) |
| `fast-deep-equal` | 3.1.3 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/fast-deep-equal) |
| `fast-uri` | 3.1.9 | `BSD-3-Clause` | 傳遞 | [npm](https://www.npmjs.com/package/fast-uri) |
| `fflate` | 0.8.3 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/fflate) |
| `finalhandler` | 2.1.1 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/finalhandler) |
| `forwarded` | 0.2.0 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/forwarded) |
| `fresh` | 2.0.0 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/fresh) |
| `function-bind` | 1.1.2 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/function-bind) |
| `get-intrinsic` | 1.3.0 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/get-intrinsic) |
| `get-proto` | 1.0.1 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/get-proto) |
| `gopd` | 1.2.0 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/gopd) |
| `has-symbols` | 1.1.0 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/has-symbols) |
| `hasown` | 2.0.4 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/hasown) |
| `hono` | 4.13.14 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/hono) |
| `http-errors` | 2.0.1 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/http-errors) |
| `iconv-lite` | 0.7.3 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/iconv-lite) |
| `inherits` | 2.0.4 | `ISC` | 傳遞 | [npm](https://www.npmjs.com/package/inherits) |
| `ip-address` | 10.7.5 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/ip-address) |
| `ipaddr.js` | 1.9.1 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/ipaddr.js) |
| `is-promise` | 4.0.0 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/is-promise) |
| `isexe` | 2.0.0 | `ISC` | 傳遞 | [npm](https://www.npmjs.com/package/isexe) |
| `jose` | 6.2.9 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/jose) |
| `js-yaml` | 4.3.2 | `MIT` | 直接 | [npm](https://www.npmjs.com/package/js-yaml) |
| `json-schema-traverse` | 1.0.0 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/json-schema-traverse) |
| `json-schema-typed` | 8.0.2 | `BSD-2-Clause` | 傳遞 | [npm](https://www.npmjs.com/package/json-schema-typed) |
| `math-intrinsics` | 1.1.0 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/math-intrinsics) |
| `media-typer` | 1.1.1 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/media-typer) |
| `merge-descriptors` | 2.0.0 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/merge-descriptors) |
| `mime-db` | 1.54.0 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/mime-db) |
| `mime-types` | 3.0.2 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/mime-types) |
| `ms` | 2.1.3 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/ms) |
| `negotiator` | 1.0.0 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/negotiator) |
| `object-assign` | 4.1.1 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/object-assign) |
| `object-inspect` | 1.13.4 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/object-inspect) |
| `on-finished` | 2.4.1 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/on-finished) |
| `once` | 1.4.0 | `ISC` | 傳遞 | [npm](https://www.npmjs.com/package/once) |
| `parseurl` | 1.3.3 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/parseurl) |
| `path-key` | 3.1.1 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/path-key) |
| `path-to-regexp` | 8.4.2 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/path-to-regexp) |
| `pkce-challenge` | 5.0.1 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/pkce-challenge) |
| `proxy-addr` | 2.0.8 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/proxy-addr) |
| `qs` | 6.17.1 | `BSD-3-Clause` | 傳遞 | [npm](https://www.npmjs.com/package/qs) |
| `range-parser` | 1.3.0 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/range-parser) |
| `raw-body` | 3.0.2 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/raw-body) |
| `require-from-string` | 2.0.2 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/require-from-string) |
| `router` | 2.2.0 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/router) |
| `safer-buffer` | 2.1.2 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/safer-buffer) |
| `send` | 1.2.1 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/send) |
| `serve-static` | 2.2.1 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/serve-static) |
| `setprototypeof` | 1.2.0 | `ISC` | 傳遞 | [npm](https://www.npmjs.com/package/setprototypeof) |
| `shebang-command` | 2.0.0 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/shebang-command) |
| `shebang-regex` | 3.0.0 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/shebang-regex) |
| `side-channel` | 1.1.1 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/side-channel) |
| `side-channel-list` | 1.0.1 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/side-channel-list) |
| `side-channel-map` | 1.0.1 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/side-channel-map) |
| `side-channel-weakmap` | 1.0.2 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/side-channel-weakmap) |
| `statuses` | 2.0.2 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/statuses) |
| `toidentifier` | 1.0.1 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/toidentifier) |
| `type-is` | 2.1.0 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/type-is) |
| `unpipe` | 1.0.0 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/unpipe) |
| `vary` | 1.1.2 | `MIT` | 傳遞 | [npm](https://www.npmjs.com/package/vary) |
| `which` | 2.0.2 | `ISC` | 傳遞 | [npm](https://www.npmjs.com/package/which) |
| `wrappy` | 1.0.2 | `ISC` | 傳遞 | [npm](https://www.npmjs.com/package/wrappy) |
| `zod` | 4.6.7 | `MIT` | 直接 | [npm](https://www.npmjs.com/package/zod) |
| `zod-to-json-schema` | 3.25.2 | `ISC` | 傳遞 | [npm](https://www.npmjs.com/package/zod-to-json-schema) |

## 說明

- npm 頁面僅作為包名、版本與來源索引；各組件的版權歸其作者與貢獻者所有。
- `node_modules/` 未包含在整理後的源碼發佈包中。使用者運行 `npm install` / `npm ci` 時會按照 `package-lock.json` 獲取這些組件，並受各自許可約束。
- 其中 `@modelcontextprotocol/sdk` 的 npm 元數據列明作者為 Anthropic, PBC；`@snowluma/sdk` 的作者字段為 MotricSeven；其餘作者與貢獻者信息以各包元數據及源倉庫為準。
- 許可聲明統計來自本機實際安裝副本；重新安裝或升級依賴後，請重新生成並核對本清單。
