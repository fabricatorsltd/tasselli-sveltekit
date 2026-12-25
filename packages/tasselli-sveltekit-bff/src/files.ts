import { AppError } from './internal/app-error.ts';
import { fixedFileHeaders } from './internal/file-headers.ts';
import type { UpstreamResult } from './transport.ts';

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

// One media type with its parameters, and nothing after them: a browser reads `application/pdf, text/html` as HTML.
const token = "[!#$%&'*+.^_`|~0-9A-Za-z-]+";
const quoted = '"(?:[^"\\\\]|\\\\.)*"';
const mediaType = new RegExp(`^(${token}/${token})[ \\t]*(?:;[ \\t]*(?:${token}=(?:${token}|${quoted})[ \\t]*)?)*$`);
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
  return clean(extended) || clean(plain) || '';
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
  const type = mediaType.exec(file.contentType ?? '')?.[1]?.toLowerCase() ?? '';
  const headers = new Headers(fixedFileHeaders);
  headers.set('Content-Type', shown.get(type) ?? saved.get(type) ?? 'application/octet-stream');
  headers.set('Content-Disposition', disposition(options.inline === true && shown.has(type) ? 'inline' : 'attachment', fileName(file.contentDisposition)));
  if (file.contentLength !== null) headers.set('Content-Length', String(file.contentLength));
  return new Response(file.body, { status: result.status, headers });
}
