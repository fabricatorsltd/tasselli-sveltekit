// Builds the fixture: the browser's script and the Node server with esbuild, the Worker with wrangler as a
// product deploys it. Nothing is deployed.
import { spawnSync } from 'node:child_process';
import { cp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { unstable_readConfig } from 'wrangler';

const root = import.meta.dirname;
const dist = join(root, 'dist');
await rm(dist, { recursive: true, force: true });
await cp(join(root, 'public'), join(dist, 'public'), { recursive: true });
const require = createRequire(import.meta.url);
// The one wrangler brings.
const { build } = createRequire(require.resolve('wrangler'))('esbuild');
const common = { absWorkingDir: root, bundle: true, format: 'esm', target: 'es2022', logLevel: 'warning', tsconfigRaw: {} };
await build({ ...common, entryPoints: ['src/client.ts'], outfile: 'dist/public/client.js' });
await build({ ...common, entryPoints: ['src/server.ts'], outfile: 'dist/server.js', platform: 'node' });

const wrangler = join(dirname(require.resolve('wrangler/package.json')), 'bin', 'wrangler.js');
const worker = join(dist, 'worker');
const { status } = spawnSync(process.execPath, [wrangler, 'deploy', '--dry-run', '--outdir', worker], { cwd: root, stdio: ['ignore', 'ignore', 'inherit'], env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } });
if (status !== 0) throw new Error(`wrangler exited with ${status}`);
// What adapter-cloudflare writes beside its Worker, so the checks load both the same way.
const { vars, compatibility_date, compatibility_flags } = unstable_readConfig({ config: join(root, 'wrangler.jsonc') });
await writeFile(join(worker, 'wrangler.json'), JSON.stringify({ main: 'worker.js', vars, compatibility_date, compatibility_flags }));
