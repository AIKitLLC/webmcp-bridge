/*
 * WebMCP Bridge — page-side script (runs in the MAIN world at document_start).
 *
 * What it does:
 *  - If the browser has a native WebMCP implementation (document.modelContext
 *    or navigator.modelContext with registerTool), it WRAPS registerTool so
 *    every registration is also mirrored into this script's local registry,
 *    then calls through to the native implementation.
 *  - If there is no native implementation, it installs a minimal polyfill
 *    registry object at document.modelContext / navigator.modelContext so
 *    pages that feature-detect ('modelContext' in document/navigator) can
 *    register tools into it.
 *  - Tool HANDLERS stay here, in page context. This script never sends page
 *    content anywhere; it only announces tool metadata (name, description,
 *    inputSchema, annotations) and, on an explicit call request relayed from
 *    the extension, runs the page's own handler and returns its result.
 *
 * Channel: window.postMessage with channel "webmcp-bridge/v1", spoken with
 * the extension's content script (ISOLATED world) in the same tab.
 */
(function () {
  'use strict';

  var CHANNEL = 'webmcp-bridge/v1';
  if (window.__webmcpBridgePageInstalled) return;
  window.__webmcpBridgePageInstalled = true;

  /** name -> { def: {name, description, inputSchema, annotations}, handler: fn } */
  var registry = new Map();

  function snapshot() {
    var out = [];
    registry.forEach(function (entry) {
      out.push({
        name: entry.def.name,
        description: entry.def.description || '',
        inputSchema: entry.def.inputSchema || { type: 'object', properties: {} },
        annotations: entry.def.annotations || {}
      });
    });
    return out;
  }

  function announce() {
    window.postMessage(
      { channel: CHANNEL, dir: 'page->ext', type: 'tools_update', tools: snapshot() },
      '*'
    );
  }

  function handlerOf(def) {
    return def.execute || def.handler || def.callback || null;
  }

  function mirrorRegister(def) {
    if (!def || typeof def.name !== 'string' || !def.name) return;
    var handler = handlerOf(def);
    if (typeof handler !== 'function') return;
    registry.set(def.name, { def: def, handler: handler });
    announce();
  }

  function makeRegistryObject(native) {
    var obj = {};
    obj.registerTool = function (def, options) {
      if (!def || typeof def.name !== 'string' || !def.name) {
        throw new Error('WebMCP Bridge: registerTool requires a tool definition with a name.');
      }
      if (typeof handlerOf(def) !== 'function') {
        throw new Error(
          'WebMCP Bridge: tool "' + def.name + '" has no execute() handler; nothing to call.'
        );
      }
      mirrorRegister(def);
      if (native && typeof native.registerTool === 'function') {
        return native.registerTool(def, options);
      }
      return Promise.resolve();
    };
    obj.unregisterTool = function (name) {
      registry.delete(name);
      announce();
      if (native && typeof native.unregisterTool === 'function') {
        return native.unregisterTool(name);
      }
      return Promise.resolve();
    };
    // Older WebMCP drafts used provideContext({ tools: [...] }).
    obj.provideContext = function (context) {
      var list = (context && context.tools) || [];
      list.forEach(mirrorRegister);
      if (native && typeof native.provideContext === 'function') {
        return native.provideContext(context);
      }
      return Promise.resolve();
    };
    return obj;
  }

  function installOn(host, label) {
    if (!host) return;
    var native = null;
    try {
      native = host.modelContext || null;
    } catch (e) {
      native = null;
    }
    var wrapped = makeRegistryObject(native);
    try {
      host.modelContext = wrapped;
    } catch (e1) {
      try {
        Object.defineProperty(host, 'modelContext', {
          value: wrapped,
          configurable: true,
          writable: true
        });
      } catch (e2) {
        // Read-only host object in this browser; leave native (if any) alone.
        if (native && typeof native.registerTool === 'function') {
          var orig = native.registerTool.bind(native);
          native.registerTool = function (def, options) {
            mirrorRegister(def);
            return orig(def, options);
          };
        }
      }
    }
  }

  installOn(document, 'document');
  installOn(navigator, 'navigator');

  function postResult(id, ok, payload) {
    var msg = {
      channel: CHANNEL,
      dir: 'page->ext',
      type: 'call_result',
      id: id,
      ok: ok
    };
    if (ok) msg.result = payload;
    else msg.error = payload;
    window.postMessage(msg, '*');
  }

  window.addEventListener('message', function (event) {
    if (event.source !== window) return;
    var data = event.data;
    if (!data || data.channel !== CHANNEL || data.dir !== 'ext->page') return;

    if (data.type === 'list_request') {
      announce();
      return;
    }
    if (data.type !== 'call_request') return;

    var entry = registry.get(data.tool);
    if (!entry) {
      postResult(
        data.id,
        false,
        'WebMCP Bridge: page has no tool named "' + data.tool + '" registered (anymore). ' +
          'Registered tools: ' + (snapshot().map(function (t) { return t.name; }).join(', ') || '(none)') + '.'
      );
      return;
    }
    var args = data.arguments || {};
    Promise.resolve()
      .then(function () {
        return entry.handler(args, {});
      })
      .then(function (result) {
        postResult(data.id, true, result === undefined ? null : result);
      })
      .catch(function (err) {
        postResult(data.id, false, String((err && err.message) || err));
      });
  });

  // Announce once the page had a chance to register during parse.
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', announce);
  } else {
    announce();
  }
})();
