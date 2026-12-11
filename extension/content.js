/*
 * WebMCP Bridge — content script (ISOLATED world).
 *
 * Relays messages between the page (MAIN world page-bridge.js, via
 * window.postMessage on channel "webmcp-bridge/v1") and the extension
 * background service worker (via chrome.runtime messaging).
 *
 * It never inspects or forwards page content — only the tool metadata and
 * call requests/results that page-bridge.js deliberately posts.
 */
(function () {
  'use strict';

  var CHANNEL = 'webmcp-bridge/v1';

  window.addEventListener('message', function (event) {
    if (event.source !== window) return;
    var data = event.data;
    if (!data || data.channel !== CHANNEL || data.dir !== 'page->ext') return;

    if (data.type === 'tools_update') {
      chrome.runtime.sendMessage({ type: 'tools_update', tools: data.tools });
    } else if (data.type === 'call_result') {
      chrome.runtime.sendMessage({
        type: 'call_result',
        id: data.id,
        ok: data.ok,
        result: data.result,
        error: data.error
      });
    }
  });

  chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
    if (!msg) return;
    if (msg.type === 'call_request') {
      window.postMessage(
        {
          channel: CHANNEL,
          dir: 'ext->page',
          type: 'call_request',
          id: msg.id,
          tool: msg.tool,
          arguments: msg.arguments || {}
        },
        '*'
      );
      // Acknowledge synchronously. The background passes a response
      // callback to chrome.tabs.sendMessage purely to detect a missing
      // content script via chrome.runtime.lastError; if nobody responds,
      // Chrome reports "The message port closed before a response was
      // received" even though the message WAS delivered — which made
      // every bridged call fail. The real result still arrives later,
      // asynchronously, as a separate call_result runtime message.
      sendResponse({ accepted: true });
    } else if (msg.type === 'list_request') {
      window.postMessage({ channel: CHANNEL, dir: 'ext->page', type: 'list_request' }, '*');
      sendResponse({ accepted: true });
    }
  });
})();
