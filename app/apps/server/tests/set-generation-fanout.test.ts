// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it } from "vitest";
import {
  __disconnectSetGenerations,
  bumpVaultSetGeneration,
  connectSetGenerations,
  vaultSetGeneration,
} from "../src/permissions/set-builds.js";
import { InMemoryPubSub } from "../src/sync/pubsub.js";

describe("readable-set announcements across instances", () => {
  afterEach(() => __disconnectSetGenerations());

  it("an announcement here moves the generation on another instance too", async () => {
    const bus = new InMemoryPubSub();
    const dropped: string[] = [];
    await connectSetGenerations(bus, (v) => dropped.push(v));
    // Another instance on the same bus, seen as a raw subscriber.
    const heard: string[] = [];
    await bus.subscribe("set-generation", (p) => heard.push(JSON.parse(new TextDecoder().decode(p)).vaultId));
    const before = vaultSetGeneration("v-fan");
    bumpVaultSetGeneration("v-fan");
    await new Promise((r) => setTimeout(r, 0));
    expect(vaultSetGeneration("v-fan")).toBe(before + 1); // ours, once (our own echo is ignored)
    expect(heard).toEqual(["v-fan"]);
    // A peer's announcement moves ours.
    await bus.publish("set-generation", new TextEncoder().encode(JSON.stringify({ from: "peer", vaultId: "v-fan" })));
    expect(vaultSetGeneration("v-fan")).toBe(before + 2);
    // …and drops this instance's readable cache for it; our own never does.
    expect(dropped).toEqual(["v-fan"]);
  });
});
