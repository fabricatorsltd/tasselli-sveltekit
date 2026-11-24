// Runs the unit tests under several process zones: formatting must follow the request zone, never TZ.
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const zones = ['UTC', 'Europe/Rome', 'America/Los_Angeles', 'Asia/Kolkata', 'Pacific/Kiritimati'];
let failed = false;
for (const zone of zones) {
  const run = spawnSync(process.execPath, [resolve(root, 'node_modules/vitest/vitest.mjs'), 'run', '--reporter=dot'], {
    cwd: root,
    env: { ...process.env, TZ: zone },
    encoding: 'utf8',
  });
  const summary = /Tests\s+(.+)/.exec(run.stdout.replace(/\x1b\[[0-9;]*m/g, ''))?.[1]?.trim() ?? 'no summary';
  console.log(`TZ=${zone}: ${summary}`);
  if (run.status !== 0) {
    failed = true;
    process.stdout.write(run.stdout + run.stderr);
  }
}
process.exitCode = failed ? 1 : 0;
