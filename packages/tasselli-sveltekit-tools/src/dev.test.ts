/// <reference types="node" />
import { createServer } from 'vite';
import { assert, test } from 'vitest';
import { hardenDevServer, redactQuery } from './dev.ts';

test('query strings are cut from request lines and absolute URLs', () => {
  assert.strictEqual(redactQuery('200 GET /auth/oidc/callback?code=abc&state=xyz'), '200 GET /auth/oidc/callback?[query]');
  assert.strictEqual(redactQuery('POST https://app.example/reset?token=t 302'), 'POST https://app.example/reset?[query] 302');
  assert.strictEqual(redactQuery('fetch failed: https://api.example/x?secret=1, retrying'), 'fetch failed: https://api.example/x?[query] retrying');
  assert.strictEqual(redactQuery('GET /plain 200'), 'GET /plain 200');
  assert.strictEqual(redactQuery('a?b in prose stays'), 'a?b in prose stays');
  assert.strictEqual(redactQuery('redirect to https://app.example?code=1'), 'redirect to https://app.example?[query]');
  assert.strictEqual(redactQuery('opened /reset?token=abc in the browser'), 'opened /reset?[query] in the browser');
});

test('the dev server answers a malformed URI with 400 and redacts what it logs', async () => {
  const logged: string[] = [];
  const record = (message: string) => void logged.push(message);
  const customLogger = { info: record, warn: record, warnOnce: record, error: record, clearScreen: () => undefined, hasErrorLogged: () => false, hasWarned: false };
  const server = await createServer({
    configFile: false,
    customLogger,
    root: import.meta.dirname,
    server: { port: 0, host: '127.0.0.1' },
    plugins: [hardenDevServer({ streams: false })],
  });
  try {
    await server.listen();
    const address = server.httpServer!.address() as { port: number };
    const response = await fetch(`http://127.0.0.1:${address.port}/%E0%A4%A`);
    assert.strictEqual(response.status, 400);
    assert.strictEqual(await response.text(), 'Malformed URI');
    const ok = await fetch(`http://127.0.0.1:${address.port}/missing-file.txt`);
    assert.notStrictEqual(ok.status, 400, 'well-formed paths pass through');
    server.config.logger.info('GET /auth?code=secret');
    server.config.logger.error('failed https://api.example/x?token=secret');
    assert.include(logged.join('\n'), 'GET /auth?[query]');
    assert.notInclude(logged.join('\n'), 'secret');
  } finally {
    await server.close();
  }
});
