import { chromium, expect } from '@playwright/test';
import { id as fixtureId } from '../fixtures/history/provider.mjs';
import { PLUGIN_HTTP_PREFIX, PLUGIN_ID } from '../src/core/paths.ts';
import { readPackageJson } from './repository.mjs';

// Checks the packed plugin inside a real, unsecured Signal K server: the server
// loads and enables it, serves the production configurator remote, and Signal
// K Admin mounts that remote in a browser. This is the check that catches a
// panel the host refuses to mount, such as a strict React share on 2.24 Admin.
const packageJson = readPackageJson();
// No default: port 3000 on a development host is usually a live server, and
// this check expects a disposable one with security off.
if (!process.env.SIGNALK_URL) {
  throw new Error('Set SIGNALK_URL to the disposable Signal K server under test.');
}
const baseUrl = new URL(process.env.SIGNALK_URL);
const remotePath = `/${PLUGIN_ID}/remoteEntry.js`;
const expectedUiVersion = packageJson.devDependencies['signalk-nearlcrews-ui'];
const REQUEST_TIMEOUT_MS = 10_000;
const MOUNT_TIMEOUT_MS = 30_000;

async function fetchOk(path, description, method = 'GET') {
  const response = await fetch(new URL(path, baseUrl), {
    method,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`${description} failed with HTTP ${response.status}.`);
  }
  return response;
}

const plugins = await (await fetchOk('/skServer/plugins', 'Signal K plugin discovery')).json();
const installedPlugin = Array.isArray(plugins)
  ? plugins.find((plugin) => plugin.packageName === packageJson.name)
  : undefined;
if (!installedPlugin) {
  throw new Error(`Signal K did not load ${packageJson.name}.`);
}
if (installedPlugin.data?.enabled !== true) {
  throw new Error(`Signal K did not enable ${packageJson.name}.`);
}
for (const keyword of ['signalk-node-server-plugin', 'signalk-plugin-configurator']) {
  if (!installedPlugin.keywords?.includes(keyword)) {
    throw new Error(`Signal K did not recognize the ${keyword} keyword.`);
  }
}

if (!plugins.some((plugin) => plugin.packageName === fixtureId && plugin.data?.enabled)) {
  throw new Error('Install fixtures/history/install.mjs in the disposable host before startup.');
}

// A provider can finish loading after Companion. Allow one recovery scan.
const api = `${PLUGIN_HTTP_PREFIX}/api`;
await expect
  .poll(
    async () => {
      const response = await fetch(new URL(`${api}/status`, baseUrl), {
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (response.status === 503) return null;
      return (await response.json()).history;
    },
    { timeout: 75_000 },
  )
  .toMatchObject({ source: 'signalk', reachable: true });

const probe = await fetchOk(`${api}/signalk/test`, 'Native history probe', 'POST');
expect(await probe.json()).toMatchObject({ ok: true });
await fetchOk(`/plugins/${fixtureId}/seed`, 'Live battery observation', 'POST');
const preview = await fetchOk(`${api}/analyzers/aging/preview`, 'Aging preview', 'POST');
const request = await preview.json();
const user = request.body?.messages.find(({ role }) => role === 'user');
expect(user?.content).toContain('Bank: fixture');
expect(user.content).toContain('30d window:\n  - capacity samples: 2');
expect(user.content).toContain('90d window:\n  - capacity samples: 3');
expect(user.content).toContain('capacity loss per 100 cycles (%): 5\n');

const remoteSource = await (await fetchOk(remotePath, 'The installed configuration remote')).text();
if (!remoteSource.includes('export')) {
  throw new Error('The installed configuration remote is not an ESM container.');
}

const browser = await chromium.launch({ channel: process.env.SIGNALK_BROWSER_CHANNEL });
try {
  const page = await browser.newPage();
  let remoteStatus;
  page.on('response', (response) => {
    if (new URL(response.url()).pathname === remotePath) remoteStatus = response.status();
  });

  const pluginPage = new URL(`/admin/#/serverConfiguration/plugins/${PLUGIN_ID}`, baseUrl);
  await page.goto(pluginPage.href, { waitUntil: 'domcontentloaded', timeout: MOUNT_TIMEOUT_MS });
  // The panel's own React tree, rendered through the host's React share.
  await page
    .getByRole('heading', { name: 'Live status', exact: true })
    .waitFor({ state: 'visible', timeout: MOUNT_TIMEOUT_MS });

  if (remoteStatus !== 200) {
    throw new Error(`Signal K Admin did not load ${remotePath}: ${remoteStatus ?? 'no request'}.`);
  }
  const stampedVersion = await page
    .locator('[data-snui-root]')
    .first()
    .getAttribute('data-snui-version');
  if (stampedVersion !== expectedUiVersion) {
    throw new Error(
      `The mounted panel stamped signalk-nearlcrews-ui ${stampedVersion}, expected ${expectedUiVersion}.`,
    );
  }
  for (const fallback of ['Plugin Configuration Unavailable', 'Error loading component']) {
    if ((await page.getByText(fallback, { exact: true }).count()) > 0) {
      throw new Error(`Signal K Admin displayed "${fallback}".`);
    }
  }
} finally {
  await browser.close();
}

console.log(
  `Signal K at ${baseUrl.origin} enabled ${packageJson.name} with native history and Admin mounted its production panel.`,
);
