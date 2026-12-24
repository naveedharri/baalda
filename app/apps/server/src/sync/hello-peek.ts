// SPDX-License-Identifier: Apache-2.0
/**
 * Reads the sign-in token out of the first message of a vault channel while
 * that message is still arriving. The `hello` is one large frame (it lists
 * every note this device holds), and `ws` hands a message over only once it has
 * the whole of it, so without this a caller nobody knows could have the server
 * hold and parse one of any size. The app writes the token first, so the start
 * of the frame is enough to know who is sending the rest.
 *
 * Only the framing needed for that is read here (RFC 6455: header, length,
 * mask); `ws` still parses and validates everything itself.
 */

/** How much of the first message is looked at; a token is a few hundred bytes. */
export const HELLO_PEEK_BYTES = 16 * 1024;

const TOKEN_RE = /"token"\s*:\s*"([^"\\]{1,8192})"/;

/** The token named near the start of a hello, or null. */
export function tokenInHead(head: string): string | null {
  return TOKEN_RE.exec(head)?.[1] ?? null;
}

export type PeekResult =
  /** Nothing to say yet: keep reading. */
  | { kind: "more" }
  | { kind: "token"; token: string }
  /** The whole first message is here and names no token: `ws` passes it on and it is refused as usual. */
  | { kind: "whole" }
  /** Too much has arrived without a token. */
  | { kind: "refused" };

export class HelloPeek {
  private bytes = Buffer.alloc(0);
  private seen = 0;

  push(chunk: Uint8Array): PeekResult {
    this.seen += chunk.length;
    if (this.bytes.length < HELLO_PEEK_BYTES) {
      this.bytes = Buffer.concat([this.bytes, Buffer.from(chunk).subarray(0, HELLO_PEEK_BYTES - this.bytes.length)]);
    }
    const found = this.read();
    if (found.kind === "more" && this.seen >= HELLO_PEEK_BYTES) return { kind: "refused" };
    return found;
  }

  private read(): PeekResult {
    const b = this.bytes;
    let at = 0;
    while (b.length - at >= 2) {
      const opcode = b[at]! & 0x0f;
      const masked = (b[at + 1]! & 0x80) !== 0;
      let length = b[at + 1]! & 0x7f;
      let p = at + 2;
      if (length === 126) {
        if (b.length < p + 2) return { kind: "more" };
        length = b.readUInt16BE(p);
        p += 2;
      } else if (length === 127) {
        if (b.length < p + 8) return { kind: "more" };
        length = Number(b.readBigUInt64BE(p));
        p += 8;
      }
      if (b.length < p + (masked ? 4 : 0)) return { kind: "more" };
      const mask = masked ? b.subarray(p, p + 4) : null;
      if (mask) p += 4;
      if (opcode === 0x1) {
        const part = Buffer.from(b.subarray(p, Math.min(b.length, p + length)));
        if (mask) for (let i = 0; i < part.length; i++) part[i]! ^= mask[i & 3]!;
        const token = tokenInHead(part.toString("latin1"));
        if (token) return { kind: "token", token };
        return part.length >= length ? { kind: "whole" } : { kind: "more" };
      }
      at = p + length; // a pong, or a stray binary frame: not the hello
    }
    return { kind: "more" };
  }
}
