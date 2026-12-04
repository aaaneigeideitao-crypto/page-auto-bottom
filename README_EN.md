# AI Helper (Page Auto Bottom)

Version 2.0.25.13 · Chrome Manifest V3 · MIT

A local browser helper for ChatGPT conversations with per-window controls, scrolling, configurable heartbeat, recovery and context continuation. Not affiliated with OpenAI. Use only within the scope of authorized tasks.

## Installation

Clone or download the repository, enable Developer mode at chrome://extensions/, and load the repository root as an unpacked extension. Configure features and prompts in the popup. Global activation is off by default.

Optional local bridge: with Node.js 22 or newer, run `node bridge/server.mjs` and use `node bridge/cli.mjs` for commands. Keep the generated local configuration and token private.

## Permissions and privacy

The extension uses storage, unlimitedStorage, alarms, tabs, scripting, and access to chatgpt.com and 127.0.0.1. Context continuation may store conversation text locally and submit continuation content to ChatGPT. The optional bridge exchanges task data locally. See [Privacy Policy](PRIVACY.md).

No extension build is required. Reload the extension after changes; use Node.js --check for JavaScript syntax.

[Chinese](README.md) · [Changelog](CHANGELOG.md) · [License](LICENSE)
