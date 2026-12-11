# WebMCP Bridge — prototype

**WHY.** Web pages are starting to register real tools for AI agents via WebMCP
(`document.modelContext.registerTool(...)` — e.g. the NHTSA demo at
<https://aikitllc.github.io/nhtsa-edge-api/> registers 6: `decode_vin_full`,
`decode_lookups`, `lookup_wmi`, `models_for_make`, `get_benchmarks`,
`compare_with_live`). But today only the browser's own built-in agent can see
those tools. External MCP clients (Claude Code, Claude Desktop, Studio-style
clients) cannot. WebMCP Bridge closes that gap with the MCP-B pattern: a Chrome
extension acts as a hub inside the browser, and a small Node companion
translates between the browser and the MCP protocol. Any MCP client can then
discover and call the tools a page registered — with the page's own handler
doing the work, in the page's own context.

**Measured proof (automated harness, this sandbox, 2026-12-11): 14/14 assertions PASS.**

- Bridge boots, MCP `initialize` answers as `webmcp-bridge`.
- Not-connected path: `tools/list` = empty; `tools/call` returns an instructive
  error (what's wrong + the exact fix steps).
- Simulated extension + fake page (tab 42, tools `echo` + `add`):
  `tools/list` returns exactly the 2 namespaced tools (`tab_42__echo`,
  `tab_42__add`); page annotations pass through (`readOnlyHint` verified).
- Exact results: `echo("hello-webmcp")` → `"hello-webmcp"`; `add(2, 3)` → `{"sum": 5}`.
- Unknown tool → instructive error listing the available tools.
- Wrong pairing token → rejected with an error message and a closed socket.
- Call round-trip (MCP stdio → bridge → WebSocket → page handler → back),
  loopback in the test harness: **echo 3 ms, add 2 ms**.
- `extension/manifest.json` parses as JSON; every JS file passes `node --check`.

Reproduce: `node test/run-tests.mjs` (exit 0 = all pass).

### E2E (real Chrome, live NHTSA page)

**Real-browser end-to-end (Puppeteer + Chrome for Testing, live page,
2026-12-11): 15/15 assertions PASS.** Full results: `e2e/RESULTS.md`;
reproduce with `node e2e/run-e2e.mjs`.

- Browser: **Chrome/159.0.8154.59** (Chrome for Testing via puppeteer
  26.1.0, new headless). Extension installed via `--load-extension` +
  CDP `Extensions.loadUnpacked`; pairing token set by evaluating
  `chrome.storage.local.set({bridgeToken})` in the service-worker
  context; the hub then paired with the bridge on its own reconnect loop.
- **Tools discovered: 6/6.** All six tools the live page registers
  appeared in MCP `tools/list`, namespaced per tab
  (`tab_<id>__decode_vin_full`, `__decode_lookups`, `__lookup_wmi`,
  `__models_for_make`, `__get_benchmarks`, `__compare_with_live`).
  First tools visible ~29 s after navigation start (the page loads its
  ~8.9 MB snapshot + WASM before registering; a second run measured
  ~57 s — page-side load time, not bridge latency).
- **Calls through the full chain** (MCP stdio → bridge → WebSocket →
  extension hub → content script → page handler → WASM engine), each
  asserted against ground truth:
  - `decode_vin_full` for VIN `5YJ3E1EA7KF317000` → **1,695 ms**;
    result contains Tesla / Model 3 / model year 2019 (the full decode
    fetches that VIN's pattern shards on first use, hence slower).
  - `lookup_wmi` for `5YJ` → **6 ms**; manufacturer "TESLA, INC.",
    make Tesla.
  - `models_for_make` for `Honda` → **7 ms**; `model_count` 361,
    Accord/Civic present. (The live schema takes the make *name*, not
    the vPIC make id.)
  - `compare_with_live` was listed but intentionally not called
    (read-only run; it fetches live network data by design).
- **Bug this E2E caught (and fixed):** calls initially failed in
  ~2–10 ms with "The message port closed before a response was
  received" — `background.js` passes a response callback to
  `chrome.tabs.sendMessage`, but `content.js` never called
  `sendResponse` (results return asynchronously by design), so Chrome
  set `lastError` on every delivered call and the hub aborted it.
  `content.js` now acknowledges synchronously
  (`sendResponse({accepted: true})`); the simulated harness could
  never catch this because it never ran the real messaging path.
  Harness still 14/14 after the fix.
- Sandbox-only workarounds (not product behaviour): Puppeteer's
  default `--disable-extensions` arg must be dropped
  (`ignoreDefaultArgs`) or no extension ever starts; this sandbox's
  authenticated MITM egress proxy is reached via a local relay
  (`e2e/local-proxy.mjs`) plus `--ignore-certificate-errors`. Details
  in `e2e/RESULTS.md`.

## WHAT

```
                        ws://127.0.0.1:8765 (pairing token)
  ┌──────────────────┐  WebSocket   ┌────────────────────┐   stdio    ┌──────────────┐
  │ Chrome extension │ ───────────► │ Node bridge        │ ─────────► │ MCP client   │
  │ (MV3)            │ ◄─────────── │ bridge/server.mjs  │ ◄───────── │ Claude Code… │
  │                  │  call_request│ MCP server (stdio) │ tools/call │              │
  │ background = hub │  call_result │ + WS server        │            │              │
  └───────┬──────────┘              └────────────────────┘            └──────────────┘
          │ chrome.runtime / tabs messaging
  ┌───────┴──────────┐
  │ content script   │  window.postMessage, channel "webmcp-bridge/v1"
  │ (ISOLATED world) │
  └───────┬──────────┘
          │ window.postMessage
  ┌───────┴──────────┐
  │ page-bridge.js   │  wraps native modelContext.registerTool if present,
  │ (MAIN world)     │  else installs a minimal polyfill registry.
  │ page's handlers  │  Handlers stay in the page; only metadata and
  │ stay here        │  explicit call results ever leave the tab.
  └──────────────────┘
```

Components:

- `extension/` — MV3 extension.
  - `page-bridge.js` (MAIN world, `document_start`): wraps native
    `document.modelContext` / `navigator.modelContext` `registerTool` if the
    browser has one (registrations are mirrored, then called through); if
    neither exists, installs a minimal polyfill registry so feature-detecting
    pages can register into it. Keeps the per-page tool registry and executes
    call requests against the page's own handlers.
  - `content.js` (ISOLATED world): relays between the page and the background
    worker over a namespaced `postMessage` channel. Forwards nothing else.
  - `background.js` (service worker = hub): aggregates tools per tab, keeps
    the registry current as tabs navigate/close, maintains the outbound
    WebSocket to the bridge with auto-reconnect, routes calls to tabs.
  - `popup.html` / `popup.js`: connection status, pairing-token entry, and the
    list of discovered tools per tab.
- `bridge/` — Node ≥ 18 companion (`@modelcontextprotocol/sdk` MCP server over
  stdio + `ws` socket server, localhost only). Tools are namespaced
  `tab_<tabId>__<toolName>`; descriptions carry the page's own 3-part
  description plus routing context (tab, title, origin); page annotations pass
  through; every failure mode returns an instructive error (what's wrong +
  what's expected + the next step).
- `test/run-tests.mjs` — the harness behind the numbers above. It starts the
  real bridge, simulates an extension over the same WebSocket protocol with a
  fake page (echo + add), connects as an MCP client over stdio, and asserts
  list/call/error behaviour exactly.

Security posture:

- The bridge binds **127.0.0.1 only**. A **pairing token** (generated per
  bridge start, printed to the bridge console, or set via
  `WEBMCP_BRIDGE_TOKEN`) must be presented by the extension before anything
  else is accepted — other local processes cannot just connect.
- A tool runs **only** when an MCP client explicitly calls it. Nothing is
  scraped: the extension never reads page content; the only payloads that
  leave the browser are tool metadata the page chose to register and results
  the page's own handler returned for a call.
- Extension permissions are minimal for the job: `activeTab`, `scripting`,
  `storage` (token only), `tabs` (tab lifecycle/metadata), host access for
  the two content scripts. No `webRequest`, no history, no cookies.

## HOW

### 1. Start the bridge

```bash
cd bridge
npm install
node server.mjs
# stderr prints: pairing token: <token>   ← copy this
```

Keep it running. (Stdout is the MCP channel — the token and all logs go to
stderr on purpose.)

### 2. Load the extension in Chrome

1. Open `chrome://extensions`, enable **Developer mode**.
2. **Load unpacked** → select the `extension/` folder.
3. Click the extension icon, paste the pairing token, **Save token & reconnect**.
   The dot turns green when paired.

### 3. Open a WebMCP page

Open a page that registers tools — e.g. <https://aikitllc.github.io/nhtsa-edge-api/>.
The popup lists the discovered tools per tab.

### 4. Point an MCP client at the bridge

Claude Code:

```bash
claude mcp add webmcp-bridge -- node /ABSOLUTE/PATH/webmcp-bridge/bridge/server.mjs
```

Claude Desktop / generic MCP config:

```json
{
  "mcpServers": {
    "webmcp-bridge": {
      "command": "node",
      "args": ["/ABSOLUTE/PATH/webmcp-bridge/bridge/server.mjs"]
    }
  }
}
```

Then ask the client to list tools: page tools appear as
`tab_<tabId>__<toolName>` and calls execute live in the page.

### 5. Run the tests

```bash
node test/run-tests.mjs
```

## Honest limits

- **The WebMCP spec is a preview and has already renamed its API 3 times**
  (`window.agent` → `navigator.modelContext` → `document.modelContext`).
  `page-bridge.js` therefore feature-detects and wraps *both* hosts and both
  the `registerTool` and older `provideContext` shapes — but a future rename
  can still break the native path (the polyfill path keeps working).
- **Handlers run in page context.** A slow or hung page handler stalls its
  call (the bridge times out at 30 s with an instructive error). Results must
  be structured-cloneable / JSON-shaped; exotic return values degrade to
  their JSON form.
- **One browser, one bridge.** The prototype pairs a single extension
  connection; a second browser would replace the first. Tab ids in tool
  names change across browser restarts, so clients should re-list tools per
  session (normal MCP behaviour anyway).
- **Service-worker lifetime.** Chrome may idle-stop the MV3 service worker;
  the hub reconnects when it wakes, but a fully asleep worker can miss a call
  until any extension event wakes it. Fine for a prototype, not for a store
  build.
- **Not store-ready, not published.** Local prototype only: no icons, no
  store listing, no signing. The simulated-extension test proves the
  protocol end to end, but the in-Chrome path (content-script timing,
  native WebMCP wrap on a browser that has one) is only verified by the
  real-Chrome step below.

## Next steps

1. **Real-Chrome E2E on Tony's Mac**: load the extension unpacked, open the
   live NHTSA demo, and call all 6 tools (`decode_vin_full`,
   `decode_lookups`, `lookup_wmi`, `models_for_make`, `get_benchmarks`,
   `compare_with_live`) from Claude Code through the bridge; record
   round-trip times against the real page (the 2–3 ms above is loopback
   with a fake page, not the real decode path).
2. Compare behaviour on a Chrome build with native WebMCP enabled (wrap
   path) vs. without (polyfill path).
3. Decide the multi-tab naming story for product use (stable per-origin
   aliases vs. raw tab ids) before any store conversation.

## License note

Original code written for this prototype. The architecture follows the
publicly documented MCP-B pattern (extension hub + protocol translation);
no MCP-B code was copied (their libraries are MIT, their official extension
is closed-source, and the community POC extension is AGPL — none of it is
used here).
