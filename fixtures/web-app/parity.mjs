// One table of requests, sent to a SvelteKit build and to the web handler: the answers must be equal in status, headers,
// cookies and body. What differs on purpose is in the table, with the status of each side.
import assert from 'node:assert/strict';

// Of the connection, not of the answer.
const transportHeaders = new Set(['connection', 'content-length', 'date', 'keep-alive', 'transfer-encoding', 'cf-ray', 'server']);

// Ids, tokens, sealed values and times are new in each answer.
const settled = (text) =>
  text
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+Z/g, '<time>')
    .replace(/(?<![0-9a-f])00-[0-9a-f]{32}-[0-9a-f]{16}-01/g, '<traceparent>')
    .replace(/(?<![\w-])[0-9a-f]{32}(?![\w-])/g, '<trace>')
    .replace(/(__Host-app-context(?:-oidc)?=)[\w-]{40,}/g, '$1<sealed>')
    .replace(/(?<=")[\w-]{43}(?=")/g, '<token>');

export function shown({ status, headers, cookies, body }) {
  const kept = Object.entries(headers).filter(([name]) => name !== 'set-cookie' && !transportHeaders.has(name)).sort(([a], [b]) => (a < b ? -1 : 1));
  return { status, headers: Object.fromEntries(kept.map(([name, value]) => [name, settled(String(value))])), cookies: cookies.map(settled), body: settled(body) };
}

const methods = ({ headers }) => headers.allow?.split(', ').sort();

/**
 * Runs `requests` against both. Each entry is `[name, request, differs?]`: `request(send, memory)` sends one, with what the
 * earlier ones of its own side left in `memory`; `differs` is `[status of SvelteKit, status of the handler]`, or the one
 * status of two equal answers.
 */
export async function compare(requests, { kit, web }) {
  const problems = [];
  const memories = [{}, {}];
  for (const [name, request, differs] of requests) {
    const [ours, theirs] = [await request(kit, memories[0]), await request(web, memories[1])];
    try {
      if (!Array.isArray(differs)) {
        assert.deepEqual(shown(theirs), shown(ours));
        if (differs) assert.equal(theirs.status, differs);
      } else {
        assert.deepEqual([ours.status, theirs.status], differs);
        assert.deepEqual(methods(theirs), methods(ours));
        // A refusal of the handler is a finished answer, also where SvelteKit's own is bare.
        assert.deepEqual([theirs.headers['cache-control'], theirs.headers['x-frame-options'], JSON.parse(theirs.body).traceId], ['private, no-store', 'DENY', theirs.headers['x-trace-id']]);
      }
      console.log(`parity: ${name}${Array.isArray(differs) ? ` (${differs.join(' in SvelteKit, ')} here)` : ''}`);
    } catch (error) {
      problems.push(`FAIL ${name}\n${error.message}\n`);
    }
  }
  if (problems.length) {
    console.error(problems.join('\n'));
    process.exitCode = 1;
  }
}

export const jsonOf = (answer) => JSON.parse(answer.body);
export const cookieOf = (answer, name = '__Host-app-context') => answer.cookies.find((line) => line.startsWith(`${name}=`))?.split(';')[0];
