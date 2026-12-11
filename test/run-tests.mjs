#!/usr/bin/env node
/*
 * WebMCP Bridge — automated proof (no real Chrome needed).
 *
 *  1. Starts the real bridge (bridge/server.mjs) as a child process.
 *  2. Acts as an MCP client over the bridge's stdio:
 *       - BEFORE any extension connects: tools/list must be empty and a
 *         tools/call must return the instructive "no extension" error.
 *  3. Connects a SIMULATED extension over the same WebSocket protocol the
 *     real extension uses, registering a fake page (tab 42) with 2 tools
 *     (echo, add) whose handlers live in the simulator — exactly like the
 *     real flow, where handlers live in the page.
 *  4. Asserts tools/list now contains both namespaced tools, calls both,
 *     and asserts exact results. Measures call round-trip time.
 *  5. Asserts a wrong pairing token is rejected.
 *
 * Exit code 0 iff every assertion passes. Prints a summary.
 */

import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const bridgeDir = path.join(here, '..', 'bridge');
const require = createRequire(path.join(bridgeDir, 'package.json'));
const WebSocket = require('ws');

const TOKEN = 'test-token-webmcp-bridge';
const WS_URL = 'ws://127.0.0.1:8765';

let passed = 0;
let failed = 0;
const failures = [];

function check(label, cond, detail) {
  if (cond) {
    passed += 1;
    console.log(`  PASS  ${label}`);
  } else {
    failed += 1;
    failures.push(label);
    console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------- minimal MCP client over child stdio ---------------- */

class McpClient {
  constructor(child) {
    this.child = child;
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = '';
    child.stdout.on('data', (chunk) => {
      this.buffer += chunk.toString();
      let idx;
      while ((idx = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, idx).trim();
        this.buffer = this.buffer.slice(idx + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const { resolve } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          resolve(msg);
        }
      }
    });
  }

  request(method, params) {
    const id = this.nextId++;
    return new Promise((resolve) => {
      this.pending.set(id, { resolve });
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  notify(method, params) {
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }
}

/* ---------------- simulated extension + fake page ---------------- */

const fakePageHandlers = {
  echo: (args) => args.text,
  add: (args) => ({ sum: args.a + args.b })
};

function connectSimExtension(token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WS_URL);
    const timer = setTimeout(() => reject(new Error('sim connect timeout')), 5000);
    ws.on('open', () => {
      ws.send(JSON.stringify({ type: 'hello', role: 'extension', token }));
    });
    ws.on('message', (data) => {
      const msg = JSON.parse(data.toString());
      if (msg.type === 'hello_ok') {
        clearTimeout(timer);
        ws.send(
          JSON.stringify({
            type: 'tools_update',
            tabId: 42,
            url: 'https://example.test/fake-page',
            title: 'Fake WebMCP Page',
            tools: [
              {
                name: 'echo',
                description: 'Echoes input. Params: {text: string}. Returns: the same string.',
                inputSchema: {
                  type: 'object',
                  properties: { text: { type: 'string' } },
                  required: ['text']
                },
                annotations: { readOnlyHint: true }
              },
              {
                name: 'add',
                description: 'Adds two numbers. Params: {a: number, b: number}. Returns: {sum}.',
                inputSchema: {
                  type: 'object',
                  properties: { a: { type: 'number' }, b: { type: 'number' } },
                  required: ['a', 'b']
                },
                annotations: { readOnlyHint: true }
              }
            ]
          })
        );
        resolve(ws);
      } else if (msg.type === 'call_request') {
        const handler = fakePageHandlers[msg.tool];
        if (!handler) {
          ws.send(
            JSON.stringify({
              type: 'call_result',
              id: msg.id,
              ok: false,
              error: `fake page has no tool ${msg.tool}`
            })
          );
          return;
        }
        Promise.resolve()
          .then(() => handler(msg.arguments || {}))
          .then((result) =>
            ws.send(JSON.stringify({ type: 'call_result', id: msg.id, ok: true, result }))
          )
          .catch((err) =>
            ws.send(
              JSON.stringify({ type: 'call_result', id: msg.id, ok: false, error: String(err) })
            )
          );
      }
    });
    ws.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function tryWrongToken() {
  return new Promise((resolve) => {
    const ws = new WebSocket(WS_URL);
    let gotError = false;
    let closed = false;
    const done = () => resolve({ gotError, closed });
    ws.on('open', () => {
      ws.send(JSON.stringify({ type: 'hello', role: 'extension', token: 'wrong-token' }));
    });
    ws.on('message', (data) => {
      const msg = JSON.parse(data.toString());
      if (msg.type === 'error') gotError = true;
    });
    ws.on('close', () => {
      closed = true;
      done();
    });
    ws.on('error', () => {});
    setTimeout(done, 3000);
  });
}

/* ---------------- main ---------------- */

async function main() {
  console.log('== WebMCP Bridge test harness ==');

  const bridge = spawn('node', ['server.mjs'], {
    cwd: bridgeDir,
    env: { ...process.env, WEBMCP_BRIDGE_TOKEN: TOKEN },
    stdio: ['pipe', 'pipe', 'pipe']
  });
  let bridgeErr = '';
  bridge.stderr.on('data', (c) => {
    bridgeErr += c.toString();
  });

  const cleanup = () => {
    try {
      bridge.kill('SIGKILL');
    } catch {}
  };
  process.on('exit', cleanup);

  // Wait for the bridge to print its listening line.
  const t0 = Date.now();
  while (!bridgeErr.includes('listening for the extension')) {
    if (Date.now() - t0 > 10000) throw new Error('bridge did not start: ' + bridgeErr);
    await sleep(50);
  }
  check('bridge starts and listens on ws://127.0.0.1:8765', true);

  const mcp = new McpClient(bridge);

  const init = await mcp.request('initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'webmcp-bridge-test', version: '0.1.0' }
  });
  check(
    'MCP initialize returns serverInfo webmcp-bridge',
    !!(init.result && init.result.serverInfo && init.result.serverInfo.name === 'webmcp-bridge'),
    JSON.stringify(init).slice(0, 200)
  );
  mcp.notify('notifications/initialized', {});

  /* --- not-connected error path --- */
  console.log('-- not-connected path --');
  const list0 = await mcp.request('tools/list', {});
  check(
    'tools/list is empty before extension connects',
    !!(list0.result && Array.isArray(list0.result.tools) && list0.result.tools.length === 0),
    JSON.stringify(list0.result)
  );
  const call0 = await mcp.request('tools/call', {
    name: 'tab_42__echo',
    arguments: { text: 'x' }
  });
  const call0Text =
    call0.result && call0.result.content && call0.result.content[0]
      ? call0.result.content[0].text
      : '';
  check(
    'tools/call before connect returns isError',
    !!(call0.result && call0.result.isError === true),
    JSON.stringify(call0.result).slice(0, 200)
  );
  check(
    'not-connected error is instructive (mentions extension + Load unpacked)',
    /extension/i.test(call0Text) && /Load unpacked/i.test(call0Text),
    call0Text.slice(0, 200)
  );

  /* --- simulated extension connects --- */
  console.log('-- simulated extension + fake page --');
  const sim = await connectSimExtension(TOKEN);
  check('simulated extension pairs with correct token (hello_ok)', true);
  await sleep(150); // let tools_update land

  const list1 = await mcp.request('tools/list', {});
  const names = (list1.result.tools || []).map((t) => t.name);
  check(
    'tools/list contains tab_42__echo and tab_42__add',
    names.includes('tab_42__echo') && names.includes('tab_42__add'),
    names.join(', ')
  );
  check('tools/list contains exactly 2 tools', names.length === 2, `got ${names.length}`);
  const echoTool = list1.result.tools.find((t) => t.name === 'tab_42__echo');
  check(
    'page annotations pass through (readOnlyHint on echo)',
    !!(echoTool && echoTool.annotations && echoTool.annotations.readOnlyHint === true)
  );

  /* --- calls with exact-result assertions + timing --- */
  console.log('-- tool calls --');
  const callStart1 = Date.now();
  const echoRes = await mcp.request('tools/call', {
    name: 'tab_42__echo',
    arguments: { text: 'hello-webmcp' }
  });
  const echoMs = Date.now() - callStart1;
  const echoText =
    echoRes.result && echoRes.result.content && echoRes.result.content[0]
      ? echoRes.result.content[0].text
      : '';
  check('echo call is not an error', !(echoRes.result && echoRes.result.isError));
  check('echo returns exact result "hello-webmcp"', echoText === 'hello-webmcp', echoText);

  const callStart2 = Date.now();
  const addRes = await mcp.request('tools/call', {
    name: 'tab_42__add',
    arguments: { a: 2, b: 3 }
  });
  const addMs = Date.now() - callStart2;
  const addText =
    addRes.result && addRes.result.content && addRes.result.content[0]
      ? addRes.result.content[0].text
      : '';
  let addParsed = null;
  try {
    addParsed = JSON.parse(addText);
  } catch {}
  check(
    'add returns exact result {sum: 5}',
    !!(addParsed && addParsed.sum === 5),
    addText
  );

  /* --- unknown tool error --- */
  const badRes = await mcp.request('tools/call', { name: 'nope', arguments: {} });
  const badText =
    badRes.result && badRes.result.content && badRes.result.content[0]
      ? badRes.result.content[0].text
      : '';
  check(
    'unknown tool returns instructive error listing available tools',
    !!(badRes.result && badRes.result.isError) && badText.includes('tab_42__echo'),
    badText.slice(0, 200)
  );

  /* --- wrong pairing token rejected --- */
  console.log('-- pairing security --');
  const wrong = await tryWrongToken();
  check(
    'wrong pairing token is rejected (error message + socket closed)',
    wrong.gotError && wrong.closed,
    JSON.stringify(wrong)
  );

  sim.close();
  cleanup();

  console.log('');
  console.log(`Round-trip: echo ${echoMs} ms, add ${addMs} ms (MCP stdio -> bridge -> WS -> page handler -> back).`);
  console.log(`SUMMARY: ${passed} passed, ${failed} failed, ${passed + failed} total.`);
  if (failures.length) console.log('Failed assertions: ' + failures.join(' | '));
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('HARNESS ERROR:', err);
  process.exit(2);
});
