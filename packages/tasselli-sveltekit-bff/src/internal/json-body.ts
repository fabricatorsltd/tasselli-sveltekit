import { AppError } from './app-error.ts';

// The JSON body of a BFF write, read within a byte limit and checked for its members: shared by the routes that take a
// small body (the notification and presence routes).

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

function badInput(): never {
  throw new AppError('Bff.InvalidInput', 400);
}

// SvelteKit fails the read of a body over the adapter's limit with its own error, which is no HttpError and has no class
// to import: its status and its text name it.
const overRuntimeLimit = (error: unknown) =>
  error instanceof Error && (error as { status?: unknown }).status === 413 && (error as { text?: unknown }).text === 'Payload Too Large';

/** The error of a body read: 413 `Bff.InputTooLarge` for one the runtime stopped at its own limit, else as it is. */
export const bodyError = (error: unknown): unknown => (overRuntimeLimit(error) ? new AppError('Bff.InputTooLarge', 413) : error);

/** One read of a body, whose failure is `bodyError`. */
export const readChunk = (reader: ReadableStreamDefaultReader<Uint8Array>) =>
  reader.read().catch((error: unknown) => {
    throw bodyError(error);
  });

/**
 * The bytes of a body, or undefined when there are none. 413 above `limit`, without reading further. The rest is left alone:
 * to cancel it closes the connection on Node, and the client would never see the answer. On Node SvelteKit drains it
 * afterwards; on Workers the runtime drops it.
 */
async function readBytes(request: Request, limit: number): Promise<Uint8Array | undefined> {
  const declared = request.headers.get('content-length');
  if (declared !== null && Number(declared) > limit) throw new AppError('Bff.InputTooLarge', 413);
  if (!request.body) return undefined;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await readChunk(reader);
    if (done) break;
    size += value.byteLength;
    if (size > limit) throw new AppError('Bff.InputTooLarge', 413);
    chunks.push(value);
  }
  if (size === 0) return undefined;
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/** The body as text, empty when there is none. 413 above `limit`. */
export const readText = async (request: Request, limit: number): Promise<string> => new TextDecoder().decode(await readBytes(request, limit));

/** The body as an object, or undefined when there is none. 413 above `limit`, 415 for another content type, 400 for malformed JSON or a non-object. */
export async function readJsonBody(request: Request, limit: number): Promise<Record<string, unknown> | undefined> {
  const bytes = await readBytes(request, limit);
  if (!bytes) return undefined;
  const type = (request.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
  if (type !== 'application/json') throw new AppError('Bff.JsonRequired', 415);
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    badInput();
  }
  if (!isObject(parsed)) badInput();
  return parsed;
}

/** The body with exactly the named members, else 400 `Bff.InvalidInput`. */
export function exactMembers(body: Record<string, unknown> | undefined, names: readonly string[]): Record<string, unknown> {
  if (!body || Object.keys(body).length !== names.length || names.some((name) => !Object.hasOwn(body, name))) badInput();
  return body;
}
