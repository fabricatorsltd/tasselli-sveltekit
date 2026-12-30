import type { HttpMethod, RouteMatcher } from '../core/transport.ts';
import { AppError } from './app-error.ts';
import { idempotencyKeyPattern, mediaTypeOf } from './header-values.ts';
import { memoryFactor, type Reservation, type UploadBudget } from './upload-budget.ts';
import { readUploadBody } from './upload-body.ts';

/** Holds the file for the Kit, which can let go of it. `blob()` throws after that. */
export interface UploadBytes {
  readonly size: number;
  blob(): Blob;
}

export type UploadRoute = NonNullable<RouteMatcher['upload']>;

export const maxUploadBytes = 10_485_760;

const readingMs = 40_000;
// The live request gives up 10 seconds before its part of the budget lapses, as it does while it reads.
const waitingMs = 120_000;
const giveUpWaitingMs = 110_000;
const betweenCallsMs = 10_000;

/** The uploads of one transport: its routes, and the memory they share. */
export interface UploadGate {
  route(method: HttpMethod, path: string): RouteMatcher;
  budget: UploadBudget;
}

// Kept off the public Transport, so an application's own implementation of it still fits.
export const uploadGates = new WeakMap<object, UploadGate>();

/** The end of the upload whose action runs, by the browser's request: every backend call of the action moves it. */
export const uploadCalls = new WeakMap<Request, (timeoutMs: number) => void>();

/** Refuses a route at creation whose `upload` cannot work, or whose largest file does not fit in half of the budget. */
export function checkUploadRoute(route: RouteMatcher, budgetBytes: number): void {
  const { upload } = route;
  if (upload === undefined) return;
  const where = `route ${route.method} ${route.path}`;
  if (!upload || typeof upload !== 'object' || !Array.isArray(upload.types) || upload.types.length === 0 || !upload.types.every((type) => typeof type === 'string' && !type.includes('*') && !type.includes(';') && mediaTypeOf(type) !== undefined)) {
    throw new TypeError(`The upload of ${where} must list its media types, such as "image/png", without parameters or wildcards.`);
  }
  if (!Number.isInteger(upload.maxBytes) || upload.maxBytes < 1 || upload.maxBytes > maxUploadBytes) {
    throw new TypeError(`The upload.maxBytes of ${where} must be an integer from 1 to ${maxUploadBytes}.`);
  }
  if (route.method === 'GET' || route.confirmable || route.bodyless) throw new TypeError(`Upload ${where} cannot be a GET, confirmable or bodyless: such a call takes no file.`);
  if (upload.maxBytes * memoryFactor > Math.floor(budgetBytes / 2)) {
    throw new TypeError(`The upload.maxBytes of ${where} does not fit: ${memoryFactor} times it must be at most half of uploadBudgetBytes, ${budgetBytes}.`);
  }
}

/** Refuses a type or a size the route does not take: before the read, and again before the send. */
export function checkUpload(upload: UploadRoute, contentType: string | null, size: number): void {
  const type = mediaTypeOf(contentType);
  if (type === undefined || !upload.types.some((accepted) => accepted.toLowerCase() === type)) throw new AppError('Bff.UnsupportedMediaType', 415);
  if (size > upload.maxBytes) throw new AppError('Bff.InputTooLarge', 413);
}

export interface AdmittedUpload {
  contentType: string;
  idempotencyKey: string | undefined;
  maxBytes: number;
  declared: number | undefined;
}

/** What the headers of an upload say, checked against its route before a byte is read. */
export function admitUpload(gate: UploadGate, request: Request, method: HttpMethod, path: string, needsKey: boolean): AdmittedUpload {
  const route = gate.route(method, path);
  if (!route.upload) throw new AppError('Bff.InvalidConfiguration', 503);
  const { headers } = request;
  if (headers.has('content-encoding')) throw new AppError('Bff.UnsupportedMediaType', 415);
  const length = headers.get('content-length');
  const declared = length !== null && /^[0-9]{1,15}$/.test(length) ? Number(length) : undefined;
  const contentType = headers.get('content-type');
  checkUpload(route.upload, contentType, declared ?? 0);
  // Only an idempotent route sends a key on.
  const key = route.idempotent ? headers.get('idempotency-key') : null;
  if (key === null ? needsKey && route.idempotent : !idempotencyKeyPattern.test(key)) throw new AppError('Bff.InvalidRequest', 400);
  return { contentType: contentType!, idempotencyKey: key ?? undefined, maxBytes: route.upload.maxBytes, declared };
}

/** One upload of a live request: its part of the budget and its file, which go together. */
export interface HeldUpload {
  readonly file: UploadBytes;
  read(): Promise<void>;
  /** Runs `open`, which waits for the lock, and gives up with 503 `Bff.UploadsBusy` when the lock does not come in time. */
  waiting<T>(open: () => Promise<T>): Promise<T>;
  /** The action starts. Throws when the request gave up meanwhile. */
  sending(): void;
  end(): void;
}

export function holdUpload(gate: UploadGate, request: Request, { maxBytes, declared }: AdmittedUpload, owner: string): HeldUpload {
  const { budget } = gate;
  const part: Reservation = budget.reserve(owner, declared ?? maxBytes, readingMs);
  let blob: Blob | undefined;
  let size = 0;
  let over = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const end = () => {
    over = true;
    blob = undefined;
    clearTimeout(timer);
    uploadCalls.delete(request);
    budget.release(part);
  };
  const endIn = (ms: number, then: () => void) => {
    clearTimeout(timer);
    timer = setTimeout(then, ms);
    (timer as { unref?: () => void }).unref?.();
  };
  const gone = () => new AppError('Bff.BackendUnavailable', 503);

  return {
    file: {
      get size() {
        return size;
      },
      blob() {
        if (!blob) throw gone();
        return blob;
      },
    },
    async read() {
      blob = await readUploadBody(request, maxBytes, declared, () => void budget.renew(part, readingMs));
      size = blob.size;
    },
    waiting(open) {
      return new Promise((resolve, reject) => {
        const giveUp = () => {
          end();
          reject(new AppError('Bff.UploadsBusy', 503));
        };
        if (!budget.renew(part, waitingMs)) return giveUp();
        endIn(giveUpWaitingMs, giveUp);
        open().then(resolve, reject);
      });
    },
    sending() {
      const renew = (ms: number) => {
        if (over) return;
        if (!budget.renew(part, ms, true)) return end();
        endIn(part.ends - Date.now(), end);
      };
      // The wait may have more time left than the action has for its first call.
      if (over || !budget.renew(part, betweenCallsMs)) {
        end();
        throw new AppError('Bff.UploadsBusy', 503);
      }
      endIn(betweenCallsMs, end);
      uploadCalls.set(request, (timeoutMs) => renew(timeoutMs + betweenCallsMs));
    },
    end,
  };
}
