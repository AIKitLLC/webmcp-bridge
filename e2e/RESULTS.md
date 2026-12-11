# WebMCP Bridge — real-browser E2E results

- Date: 2026-12-11T21:43:18.665Z
- Overall: **PASS** (15 passed, 0 failed)
- Browser: Chrome/159.0.8154.59
- Puppeteer: 26.1.0
- Launch mode: new headless (Chrome for Testing via puppeteer)
- Proxy: local relay 127.0.0.1:18080 -> authenticated sandbox egress proxy (env)
- Page under test: https://aikitllc.github.io/nhtsa-edge-api/ (live)
- Extension id: npbelonfmcnikekkdllmppopgocakcpn (installed via CDP Extensions.loadUnpacked)
- Pairing token set via: chrome.storage.local.set in service-worker context
- Bridge: bridge/server.mjs with WEBMCP_BRIDGE_TOKEN=e2e-test-token (MCP over stdio)

## Tools discovered

6/6 expected tools appeared in MCP `tools/list`; first tools visible 28855 ms after navigation start.

- `tab_114488197__decode_lookups`
- `tab_114488197__lookup_wmi`
- `tab_114488197__models_for_make`
- `tab_114488197__get_benchmarks`
- `tab_114488197__decode_vin_full`
- `tab_114488197__compare_with_live`

## Tool calls (MCP client → bridge → WebSocket → extension hub → content script → page handler → WASM engine)

### `decode_vin_full` (as `tab_114488197__decode_vin_full`)

- Arguments: `{"vin":"5YJ3E1EA7KF317000"}`
- Round-trip: **1695 ms**
- isError: false
- Result excerpt:

```
{"ABS":"Standard","ActiveSafetySysNote":"","AdaptiveCruiseControl":"Optional","AdaptiveDrivingBeam":"Standard","AdaptiveHeadlights":"","AdditionalErrorText":"","AirBagLocCurtain":"","AirBagLocFront":"1st Row (Driver and Passenger)","AirBagLocKnee":"1st Row (Driver and Passenger)","AirBagLocSeatCushion":"","AirBagLocSide":"1st Row (Driver and Passenger)","AutoReverseSystem":"Standard","AutomaticPedestrianAlertingSound":"Standard","AxleConfiguration":"","Axles":"2","BasePrice":"","BatteryA":"","BatteryA_to":"","BatteryCells":"","BatteryInfo":"","BatteryKWh":"","BatteryKWh_to":"","BatteryModules"
```

### `lookup_wmi` (as `tab_114488197__lookup_wmi`)

- Arguments: `{"wmi":"5YJ"}`
- Round-trip: **6 ms**
- isError: false
- Result excerpt:

```
{"makes":[{"make_id":441,"name":"Tesla"}],"manufacturer_id":955,"manufacturer_name":"TESLA, INC.","schemas":[{"schema_id":2226,"year_from":2012,"year_to":2013},{"schema_id":2234,"year_from":2014,"year_to":2014},{"schema_id":2480,"year_from":2010,"year_to":2012},{"schema_id":2482,"year_from":2008,"year_to":2009},{"schema_id":10484,"year_from":2016,"year_to":2016},{"schema_id":10486,"year_from":2015,"year_to":2016},{"schema_id":13230,"year_from":2017,"year_to":2017},{"schema_id":18371,"year_from":2018,"year_to":2018},{"schema_id":21055,"year_from":2019,"year_to":2019},{"schema_id":21276,"year_fr
```

### `models_for_make` (as `tab_114488197__models_for_make`)

- Arguments: `{"make":"Honda"}`
- Round-trip: **7 ms**
- isError: false
- Result excerpt:

```
{"make":"Honda","make_id":474,"model_count":361,"models":["599","919","Accord","Accord Crosstour","ADV150","ADV160","AFRICA TWIN","Africa Twin Adventure Sports","ATC250","ATC350X","Big Red","Big Ruckus","CB-1","CB1000 Hornet","CB1000F","CB1000R","CB1100","CB125","CB300F","CB300R","CB450","CB500","CB500 Hornet","CB500F","CB500X","CB50R","CB550","CB599","CB650F","CB650R","CB750 Hornet E-Clutch","CB900","CB900 (Hornet)","CBF1000","CBF300","CBF300N","CBF600","CBR1000F","CBR1000RR","CBR1100X"],"models_truncated":true,"note":"Showing the first 40 of 361 model names; model_count is the full total."}
```

`compare_with_live` was listed but intentionally NOT called (it fetches live network data; this run is read-only/offline-path only).

## Assertions

- Passed: 15
- Failed: 0

## Diagnostics

```json
{
  "swUrl": "chrome-extension://npbelonfmcnikekkdllmppopgocakcpn/background.js",
  "keepalive": "worker.evaluate every 20s",
  "domContentLoadedMs": 1321,
  "pageConsoleErrors": [
    "Failed to load resource: the server responded with a status of 404 (Not Found)"
  ],
  "pageBridge": {
    "installed": true,
    "hasDocumentModelContext": true,
    "hasNavigatorModelContext": true,
    "readyState": "complete",
    "title": "VIN Decoder — offline, in your browser (rulite × NHTSA vPIC)"
  }
}
```

## Workarounds / notes

- **Extension install:** Puppeteer launches Chrome with `--disable-extensions` in its default args, which silently disables ALL extensions (both `--load-extension` and CDP `Extensions.loadUnpacked` appear to "work" — loadUnpacked even returns the extension id — yet no service worker starts, no content scripts run, and extension pages are `ERR_BLOCKED_BY_CLIENT`). The fix is one launch option: `ignoreDefaultArgs: ['--disable-extensions']`. With it, the service-worker target appears, content scripts run on the page, and the page-bridge polyfill installs (`document.modelContext` present). The extension is additionally installed via CDP `Extensions.loadUnpacked`, which returned the deterministic sha256-of-path id, matching the locally computed value.
- **Proxy:** this sandbox routes all egress through an authenticated MITM HTTP proxy (named by the `*_proxy` env vars). Chromium picked the proxy up from the environment but could not answer its 407 challenge (`net::ERR_TUNNEL_CONNECTION_FAILED`), and `page.authenticate` did not fix proxy auth. The harness therefore runs a local unauthenticated relay (`e2e/local-proxy.mjs`) that chains to the egress proxy with the `Proxy-Authorization` header injected; Chrome uses `--proxy-server=http://127.0.0.1:18080` with `--proxy-bypass-list=127.0.0.1;localhost` so the extension → bridge WebSocket stays direct. Credentials come from the environment at runtime and are never written to disk.
- **Certificates:** the egress proxy MITMs TLS with a CA that is not in Chrome's root store, so the harness launches Chrome with `--ignore-certificate-errors` (local test only).
- **Pairing token:** set either by evaluating `chrome.storage.local.set({bridgeToken})` in the extension service-worker context (Route A) or, if the SW target is not surfaced by Puppeteer, from the extension popup page (Route B: `chrome.storage.local.set` + the hub's own `set_token` message). The route that worked is recorded above; afterwards the hub's built-in 2 s reconnect loop pairs with the bridge.
- A 20 s `worker.evaluate` keepalive was used (when the SW worker handle was available) so the MV3 service worker would not idle-terminate mid-run.
- **Bug found by this E2E (and fixed):** tool calls initially failed in ~2–10 ms with "The message port closed before a response was received." Root cause: `background.js` passes a response callback to `chrome.tabs.sendMessage` to detect a missing content script, but `content.js` never called `sendResponse` (results return asynchronously by design) — so Chrome reported that lastError on EVERY delivered call and the hub aborted it. Fix: `content.js` now acknowledges `call_request`/`list_request` synchronously with `sendResponse({accepted:true})`; the real result still arrives as the separate async `call_result` message. The simulated harness could never catch this — it simulated the extension and never ran the real messaging path.
- `models_for_make` takes the make NAME ("Honda") per the live page schema — not the vPIC make id (474).
- Chrome launch flags: `--no-sandbox --disable-setuid-sandbox --disable-dev-shm-usage` (VM environment).
