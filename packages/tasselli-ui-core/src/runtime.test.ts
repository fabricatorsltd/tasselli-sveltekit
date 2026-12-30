// Runs in Node and in workerd (scripts/workers-tests.mjs): the plain-TypeScript subpaths hold no Node or browser access.
import { assert, test } from 'vitest';
import { activation, isSkipKey, isStepUpRequired, phraseMatches, runAction } from './confirm.ts';
import { createTranslate, formatMessage, kitMessageKeys, kitMessages } from './messages.ts';
import { checkedNotificationLink, createNotificationFeed, eventSourceLive } from './notifications.ts';
import { createToaster } from './toast.ts';

const press = { shiftSkip: true, typed: false, requiresStepUp: false, shiftKey: true, source: 'pointer' as const };

test('shift skip: only Shift with shiftSkip runs the action', () => {
  assert.equal(activation(press), 'run');
  assert.equal(activation({ ...press, source: 'keyboard' }), 'run');
  assert.equal(activation({ ...press, shiftKey: false }), 'open');
  assert.equal(activation({ ...press, shiftSkip: false }), 'open');
  assert.equal(activation({ ...press, requiresStepUp: true }), 'open');
  assert.equal(activation({ ...press, typed: true }), 'open');
  assert.equal(activation({ ...press, pointerType: 'touch' }), 'open');
});

test('shift skip keys are Shift with Enter or Space and no other modifier', () => {
  const key = { key: 'Enter', shiftKey: true, altKey: false, ctrlKey: false, metaKey: false };
  assert.isTrue(isSkipKey(key));
  assert.isTrue(isSkipKey({ ...key, key: ' ' }));
  assert.isFalse(isSkipKey({ ...key, ctrlKey: true }));
  assert.isFalse(isSkipKey({ ...key, shiftKey: false }));
});

test('a typed phrase matches without case and surrounding spaces', () => {
  assert.isTrue(phraseMatches({ phrase: 'Acme' }, ' acme '));
  assert.isFalse(phraseMatches({ phrase: 'Acme', caseSensitive: true }, 'acme'));
});

test('a step-up refusal goes to the handler and the action runs again once', async () => {
  const refusal = { code: 'Bff.StepUpRequired' };
  assert.isTrue(isStepUpRequired(refusal));
  let calls = 0;
  const outcome = await runAction(
    async () => {
      calls += 1;
      if (calls === 1) throw refusal;
      return 'ok';
    },
    { stepUp: async () => true },
  );
  assert.deepEqual(outcome, { status: 'done', value: 'ok' });
  assert.equal(calls, 2);
  const unhandled = await runAction(async () => Promise.reject(refusal));
  assert.deepEqual(unhandled, { status: 'failed', error: refusal, stepUp: true });
});

test('a toaster holds one message and keeps no state outside itself', () => {
  const a = createToaster();
  const b = createToaster();
  a.show('Saved');
  assert.equal(a.current()?.text, 'Saved');
  assert.isUndefined(b.current());
  a.clearOnNavigation();
  assert.isUndefined(a.current());
});

test('the catalog and its translation helpers work without a DOM', () => {
  assert.equal(kitMessageKeys.length, Object.keys(kitMessages).length);
  assert.equal(createTranslate()('kit.dialog.close'), 'Close');
  assert.equal(createTranslate(() => ({ 'kit.dialog.close': 'Chiudi' }))('kit.dialog.close'), 'Chiudi');
  assert.equal(formatMessage('Type {phrase}', { phrase: 'x' }), 'Type x');
});

test('the notification feed and its link check load and run without a DOM', async () => {
  const reads: string[] = [];
  const feed = createNotificationFeed({ get: async <T>(path: string) => (reads.push(path), { unread: 2, capped: false } as T), operation: async () => undefined }, { scope: 'a' });
  const stop = feed.start();
  await feed.refresh();
  stop();
  assert.equal(feed.current().unread, 2);
  assert.equal(reads[0], '/api/notifications/unread?scope=a');
  eventSourceLive('/api/notifications/stream')('a', { notice() {}, connected() {} }).stop();
  const origin = 'https://app.example.com';
  assert.equal(checkedNotificationLink('/inbox/1', origin), '/inbox/1');
  assert.equal(checkedNotificationLink('https://app.example.com/a', origin), 'https://app.example.com/a');
  assert.equal(checkedNotificationLink('https://help.example.com/a', origin, ['https://help.example.com']), 'https://help.example.com/a');
  for (const refused of ['//evil.test/a', 'javascript:alert(1)', 'http://app.example.com/a', 'https://user:pw@app.example.com/a', 'https://evil.test/a', '/a\\b', ' /a', 'inbox/1', 'https://app.example.com:8443/a', null, '']) {
    assert.isNull(checkedNotificationLink(refused, origin), String(refused));
  }
});
