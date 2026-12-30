import { AppError } from './app-error.ts';

// The memory the uploads of one transport may take together. A request can end on Workers with nobody left to give its
// part back, and another request must never wait for one that ended: so this holds numbers and end times, never a promise,
// and a part whose end has passed counts for nobody.

/** A file is counted three times: what its first send takes as a `Blob`. */
export const memoryFactor = 3;

export interface Reservation {
  readonly owner: string;
  readonly bytes: number;
  ends: number;
}

export interface UploadBudget {
  /** A part for a file of `size` bytes, until `lifeMs` from now. 429 when the share of its owner is full, 503 when the whole is. */
  reserve(owner: string, size: number, lifeMs: number): Reservation;
  /** Moves the end to `lifeMs` from now; with `later`, only when that is later. False when the part is gone. */
  renew(part: Reservation, lifeMs: number, later?: boolean): boolean;
  release(part: Reservation): void;
}

/** The owner of every upload without a session. */
export const forwarded = 'forwarded';

/**
 * One person gets a quarter, or what the largest file of the routes (`largest` bytes) takes when that is more, and never more
 * than half: with the 64 MiB of Workers one file of 10 MiB is already almost half. The uploads without a session, of all
 * clients together, get half.
 */
export function uploadBudget(total: number, largest: number): UploadBudget {
  const parts = new Set<Reservation>();
  const half = Math.floor(total / 2);
  const share = Math.min(half, Math.max(Math.floor(total / 4), largest * memoryFactor));
  const drop = (now: number) => {
    for (const part of parts) if (part.ends <= now) parts.delete(part);
  };
  return {
    reserve(owner, size, lifeMs) {
      const now = Date.now();
      drop(now);
      const bytes = size * memoryFactor;
      const all = [...parts];
      const own = all.filter((part) => part.owner === owner);
      const full = (held: Reservation[], limit: number) => held.reduce((sum, part) => sum + part.bytes, bytes) > limit;
      const wait = (held: Reservation[]) => ({ retryAfterSeconds: Math.min(300, Math.max(1, Math.ceil((Math.min(...held.map((part) => part.ends)) - now) / 1000))) });
      if (full(own, owner === forwarded ? half : share)) throw new AppError('Bff.RateLimited', 429, wait(own));
      if (full(all, total)) throw new AppError('Bff.UploadsBusy', 503, wait(all));
      const part = { owner, bytes, ends: now + lifeMs };
      parts.add(part);
      return part;
    },
    renew(part, lifeMs, later = false) {
      const now = Date.now();
      if (part.ends <= now) parts.delete(part);
      if (!parts.has(part)) return false;
      part.ends = later ? Math.max(part.ends, now + lifeMs) : now + lifeMs;
      return true;
    },
    release: (part) => void parts.delete(part),
  };
}
