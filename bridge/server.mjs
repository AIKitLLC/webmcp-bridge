#!/usr/bin/env node
/*
 * WebMCP Bridge — Node companion.
 *
 * Two faces:
 *  - MCP server over stdio (this is what Claude Code / Claude Desktop /
 *    any MCP client talks to).
 *  - WebSocket server on ws://127.0.0.1:8765 (localhost only) that the
 *    WebMCP Bridge Chrome extension connects OUT to.
 *
 * tools/list  <- tools the extension aggregated from open tabs' pages
 *                (each namespaced as tab_<tabId>__<toolName>).
 * tools/call  -> routed over the socket to the right tab; the page's own
 *                handler runs in page context; its result comes back as
 *                the MCP CallToolResult.
 *
 * Pairing: on startup the bridge generates a pairing token (or takes
 * WEBMCP_BRIDGE_TOKEN from the environment) and prints it to stderr.
 * Paste it into the extension popup. The extension must present it in
 * its hello message or the socket is closed — other local processes
 * cannot just connect and drive the user's browser pages.
 *
 * All diagnostics go to stderr; stdout carries MCP JSON-RPC only.
 */

import { randomUUID } from 'node:crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  ListToolsRequestSchema,
  CallToolRequestSchema
} from '@modelcontextprotocol/sdk/types.js';
import { WebSocketServer } from 'ws';

const PORT = 8765;
const HOST = '127.0.0.1';
const CALL_TIMEOUT_MS = 30_000;

const TOKEN = process.env.WEBMCP_BRIDGE_TOKEN || randomUUID();

const log = (...args) => console.error('[webmcp-bridge]', ...args);

/* ------------------------------------------------------------------ */
/* Extension connection state                                          */
/* ------------------------------------------------------------------ */

/** The single connected extension socket (prototype: one browser). */
let extSocket = null;
/** tabId -> { url, title, tools: [{name, description, inputSchema, annotations}] } */
const tabTools = new Map();
/** call id -> { resolve, reject, timer } */
const pendingCalls = new Map();

function aggregatedTools() {
  const out = [];
  for (const [tabId, entry] of tabTools) {
    for (const tool of entry.tools) {
      const origin = entry.url ? ` Origin: ${entry.url}.` : '';
      out.push({
        name: `tab_${tabId}__${tool.name}`,
        description:
          `${tool.description || tool.name}\n\n` +
          `[WebMCP Bridge] Runs in the page of tab ${tabId}` +
          (entry.title ? ` — "${entry.title}".` : '.') +
          `${origin} Input schema is the page's own; the result is whatever the page handler returns.`,
        inputSchema:
          tool.inputSchema && typeof tool.inputSchema === 'object'
            ? tool.inputSchema
            : { type: 'object', properties: {} },
        ...(tool.annotations && Object.keys(tool.annotations).length
          ? { annotations: tool.annotations }
          : {})
      });
    }
  }
  return out;
}

function noExtensionError() {
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text:
          'WebMCP Bridge: no browser extension is connected, so no page tools are available.\n' +
          'How to fix:\n' +
          '1. Start this bridge (it is running — you are talking to it).\n' +
          '2. In Chrome, open chrome://extensions, enable Developer mode, "Load unpacked", and select the extension/ folder of webmcp-bridge.\n' +
          '3. Click the extension icon and paste the pairing token the bridge printed on startup, then Save.\n' +
          '4. Open a page that registers WebMCP tools (e.g. https://aikitllc.github.io/nhtsa-edge-api/) and call tools/list again.'
      }
    ]
  };
}

function routeCall(tabId, toolName, args) {
  return new Promise((resolve, reject) => {
    if (!extSocket) {
      resolve(noExtensionError());
      return;
    }
    const id = randomUUID();
    const timer = setTimeout(() => {
      pendingCalls.delete(id);
      resolve({
        isError: true,
        content: [
          {
            type: 'text',
            text:
              `WebMCP Bridge: the page in tab ${tabId} did not answer tool "${toolName}" within ` +
              `${CALL_TIMEOUT_MS / 1000}s. Fix: make sure the tab is still open and not busy, then retry.`
          }
        ]
      });
    }, CALL_TIMEOUT_MS);
    pendingCalls.set(id, { resolve, timer });
    try {
      extSocket.send(
        JSON.stringify({ type: 'call_request', id, tabId, tool: toolName, arguments: args || {} })
      );
    } catch (err) {
      clearTimeout(timer);
      pendingCalls.delete(id);
      reject(err);
    }
  });
}

/* ------------------------------------------------------------------ */
/* WebSocket server (extension side)                                   */
/* ------------------------------------------------------------------ */

const wss = new WebSocketServer({ host: HOST, port: PORT });

wss.on('listening', () => {
  log(`listening for the extension on ws://${HOST}:${PORT}`);
  log(`pairing token: ${TOKEN}`);
  log('Paste the token into the extension popup to pair.');
});

wss.on('connection', (socket) => {
  let authed = false;

  socket.on('message', (data) => {
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      socket.close(1008, 'invalid JSON');
      return;
    }

    if (!authed) {
      if (msg.type === 'hello' && msg.token === TOKEN) {
        authed = true;
        extSocket = socket;
        socket.send(JSON.stringify({ type: 'hello_ok' }));
        log('extension connected and paired.');
      } else {
        socket.send(
          JSON.stringify({
            type: 'error',
            message:
              'WebMCP Bridge: pairing token missing or wrong. Copy the token printed by the bridge on startup into the extension popup.'
          })
        );
        socket.close(1008, 'bad pairing token');
      }
      return;
    }

    if (msg.type === 'tools_update') {
      tabTools.set(msg.tabId, {
        url: msg.url || '',
        title: msg.title || '',
        tools: Array.isArray(msg.tools) ? msg.tools : []
      });
      log(
        `tab ${msg.tabId}: ${tabTools.get(msg.tabId).tools.length} tool(s) — ` +
          tabTools
            .get(msg.tabId)
            .tools.map((t) => t.name)
            .join(', ')
      );
    } else if (msg.type === 'tab_closed') {
      tabTools.delete(msg.tabId);
      log(`tab ${msg.tabId} closed; tools removed.`);
    } else if (msg.type === 'call_result') {
      const pending = pendingCalls.get(msg.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      pendingCalls.delete(msg.id);
      if (msg.ok) {
        const result = msg.result;
        pending.resolve({
          content: [
            {
              type: 'text',
              text: typeof result === 'string' ? result : JSON.stringify(result)
            }
          ]
        });
      } else {
        pending.resolve({
          isError: true,
          content: [
            {
              type: 'text',
              text: `WebMCP Bridge: page handler error — ${msg.error || 'unknown error'}`
            }
          ]
        });
      }
    }
  });

  socket.on('close', () => {
    if (extSocket === socket) {
      extSocket = null;
      tabTools.clear();
      for (const [id, pending] of pendingCalls) {
        clearTimeout(pending.timer);
        pending.resolve({
          isError: true,
          content: [
            {
              type: 'text',
              text: 'WebMCP Bridge: the browser extension disconnected mid-call. Fix: check Chrome is running with the extension enabled, then retry.'
            }
          ]
        });
        pendingCalls.delete(id);
      }
      log('extension disconnected.');
    }
  });
});

/* ------------------------------------------------------------------ */
/* MCP server (stdio side)                                             */
/* ------------------------------------------------------------------ */

const mcp = new Server(
  { name: 'webmcp-bridge', version: '0.1.0' },
  { capabilities: { tools: {} } }
);

mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: aggregatedTools()
}));

mcp.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;

  if (!extSocket) return noExtensionError();

  const match = /^tab_(\d+)__(.+)$/.exec(name);
  if (!match) {
    const available = aggregatedTools().map((t) => t.name);
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text:
            `WebMCP Bridge: unknown tool "${name}". Expected a namespaced name tab_<tabId>__<tool>.\n` +
            `Currently available: ${available.length ? available.join(', ') : '(none — open a WebMCP page in Chrome)'}. ` +
            'Call tools/list to refresh.'
        }
      ]
    };
  }
  const tabId = Number(match[1]);
  const toolName = match[2];
  if (!tabTools.has(tabId)) {
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text:
            `WebMCP Bridge: tab ${tabId} has no registered tools (closed or navigated away). ` +
            'Call tools/list for the current set of tools.'
        }
      ]
    };
  }
  return routeCall(tabId, toolName, args);
});

await mcp.connect(new StdioServerTransport());
log('MCP server ready on stdio.');
