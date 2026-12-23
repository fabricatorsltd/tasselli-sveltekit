// The QR approval with the device key (Tasselli 0.39, RFC 0011) as the browser runs it: a code from the BFF, then polls
// until the person approved it in the app, refused it or let it lapse. Plain TypeScript, so a product can run it on a
// screen of its own; `AuthFlow` and `StepUpDialog` share it.
import { errorCode, type CeremonyAnswer, type CeremonyClient } from './ceremony.js';

/** A code to show, as the BFF answers it (`DeviceKeyApproval` of `/ceremonies`). Never log it. */
export interface ApprovalCode {
  approvalId: string;
  /** What the QR code carries, and what "Open in the app" opens on the phone itself. */
  link: string;
  /** The two digits the person types in the app. */
  number: string;
  expiresAt: string;
  /** The seconds left when the BFF answered: a countdown from it does not depend on this device's clock. */
  expiresInSeconds: number;
  retryAfterSeconds: number;
}

/** The begin operations; the completion is the same path with `/complete`. */
export const approvalOperations = Object.freeze({ signIn: '/login/second-factor/device-key-approval', stepUp: '/step-up/device-key-approval' } as const);

/** What the approval is for, sent by a step-up only: an account change, or the confirmable write it confirms. */
export type ApprovalPurpose = { purpose?: 'accountChange' } | { originalRequestId?: string };

/** Asks for a code. A new code ends the one before it. */
export async function beginApproval(client: CeremonyClient, path: string, purpose: ApprovalPurpose = {}): Promise<ApprovalCode> {
  const send = async () => (await client.operation<ApprovalCode>(path, purpose)).value;
  let code: ApprovalCode | undefined;
  try {
    code = await send();
  } catch (error) {
    // The begin before this one got no answer; the BFF says so once, and the next one runs with a new request id.
    if (errorCode(error) !== 'Bff.OutcomeUnknown') throw error;
    code = await send();
  }
  if (!code || typeof code.approvalId !== 'string' || typeof code.link !== 'string' || !code.link.startsWith('https://') || typeof code.number !== 'string' || !(code.expiresInSeconds > 0) || !(code.retryAfterSeconds > 0)) {
    throw new TypeError('The approval answer has no code.');
  }
  return code;
}

/**
 * How a code ended without an approval: `refused` in the app (or replaced by a newer code), `expired`, or `spent`
 * (already used or no longer known, which is no refusal). Each asks for a new code.
 */
export type ApprovalEnd = 'refused' | 'expired' | 'spent';

export interface ApprovalEvents {
  /** The app opened the code; called once. */
  opened: () => void;
  /** The person approved: the answer of the completion. Also called for a poll that was under way when `stop` was. */
  approved: (answer: CeremonyAnswer) => void;
  ended: (end: ApprovalEnd) => void;
  /** Any other failure, which ends the polling: the login behind the code is over, for example. */
  failed: (error: unknown) => void;
}

const ends: Readonly<Record<string, ApprovalEnd>> = {
  'Authentication.ApprovalRefused': 'refused',
  'Authentication.ApprovalExpired': 'expired',
  'Authentication.InvalidProof': 'spent',
  'Bff.ChallengeExpired': 'spent',
};

// A poll with no answer after this long counts as lost.
const answerTimeoutMs = 15_000;

// An answer that never came, or a host that is busy: the code still stands, and the BFF polls it with the same id.
function unanswered(error: unknown): boolean {
  const status = typeof error === 'object' && error !== null ? (error as { status?: unknown }).status : undefined;
  const code = errorCode(error);
  if (code === undefined) return error instanceof Error && error.name === 'AbortError';
  return (typeof status === 'number' && status >= 500) || status === 429 || ['Bff.NetworkFailure', 'Bff.ResponseInterrupted', 'Bff.OutcomeUnknown', 'Authentication.Conflict'].includes(code);
}

/**
 * Polls a code until it ends: one request at a time, `retryAfterSeconds` after the answer before it, five times slower
 * (at least 10 seconds) while the page is hidden and at once when it shows again. It stops when the code expires, but a
 * poll whose answer was lost just before is sent once more, since the person may have approved. Answers the function
 * that stops it; a poll under way is not cancelled, and only its approval is still reported.
 */
export function watchApproval(client: CeremonyClient, path: string, code: ApprovalCode, on: ApprovalEvents): () => void {
  const deadline = Date.now() + code.expiresInSeconds * 1000;
  let interval = code.retryAfterSeconds * 1000;
  let last = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let polling = false;
  let stopped = false;
  let opened = false;
  let lost = false;
  let over = false;

  const stop = () => {
    stopped = true;
    clearTimeout(timer);
    document.removeEventListener('visibilitychange', schedule);
  };
  const end = (reason: ApprovalEnd) => {
    if (stopped) return;
    stop();
    on.ended(reason);
  };

  function schedule() {
    clearTimeout(timer);
    if (stopped || polling) return;
    const now = Date.now();
    const pause = document.visibilityState === 'hidden' ? Math.max(interval * 5, 10_000) : interval;
    timer = setTimeout(turn, Math.max(0, Math.min(last + pause, deadline) - now));
  }

  function turn() {
    if (Date.now() < deadline) return void poll();
    if (!lost || over) return end('expired');
    over = true;
    void poll();
  }

  async function poll() {
    polling = true;
    const patience = new AbortController();
    const limit = setTimeout(() => patience.abort(), answerTimeoutMs);
    try {
      const answer = await client.operation<{ status?: unknown; retryAfterSeconds?: unknown }>(`${path}/complete`, { approvalId: code.approvalId }, { signal: patience.signal });
      const { status, retryAfterSeconds } = answer.value ?? {};
      if (status !== 'pending' && status !== 'opened') {
        stop();
        on.approved(answer);
        return;
      }
      lost = false;
      if (typeof retryAfterSeconds === 'number' && retryAfterSeconds > 0) interval = retryAfterSeconds * 1000;
      if (status === 'opened' && !opened && !stopped) {
        opened = true;
        on.opened();
      }
    } catch (error) {
      const known = ends[errorCode(error) ?? ''];
      if (known) return end(known);
      if (!unanswered(error)) {
        if (stopped) return;
        stop();
        on.failed(error);
        return;
      }
      lost = true;
      const wait = (error as { retryAfterSeconds?: unknown }).retryAfterSeconds;
      if (typeof wait === 'number' && wait * 1000 > interval) interval = wait * 1000;
    } finally {
      clearTimeout(limit);
      polling = false;
      last = Date.now();
    }
    schedule();
  }

  document.addEventListener('visibilitychange', schedule);
  schedule();
  return stop;
}
