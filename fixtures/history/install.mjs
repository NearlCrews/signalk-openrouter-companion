import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readPackageJson } from '../../scripts/repository.mjs';
import { capacity, id } from './provider.mjs';

const host = process.argv[2];
if (!host) throw new Error('Pass a fresh disposable Signal K host directory.');
const provider = join(host, 'node_modules', id);
const configs = join(host, 'plugin-config-data');
mkdirSync(provider);
mkdirSync(configs, { recursive: true });
copyFileSync(new URL('provider.mjs', import.meta.url), join(provider, 'provider.mjs'));
writeFileSync(
  join(provider, 'package.json'),
  JSON.stringify({
    name: id,
    version: '1.0.0',
    main: 'provider.mjs',
    keywords: ['signalk-node-server-plugin'],
  }),
);

function enable(plugin, configuration) {
  writeFileSync(join(configs, `${plugin}.json`), JSON.stringify({ enabled: true, configuration }), {
    flag: 'wx',
  });
}
enable(id, {});
enable(readPackageJson().name, {
  history: { source: 'signalk' },
  openrouter: { localOnly: true },
  analyzers: { maintenance: { extraWatchedPaths: [capacity] } },
});

// Recent server installs may also ship a history provider. Select this fixture
// explicitly so the result is independent of the registration order.
writeFileSync(
  join(host, 'settings.json'),
  JSON.stringify({ historyApi: { defaultProvider: id } }),
  {
    flag: 'wx',
  },
);
