import type { QrRenderer } from './context.js';

// A renderer that has not answered by then counts as failed: the text or the link must not wait for it.
const renderTimeoutMs = 3_000;

/**
 * The image source the product's renderer answers for `address`, or undefined without a renderer, for a failed one or one
 * that takes over three seconds, and for any answer that is not a `data:` URL of an image type.
 *
 * @internal Shared by the Kit's own packages, without a promise of stability.
 */
export async function drawnQr(render: QrRenderer | undefined, address: string): Promise<string | undefined> {
  if (!render) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const drawn = await Promise.race([render(address), new Promise<string>((resolve) => (timer = setTimeout(() => resolve(''), renderTimeoutMs)))]);
    return /^data:image\/(?:png|gif|jpeg|webp|svg\+xml)[;,]/.test(drawn) ? drawn : undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}
