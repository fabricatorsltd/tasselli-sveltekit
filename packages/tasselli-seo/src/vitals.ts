// Field Core Web Vitals reporter for products with public pages. It loads the optional `web-vitals` peer on demand
// and posts one small JSON document per metric to a product endpoint; the Kit does not choose an analytics vendor.
// Nothing here touches the browser at import time.

export type VitalsName = 'CLS' | 'FCP' | 'INP' | 'LCP' | 'TTFB';

/** The part of a `web-vitals` metric the reporter reads. */
export interface VitalsMetric {
  name: VitalsName;
  value: number;
  rating: 'good' | 'needs-improvement' | 'poor';
  delta: number;
  id: string;
  navigationType: string;
}

type Observer = (callback: (metric: VitalsMetric) => void) => void;
export type WebVitalsModule = Record<`on${VitalsName}`, Observer>;

/**
 * What the endpoint receives. The path has no query string or fragment. `sendBeacon` sends the site's cookies with a
 * same-origin endpoint (only the fetch fallback omits them), so the endpoint must not tie a report to a session.
 */
export interface VitalsReport extends VitalsMetric {
  path: string;
}

export interface VitalsOptions {
  /** Where to post: a path on the site or an absolute URL. */
  endpoint: string;
  /** Default: all five. INP, LCP and CLS are the ones with targets (200 ms, 2.5 s, 0.1 at p75). */
  metrics?: readonly VitalsName[];
  /** The share of page loads that report, from 0 to 1. Decided once per page load. Default 1. */
  sampleRate?: number;
  /**
   * Which paths report. A metric such as INP or CLS is sent when the page is hidden, which can be after a client-side
   * navigation to a private page; pass `() => routePolicy(routes, { url: page.url, route: page.route }).visibility ===
   * 'public'` (`page` from `$app/state`, read when the metric is sent) so a private path, which can hold an id, never
   * leaves the page. Default: every path.
   */
  include?: (path: string) => boolean;
  /** Replaces the transport (`sendBeacon`, then a keepalive fetch). */
  send?: (endpoint: string, body: string) => void;
  /** Replaces the import of `web-vitals`. */
  load?: () => Promise<WebVitalsModule>;
  /** For tests. */
  random?: () => number;
  path?: () => string;
  /** Called with a failure to load `web-vitals` or to send; the reporter never throws into the page. */
  onError?: (error: unknown) => void;
}

const allMetrics: readonly VitalsName[] = ['CLS', 'FCP', 'INP', 'LCP', 'TTFB'];

function defaultSend(endpoint: string, body: string): void {
  const type = 'application/json';
  if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function' && navigator.sendBeacon(endpoint, new Blob([body], { type }))) return;
  // The fallback omits credentials; sendBeacon above cannot, and sends same-origin cookies.
  void fetch(endpoint, { method: 'POST', body, headers: { 'content-type': type }, keepalive: true, credentials: 'omit' }).catch(() => undefined); // kit-allow-global-fetch: browser reporter
}

/**
 * Starts reporting field metrics for the current page load. Resolves to false when the load is sampled out, true when
 * the observers are registered. Call it once, from the root layout, in the browser.
 */
export async function reportWebVitals(options: VitalsOptions): Promise<boolean> {
  if (typeof options.endpoint !== 'string' || options.endpoint === '') throw new TypeError('endpoint is required.');
  const rate = options.sampleRate ?? 1;
  if (typeof rate !== 'number' || !(rate >= 0 && rate <= 1)) throw new TypeError('sampleRate must be between 0 and 1.');
  const metrics = options.metrics ?? allMetrics;
  for (const name of metrics) if (!allMetrics.includes(name)) throw new TypeError(`"${String(name)}" is not a Core Web Vitals metric name.`);
  if (rate < 1 && (options.random ?? Math.random)() >= rate) return false;
  const send = options.send ?? defaultSend;
  const path = options.path ?? (() => globalThis.location.pathname);
  try {
    const vitals = await (options.load ?? (() => import('web-vitals') as Promise<WebVitalsModule>))();
    for (const name of metrics) {
      vitals[`on${name}`]((metric) => {
        try {
          const { value, rating, delta, id, navigationType } = metric;
          const current = path();
          if (options.include && !options.include(current)) return;
          const report: VitalsReport = { name: metric.name, value, rating, delta, id, navigationType, path: current };
          send(options.endpoint, JSON.stringify(report));
        } catch (error) {
          options.onError?.(error);
        }
      });
    }
  } catch (error) {
    options.onError?.(error);
    return false;
  }
  return true;
}
