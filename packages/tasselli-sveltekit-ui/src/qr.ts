import type { QrRenderer } from './context.js';

/**
 * The image source the product's renderer answers for `address`, or undefined without a renderer, for a failed one and
 * for any answer that is not a `data:` URL of an image type. Internal: the components share it.
 */
export async function drawnQr(render: QrRenderer | undefined, address: string): Promise<string | undefined> {
  if (!render) return undefined;
  try {
    const drawn = await render(address);
    return /^data:image\/(?:png|gif|jpeg|webp|svg\+xml)[;,]/.test(drawn) ? drawn : undefined;
  } catch {
    return undefined;
  }
}
