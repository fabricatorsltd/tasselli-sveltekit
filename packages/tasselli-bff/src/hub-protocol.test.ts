import { assert, test } from 'vitest';
import { hubClient, type HubClientOptions, type HubSocket } from './internal/hub-protocol.ts';

// The JSON hub protocol client against both hubs it speaks to: the notification hub (`Watch(scope)`, pushes `inbox`,
// refuses with `Notifications.Denied`) and the presence hub (`Watch(type, id)`, pushes `changed` and `denied`, refuses
// with `Presence.Denied`).

const separator = '\u001e';

function socketOf() {
  const sent: unknown[] = [];
  let text: (value: string) => void = () => undefined;
  const closers: Array<() => void> = [];
  let closes = 0;
  const socket: HubSocket = {
    send: (value) => void value.split(separator).filter(Boolean).forEach((record) => sent.push(JSON.parse(record))),
    close: () => void closes++,
    onText: (listener) => (text = listener),
    onClose: (listener) => void closers.push(listener),
  };
  return { socket, sent, closes: () => closes, push: (value: unknown) => text(`${JSON.stringify(value)}${separator}`), end: () => closers.forEach((close) => close()) };
}

const notificationHub = { method: 'Watch', target: 'inbox', deniedCode: 'Notifications.Denied' } as const;
const presenceHub = { method: 'Watch', target: 'changed', deniedCode: 'Presence.Denied', deniedTarget: 'denied' } as const;

function open(hub: Pick<HubClientOptions, 'method' | 'target' | 'deniedCode' | 'deniedTarget'>, args: string[]) {
  const wire = socketOf();
  const events: string[] = [];
  const client = hubClient(wire.socket, { messageBytes: 1_000, ...hub, arguments: args, pushed: () => events.push('pushed'), ended: (outcome) => events.push(outcome) });
  const watching = client.watch(1_000);
  wire.push({});
  return { wire, events, client, watching };
}

test('the notification hub: Watch with the scope, inbox pushes counted, a pushed denied ignored', async () => {
  const { wire, events, watching } = open(notificationHub, ['company:42']);
  assert.deepEqual(wire.sent, [{ protocol: 'json', version: 1 }, { type: 1, invocationId: '1', target: 'Watch', arguments: ['company:42'] }]);
  wire.push({ type: 3, invocationId: '1' });
  assert.strictEqual(await watching, 'watching');
  wire.push({ type: 1, target: 'inbox', arguments: [{ v: 1 }] });
  wire.push({ type: 1, target: 'changed', arguments: [{ eventId: 'x' }] });
  wire.push({ type: 1, target: 'denied', arguments: [] });
  assert.deepEqual(events, ['pushed'], 'only its own target counts, and the notification hub has no denied push');
  assert.strictEqual(wire.closes(), 0);
});

test('the notification hub: its denied code stops, any other refusal retries', async () => {
  const denied = open(notificationHub, ['a']);
  denied.wire.push({ type: 3, invocationId: '1', error: 'An unexpected error occurred invoking Watch: HubException: Notifications.Denied' });
  assert.strictEqual(await denied.watching, 'denied');
  const presence = open(notificationHub, ['a']);
  presence.wire.push({ type: 3, invocationId: '1', error: 'HubException: Presence.Denied' });
  assert.strictEqual(await presence.watching, 'retry', 'the presence code means nothing to the notification hub');
});

test('the presence hub: Watch with the type and the id, changed pushes counted', async () => {
  const { wire, events, watching } = open(presenceHub, ['order', '8812']);
  assert.deepEqual(wire.sent[1], { type: 1, invocationId: '1', target: 'Watch', arguments: ['order', '8812'] });
  wire.push({ type: 3, invocationId: '1' });
  assert.strictEqual(await watching, 'watching');
  wire.push({ type: 1, target: 'changed', arguments: [{ eventId: 'e', type: 'presence.changed', revision: 123456789 }] });
  wire.push({ type: 1, target: 'inbox', arguments: [] });
  assert.deepEqual(events, ['pushed']);
});

test('the presence hub: Presence.Denied stops, Presence.Unavailable retries', async () => {
  const denied = open(presenceHub, ['order', '1']);
  denied.wire.push({ type: 3, invocationId: '1', error: 'An unexpected error occurred invoking Watch: HubException: Presence.Denied' });
  assert.strictEqual(await denied.watching, 'denied');
  const unavailable = open(presenceHub, ['order', '1']);
  unavailable.wire.push({ type: 3, invocationId: '1', error: 'HubException: Presence.Unavailable' });
  assert.strictEqual(await unavailable.watching, 'retry');
});

test('the presence hub: a pushed denied after the watch ends it as denied, once, and closes the socket', async () => {
  const { wire, events, watching } = open(presenceHub, ['order', '1']);
  wire.push({ type: 3, invocationId: '1' });
  assert.strictEqual(await watching, 'watching');
  wire.push({ type: 1, target: 'denied', arguments: [] });
  wire.push({ type: 1, target: 'changed', arguments: [{}] });
  wire.end();
  assert.deepEqual(events, ['denied'], 'nothing after the end, not even the socket closing');
  assert.strictEqual(wire.closes(), 1);
});

test('the presence hub: a pushed denied before the completion answers the watch as denied', async () => {
  const { wire, watching, events } = open(presenceHub, ['order', '1']);
  wire.push({ type: 1, target: 'denied', arguments: [] });
  assert.strictEqual(await watching, 'denied');
  assert.deepEqual(events, [], 'the watch answered; `ended` runs only after watching');
});

test('a close message names the code of the hub it came from', async () => {
  const { wire, events, watching } = open(presenceHub, ['order', '1']);
  wire.push({ type: 3, invocationId: '1' });
  await watching;
  wire.push({ type: 7, error: 'Connection closed with an error. HubException: Presence.Denied' });
  assert.deepEqual(events, ['denied']);
  const plain = open(presenceHub, ['order', '1']);
  plain.wire.push({ type: 3, invocationId: '1' });
  await plain.watching;
  plain.wire.push({ type: 7 });
  assert.deepEqual(plain.events, ['retry']);
});
