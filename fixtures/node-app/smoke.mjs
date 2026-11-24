// Starts the adapter-node build and checks that the Kit modules work in a real server.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import assert from 'node:assert/strict';

const valid = {
  FIXTURE_PUBLIC_ORIGIN: 'https://app.example',
  FIXTURE_BACKEND_ORIGIN: 'https://api.example',
  FIXTURE_BFF_SECRET: 'fixture-secret-'.padEnd(40, 'x'),
};

// Port 0 lets the system pick a free port; the server prints the one it got.
async function withServer(env, run) {
  const server = spawn(process.execPath, ['build/index.js'], {
    env: { ...process.env, ...env, HOST: '127.0.0.1', PORT: '0', ORIGIN: 'https://app.example' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  try {
    const base = await new Promise((resolve, reject) => {
      let output = '';
      server.stdout.on('data', (chunk) => {
        output += chunk;
        const match = /Listening on (http:\/\/\S+)/.exec(output);
        if (match) resolve(match[1]);
      });
      server.once('exit', (code) => reject(new Error(`the server exited with ${code}: ${output}`)));
    });
    await run(base);
  } finally {
    server.kill();
    await once(server, 'exit');
  }
}

await withServer(valid, async (base) => {
  const page = await fetch(`${base}/`, { headers: { cookie: 'tz=Europe/Berlin; PARAGLIDE_LOCALE=de' } });
  const html = await page.text();
  assert.equal(page.status, 200);
  assert.match(html, /<html lang="de" data-timezone="Europe\/Berlin">/);
  assert.match(html, /data-testid="released">01\.07\.2026, 14:00</, 'formatted in the request zone and locale');
  assert.match(page.headers.get('x-trace-id') ?? '', /^[0-9a-f]{32}$/);
  assert.equal(page.headers.get('x-robots-tag'), 'noindex, nofollow', 'every page is private');
  assert.match(html, /<meta name="robots" content="noindex, nofollow">/);

  const healthResponse = await fetch(`${base}/health`, { headers: { cookie: 'tz=Mars/Olympus; PARAGLIDE_LOCALE=fr' } });
  assert.equal(healthResponse.headers.get('x-robots-tag'), 'noindex, nofollow', 'JSON is covered too');
  const health = await healthResponse.json();
  assert.deepEqual(health.presentation, { locale: 'en', timeZone: 'UTC', origin: { locale: 'fallback', timeZone: 'fallback' } });

  const robots = await fetch(`${base}/robots.txt`);
  assert.equal(await robots.text(), 'User-agent: *\nDisallow: /api/\n', 'a private-only product disallows only the API');
});

await withServer({ ...valid, FIXTURE_BFF_SECRET: 'short' }, async (base) => {
  const response = await fetch(`${base}/health`);
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('x-robots-tag'), 'noindex, nofollow', 'the 503 answer is private');
  const body = await response.json();
  assert.equal(body.code, 'Bff.InvalidConfiguration');
  assert.doesNotMatch(JSON.stringify(body), /short|FIXTURE_/, 'no configuration detail reaches the client');
});

console.log('node fixture: smoke checks passed');
