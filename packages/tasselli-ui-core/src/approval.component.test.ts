import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { failure, fakeClient, type Handler } from '../test/fixtures.js';
import { approvalOperations, beginApproval, watchApproval, type ApprovalCode, type ApprovalEvents } from './approval.js';

const path = approvalOperations.stepUp;
const poll = `${path}/complete`;
const code: ApprovalCode = { approvalId: 'A'.repeat(43), link: `https://app.example/approve#${'A'.repeat(43)}`, number: '42', expiresAt: '2026-01-01T00:02:00Z', expiresInSeconds: 120, retryAfterSeconds: 2 };
const waiting = (status = 'pending', retryAfterSeconds = 2) => ({ state: null, value: { status, retryAfterSeconds } });
const reject = (name: string, extra: Record<string, unknown> = {}) => Promise.reject(failure(name, extra));

let visibility = 'visible';
function show(state: 'visible' | 'hidden') {
  visibility = state;
  document.dispatchEvent(new Event('visibilitychange'));
}

function watch(handler: Handler, given = code) {
  const client = fakeClient({ [poll]: handler });
  const events = { opened: vi.fn(), approved: vi.fn(), ended: vi.fn(), failed: vi.fn() } satisfies ApprovalEvents;
  const stop = watchApproval(client, path, given, events);
  return { client, events, stop, polls: () => client.count(poll) };
}
const pass = (seconds: number) => vi.advanceTimersByTimeAsync(seconds * 1000);

beforeEach(() => {
  vi.useFakeTimers();
  visibility = 'visible';
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
});
afterEach(() => {
  vi.useRealTimers();
  Reflect.deleteProperty(document, 'visibilityState');
});

describe('beginApproval', () => {
  it('sends the purpose, and once more when the begin before it is unknown', async () => {
    const client = fakeClient({ [path]: (_body, attempt) => (attempt === 1 ? reject('Bff.OutcomeUnknown', { status: 409 }) : { state: null, value: code }) });
    await expect(beginApproval(client, path, { purpose: 'accountChange' })).resolves.toEqual(code);
    expect(client.calls.map((call) => call.body)).toEqual([{ purpose: 'accountChange' }, { purpose: 'accountChange' }]);
  });

  it('refuses an answer without a code or with a link that is not https', async () => {
    for (const value of [undefined, { ...code, link: 'javascript:alert(1)' }, { ...code, number: undefined }]) {
      await expect(beginApproval(fakeClient({ [path]: { state: null, value } }), path)).rejects.toThrow(TypeError);
    }
  });
});

describe('watchApproval', () => {
  it('polls every retryAfterSeconds, says once that the app opened the code, and reports the approval', async () => {
    const answers = [waiting(), waiting('opened', 3), waiting('opened', 3), { state: null }];
    const { client, events, polls } = watch((_body, attempt) => answers[attempt - 1]!);
    await pass(1.9);
    expect(polls()).toBe(0);
    await pass(0.1);
    expect(polls()).toBe(1);
    await pass(2);
    expect(polls()).toBe(2);
    await pass(2.9);
    expect(polls(), 'the host asked for 3 seconds').toBe(2);
    await pass(0.1);
    await pass(3);
    expect(events.approved).toHaveBeenCalledExactlyOnceWith({ state: null });
    expect(events.opened).toHaveBeenCalledTimes(1);
    await pass(300);
    expect(polls()).toBe(4);
    expect(client.calls.every((call) => (call.body as { approvalId: string }).approvalId === code.approvalId)).toBe(true);
    expect([events.ended.mock.calls.length, events.failed.mock.calls.length]).toEqual([0, 0]);
  });

  it('never has two polls under way, however slow the answer or often the page shows', async () => {
    let release!: () => void;
    const { polls } = watch(() => new Promise((resolve) => (release = () => resolve(waiting()))));
    await pass(2);
    await pass(8);
    show('hidden');
    show('visible');
    await pass(1);
    expect(polls()).toBe(1);
    release();
    await pass(1.9);
    expect(polls()).toBe(1);
    await pass(0.1);
    expect(polls()).toBe(2);
  });

  it('slows down while the page is hidden and polls at once when it shows again', async () => {
    const { polls } = watch(() => waiting());
    show('hidden');
    await pass(9.9);
    expect(polls()).toBe(0);
    await pass(0.1);
    expect(polls()).toBe(1);
    await pass(5);
    show('visible');
    await pass(0);
    expect(polls()).toBe(2);
    show('hidden');
    show('visible');
    await pass(1.9);
    expect(polls(), 'but never sooner than the host asked').toBe(2);
    await pass(0.1);
    expect(polls()).toBe(3);
  });

  it.each([
    ['Authentication.ApprovalRefused', 409, 'refused'],
    ['Authentication.ApprovalExpired', 409, 'expired'],
    ['Authentication.InvalidProof', 400, 'spent'],
    ['Bff.ChallengeExpired', 409, 'spent'],
  ])('ends on %s as %s, and never polls again', async (name, status, end) => {
    const { events, polls } = watch(() => reject(name, { status }));
    await pass(300);
    expect(events.ended).toHaveBeenCalledExactlyOnceWith(end);
    expect(polls()).toBe(1);
    expect(events.failed).not.toHaveBeenCalled();
  });

  it('stops when the code expires', async () => {
    const { events, polls } = watch(() => waiting(), { ...code, expiresInSeconds: 5 });
    await pass(5);
    expect(events.ended).toHaveBeenCalledExactlyOnceWith('expired');
    const count = polls();
    await pass(60);
    expect(polls()).toBe(count);
  });

  it('goes on after a lost answer, and waits as long as a busy host asks', async () => {
    const answers = [() => reject('Bff.NetworkFailure', { status: 0 }), () => reject('Bff.BackendUnavailable', { status: 503 }), () => reject('Backend.RateLimited', { status: 429, retryAfterSeconds: 7 }), () => ({ state: null })];
    const { events, polls } = watch((_body, attempt) => answers[attempt - 1]!());
    await pass(6);
    expect(polls()).toBe(3);
    await pass(6.9);
    expect(polls()).toBe(3);
    await pass(0.1);
    expect(events.approved).toHaveBeenCalledTimes(1);
  });

  it('gives up on a poll without an answer after 15 seconds and sends it again', async () => {
    const client = fakeClient();
    let calls = 0;
    client.operation = ((_path: string, _body: unknown, options: { signal: AbortSignal }) =>
      ++calls > 1 ? Promise.resolve({ state: null }) : new Promise((_, refuse) => options.signal.addEventListener('abort', () => refuse(options.signal.reason)))) as never;
    const approved = vi.fn();
    watchApproval(client, path, code, { opened: vi.fn(), approved, ended: vi.fn(), failed: vi.fn() });
    await pass(17);
    expect([calls, approved.mock.calls.length]).toEqual([1, 0]);
    await pass(2);
    expect([calls, approved.mock.calls.length]).toEqual([2, 1]);
  });

  it('sends a poll whose answer was lost just before the end once more, then expires', async () => {
    const approvedLate = watch((_body, attempt) => (attempt === 1 ? reject('Bff.NetworkFailure', { status: 0 }) : { state: null }), { ...code, expiresInSeconds: 3 });
    await pass(3);
    expect(approvedLate.events.approved).toHaveBeenCalledTimes(1);
    expect(approvedLate.events.ended).not.toHaveBeenCalled();

    const offline = watch(() => reject('Bff.NetworkFailure', { status: 0 }), { ...code, expiresInSeconds: 3 });
    await pass(60);
    expect(offline.events.ended).toHaveBeenCalledExactlyOnceWith('expired');
    expect(offline.polls()).toBe(2);
  });

  it('reports any other failure and stops', async () => {
    const { events, polls } = watch(() => reject('Bff.FlowExpired', { status: 409 }));
    await pass(60);
    expect(events.failed).toHaveBeenCalledTimes(1);
    expect([polls(), events.ended.mock.calls.length]).toEqual([1, 0]);
  });

  it('stops at once; a poll under way reports only an approval', async () => {
    const idle = watch(() => waiting());
    idle.stop();
    show('hidden');
    show('visible');
    await pass(60);
    expect(idle.polls()).toBe(0);

    for (const [answer, approvals] of [[() => waiting('opened'), 0], [() => reject('Authentication.ApprovalRefused', { status: 409 }), 0], [() => reject('Bff.FlowExpired', { status: 409 }), 0], [() => ({ state: null }), 1]] as const) {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const { events, stop, polls } = watch(async () => (await gate, answer()));
      await pass(2);
      stop();
      release();
      await pass(60);
      expect(polls()).toBe(1);
      expect([events.approved, events.opened, events.ended, events.failed].map((event) => event.mock.calls.length)).toEqual([approvals, 0, 0, 0]);
    }
  });
});
