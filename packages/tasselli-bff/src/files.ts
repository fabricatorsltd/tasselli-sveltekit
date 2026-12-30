import type { BffEvent } from './event.ts';
import type { KitContext } from './context.ts';
import type { Elevation } from './elevation.ts';
import { AppError } from './internal/app-error.ts';
import { refuseOtherCopy } from './internal/copy.ts';
import { elevationWindows, windowOpen } from './internal/elevation-window.ts';
import { fixedFileHeaders } from './internal/file-headers.ts';
import { flowAccess } from './internal/flow-context.ts';
import { mediaTypeOf } from './internal/header-values.ts';
import { recordName } from './internal/record-name.ts';
import { admitUpload, holdUpload, uploadGates, type AdmittedUpload, type UploadBytes, type UploadGate } from './internal/upload.ts';
import { forwarded } from './internal/upload-budget.ts';
import type { Session } from './session.ts';
import type { HttpMethod, Transport, UpstreamResult } from './transport.ts';

export type { UploadBytes } from './internal/upload.ts';

// Files between the browser and the backend. The backend often repeats what the uploader wrote, so neither its type nor
// its file name reaches the browser as it came.

const shown = new Map([
  ['image/png', 'image/png'],
  ['image/jpeg', 'image/jpeg'],
  ['image/gif', 'image/gif'],
  ['image/webp', 'image/webp'],
  ['image/avif', 'image/avif'],
  ['text/plain', 'text/plain; charset=utf-8'],
]);
const saved = new Map([['application/pdf', 'application/pdf']]);

const token = "[!#$%&'*+.^_`|~0-9A-Za-z-]+";
const quoted = '"(?:[^"\\\\]|\\\\.)*"';
const parameter = new RegExp(`;[ \\t]*(${token})[ \\t]*=[ \\t]*(${quoted}|[^;]*)`, 'g');

function utf8(name: string): string {
  // A header holds bytes, one per character: a name sent as plain UTF-8 is read again as such.
  if (/^[\x00-\x7f]*$/.test(name) || /[^\x00-\xff]/.test(name)) return name;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(name, (character) => character.charCodeAt(0)));
  } catch {
    return name;
  }
}

function fileName(disposition: string | null): string {
  let plain: string | undefined;
  let extended: string | undefined;
  for (const [, name, value] of (disposition ?? '').matchAll(parameter)) {
    if (name!.toLowerCase() === 'filename') plain ??= utf8(value!.startsWith('"') ? value!.replace(/^"|"$/g, '').replace(/\\(.)/g, '$1') : value!.trim());
    else if (name!.toLowerCase() === 'filename*') {
      try {
        extended ??= decodeURIComponent(/^utf-8'[^']*'(.*)$/i.exec(value!.trim())![1]!);
      } catch {
        // Another charset, or not encoded as it says: the plain name counts.
      }
    }
  }
  // Without lone surrogates too, which cannot be encoded, and with the path separators as browsers write them.
  const clean = (name: string | undefined) => name?.replace(/[\p{Cc}\p{Cs}\p{Bidi_Control}\u2028\u2029]/gu, '').replace(/[/\\]/g, '_').trim();
  return shortened(clean(extended) || clean(plain) || '');
}

// Beyond this a file system refuses or cuts the name anyway, and a proxy may refuse the header: a letter can take 9 bytes there.
const longestName = 200;
const longestExtension = 20;

/** The name in at most 200 characters, cut before its extension. */
function shortened(name: string): string {
  const characters = [...name];
  if (characters.length <= longestName) return name;
  const dot = characters.lastIndexOf('.');
  const extension = dot > 0 && characters.length - dot <= longestExtension ? characters.slice(dot) : [];
  return characters.slice(0, longestName - extension.length).join('').trimEnd() + extension.join('');
}

function disposition(kind: 'inline' | 'attachment', name: string): string {
  if (name === '') return kind;
  // Some browsers decode a percent sign in the plain form.
  const ascii = name.replace(/[^\x20-\x7e]|["%]/gu, '_');
  if (ascii === name) return `${kind}; filename="${name}"`;
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

/**
 * The answer that gives the browser the file of a `download` route. The browser saves it; with `inline: true` it may show
 * a PNG, JPEG, GIF, WebP or AVIF image, or plain text. The type comes from a list of the Kit, `application/octet-stream`
 * for any other, and no header of the backend passes. A 204 stays an empty 204. A result without a file, from a route
 * not marked `download`, throws 503 `Bff.InvalidConfiguration`.
 */
export function fileResponse(result: UpstreamResult, options: { inline?: boolean } = {}): Response {
  if (result.status === 204) return new Response(null, { status: 204 });
  const { file } = result;
  if (!file) throw new AppError('Bff.InvalidConfiguration', 503);
  const type = mediaTypeOf(file.contentType) ?? '';
  const headers = new Headers(fixedFileHeaders);
  headers.set('Content-Type', shown.get(type) ?? saved.get(type) ?? 'application/octet-stream');
  headers.set('Content-Disposition', disposition(options.inline === true && shown.has(type) ? 'inline' : 'attachment', fileName(file.contentDisposition)));
  if (file.contentLength !== null) headers.set('Content-Length', String(file.contentLength));
  return new Response(file.body, { status: result.status, headers });
}

/** A file from the browser, as the options of the backend call: spread it into `upstream` or `authenticatedUpstream`. */
export interface UploadedBody {
  /** The bytes as they came, for this action only. */
  rawBody: UploadBytes;
  /** The type as it came, with the boundary of a form. */
  contentType: string;
  /** The page's own `Idempotency-Key`, on an `idempotent` route. */
  idempotencyKey?: string;
}

export interface UploadOptions {
  /** The method of the backend call, which finds the route. Defaults to the browser's. */
  method?: HttpMethod;
}

export interface SessionUploadOptions extends UploadOptions {
  /**
   * The route needs a step-up, and the action sends the file with `stepUpWrite`. An elevation window has to be open before the
   * file is read: a held proof is spent on a new one, also under an open window, and without either the answer is 409
   * `Bff.StepUpRequired`. The same 409 answers a window that ended before the action. A strategy or a host that opens no window is 503 `Bff.InvalidConfiguration`.
   */
  stepUp?: boolean;
}

function gateOf<E extends BffEvent = BffEvent>(transport: Transport<E>): UploadGate {
  const gate = uploadGates.get(transport);
  // A transport of another make has no budget to keep the file in.
  if (!gate) throw new AppError('Bff.InvalidConfiguration', 503);
  return gate;
}

const uploadedBody = (rawBody: UploadBytes, { contentType, idempotencyKey }: AdmittedUpload): UploadedBody => ({ rawBody, contentType, ...(idempotencyKey === undefined ? {} : { idempotencyKey }) });

/**
 * Takes a file of a signed-in person and runs `action` with it, in the browser's context. The route of `path` must declare
 * `upload`. The request is checked first (`admitWrite`, the session, the type, the length and, on an `idempotent` route, the
 * `Idempotency-Key`), then read without the browser's lock, and then the lock is held for the action. When the session ended or
 * changed during the read, the answer is 409 `Bff.BindingChanged` and nothing is sent. The action makes its first backend call
 * within 10 seconds; the file is there until it ends, also for a repeat after a refresh. With `stepUp: true` the file goes
 * with an elevation window, never with a proof.
 */
export async function withUpload<T, Product = unknown, State = unknown, E extends BffEvent = BffEvent>(
  bff: { readonly session: Session<Product, State, E>; readonly elevation?: Elevation<Product, E> },
  event: E,
  path: string,
  action: (context: KitContext<Product>, file: UploadedBody) => Promise<T>,
  options: SessionUploadOptions = {},
): Promise<T> {
  const { session } = bff;
  refuseOtherCopy('withUpload', 'session', session);
  refuseOtherCopy('withUpload', 'elevation', bff.elevation);
  const { layer, strategy } = session;
  const gate = gateOf(session.transport);
  const openWindow = options.stepUp && bff.elevation ? elevationWindows.get(bff.elevation) : undefined;
  if (options.stepUp && !openWindow) throw new AppError('Bff.InvalidConfiguration', 503);
  const signedIn = (context: KitContext<Product>) => {
    const facts = strategy.inspect(event, context);
    return facts.refreshable || facts.accessExpiresAt !== null;
  };
  const before = await layer.withContext(event, async (context) => {
    session.admitWrite(event, context);
    if (!signedIn(context)) throw new AppError('Bff.SignInRequired', 401);
    const admitted = admitUpload(gate, event.request, options.method ?? (event.request.method as HttpMethod), path, true);
    // Before anything is noted: the exchange can renew the session or read who is signed in.
    await openWindow?.(event, context);
    const { subject } = context;
    const id = subject === undefined ? flowAccess.get(layer)?.openedId(context) : undefined;
    return { admitted, subject, binding: strategy.binding?.(event, context), owner: subject === undefined ? `browser:${id === undefined ? '' : await recordName(id)}` : `person:${subject}` };
  });
  const held = holdUpload(gate, event.request, before.admitted, before.owner);
  try {
    await held.read();
    return await held.waiting(() =>
      layer.withContext(event, async (context) => {
        // The cookie of this request may name a context that is gone, or that belongs to somebody else by now.
        if (!signedIn(context) || strategy.binding?.(event, context) !== before.binding || (before.subject !== undefined && context.subject !== before.subject)) {
          throw new AppError('Bff.BindingChanged', 409);
        }
        if (openWindow && !windowOpen(context)) throw new AppError('Bff.StepUpRequired', 409);
        held.sending();
        return action(context, uploadedBody(held.file, before.admitted));
      }),
    );
  } finally {
    held.end();
  }
}

/**
 * Takes a body that comes without a session, such as a signed webhook, and runs `action` with its bytes unchanged. It checks
 * neither a session nor CSRF, only the route, the type and the length. All its calls together get half of the budget.
 */
export async function forwardUpload<T, E extends BffEvent = BffEvent>(transport: Transport<E>, event: E, path: string, action: (file: UploadedBody) => Promise<T>, options: UploadOptions = {}): Promise<T> {
  const gate = gateOf(transport);
  const admitted = admitUpload(gate, event.request, options.method ?? (event.request.method as HttpMethod), path, false);
  const held = holdUpload(gate, event.request, admitted, forwarded);
  try {
    await held.read();
    held.sending();
    return await action(uploadedBody(held.file, admitted));
  } finally {
    held.end();
  }
}
