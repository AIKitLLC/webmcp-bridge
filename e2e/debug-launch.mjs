#!/usr/bin/env node
/*
 * Debug probe for the WebMCP Bridge E2E (not part of the test itself).
 *
 * Questions to answer empirically:
 *  1. Is the extension actually installed in Chrome 159 when launched
 *     with --load-extension? (Check the profile's Secure Preferences
 *     on disk + all browser targets over time.)
 *  2. Does CDP Extensions.loadUnpacked work as an alternative?
 *  3. Does the live page load through the local relay proxy, and do
 *     the extension's content scripts run on it?
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer';
import { startRelayProxy, upstreamFromEnv } from './local-proxy.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const extensionDir = path.join(here, '..', 'extension');
const profileDir = path.join(here, '.profile-debug');
const PAGE_URL = 'https://aikitllc.github.io/nhtsa-edge-api/';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const upstream = upstreamFromEnv();
  console.log('upstream proxy present:', !!upstream);
  const relay = await startRelayProxy(upstream, 18080);
  console.log('relay proxy listening on 127.0.0.1:18080');

  fs.rmSync(profileDir, { recursive: true, force: true });

  const headful = process.env.DEBUG_HEADFUL === '1';
  const browser = await puppeteer.launch({
    headless: headful ? false : true,
    userDataDir: profileDir,
    ignoreDefaultArgs: ['--disable-extensions'],
    args: [
      `--load-extension=${extensionDir}`,
      '--proxy-server=http://127.0.0.1:18080',
      '--proxy-bypass-list=127.0.0.1;localhost',
      '--ignore-certificate-errors',
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--no-first-run',
      '--no-default-browser-check'
    ]
  });
  console.log('browser version:', await browser.version(), '| headful:', headful);

  const dumpTargets = (label) => {
    const ts = browser.targets().map((t) => `${t.type()} :: ${t.url()}`);
    console.log(`-- targets (${label}) --`);
    for (const t of ts) console.log('   ', t);
  };

  await sleep(3000);
  dumpTargets('3s after launch');

  // Try CDP Extensions.loadUnpacked as an alternative/complement.
  try {
    const session = await browser.target().createCDPSession();
    const res = await session.send('Extensions.loadUnpacked', { path: extensionDir });
    console.log('CDP Extensions.loadUnpacked result:', JSON.stringify(res));
    await session.detach();
  } catch (err) {
    console.log('CDP Extensions.loadUnpacked error:', String(err).slice(0, 300));
  }

  await sleep(3000);
  dumpTargets('after loadUnpacked attempt');

  // Open the live page through the relay proxy.
  const page = await browser.newPage();
  try {
    await page.goto(PAGE_URL, { waitUntil: 'domcontentloaded', timeout: 90000 });
    console.log('page goto OK, title:', await page.title());
  } catch (err) {
    console.log('page goto error:', String(err).slice(0, 200));
  }
  await sleep(5000);
  try {
    const state = await page.evaluate(() => ({
      title: document.title,
      readyState: document.readyState,
      bridgeInstalled: !!window.__webmcpBridgePageInstalled,
      hasDocMC: 'modelContext' in document,
      hasNavMC: 'modelContext' in navigator
    }));
    console.log('page state:', JSON.stringify(state));
  } catch (err) {
    console.log('page evaluate error:', String(err).slice(0, 200));
  }
  dumpTargets('after page load');

  // Definitive on-disk evidence: Secure Preferences lists installed extensions.
  await sleep(1000);
  await browser.close();
  relay.close();

  const prefsPath = path.join(profileDir, 'Default', 'Secure Preferences');
  try {
    const prefs = JSON.parse(fs.readFileSync(prefsPath, 'utf8'));
    const settings = (prefs.extensions && prefs.extensions.settings) || {};
    console.log('-- installed extensions (Secure Preferences) --');
    for (const [id, s] of Object.entries(settings)) {
      console.log(`    ${id} :: ${s.manifest ? s.manifest.name : '(no manifest)'} :: state=${s.state} :: path=${s.path}`);
    }
    if (Object.keys(settings).length === 0) console.log('    (none)');
  } catch (err) {
    console.log('could not read Secure Preferences:', String(err).slice(0, 200));
  }
}

main().catch((err) => {
  console.error('DEBUG ERROR:', err);
  process.exit(2);
});
