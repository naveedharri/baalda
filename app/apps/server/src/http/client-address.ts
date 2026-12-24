// SPDX-License-Identifier: Apache-2.0
import type { Context } from "hono";
import { callerAddress } from "../members/join-code-guard.js";

/** A loopback, private, link-local or shared (carrier) address: a proxy's, not a client's. */
export function isPrivateAddress(address: string): boolean {
  const a = address.toLowerCase().replace(/^::ffff:/, "");
  if (a === "::1" || a.startsWith("fc") || a.startsWith("fd") || a.startsWith("fe80:")) return true;
  const m = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(a);
  if (!m) return false;
  const [x, y] = [Number(m[1]), Number(m[2])];
  return x === 10 || x === 127 || (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168) || (x === 169 && y === 254) || (x === 100 && y >= 64 && y <= 127);
}

/**
 * The addresses one caller can pick from, as one name: an IPv6 network hands
 * each customer a whole /64, so a count per exact address would not hold them.
 */
export function addressGroup(address: string): string {
  const a = address.toLowerCase().split("%")[0]!;
  if (!a.includes(":") || a.startsWith("::ffff:")) return a.replace(/^::ffff:/, "");
  const [head = "", tail] = a.split("::");
  const front = head ? head.split(":") : [];
  const back = tail ? tail.split(":") : [];
  const full = tail === undefined ? front : [...front, ...Array(Math.max(0, 8 - front.length - back.length)).fill("0"), ...back];
  return `${full.slice(0, 4).map((h) => h.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

/**
 * Who is connecting: the socket's own address when it comes from the open
 * internet (nothing in front of us vouches for a forwarded header, so a client
 * could name any address there); the proxy's forwarded headers when the socket
 * is a private or local address, i.e. a proxy in front.
 */
export function clientAddressFrom(headers: Headers, remote: string | null | undefined): string | null {
  if (remote && !isPrivateAddress(remote)) return remote;
  return callerAddress(headers) ?? remote ?? null;
}

/** {@link clientAddressFrom} for a Hono request served by @hono/node-server. */
export function clientAddress(c: Context): string | null {
  const remote = (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming?.socket?.remoteAddress;
  return clientAddressFrom(c.req.raw.headers, remote ?? null);
}
