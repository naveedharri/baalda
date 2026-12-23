// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from "vitest";
import { InMemoryPubSub } from "../src/sync/pubsub.js";
import { createKickFanout } from "../src/sync/kicks.js";

describe("closing note sockets reaches every instance", () => {
  it("a kick on one instance closes the matching sockets on the others, once each", async () => {
    const pubsub = new InMemoryPubSub();
    const seen: string[] = [];
    const local = (name: string) => ({
      doc: (v: string, d: string) => void seen.push(`${name} doc ${v}/${d}`),
      evict: async (v: string, d: string) => void seen.push(`${name} evict ${v}/${d}`),
      user: (v: string, u: string) => void seen.push(`${name} user ${v}/${u}`),
    });
    const a = await createKickFanout(pubsub, local("A"));
    await createKickFanout(pubsub, local("B"));
    a.doc("v1", "d1");
    await a.evict("v1", "d2");
    a.user("v1", "u1");
    await new Promise((r) => setTimeout(r, 20));
    expect(seen.sort()).toEqual(
      ["A doc v1/d1", "B doc v1/d1", "A evict v1/d2", "B evict v1/d2", "A user v1/u1", "B user v1/u1"].sort(),
    );
    await pubsub.close();
  });
});
