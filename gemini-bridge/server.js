#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { WebSocketServer } from "ws";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

// File logger, kept in the module dir and rotated to avoid unbounded growth
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const logPath = path.join(__dirname, "server.log");
const MAX_LOG_BYTES = 5 * 1024 * 1024; // 5 MB
function logToFile(msg) {
  try {
    try {
      if (fs.existsSync(logPath) && fs.statSync(logPath).size > MAX_LOG_BYTES) {
        fs.writeFileSync(logPath, `[${new Date().toISOString()}] [log rotated] previous log truncated\n`);
      }
    } catch {}
    fs.appendFileSync(logPath, `[${new Date().toISOString()}] ${msg}\n`);
  } catch (e) {}
}

logToFile("Server process starting...");

// Keep process alive on errors, but never let error reporting itself recurse.
// When the MCP client disconnects, stdio breaks and console.error throws EPIPE;
// an unguarded handler would re-trigger uncaughtException forever (this filled
// server.log with ~118GB once). On EPIPE the parent is gone, so we shut down.
let crashing = false;
process.on("uncaughtException", (err) => {
  if (crashing) return;
  crashing = true;
  logToFile(`Uncaught exception: ${err?.stack || err}`);
  try {
    console.error("[Bridge] Uncaught exception:", err);
  } catch {}
  if (err?.code === "EPIPE" || /EPIPE/i.test(err?.message || "")) {
    process.exit(0);
  }
});
process.on("unhandledRejection", (err) => {
  logToFile(`Unhandled rejection: ${err?.stack || err}`);
});

// When the MCP client (parent Claude Code session) closes its stdin, the session
// is over. Exit promptly so we don't linger as an orphan holding port 8085 and
// blocking future sessions from reaching the extension.
const exitOnStdinClose = () => {
  logToFile("stdin closed — parent MCP client disconnected, exiting");
  process.exit(0);
};
process.stdin.on("end", exitOnStdinClose);
process.stdin.on("close", exitOnStdinClose);

const port = Number(process.env.BRIDGE_PORT ?? 8085);
let wss = null;
let bindAttempts = 0;
function startWebSocketServer() {
  bindAttempts++;
  wss = new WebSocketServer({
    host: "127.0.0.1", port, maxPayload: 4 * 1024 * 1024,
    // Allow extension pages and local CLI clients, never a website's WebSocket.
    verifyClient: ({ origin }) => !origin || /^chrome-extension:\/\/[a-p]{32}$/.test(origin),
  });
  wss.on("error", (err) => {
    if (err?.code === "EADDRINUSE") {
      if (bindAttempts < 30) {
        logToFile(`Port ${port} busy (attempt ${bindAttempts}/30) — another bridge instance owns it, retrying in 2s...`);
        setTimeout(startWebSocketServer, 2000);
      } else {
        logToFile(`Port ${port} still busy after 30 retries — keeping MCP server alive, but the extension cannot be reached.`);
        console.error(`[Bridge] WARNING: port ${port} is busy, another bridge instance is running.`);
      }
    } else {
      logToFile(`WebSocket server error: ${err?.stack || err}`);
      console.error("[Bridge] WebSocket server error:", err);
    }
  });
  wss.on("connection", attachConnectionHandlers);
}

let chromeClient;
const pending = new Map();
let counter = 0;
const tools = [
  ["ask_gemini_web", "gemini", "chat", "Ask Gemini using the selected Chrome tab."],
  ["ask_muse_web", "muse", "chat", "Ask Muse a text question in the agents調用 side chat."],
  ["generate_muse_image", "muse", "image", "Generate an image in Muse agents調用 and download it to Chrome's Muse folder."],
  ["generate_muse_video", "muse", "video", "Generate a video in Muse agents調用 and download it to Chrome's Muse folder."],
];
const failure = message => ({ text: "Error: " + message, isError: true });

async function ask({ site = "gemini", kind = "chat", prompt }) {
  if (!tools.some(([, s, k]) => s === site && k === kind) || typeof prompt !== "string" || !prompt.trim()) {
    return failure("Expected a supported tool and a non-empty prompt.");
  }
  // The extension's alarm wakes a suspended service worker every 30 seconds.
  for (let i = 0; i < 80 && !chromeClient; i++) {
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  const client = chromeClient;
  if (!client) return failure("Start Chrome and enable Gemini & Muse Bridge. Check that only one bridge owns port " + port + ".");
  if (site === "muse" && client.protocolVersion !== 2) return failure("Reload Gemini & Muse Bridge 1.2 in chrome://extensions and refresh existing tabs.");

  const requestId = "req_" + Date.now() + "_" + ++counter;
  const timeoutMs = kind === "chat" ? 750_000 : 1_500_000;
  return new Promise(resolve => {
    function finish(result) {
      clearTimeout(timeout);
      pending.delete(requestId);
      resolve(result);
    }
    const timeout = setTimeout(() => finish(failure("Timeout. Check " + site + " before retrying.")), timeoutMs);
    pending.set(requestId, finish);
    client.send(JSON.stringify({ action: "ask", site, kind, prompt, requestId }), error => {
      if (error) finish(failure("Extension disconnected. Check the chat before retrying."));
    });
  });
}

function attachConnectionHandlers(ws, request) {
  ws.on("message", async data => {
    try {
      const msg = JSON.parse(data.toString());
      if (msg.action === "identify" && msg.role === "extension" && request.headers.origin) {
        if (chromeClient && chromeClient !== ws) return ws.close();
        chromeClient = ws;
        ws.protocolVersion = msg.protocol;
        logToFile("Extension connected");
      } else if (msg.action === "ask" && !request.headers.origin) {
        // Local direct WebSocket clients keep their own request IDs.
        const result = await ask(msg);
        if (ws.readyState === 1) ws.send(JSON.stringify({ ...result, requestId: msg.requestId }));
      } else if (ws === chromeClient && typeof msg.text === "string") {
        pending.get(msg.requestId)?.({ text: msg.text, isError: !!msg.isError });
      }
    } catch (error) {
      logToFile("Invalid bridge message");
    }
  });
  ws.on("close", () => {
    if (ws !== chromeClient) return;
    chromeClient = null;
    for (const finish of pending.values()) finish(failure("Extension disconnected. Check the chat before retrying."));
  });
  ws.on("error", error => logToFile("WebSocket error: " + error.message));
}

startWebSocketServer();

const server = new Server(
  { name: "gemini-web-bridge", version: "1.2.0" },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: tools.map(([name, , , description]) => ({
    name, description,
    inputSchema: {
      type: "object",
      properties: { prompt: { type: "string", minLength: 1 } },
      required: ["prompt"], additionalProperties: false,
    },
  })),
}));

server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  const tool = tools.find(([name]) => name === params.name);
  if (!tool) throw new Error("Unknown tool: " + params.name);
  const [, site, kind] = tool;
  const result = await ask({ site, kind, prompt: params.arguments?.prompt });
  return { content: [{ type: "text", text: result.text }], isError: !!result.isError };
});

await server.connect(new StdioServerTransport());
console.error("[Bridge] MCP server ready on stdio");
