# Gemini & Muse Browser MCP

Use the signed-in Chrome web apps through a local MCP server. No API keys are required. The extension opens missing tabs in the background without taking focus. Chrome must be running and signed in to the service being used.

| MCP tool | What it does |
| --- | --- |
| `ask_gemini_web` | Ask Gemini in the selected tab, or open Gemini if needed. |
| `ask_muse_web` | Ask a text question in the Muse side chat **agents調用**. |
| `generate_muse_image` | Ask Muse for one image and download the resulting PNG, JPEG or WebP. |
| `generate_muse_video` | Ask Muse for one video and download the resulting MP4 or WebM. |

Each tool accepts one string argument. For example, call `generate_muse_image` with `{"prompt":"水彩風格的台灣山景，清晨薄霧"}`. Generation uses your Muse account quota. Use the generation tools when you want an automatic download. The text tool waits for text only.

## Install or upgrade this fork

1. Run `npm ci --prefix gemini-bridge` from this checkout with Node.js 22 or newer.
2. In Chrome 120+ open `chrome://extensions`, enable Developer mode and load the local `chrome-extension/` directory as an unpacked extension. For an upgrade, reload **Gemini & Muse Bridge**, approve the new Muse site and download permissions and refresh any existing Gemini or Muse tabs.
3. Sign in to [Gemini](https://gemini.google.com/app) and/or [Muse](https://muse.ai/) in the same Chrome profile. You can then close those tabs.
4. Configure a stdio MCP client to run `node /absolute/path/to/gemini-bridge/server.js`. This checkout includes a project configuration for clients launched in the repo root. For Claude Code, if no bridge is registered, run the following from the repo root.

```sh
claude mcp add gemini-browser-mcp -- node "$PWD/gemini-bridge/server.js"
```

Restart the MCP client after upgrading. Run only one bridge on 127.0.0.1 port 8085. Both the server and Chrome extension should be version 1.2.0. An older upstream package or extension will not provide Muse support. Only use this on a trusted computer. Local programs can submit requests to the loopback WebSocket.

## Muse side chat and downloads

The extension reuses a tab already on **agents調用** or opens its own background tab. It looks for the exact sidebar title. If absent, it tries the New side chat control. In Muse versions that require a message to create a draft, it sends only the name `agents調用` in an empty `/thread/new` first, then attempts to rename the new chat. The actual prompt is sent only once the named conversation is selected at a non-main thread URL. Its path stays pinned for this Chrome session.

If setup fails, expand the sidebar, create or rename a single side chat to **agents調用**, select it and retry. If you changed accounts or deleted the pinned chat, reload the extension and refresh the tab. Leave the composer empty and avoid switching chats during requests. Only one request per service can run at a time. The bridge never approves Muse actions for you.

The media tools wait for a new attachment in the current reply, open the viewer and save the full-size, same-origin media to **Muse/** in Chrome's download directory. They report the final local path after Chrome confirms completion. A blocked download, unsupported format or changed page layout may require saving from the chat manually. Check the conversation and Chrome downloads before retrying a timeout to avoid duplicate charges. Set a long client tool timeout for media, up to 26 minutes.

## Test

```sh
cd gemini-bridge
npm ci
npx playwright-core install chromium
npm test
```

Tests use an isolated Chromium profile, temporary downloads and local pages that simulate Gemini and Muse. They exercise the real extension and stdio/WS bridge without an account or generation credits. They do not verify the live sites' current markup.
