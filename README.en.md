# 數字靈伴 (Digital Lingban)

[中文](README.md) · [Introduction](INTRODUCTION.md) · [Setup guide](docs/guides/DSH_SETUP.md) · [Upstream issues](https://github.com/Derpyu520/qq-bridge/issues)

**Digital Lingban** is a locally hosted QQ AI companion and group-chat project designed for a relatively high degree of human-likeness in interaction. It connects through the **OneBot v11 interfaces provided by SnowLuma** and forwards message events and AI replies between QQ and [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness).

Rather than replying to every message, it aims for the texture of human companionship: joining a group conversation with restraint, replying to private messages with care, splitting answers into natural bursts, keeping lightweight memories, and expressing a customizable personality with clear boundaries. “Human-likeness” here describes interaction design, not a claim that the program is a human or is conscious. Read the Chinese [project introduction](INTRODUCTION.md) for the design, the name, and a self-introduction from Cinder.

The project is a locally modified edition of qq-bridge. Its base snapshot is `v0.2.2-rc1` (upstream GitHub prerelease), targeting DSH `0.2.2-rc.1`; local changes are listed below.

**OneBot and SnowLuma (SL) credits**: OneBot v11 is a public chatbot application interface specification maintained by the OneBot community; its original repository is <https://github.com/botuniverse/onebot-11>. This project interoperates with QQ through SnowLuma's OneBot v11 WebSocket/HTTP interfaces, with thanks to the OneBot community. SnowLuma is an independent third-party QQ gateway by SnowLumaDevs; its original repository is <https://github.com/SnowLuma/SnowLuma>. It is not affiliated with or endorsed by this project. This release bundles its official `2.4.2` runtime, with sincere thanks to SnowLumaDevs and all contributors. Modules are declared in `package.json`/`package-lock.json` (`npm ci` restores `node_modules/`); DSH plugins are linked with `node scripts/setup-dsh.mjs`; SnowLuma native modules and sanitized launch scripts live in `vendor/snowluma/`. See the [introduction](INTRODUCTION.md) and [acknowledgements](ACKNOWLEDGEMENTS.md).

Current release candidate: `v0.2.2-rc1` (GitHub prerelease), targeting DSH `0.2.2-rc.1`.

> [!NOTE]
> **About Digital Lingban and this copy**: The product name is 數字靈伴 (npm identifier `shuzi-lingban`). This directory is a locally modified, sanitized, rebranded, and Traditional-Chinese edition based on the `v0.2.2-rc1` snapshot of Derpyu520/qq-bridge. The upstream repository is now archived, so this is **not an official upstream release**. See [`LICENSE`](LICENSE) and [`NOTICE.md`](NOTICE.md) for upstream licensing, [`ACKNOWLEDGEMENTS.md`](ACKNOWLEDGEMENTS.md) for credits and open-source references, and [`docs/THIRD_PARTY_COMPONENTS.md`](docs/THIRD_PARTY_COMPONENTS.md) for the full dependency inventory. The distribution excludes real configuration, secrets, role cards, and runtime state; create your own `config.json` from `config.example.json` before first use.
>
> **Bundled SnowLuma runtime**: [`vendor/snowluma/`](vendor/snowluma) contains the unmodified official `2.4.2` win32-x64 runtime, Node.js `24.22.1`, and sanitized portable editions of the publisher's own launch scripts. Local account configuration, tokens, logs, and data are not included. See [`vendor/README.md`](vendor/README.md) for the bundled layout and [`vendor/snowluma/EULA.md`](vendor/snowluma/EULA.md) for SnowLuma's terms.

> [!IMPORTANT]
> **qq-bridge is independently maintained. It is not a SnowLuma subproject and is not affiliated with SnowLuma, DeepSeek, or Tencent / QQ.**
> It communicates through the **OneBot v11 interfaces** exposed by SnowLuma. The bridge and the SnowLuma backend are deployed and maintained independently, without affiliation, partnership, or endorsement. OneBot v11 is a public protocol, not a proprietary SnowLuma protocol.
>
> **Terminology and boundaries**: qq-bridge does not inject into or hook the QQ or SnowLuma processes, and does not modify SnowLuma itself or its native components. It does read local OneBot configuration and access tokens, connects to the OneBot interfaces, and patches the local `@snowluma/sdk` installation for ESM imports during `npm install`. “Persona injection” means adding text to prompts, while “prompt injection” means attacks from untrusted content. Upstream `[Hook]` entries refer only to SnowLuma's integration mechanism, not to qq-bridge.

```text
QQ ↔ SnowLuma ↔ qq-bridge ↔ DeepSeek Harness ↔ Model provider
             OneBot v11
```

## Features

| Use case | Capability |
| --- | --- |
| Message bridge | Separate sessions for groups and private chats; text, images, stickers, and quoted replies |
| Chat and simulation | Regular chat (`chat`), two generations of social simulation (`reserved` / `reserved2`), and custom roles |
| Personal assistant | `closed-agent` grants full DSH tools in owner-only private chats; enable with care |
| Local management | Console for modes, allowlists, approvals, logs, and model usage |

## Quick start

Use **Windows 10 / 11 and Node.js ≥ 22.13** (≥24.9 when DSH 0.2.2 runs on the same machine), with these two services running separately:

- **DSH Web**: validation records cover `0.2.2-rc.1` (previous: `0.2.1-rc.2`). See [compatibility](docs/guides/DSH_SETUP.md#兼容範圍) for other versions.
- **SnowLuma**: follow the [upstream instructions](https://github.com/SnowLuma/SnowLuma) to install, start, and sign in. Enable its OneBot **WebSocket server** and **HTTP API**.

### 1. Get the project

Run in PowerShell:

```powershell
git clone https://github.com/Derpyu520/qq-bridge.git
cd qq-bridge
npm install
Copy-Item config.example.json config.json
```

`main` is the release branch; `dev` is for development and testing.

### 2. Configure

Edit `config.json` and check at least these fields:

| Field | Value |
| --- | --- |
| `dsh.baseUrl` | DSH Web address, default `http://127.0.0.1:3080`; select a provider and model available in DSH |
| `dsh.provider` / `model` / `reasoningEffort` | Provider, model, and reasoning effort; use an effort advertised by the DSH model catalog, or `none` to omit the field and follow the model default |
| `snowluma.wsUrl` / `httpUrl` | OneBot WebSocket / HTTP addresses, for example `ws://127.0.0.1:3001` / `http://127.0.0.1:3000`; keep the ports separate |
| `snowluma.accessToken` / `homeDir` | Your token and SnowLuma installation directory; when HTTP and WS use different tokens, the bridge must be able to discover both from that directory |
| `ownerQQ` | Your administrator QQ ID |
| `allow.private` / `allow.groups` | Allowed QQ IDs / group IDs; empty allowlists accept no conversations by default |

When running on the same machine, normally leave `dsh.authToken` empty so the bridge authenticates using local DSH credentials. See the [setup guide](docs/guides/DSH_SETUP.md) for details and troubleshooting.

### 3. Install DSH plugins

```powershell
node scripts/setup-dsh.mjs
```

This installs the chat presets and MCP tools into DSH. **It is required for a fresh installation.** Restart DSH afterwards. For profiles other than `web`, see the [setup guide](docs/guides/DSH_SETUP.md#安裝步驟).

### 4. Start and test

```powershell
npm start
```

Open the [local console](http://127.0.0.1:3100) and enter the console token. Automatically generated tokens are stored in `state/console-token`; if `consoleToken` is set in `config.json`, use that value instead. Startup logs do not print the token. New installations default to second-generation simulation (`reserved2`), which speaks selectively; switch to `chat` for an initial message test from an allowed conversation.

On Windows, `start.bat` also runs the bridge with automatic restart. Closing its window stops it.

## Documentation and development

Most detailed documentation is currently in Chinese.

| Task | Documentation |
| --- | --- |
| Meet Digital Lingban, its design for human-likeness, and Cinder | [Project introduction (Chinese)](INTRODUCTION.md) |
| Install, upgrade, or troubleshoot | [DSH setup](docs/guides/DSH_SETUP.md) |
| Modes, permissions, and commands | [Usage rules](RULES.md) |
| Model usage and cost estimates | [Usage dashboard](docs/guides/TOKEN_USAGE_CONSOLE.md) |
| Contribute | [Contributing](CONTRIBUTING.md) · [Security baseline](docs/guides/SECURITY_BASELINE.md) |
| Report a vulnerability | [Security policy](SECURITY.md) |
| Credits and third-party notices | [Acknowledgements](ACKNOWLEDGEMENTS.md) · [Dependency inventory](docs/THIRD_PARTY_COMPONENTS.md) · [Bundled SnowLuma layout](vendor/README.md) |
| Find other documentation | [Documentation index](docs/README.md) |

Develop on `dev` and run the offline suite before submitting a PR:

```powershell
npm run test:audit
```

## Usage boundaries

- Use only in conversations where participants are informed and use is permitted. Follow platform rules; using an unofficial QQ backend may lead to account restrictions.
- DSH sends chat content to your configured model provider. Automatic slang research is enabled by default and may send extracted keywords to search services. See [NOTICE](NOTICE.md#四數據傳輸) for data flows and controls.
- Protect `config.json`, `state/`, and console tokens. Keep services accessible only locally.
- While DSH is offline, messages are queued only in memory, up to 50 per conversation. The queue is lost when the bridge exits and delivery is not guaranteed.
- The qq-bridge process does not implement QQ login or its underlying protocol, and does not automatically install, start, or stop the SnowLuma backend. This release includes the official SnowLuma runtime and sanitized custom launch scripts under `vendor/snowluma/`; operators must start and configure it themselves as described in [`vendor/README.md`](vendor/README.md). The client still depends on packages including `@snowluma/sdk`; third-party terms apply separately.

**Original upstream license**: The original upstream qq-bridge code and bundled plugins are released under [PolyForm Noncommercial 1.0.0](LICENSE) for noncommercial use; releases up to and including `v0.2.1-r1` retain their original MIT license. Original copyright and license notices are in [`LICENSE`](LICENSE) and [`NOTICE.md`](NOTICE.md). Third-party components remain under their respective original licenses; see [acknowledgements](ACKNOWLEDGEMENTS.md) and the [dependency inventory](docs/THIRD_PARTY_COMPONENTS.md).
