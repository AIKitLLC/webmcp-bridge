/*
 * WebMCP Bridge — background service worker = the HUB.
 *
 * Responsibilities:
 *  - Aggregate the WebMCP tool registry per tab (fed by content scripts).
 *  - Maintain one outbound WebSocket to the local Node bridge at
 *    ws://127.0.0.1:8765 (localhost only), with automatic reconnect.
 *  - Authenticate to the bridge with a shared pairing token (stored in
 *    chrome.storage.local, entered by the user in the popup; the bridge
 *    prints its token to its console on startup).
 *  - Route tools/call requests from the bridge to the right tab's page
 *    handler — and ONLY on an explicit request from the MCP client. The
 *    hub never pushes page data anywhere on its own; the only payloads
 *    that leave the browser are tool metadata the page registered and
 *    results the page's own handler returned for a call.
 */

var BRIDGE_URL = 'ws://127.0.0.1:8765';
var RECONNECT_MS = 2000;

/** tabId -> { url, title, tools: [{name, description, inputSchema, annotations}] } */
var tabTools = new Map();
/** call id -> { resolve } for calls routed to a tab, awaiting call_result */
var pendingCalls = new Map();

var ws = null;
var wsOpen = false;
var reconnectTimer = null;

function sendToBridge(obj) {
  if (ws && wsOpen) {
    try {
      ws.send(JSON.stringify(obj));
      return true;
    } catch (e) {
      return false;
    }
  }
  return false;
}

function pushTabUpdate(tabId) {
  var entry = tabTools.get(tabId);
  if (!entry) return;
  sendToBridge({
    type: 'tools_update',
    tabId: tabId,
    url: entry.url,
    title: entry.title,
    tools: entry.tools
  });
}

function pushAllTabs() {
  tabTools.forEach(function (_entry, tabId) {
    pushTabUpdate(tabId);
  });
}

function connect() {
  if (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN)) {
    return;
  }
  chrome.storage.local.get(['bridgeToken'], function (items) {
    var token = items && items.bridgeToken ? String(items.bridgeToken) : '';
    var socket;
    try {
      socket = new WebSocket(BRIDGE_URL);
    } catch (e) {
      scheduleReconnect();
      return;
    }
    ws = socket;
    wsOpen = false;

    socket.addEventListener('open', function () {
      socket.send(JSON.stringify({ type: 'hello', role: 'extension', token: token }));
    });
    socket.addEventListener('message', function (event) {
      var msg;
      try {
        msg = JSON.parse(event.data);
      } catch (e) {
        return;
      }
      if (msg.type === 'hello_ok') {
        wsOpen = true;
        pushAllTabs();
      } else if (msg.type === 'call_request') {
        routeCall(msg);
      }
    });
    socket.addEventListener('close', function () {
      if (ws === socket) {
        wsOpen = false;
        failAllPending('WebMCP Bridge: connection to the local bridge dropped mid-call.');
      }
      scheduleReconnect();
    });
    socket.addEventListener('error', function () {
      try {
        socket.close();
      } catch (e) {}
    });
  });
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(function () {
    reconnectTimer = null;
    connect();
  }, RECONNECT_MS);
}

function failAllPending(errorText) {
  pendingCalls.forEach(function (pending, id) {
    sendToBridge({ type: 'call_result', id: id, ok: false, error: errorText });
  });
  pendingCalls.clear();
}

function routeCall(msg) {
  var tabId = msg.tabId;
  var id = msg.id;
  if (!tabTools.has(tabId)) {
    sendToBridge({
      type: 'call_result',
      id: id,
      ok: false,
      error:
        'WebMCP Bridge: tab ' + tabId + ' is gone (closed or navigated). ' +
        'Fix: reopen the WebMCP page, then call tools/list again for fresh tool names.'
    });
    return;
  }
  pendingCalls.set(id, true);
  chrome.tabs.sendMessage(
    tabId,
    { type: 'call_request', id: id, tool: msg.tool, arguments: msg.arguments || {} },
    function () {
      // chrome.runtime.lastError set if no content script in that tab.
      if (chrome.runtime.lastError) {
        pendingCalls.delete(id);
        sendToBridge({
          type: 'call_result',
          id: id,
          ok: false,
          error:
            'WebMCP Bridge: could not reach the page in tab ' + tabId + ' (' +
            chrome.runtime.lastError.message + '). Fix: reload the tab so the ' +
            'bridge content script loads, then retry.'
        });
      }
    }
  );
}

/* ---- messages from content scripts and the popup ---- */

chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
  if (!msg) return;

  if (msg.type === 'tools_update' && sender.tab && typeof sender.tab.id === 'number') {
    var tabId = sender.tab.id;
    tabTools.set(tabId, {
      url: sender.tab.url || '',
      title: sender.tab.title || '',
      tools: Array.isArray(msg.tools) ? msg.tools : []
    });
    pushTabUpdate(tabId);
    return;
  }

  if (msg.type === 'call_result') {
    if (pendingCalls.has(msg.id)) {
      pendingCalls.delete(msg.id);
      sendToBridge({
        type: 'call_result',
        id: msg.id,
        ok: !!msg.ok,
        result: msg.result,
        error: msg.error
      });
    }
    return;
  }

  if (msg.type === 'popup_status') {
    var tabs = [];
    tabTools.forEach(function (entry, id) {
      tabs.push({
        tabId: id,
        url: entry.url,
        title: entry.title,
        tools: entry.tools.map(function (t) {
          return t.name;
        })
      });
    });
    chrome.storage.local.get(['bridgeToken'], function (items) {
      sendResponse({
        connected: wsOpen,
        bridgeUrl: BRIDGE_URL,
        hasToken: !!(items && items.bridgeToken),
        tabs: tabs
      });
    });
    return true; // async sendResponse
  }

  if (msg.type === 'set_token') {
    chrome.storage.local.set({ bridgeToken: String(msg.token || '') }, function () {
      if (ws) {
        try {
          ws.close();
        } catch (e) {}
        ws = null;
        wsOpen = false;
      }
      connect();
      sendResponse({ ok: true });
    });
    return true;
  }

  if (msg.type === 'reconnect') {
    if (ws) {
      try {
        ws.close();
      } catch (e) {}
      ws = null;
      wsOpen = false;
    }
    connect();
    sendResponse({ ok: true });
    return;
  }
});

/* ---- tab lifecycle ---- */

chrome.tabs.onRemoved.addListener(function (tabId) {
  if (tabTools.delete(tabId)) {
    sendToBridge({ type: 'tab_closed', tabId: tabId });
  }
});

chrome.tabs.onUpdated.addListener(function (tabId, changeInfo) {
  if (changeInfo.status === 'loading' && tabTools.has(tabId)) {
    // Navigating: the old page's tools are gone; the new page will re-announce.
    tabTools.set(tabId, { url: changeInfo.url || '', title: '', tools: [] });
    pushTabUpdate(tabId);
  }
});

connect();
