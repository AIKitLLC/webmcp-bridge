/*
 * Tiny local relay proxy for the E2E harness (raw TCP, byte level).
 *
 * Why: this sandbox's egress proxy requires Basic auth, and Chromium
 * cannot answer its 407 challenge when driven by Puppeteer
 * (page.authenticate is unreliable for proxy auth; env-var userinfo is
 * dropped). So Chrome points at THIS proxy (no auth), and this proxy
 * chains to the upstream egress proxy, injecting Proxy-Authorization.
 *
 * Credentials are read from the *_proxy environment variables at
 * runtime, kept in memory only, and never logged.
 *
 * Handles CONNECT tunnels (the test page is HTTPS) and plain-HTTP
 * absolute-URI requests (browser housekeeping traffic).
 */

import net from 'node:net';

export function upstreamFromEnv() {
  const raw =
    process.env.https_proxy || process.env.HTTPS_PROXY || process.env.http_proxy || '';
  if (!raw) return null;
  const u = new URL(raw);
  return {
    host: u.hostname,
    port: Number(u.port || 80),
    auth:
      u.username || u.password
        ? 'Basic ' +
          Buffer.from(
            `${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`
          ).toString('base64')
        : null
  };
}

function injectAuth(headerText, upstream) {
  if (!upstream.auth) return headerText;
  const lines = headerText.split('\r\n').filter((l) => !/^proxy-authorization:/i.test(l));
  lines.splice(1, 0, `Proxy-Authorization: ${upstream.auth}`);
  return lines.join('\r\n');
}

export function startRelayProxy(upstream, listenPort = 18080) {
  const server = net.createServer((clientSocket) => {
    clientSocket.once('data', (firstChunk) => {
      const text = firstChunk.toString('latin1');
      const headerEnd = text.indexOf('\r\n\r\n');
      const firstLine = text.slice(0, text.indexOf('\r\n'));
      const isConnect = /^CONNECT\s/i.test(firstLine);

      const upstreamSocket = net.connect(upstream.port, upstream.host);

      upstreamSocket.on('error', () => clientSocket.destroy());
      clientSocket.on('error', () => upstreamSocket.destroy());

      if (isConnect) {
        const target = firstLine.split(/\s+/)[1];
        upstreamSocket.on('connect', () => {
          const lines = [
            `CONNECT ${target} HTTP/1.1`,
            `Host: ${target}`,
            'Proxy-Connection: keep-alive'
          ];
          if (upstream.auth) lines.push(`Proxy-Authorization: ${upstream.auth}`);
          upstreamSocket.write(lines.join('\r\n') + '\r\n\r\n');
        });
        let buf = Buffer.alloc(0);
        const onData = (chunk) => {
          buf = Buffer.concat([buf, chunk]);
          const end = buf.indexOf('\r\n\r\n');
          if (end === -1) return;
          upstreamSocket.off('data', onData);
          const statusLine = buf.slice(0, buf.indexOf('\r\n')).toString('latin1');
          const rest = buf.slice(end + 4);
          if (/^HTTP\/1\.[01] 200/.test(statusLine)) {
            clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
            if (rest.length) clientSocket.write(rest);
            upstreamSocket.pipe(clientSocket);
            clientSocket.pipe(upstreamSocket);
          } else {
            clientSocket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
            upstreamSocket.end();
          }
        };
        upstreamSocket.on('data', onData);
      } else {
        // Plain HTTP: forward the header block with auth injected, then pipe.
        if (headerEnd === -1) {
          clientSocket.destroy();
          upstreamSocket.destroy();
          return;
        }
        const headerText = text.slice(0, headerEnd);
        const rest = firstChunk.slice(Buffer.byteLength(headerText, 'latin1') + 4);
        upstreamSocket.on('connect', () => {
          upstreamSocket.write(injectAuth(headerText, upstream) + '\r\n\r\n');
          if (rest.length) upstreamSocket.write(rest);
          upstreamSocket.pipe(clientSocket);
          clientSocket.pipe(upstreamSocket);
        });
      }
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(listenPort, '127.0.0.1', () => resolve(server));
  });
}
