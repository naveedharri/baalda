import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  bindingsOn,
  forgetFolderServer,
  otherServerOf,
  recordFolderServer,
  recordOlderFolders,
  sameServer,
  serverOfFolder,
  vaultListsHere,
} from "../folderServer";

const A = "https://notes.a.example";
const B = "https://notes.b.example";
const storage = new Map<string, string>();

beforeEach(() => {
  storage.clear();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => void storage.set(k, v),
    removeItem: (k: string) => void storage.delete(k),
    key: (i: number) => [...storage.keys()][i] ?? null,
    get length() {
      return storage.size;
    },
  });
});

describe("which server a folder syncs with", () => {
  it("the same host is one server, a different host or port is not", () => {
    expect(sameServer("https://Notes.a.example/", A)).toBe(true);
    expect(sameServer("http://notes.a.example", A)).toBe(true);
    expect(sameServer("http://localhost:3010", "http://localhost:3010/")).toBe(true);
    expect(sameServer("http://localhost:3010", "http://localhost:3011")).toBe(false);
    expect(sameServer(A, B)).toBe(false);
  });

  it("a binding holds only on its own server", () => {
    recordFolderServer("/v/team", A);
    expect(bindingsOn(A, { o1: "/v/team", o2: "/v/older" })).toEqual({ o1: "/v/team", o2: "/v/older" });
    expect(bindingsOn(B, { o1: "/v/team", o2: "/v/older" })).toEqual({ o2: "/v/older" });
  });

  it("this computer's record wins over the folder's own, and a folder with neither is nobody else's", () => {
    expect(otherServerOf("/v/team", B, A)).toBe(A);
    expect(otherServerOf("/v/team", B, undefined)).toBeNull();
    recordFolderServer("/v/team", B);
    expect(otherServerOf("/v/team", B, A)).toBeNull();
    forgetFolderServer("/v/team");
    expect(serverOfFolder("/v/team", A)).toBe(A);
  });

  it("older bindings get the one server that lists the vault, once", () => {
    storage.set(`context.knownVaults:${A}`, JSON.stringify([{ id: "o1", name: "x" }, { id: "o3", name: "z" }]));
    storage.set("context.knownMemberships", JSON.stringify({ [`${B}|user-1`]: ["o2", "o3"] }));
    const lists = () => vaultListsHere("context.knownVaults:", "context.knownMemberships");
    recordOlderFolders({ o1: "/1", o2: "/2", o3: "/3", o4: "/4" }, lists);
    expect(serverOfFolder("/1")).toBe(A);
    expect(serverOfFolder("/2")).toBe(B);
    // Two servers name it, or none: unanswered.
    expect(serverOfFolder("/3")).toBeNull();
    expect(serverOfFolder("/4")).toBeNull();
    // A server that lists it later proves nothing.
    storage.set("context.knownMemberships", JSON.stringify({ [`${B}|user-1`]: ["o4"] }));
    recordOlderFolders({ o4: "/4" }, lists);
    expect(serverOfFolder("/4")).toBeNull();
  });
});
