import type { Plugin } from 'vite';

// Development server hardening: query strings (OIDC codes and state, reset tokens) never reach the dev logs, and a
// malformed URI answers 400 as the production server does, instead of a 500 from the dev asset middleware.

const absoluteUrl = /\b(https?:\/\/[^\s/?#"'<>]+(?:\/[^?\s"'<>]*)?)\?[^\s"'<>]*/g;
const barePath = /(^|[\s("'=])(\/[^?\s"'<>]*)\?[^\s"'<>]*/gm;

/** Replaces the query of every absolute URL and path in a log text (`GET /path?query`) with `?[query]`. */
export function redactQuery(text: string): string {
  return text.replace(absoluteUrl, '$1?[query]').replace(barePath, '$1$2?[query]');
}

const patched = Symbol.for('kit.harden-dev-server');

export interface HardenDevServerOptions {
  /** Also redact what other code writes to stdout and stderr while the dev server runs. Defaults to true. */
  streams?: boolean;
}

type Write = typeof process.stdout.write;

/** A Vite plugin for `vite dev` only. */
export function hardenDevServer(options: HardenDevServerOptions = {}): Plugin {
  return {
    name: 'kit-harden-dev-server',
    apply: 'serve',
    configureServer(server) {
      const logger = server.config.logger as typeof server.config.logger & { [patched]?: true };
      if (!logger[patched]) {
        logger[patched] = true;
        for (const level of ['info', 'warn', 'warnOnce', 'error'] as const) {
          const original = logger[level].bind(logger);
          logger[level] = ((message: string, ...rest: unknown[]) => (original as (...args: unknown[]) => void)(redactQuery(message), ...rest)) as never;
        }
      }
      // The streams are patched once per process and stay patched: a Vite restart closes the old server after the new
      // one is configured, so restoring them on close would turn redaction off.
      if ((options.streams ?? true) && !(process as { [patched]?: true })[patched]) {
        (process as { [patched]?: true })[patched] = true;
        for (const stream of [process.stdout, process.stderr]) {
          const write = stream.write.bind(stream) as (...args: unknown[]) => boolean;
          stream.write = ((chunk: unknown, ...rest: unknown[]) => write(typeof chunk === 'string' ? redactQuery(chunk) : chunk, ...rest)) as Write;
        }
      }
      server.middlewares.stack.unshift({
        route: '',
        handle: (request: { url?: string }, response: { statusCode: number; setHeader(name: string, value: string): void; end(body: string): void }, next: () => void) => {
          try {
            decodeURI(new URL(request.url ?? '/', 'http://localhost').pathname);
          } catch {
            response.statusCode = 400;
            response.setHeader('content-type', 'text/plain; charset=utf-8');
            response.end('Malformed URI');
            return;
          }
          next();
        },
      } as never);
    },
  };
}
