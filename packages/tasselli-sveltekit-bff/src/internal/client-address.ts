import type { RequestEvent } from '@sveltejs/kit';

// The client address as the backend and the Kit's own counters take it. The platform decides where it comes from
// (`event.getClientAddress()`): the socket, or the header a proxy sets, whose form is the proxy's.

const ipv4 = /^(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])(?:\.(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])){3}$/;

/**
 * The address as one plain IPv4 or IPv6 literal (lowercase, IPv4-mapped IPv6 unwrapped), or undefined for anything the
 * host's `UseBffClientIp` would not take: a list, a zone id, a name, more than 45 characters.
 */
export function plainAddress(address: unknown): string | undefined {
  if (typeof address !== 'string' || address.length === 0 || address.length > 45 || /[%,\s/[\]]/.test(address)) return undefined;
  if (ipv4.test(address)) return address;
  if (!address.includes(':')) return undefined;
  let host: string;
  try {
    host = new URL(`http://[${address}]/`).hostname.slice(1, -1);
  } catch {
    return undefined;
  }
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (!mapped) return host;
  const [high, low] = [parseInt(mapped[1]!, 16), parseInt(mapped[2]!, 16)];
  return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
}

/** The network a source counts under: an IPv4 address, or the /64 of an IPv6 address, the same networks the host counts. */
export function honeypotSource(address: string): string {
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address);
  if (mapped) return mapped[1]!;
  if (!address.includes(':')) return address;
  const [head = '', tail] = address.split('%')[0]!.toLowerCase().split('::');
  const left = head ? head.split(':') : [];
  const right = tail === undefined ? [] : tail ? tail.split(':') : [];
  const groups = tail === undefined ? left : [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  if (groups.length !== 8 || groups.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return address;
  return `${groups.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

// An address with what some proxies and sockets add to it: a port, the brackets of a URL, the zone of a link-local one.
const decorated = /^(?:([0-9.]{7,15}):[0-9]{1,5}|\[([0-9A-Fa-f:.]{2,45})(?:%[^\]]{1,40})?\](?::[0-9]{1,5})?|([0-9A-Fa-f:.]{2,45})%[\w.-]{1,40})$/;

/** The one address in what the platform gave, as it was written, or undefined. A list has none: which entry to believe is `XFF_DEPTH`'s word. */
export function oneAddress(given: unknown): string | undefined {
  if (plainAddress(given) !== undefined) return given as string;
  const parts = typeof given === 'string' ? decorated.exec(given) : null;
  const bare = parts?.[1] ?? parts?.[2] ?? parts?.[3];
  return plainAddress(bare) === undefined ? undefined : bare;
}

/**
 * Reads the client address of an event: `address` for the header the backend trusts, and `network`, under which the Kit
 * counts its connections. When the platform gives no single address the header is left out, and the backend counts the
 * visitor under the BFF's own address, as it does for a header it cannot read; the first time, the log says so.
 */
export function clientAddressReader(): (event: Pick<RequestEvent, 'getClientAddress'>) => { address: string | undefined; network: string } {
  let told = false;
  return (event) => {
    const given: unknown = event.getClientAddress();
    const address = oneAddress(given);
    if (address !== undefined) return { address, network: honeypotSource(plainAddress(address)!) };
    if (!told) {
      told = true;
      console.warn("[address] the client address the platform gives is not one IP address (a list, a name or nothing): it is not sent to the backend, whose rate limits, access policy and honeypot then see the BFF's own address for every client. On Node, ADDRESS_HEADER must name a header with one address, or X-Forwarded-For with XFF_DEPTH.");
    }
    return { address, network: String(given) };
  };
}
