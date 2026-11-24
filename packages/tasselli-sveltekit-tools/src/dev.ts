import type { Plugin } from 'vite';

// Development server hardening: query strings (OIDC codes and state, reset tokens) never reach the dev logs, and a
// malformed URI answers 400 as the production server does, instead of a 500 from the dev asset middleware.

const requestLine = /\b((?:GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) +(?:https?:\/\/[^\s/?#]+)?\/[^?\s]*)\?\S*/g;
const absoluteUrl = /\b(https?:\/\/[^\s/?#]+\/[^?\s"'<>]*)\?[^\s"'<>]*/g;

/** Replaces the query of every request line (`GET /path?query`) and absolute URL in a log text with `?[query]`. */
export function redactQuery(text: string): string {
  return text.replace(requestLine, '$1?[query]').replace(absoluteUrl, '$1?[query]');
}

export interface HardenDevServerOptions {
  /** Also redact what other code writes to stdout and stderr while the dev server runs. Defaults to true. */
  streams?: boolean;
}

type Write = typeof process.stdout.write;

/** A Vite plugin for `vite dev` only. */
export function hardenDevServer(options: HardenDevServerOptions = {}): Plugin {
  const restore: (() => void)[] = [];
  return {
    name: 'kit-harden-dev-server',
    apply: 'serve',
    configureServer(server) {
      const logger = server.config.logger;
      for (const level of ['info', 'warn', 'warnOnce', 'error'] as const) {
        const original = logger[level].bind(logger);
        logger[level] = ((message: string, ...rest: unknown[]) => (original as (...args: unknown[]) => void)(redactQuery(message), ...rest)) as never;
      }
      if (options.streams ?? true) {
        for (const stream of [process.stdout, process.stderr]) {
          const original = stream.write;
          const write = original.bind(stream) as (...args: unknown[]) => boolean;
          stream.write = ((chunk: unknown, ...rest: unknown[]) => write(typeof chunk === 'string' ? redactQuery(chunk) : chunk, ...rest)) as Write;
          restore.push(() => {
            stream.write = original;
          });
        }
        server.httpServer?.once('close', () => restore.splice(0).forEach((undo) => undo()));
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
