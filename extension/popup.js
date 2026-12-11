'use strict';

function render(status) {
  var dot = document.getElementById('dot');
  var text = document.getElementById('status');
  dot.className = 'dot' + (status.connected ? ' on' : '');
  text.textContent = status.connected
    ? 'Connected to local bridge'
    : 'Not connected — is the bridge running? (node bridge/server.mjs)';
  document.getElementById('bridge-url').textContent = status.bridgeUrl || '';

  var box = document.getElementById('tabs');
  box.innerHTML = '';
  if (!status.tabs || status.tabs.length === 0) {
    var p = document.createElement('p');
    p.className = 'muted';
    p.textContent = 'No WebMCP tools discovered yet. Open a page that registers tools via document.modelContext.';
    box.appendChild(p);
    return;
  }
  status.tabs.forEach(function (tab) {
    var div = document.createElement('div');
    div.className = 'tab';
    var title = document.createElement('div');
    title.className = 'title';
    title.textContent = tab.title || '(untitled)';
    var url = document.createElement('div');
    url.className = 'url';
    url.textContent = tab.url;
    div.appendChild(title);
    div.appendChild(url);
    if (tab.tools.length === 0) {
      var none = document.createElement('div');
      none.className = 'muted';
      none.textContent = 'no tools registered';
      div.appendChild(none);
    } else {
      var ul = document.createElement('ul');
      tab.tools.forEach(function (name) {
        var li = document.createElement('li');
        li.textContent = 'tab_' + tab.tabId + '__' + name;
        ul.appendChild(li);
      });
      div.appendChild(ul);
    }
    box.appendChild(div);
  });
}

function refresh() {
  chrome.runtime.sendMessage({ type: 'popup_status' }, function (status) {
    if (chrome.runtime.lastError || !status) {
      render({ connected: false, tabs: [] });
      return;
    }
    render(status);
  });
}

document.getElementById('save').addEventListener('click', function () {
  var token = document.getElementById('token').value.trim();
  chrome.runtime.sendMessage({ type: 'set_token', token: token }, function () {
    setTimeout(refresh, 400);
  });
});
document.getElementById('refresh').addEventListener('click', refresh);

refresh();
