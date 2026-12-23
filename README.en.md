# 數字靈伴 (Digital Lingban)

[中文](README.md) · [Introduction](INTRODUCTION.md) · [Installation channels and steps](INSTALL.md) · [DSH guide](docs/guides/DSH_SETUP.md) · [Upstream issues](https://github.com/Derpyu520/qq-bridge/issues)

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

## Installation channels

| Channel | Entry | Notes |
| --- | --- | --- |
| **GitHub Releases (recommended download)** | <https://github.com/ziqingyingyue-bot/shuzi-lingban/releases/latest> | Download `shuzi-lingban-v0.2.2-rc1-source.zip` and `SHA256SUMS.txt`, verify the digest, then extract |
| **Official GitHub repository (clone)** | `git clone https://github.com/ziqingyingyue-bot/shuzi-lingban.git` | Track `main` for development or updates |
| **GitHub source page** | <https://github.com/ziqingyingyue-bot/shuzi-lingban> | Read files online, download source, or open an issue |
| **Public npm dependencies** | Run `npm ci` in the project directory | Restores third-party modules from `package-lock.json`; this project itself is not published to npm |

The complete Traditional Chinese guide is [`INSTALL.md`](INSTALL.md). Short flow:

```powershell
# Option 1: download and verify the Release archive, extract it, then:
cd .\數字靈伴
# Option 2: or clone the official repository:
# git clone https://github.com/ziqingyingyue-bot/shuzi-lingban.git
# cd shuzi-lingban
npm ci
Copy-Item .\config.example.json .\config.json
node scripts/setup-dsh.mjs
npm start
```

- Use Windows 10 / 11 x64 with Node.js ≥ 22.13 (follow DSH requirements when running it on the same machine). Releases bundle the official SnowLuma `2.4.2` runtime under `vendor/snowluma/`; DSH Web is installed separately.
- Fill `config.json` with **your own** local settings and credentials. Account IDs, tokens, API keys, role cards, and runtime state are never supplied by the project; do not upload them.
- Start SnowLuma with `.\vendor\snowluma\start-clean.cmd`, sign in with your own account, and enable OneBot WebSocket/HTTP as described in [`vendor/README.md`](vendor/README.md). Supply any WebUI bootstrap password only through your local environment or the ignored `vendor/snowluma/config/bootstrap.local.cmd`.
- Run `node scripts/setup-dsh.mjs` once, restart DSH, then run `npm start` (or `start.bat`). The local console is `http://127.0.0.1:3100`; its token is generated locally in `state/console-token` or taken from your own config.

## Documentation and development

Most detailed documentation is currently in Chinese.

| Task | Documentation |
| --- | --- |
| Meet Digital Lingban, its design for human-likeness, and Cinder | [Project introduction (Chinese)](INTRODUCTION.md) |
| Download, install, configure, or upgrade | [Installation channels and steps](INSTALL.md) |
| Connect DSH, compatibility, or troubleshooting | [DSH setup](docs/guides/DSH_SETUP.md) |
| Modes, permissions, and commands | [Usage rules](RULES.md) |
| Model usage and cost estimates | [Usage dashboard](docs/guides/TOKEN_USAGE_CONSOLE.md) |
| Contribute | [Contributing](CONTRIBUTING.md) · [Security baseline](docs/guides/SECURITY_BASELINE.md) |
| Report a vulnerability | [Security policy](SECURITY.md) |
| Credits and third-party notices | [Acknowledgements](ACKNOWLEDGEMENTS.md) · [Dependency inventory](docs/THIRD_PARTY_COMPONENTS.md) · [Bundled SnowLuma layout](vendor/README.md) |
| License scope (noncommercial only) | [License scope](LICENSE-SCOPE.md) · [Noncommercial license text](LICENSE) |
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

**License for original content — noncommercial only**: Independently separable original content of this project—such as the project introduction, installation guide, original acknowledgement prose, dependency inventory arrangement, and custom launch scripts—is copyright of the original authors and provided under **PolyForm Noncommercial License 1.0.0**, for noncommercial use only. The exact file list and boundaries are in [`LICENSE-SCOPE.md`](LICENSE-SCOPE.md), and the full terms are in [`LICENSE`](LICENSE). Upstream code, modified derivative files, the SnowLuma runtime, and third-party packages retain their respective licenses; the combined project may not be used commercially.
