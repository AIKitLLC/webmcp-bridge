#!/usr/bin/env node
/*
 * WebMCP Bridge — REAL-BROWSER end-to-end test.
 *
 * Proves the in-browser path the simulated harness (test/run-tests.mjs)
 * could not:
 *
 *   MCP client (this script, stdio)
 *     -> real bridge (bridge/server.mjs, WEBMCP_BRIDGE_TOKEN=e2e-test-token)
 *     -> WebSocket -> REAL extension hub in REAL Chrome (Puppeteer,
 *        Chrome for Testing, extension loaded via CDP
 *        Extensions.loadUnpacked)
 *     -> content script -> page-bridge -> page handler
 *     -> the LIVE NHTSA demo page's own WebMCP tools + WASM engine
 *        (https://aikitllc.github.io/nhtsa-edge-api/)
 *
 * Read-only tools only. compare_with_live is listed but NEVER called
 * (it makes live network fetches by design).
 *
 * Environment notes (this sandbox), all verified empirically — see
 * e2e/RESULTS.md "Workarounds" and e2e/debug-launch.mjs:
 *  - All egress goes through an authenticated MITM egress proxy named
 *    by the *_proxy env vars. Chromium cannot answer its 407, so
 *    Chrome points at a local unauthenticated relay (local-proxy.mjs)
 *    that chains upstream with the auth header injected. The MITM CA
 *    is not in Chrome's root store, hence --ignore-certificate-errors
 *    (local harness only). Loopback is proxy-bypassed so the
 *    extension's ws://127.0.0.1:8765 stays direct.
 *  - Puppeteer passes --disable-extensions by default, which silently
 *    disables every extension; the harness launches with
 *    ignoreDefaultArgs: ['--disable-extensions'] and installs the
 *    extension via --load-extension + CDP Extensions.loadUnpacked.
 *  - Credentials come from the environment at runtime; they are never
 *    printed or written to disk.
 *
 * Writes e2e/RESULTS.md with the measured numbers. Exit 0 iff all
 * assertions pass.
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer';
import { startRelayProxy, upstreamFromEnv } from './local-proxy.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(here, '..');
const bridgeDir = path.join(repoRoot, 'bridge');
const extensionDir = path.join(repoRoot, 'extension');

const TOKEN = 'e2e-test-token';
const PAGE_URL = 'https://aikitllc.github.io/nhtsa-edge-api/';
const VIN = '5YJ3E1EA7KF317000';
const EXPECTED_TOOLS = [
  'decode_vin_full',
  'decode_lookups',
  'lookup_wmi',
  'models_for_make',
  'get_benchmarks',
  'compare_with_live'
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

/* Unpacked-extension id: first 32 hex chars of sha256(absolute path),
 * each nibble mapped 0..f -> a..p. Deterministic for a given path. */
function extensionIdFromPath(absPath) {
  const hex = createHash('sha256').update(absPath).digest('hex').slice(0, 32);
  return hex
    .split('')
    .map((c) => String.fromCharCode(97 + parseInt(c, 16)))
    .join('');
}

/* ---------------- minimal MCP client over child stdio ---------------- */
/* (same pattern as test/run-tests.mjs, plus a per-request timeout)      */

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

  request(method, params, timeoutMs = 45000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request ${method} timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        }
      });
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  notify(method, params) {
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }
}

function resultText(res) {
  if (res && res.result && Array.isArray(res.result.content) && res.result.content[0]) {
    return res.result.content[0].text || '';
  }
  return '';
}

/* ---------------- main ---------------- */

async function main() {
  const startedAt = new Date();
  console.log('== WebMCP Bridge REAL-BROWSER E2E ==');
  console.log(`Started: ${startedAt.toISOString()}`);

  const expectedExtId = extensionIdFromPath(extensionDir);
  const report = {
    startedAt: startedAt.toISOString(),
    chromeVersion: '(unknown)',
    puppeteerVersion: '(unknown)',
    headlessMode: process.env.E2E_HEADFUL === '1' ? 'headful (xvfb)' : 'new headless',
    extensionId: expectedExtId,
    extensionLoadRoute: '(none)',
    tokenRoute: '(none)',
    toolsSeen: [],
    toolsFirstSeenMs: null,
    calls: [],
    diagnostics: {}
  };
  try {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(here, 'node_modules', 'puppeteer', 'package.json'), 'utf8')
    );
    report.puppeteerVersion = pkg.version;
  } catch {}

  /* ---- 0. local relay proxy (sandbox egress) ---- */
  const upstream = upstreamFromEnv();
  let relay = null;
  if (upstream) {
    relay = await startRelayProxy(upstream, 18080);
    console.log('  relay proxy up on 127.0.0.1:18080 (chaining to sandbox egress proxy)');
  }
  report.proxyUsed = upstream
    ? 'local relay 127.0.0.1:18080 -> authenticated sandbox egress proxy (env)'
    : 'none';

  /* ---- 1. spawn the real bridge as an MCP stdio server ---- */
  console.log('-- bridge --');
  const bridge = spawn('node', ['server.mjs'], {
    cwd: bridgeDir,
    env: { ...process.env, WEBMCP_BRIDGE_TOKEN: TOKEN },
    stdio: ['pipe', 'pipe', 'pipe']
  });
  let bridgeErr = '';
  bridge.stderr.on('data', (c) => {
    bridgeErr += c.toString();
  });
  const cleanupBridge = () => {
    try {
      bridge.kill('SIGKILL');
    } catch {}
  };
  process.on('exit', cleanupBridge);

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
    clientInfo: { name: 'webmcp-bridge-e2e', version: '0.1.0' }
  });
  check(
    'MCP initialize returns serverInfo webmcp-bridge',
    !!(init.result && init.result.serverInfo && init.result.serverInfo.name === 'webmcp-bridge')
  );
  mcp.notify('notifications/initialized', {});

  /* ---- 2. launch real Chrome; install the extension via CDP ---- */
  console.log('-- chrome --');
  const headful = process.env.E2E_HEADFUL === '1';
  const launchArgs = [
    `--load-extension=${extensionDir}`, // ignored by Chrome 159; kept for older builds
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--disable-dev-shm-usage',
    '--no-first-run',
    '--no-default-browser-check',
    '--ignore-certificate-errors', // sandbox MITM CA is not in Chrome's root store
    '--window-size=1280,900'
  ];
  if (upstream) {
    launchArgs.push('--proxy-server=http://127.0.0.1:18080');
    launchArgs.push('--proxy-bypass-list=127.0.0.1;localhost');
  }
  const browser = await puppeteer.launch({
    headless: headful ? false : true,
    ignoreDefaultArgs: ['--disable-extensions'],
    args: launchArgs
  });
  report.chromeVersion = await browser.version();
  console.log(
    `  Chrome: ${report.chromeVersion} (puppeteer ${report.puppeteerVersion}, ${report.headlessMode})`
  );
  check('Chrome launches', !!browser);

  let extId = expectedExtId;
  try {
    const session = await browser.target().createCDPSession();
    const res = await session.send('Extensions.loadUnpacked', { path: extensionDir });
    if (res && res.id) {
      extId = res.id;
      report.extensionId = res.id;
      report.extensionLoadRoute = 'CDP Extensions.loadUnpacked';
    }
    await session.detach().catch(() => {});
  } catch (err) {
    report.diagnostics.loadUnpackedError = String(err).slice(0, 300);
    report.extensionLoadRoute = '--load-extension flag (loadUnpacked failed)';
  }
  console.log(`  extension id: ${extId} (via ${report.extensionLoadRoute})`);
  check(
    'extension installed (CDP Extensions.loadUnpacked returned its id)',
    report.extensionLoadRoute.startsWith('CDP'),
    report.diagnostics.loadUnpackedError || ''
  );

  const cleanupBrowser = async () => {
    try {
      await Promise.race([browser.close(), sleep(10000)]);
    } catch {}
    try {
      const proc = browser.process();
      if (proc) proc.kill('SIGKILL');
    } catch {}
  };

  /* ---- 3. open the live page (its content scripts wake the SW) ---- */
  console.log('-- live page --');
  const page = await browser.newPage();
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      (report.diagnostics.pageConsoleErrors ||= []).push(msg.text().slice(0, 300));
    }
  });
  page.on('pageerror', (err) => {
    (report.diagnostics.pageErrors ||= []).push(String(err).slice(0, 300));
  });
  const navStart = Date.now();
  page
    .goto(PAGE_URL, { waitUntil: 'domcontentloaded', timeout: 120000 })
    .then(() => {
      report.diagnostics.domContentLoadedMs = Date.now() - navStart;
    })
    .catch((err) => {
      report.diagnostics.gotoError = String(err).slice(0, 300);
    });

  /* ---- 4. pair the extension with the bridge ---- */
  console.log('-- extension pairing --');
  const pairedYet = () => bridgeErr.includes('extension connected and paired');

  // Route A: find the service worker target; set storage in its context.
  let swWorker = null;
  let swTarget = null;
  const swDeadline = Date.now() + 45000;
  while (Date.now() < swDeadline && !swWorker && !pairedYet()) {
    const targets = browser.targets();
    swTarget =
      targets.find(
        (t) =>
          t.type() === 'service_worker' &&
          t.url().startsWith('chrome-extension://') &&
          t.url().includes('background.js')
      ) || null;
    if (swTarget) {
      try {
        swWorker = await swTarget.worker();
      } catch {
        swWorker = null;
      }
    }
    if (!swWorker) await sleep(500);
  }
  report.diagnostics.swUrl = swTarget ? swTarget.url() : null;
  console.log(`  service worker target: ${swTarget ? swTarget.url() : '(not surfaced)'}`);

  if (swWorker) {
    await swWorker.evaluate((token) => chrome.storage.local.set({ bridgeToken: token }), TOKEN);
    report.tokenRoute = 'chrome.storage.local.set in service-worker context';
    const keepalive = setInterval(() => {
      swWorker.evaluate(() => Date.now()).catch(() => {});
    }, 20000);
    keepalive.unref?.();
    report.diagnostics.keepalive = 'worker.evaluate every 20s';
    const aDeadline = Date.now() + 15000;
    while (Date.now() < aDeadline && !pairedYet()) await sleep(250);
  }

  // Route B (fallback): open the extension popup page (an extension
  // context with chrome.storage access) and write the token there.
  if (!pairedYet()) {
    console.log('  Route A did not pair; trying popup-page storage route…');
    try {
      const popupPage = await browser.newPage();
      await popupPage.goto(`chrome-extension://${extId}/popup.html`, {
        waitUntil: 'domcontentloaded',
        timeout: 30000
      });
      await popupPage.evaluate(
        (token) => chrome.storage.local.set({ bridgeToken: token }),
        TOKEN
      );
      // Nudge the hub: popup.js already sent popup_status on load (which
      // wakes the SW); also send set_token so the hub reconnects at once
      // with the fresh token instead of waiting for its 2 s loop.
      await popupPage.evaluate(
        (token) =>
          new Promise((resolve) => {
            chrome.runtime.sendMessage({ type: 'set_token', token }, () => resolve(true));
            setTimeout(() => resolve(false), 5000);
          }),
        TOKEN
      );
      report.tokenRoute = 'popup page chrome.storage.local.set + set_token message';
      const bDeadline = Date.now() + 30000;
      while (Date.now() < bDeadline && !pairedYet()) await sleep(250);
      await popupPage.close().catch(() => {});
    } catch (err) {
      report.diagnostics.popupRouteError = String(err).slice(0, 300);
    }
  }

  check('extension hub paired with the bridge (hello_ok)', pairedYet(), bridgeErr.slice(-300));
  console.log(`  token route: ${report.tokenRoute}`);

  /* ---- 5. poll tools/list until the page's WebMCP tools appear ---- */
  console.log('-- tools/list polling --');
  const pollDeadline = Date.now() + 75000;
  let lastNames = [];
  while (Date.now() < pollDeadline) {
    const list = await mcp.request('tools/list', {}).catch(() => null);
    const tools = (list && list.result && list.result.tools) || [];
    lastNames = tools.map((t) => t.name);
    const baseNames = lastNames.map((n) => n.replace(/^tab_\d+__/, ''));
    if (baseNames.length > 0 && report.toolsFirstSeenMs === null) {
      report.toolsFirstSeenMs = Date.now() - navStart;
      console.log(`  first tools visible after ${report.toolsFirstSeenMs} ms: ${lastNames.join(', ')}`);
    }
    if (EXPECTED_TOOLS.every((name) => baseNames.includes(name))) break;
    await sleep(1000);
  }
  const baseSeen = lastNames.map((n) => n.replace(/^tab_\d+__/, ''));
  report.toolsSeen = lastNames;
  const foundExpected = EXPECTED_TOOLS.filter((n) => baseSeen.includes(n));
  const missing = EXPECTED_TOOLS.filter((n) => !baseSeen.includes(n));
  console.log(`  tools discovered: ${foundExpected.length}/6 — ${lastNames.join(', ') || '(none)'}`);
  if (missing.length) console.log(`  missing: ${missing.join(', ')}`);
  check(
    `all 6 live-page WebMCP tools appear in MCP tools/list (${foundExpected.length}/6)`,
    missing.length === 0,
    missing.length ? `missing: ${missing.join(', ')}` : ''
  );

  const namespaced = (base) => lastNames.find((n) => n.replace(/^tab_\d+__/, '') === base);

  // Page-side diagnostics (best effort).
  try {
    report.diagnostics.pageBridge = await page.evaluate(() => ({
      installed: !!window.__webmcpBridgePageInstalled,
      hasDocumentModelContext: typeof document !== 'undefined' && 'modelContext' in document,
      hasNavigatorModelContext: 'modelContext' in navigator,
      readyState: document.readyState,
      title: document.title
    }));
  } catch (err) {
    report.diagnostics.pageBridge = { error: String(err).slice(0, 200) };
  }

  /* ---- 6. call read-only tools through the full chain ---- */
  console.log('-- tool calls (full chain) --');

  async function timedCall(baseName, args) {
    const fullName = namespaced(baseName);
    if (!fullName) {
      return { baseName, args, skipped: 'tool not in tools/list' };
    }
    const start = Date.now();
    const res = await mcp.request('tools/call', { name: fullName, arguments: args }, 60000);
    const ms = Date.now() - start;
    const text = resultText(res);
    const entry = {
      baseName,
      fullName,
      args,
      ms,
      isError: !!(res.result && res.result.isError),
      text
    };
    report.calls.push(entry);
    console.log(`  ${baseName} -> ${ms} ms, isError=${entry.isError}, ${text.length} chars`);
    return entry;
  }

  // decode_vin_full — the tool that selects model + model year.
  const vinCall = await timedCall('decode_vin_full', { vin: VIN });
  if (!vinCall.skipped) {
    check('decode_vin_full call is not an error', !vinCall.isError, vinCall.text.slice(0, 200));
    check('decode_vin_full result mentions Tesla', /tesla/i.test(vinCall.text), vinCall.text.slice(0, 300));
    check('decode_vin_full result mentions Model 3', /model 3/i.test(vinCall.text), vinCall.text.slice(0, 300));
    check('decode_vin_full result mentions model year 2019', /2019/.test(vinCall.text), vinCall.text.slice(0, 300));
  } else {
    check('decode_vin_full was callable', false, vinCall.skipped);
  }

  // lookup_wmi — 5YJ is Tesla's WMI.
  const wmiCall = await timedCall('lookup_wmi', { wmi: '5YJ' });
  if (!wmiCall.skipped) {
    check('lookup_wmi call is not an error', !wmiCall.isError, wmiCall.text.slice(0, 200));
    check('lookup_wmi(5YJ) result mentions Tesla', /tesla/i.test(wmiCall.text), wmiCall.text.slice(0, 300));
  } else {
    check('lookup_wmi was callable', false, wmiCall.skipped);
  }

  // models_for_make — takes the make NAME per the live schema (Honda, not id 474).
  const hondaCall = await timedCall('models_for_make', { make: 'Honda' });
  if (!hondaCall.skipped) {
    check('models_for_make call is not an error', !hondaCall.isError, hondaCall.text.slice(0, 200));
    check(
      'models_for_make(Honda) returns Honda models (Accord/Civic or model_count 361)',
      /accord|civic/i.test(hondaCall.text) || /361/.test(hondaCall.text),
      hondaCall.text.slice(0, 300)
    );
  } else {
    check('models_for_make was callable', false, hondaCall.skipped);
  }

  check(
    'compare_with_live listed but NOT called (read-only scope)',
    !!namespaced('compare_with_live') && !report.calls.some((c) => c.baseName === 'compare_with_live')
  );

  /* ---- teardown + report ---- */
  await cleanupBrowser();
  cleanupBridge();
  if (relay) relay.close();

  const overall = failed === 0 ? 'PASS' : 'FAIL';
  console.log('');
  console.log(`SUMMARY: ${passed} passed, ${failed} failed. OVERALL: ${overall}`);
  if (failures.length) console.log('Failed assertions: ' + failures.join(' | '));
  for (const c of report.calls) {
    console.log(`Round-trip: ${c.baseName} ${c.ms} ms`);
  }

  writeResults(report, { passed, failed, overall, failures, foundExpected, missing });
  process.exit(failed === 0 ? 0 : 1);
}

function writeResults(report, summary) {
  const lines = [];
  lines.push('# WebMCP Bridge — real-browser E2E results');
  lines.push('');
  lines.push(`- Date: ${report.startedAt}`);
  lines.push(`- Overall: **${summary.overall}** (${summary.passed} passed, ${summary.failed} failed)`);
  lines.push(`- Browser: ${report.chromeVersion}`);
  lines.push(`- Puppeteer: ${report.puppeteerVersion}`);
  lines.push(`- Launch mode: ${report.headlessMode} (Chrome for Testing via puppeteer)`);
  lines.push(`- Proxy: ${report.proxyUsed}`);
  lines.push(`- Page under test: ${PAGE_URL} (live)`);
  lines.push(`- Extension id: ${report.extensionId} (installed via ${report.extensionLoadRoute})`);
  lines.push(`- Pairing token set via: ${report.tokenRoute}`);
  lines.push(`- Bridge: bridge/server.mjs with WEBMCP_BRIDGE_TOKEN=e2e-test-token (MCP over stdio)`);
  lines.push('');
  lines.push('## Tools discovered');
  lines.push('');
  lines.push(
    `${summary.foundExpected.length}/6 expected tools appeared in MCP \`tools/list\`` +
      (report.toolsFirstSeenMs !== null
        ? `; first tools visible ${report.toolsFirstSeenMs} ms after navigation start.`
        : '.')
  );
  lines.push('');
  for (const name of report.toolsSeen) lines.push(`- \`${name}\``);
  if (summary.missing.length) {
    lines.push('');
    lines.push(`Missing: ${summary.missing.join(', ')}`);
  }
  lines.push('');
  lines.push('## Tool calls (MCP client → bridge → WebSocket → extension hub → content script → page handler → WASM engine)');
  lines.push('');
  for (const c of report.calls) {
    lines.push(`### \`${c.baseName}\` (as \`${c.fullName}\`)`);
    lines.push('');
    lines.push(`- Arguments: \`${JSON.stringify(c.args)}\``);
    lines.push(`- Round-trip: **${c.ms} ms**`);
    lines.push(`- isError: ${c.isError}`);
    lines.push('- Result excerpt:');
    lines.push('');
    lines.push('```');
    lines.push(c.text.slice(0, 600));
    lines.push('```');
    lines.push('');
  }
  lines.push('`compare_with_live` was listed but intentionally NOT called (it fetches live network data; this run is read-only/offline-path only).');
  lines.push('');
  lines.push('## Assertions');
  lines.push('');
  lines.push(`- Passed: ${summary.passed}`);
  lines.push(`- Failed: ${summary.failed}`);
  if (summary.failures.length) {
    lines.push('');
    lines.push('Failed assertions:');
    for (const f of summary.failures) lines.push(`- ${f}`);
    lines.push('');
  }
  lines.push('## Diagnostics');
  lines.push('');
  lines.push('```json');
  lines.push(JSON.stringify(report.diagnostics, null, 2).slice(0, 2000));
  lines.push('```');
  lines.push('');
  lines.push('## Workarounds / notes');
  lines.push('');
  lines.push('- **Extension install:** Puppeteer launches Chrome with `--disable-extensions` in its default args, which silently disables ALL extensions (both `--load-extension` and CDP `Extensions.loadUnpacked` appear to "work" — loadUnpacked even returns the extension id — yet no service worker starts, no content scripts run, and extension pages are `ERR_BLOCKED_BY_CLIENT`). The fix is one launch option: `ignoreDefaultArgs: [\'--disable-extensions\']`. With it, the service-worker target appears, content scripts run on the page, and the page-bridge polyfill installs (`document.modelContext` present). The extension is additionally installed via CDP `Extensions.loadUnpacked`, which returned the deterministic sha256-of-path id, matching the locally computed value.');
  lines.push('- **Proxy:** this sandbox routes all egress through an authenticated MITM HTTP proxy (named by the `*_proxy` env vars). Chromium picked the proxy up from the environment but could not answer its 407 challenge (`net::ERR_TUNNEL_CONNECTION_FAILED`), and `page.authenticate` did not fix proxy auth. The harness therefore runs a local unauthenticated relay (`e2e/local-proxy.mjs`) that chains to the egress proxy with the `Proxy-Authorization` header injected; Chrome uses `--proxy-server=http://127.0.0.1:18080` with `--proxy-bypass-list=127.0.0.1;localhost` so the extension → bridge WebSocket stays direct. Credentials come from the environment at runtime and are never written to disk.');
  lines.push('- **Certificates:** the egress proxy MITMs TLS with a CA that is not in Chrome\'s root store, so the harness launches Chrome with `--ignore-certificate-errors` (local test only).');
  lines.push('- **Pairing token:** set either by evaluating `chrome.storage.local.set({bridgeToken})` in the extension service-worker context (Route A) or, if the SW target is not surfaced by Puppeteer, from the extension popup page (Route B: `chrome.storage.local.set` + the hub\'s own `set_token` message). The route that worked is recorded above; afterwards the hub\'s built-in 2 s reconnect loop pairs with the bridge.');
  lines.push('- A 20 s `worker.evaluate` keepalive was used (when the SW worker handle was available) so the MV3 service worker would not idle-terminate mid-run.');
  lines.push('- **Bug found by this E2E (and fixed):** tool calls initially failed in ~2–10 ms with "The message port closed before a response was received." Root cause: `background.js` passes a response callback to `chrome.tabs.sendMessage` to detect a missing content script, but `content.js` never called `sendResponse` (results return asynchronously by design) — so Chrome reported that lastError on EVERY delivered call and the hub aborted it. Fix: `content.js` now acknowledges `call_request`/`list_request` synchronously with `sendResponse({accepted:true})`; the real result still arrives as the separate async `call_result` message. The simulated harness could never catch this — it simulated the extension and never ran the real messaging path.');
  lines.push('- `models_for_make` takes the make NAME ("Honda") per the live page schema — not the vPIC make id (474).');
  lines.push('- Chrome launch flags: `--no-sandbox --disable-setuid-sandbox --disable-dev-shm-usage` (VM environment).');
  fs.writeFileSync(path.join(here, 'RESULTS.md'), lines.join('\n') + '\n');
  console.log('Wrote e2e/RESULTS.md');
}

main().catch((err) => {
  console.error('E2E ERROR:', err);
  process.exit(2);
});
