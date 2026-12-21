import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseArgs } from "../src/args";
import { pickVault } from "../src/account";
import { checkFolder, defaultFolder } from "../src/folder";
import { CliError, EXIT, NetworkError, credentialsPath, loadSaved, normalizeServer, resolveSignIn, save } from "../src/config";
import { call, explain } from "../src/http";
import { isOlder } from "../src/doctor";

const codeOf = (f: () => unknown): number | null => {
  try {
    f();
    return null;
  } catch (e) {
    if (e instanceof CliError) return e.code;
    throw e;
  }
};

describe("parseArgs", () => {
  it("reads words, options with values and options that stand alone", () => {
    expect(parseArgs(["sync", "./v", "--watch", "--vault", "Team notes", "--mode=mirror", "--json"])).toEqual({
      words: ["sync", "./v"],
      flags: { watch: true, vault: "Team notes", mode: "mirror", json: true },
    });
  });
  it("keeps an = inside a value", () => {
    expect(parseArgs(["--server=https://x.test/a=b"]).flags.server).toBe("https://x.test/a=b");
  });
  it("takes everything after -- as words", () => {
    expect(parseArgs(["sync", "--", "--watch"]).words).toEqual(["sync", "--watch"]);
  });
  it("refuses a mistyped option instead of ignoring it", () => {
    expect(codeOf(() => parseArgs(["sync", "--wach"]))).toBe(EXIT.error);
    expect(codeOf(() => parseArgs(["sync", "-w"]))).toBe(EXIT.error);
  });
  it("refuses an option with no value, or a value on one that takes none", () => {
    expect(codeOf(() => parseArgs(["sync", "--vault"]))).toBe(EXIT.error);
    expect(codeOf(() => parseArgs(["sync", "--vault", "--watch"]))).toBe(EXIT.error);
    expect(codeOf(() => parseArgs(["sync", "--vault="]))).toBe(EXIT.error);
    expect(codeOf(() => parseArgs(["sync", "--watch=no"]))).toBe(EXIT.error);
  });
  it("a timeout is a number of minutes", () => {
    expect(parseArgs(["sync", "--timeout", "5"]).flags.timeout).toBe("5");
    expect(codeOf(() => parseArgs(["sync", "--timeout", "abc"]))).toBe(EXIT.error);
    expect(codeOf(() => parseArgs(["sync", "--timeout", "0"]))).toBe(EXIT.error);
  });
  it("a lone - is a word (standard input)", () => {
    expect(parseArgs(["login", "-"]).words).toEqual(["login", "-"]);
  });
});

describe("pickVault", () => {
  const rows = [
    { id: "id-1", name: "Team notes", slug: "team-notes" },
    { id: "id-2", name: "Team Plans", slug: "team-plans" },
    { id: "id-3", name: "Same", slug: "same-a" },
    { id: "id-4", name: "same", slug: "same-b" },
  ];
  it("by id, by name in any case, by slug, by a name only one starts with", () => {
    expect(pickVault(rows, "id-2").id).toBe("id-2");
    expect(pickVault(rows, "team NOTES").id).toBe("id-1");
    expect(pickVault(rows, "team-plans").id).toBe("id-2");
    expect(pickVault(rows, "Team P").id).toBe("id-2");
  });
  it("never guesses between two", () => {
    expect(codeOf(() => pickVault(rows, "Team"))).toBe(EXIT.error);
    expect(codeOf(() => pickVault(rows, "same"))).toBe(EXIT.error);
    expect(codeOf(() => pickVault(rows, "nothing"))).toBe(EXIT.error);
  });
});

describe("checkFolder", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "baalda-cli-test-"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  const base = { vaultId: "org-1", vaultName: "V", known: false, uploadFolder: false };

  it("makes a new folder", () => {
    const f = join(root, "new", "deep");
    checkFolder({ ...base, folder: f });
    expect(statSync(f).isDirectory()).toBe(true);
  });
  it("never makes again a folder synced before (it may be on a disk that is not connected)", () => {
    const f = join(root, "gone");
    expect(codeOf(() => checkFolder({ ...base, folder: f, known: true }))).toBe(EXIT.folderMissing);
    expect(() => statSync(f)).toThrow();
  });
  it("an empty folder, or one with only hidden files, is fine", () => {
    writeFileSync(join(root, ".DS_Store"), "");
    expect(codeOf(() => checkFolder({ ...base, folder: root }))).toBeNull();
  });
  it("a folder with files that no vault owns needs --upload-folder", () => {
    writeFileSync(join(root, "notes.md"), "# private");
    expect(codeOf(() => checkFolder({ ...base, folder: root }))).toBe(EXIT.error);
    expect(codeOf(() => checkFolder({ ...base, folder: root, uploadFolder: true }))).toBeNull();
  });
  it("a folder of another vault is always refused; its own vault is fine", () => {
    mkdirSync(join(root, ".context"));
    writeFileSync(join(root, ".context", "config.json"), JSON.stringify({ organizationId: "org-2" }));
    writeFileSync(join(root, "a.md"), "x");
    expect(codeOf(() => checkFolder({ ...base, folder: root, uploadFolder: true }))).toBe(EXIT.error);
    expect(codeOf(() => checkFolder({ ...base, folder: root, vaultId: "org-2" }))).toBeNull();
  });
});

describe("defaultFolder", () => {
  it("keeps a name that can't be a folder name inside Baalda Vaults", () => {
    expect(defaultFolder("a/b:c")).toMatch(/Baalda Vaults[\\/]a-b-c$/);
    expect(defaultFolder("..")).toMatch(/Baalda Vaults[\\/]Vault$/);
    expect(defaultFolder(" .x. ")).toMatch(/Baalda Vaults[\\/]x$/);
  });
});

describe("sign-ins on disk", () => {
  let dir: string;
  const env = { ...process.env };
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "baalda-cfg-"));
    process.env.BAALDA_CONFIG_DIR = dir;
    delete process.env.BAALDA_TOKEN;
    delete process.env.BAALDA_SERVER;
  });
  afterEach(() => {
    process.env = { ...env };
    rmSync(dir, { recursive: true, force: true });
  });

  it("is readable only by this user", () => {
    save({ version: 1, servers: {} });
    if (process.platform !== "win32") expect(statSync(credentialsPath()).mode & 0o777).toBe(0o600);
  });
  it("a token in the environment wins over a saved sign-in", () => {
    save({
      version: 1,
      current: "https://a.test",
      servers: { "https://a.test": { kind: "person", token: "s", email: "e", userId: "u", savedAt: "" } },
    });
    expect(resolveSignIn({}).signIn?.kind).toBe("person");
    process.env.BAALDA_TOKEN = "mcp_abc";
    const r = resolveSignIn({});
    expect(r.fromEnv).toBe(true);
    expect(r.signIn?.kind).toBe("token");
    expect(r.server).toBe("https://a.test");
  });
  it("a broken file says what to do", () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(credentialsPath(), "{not json");
    expect(codeOf(() => loadSaved())).toBe(EXIT.error);
  });
});

describe("isOlder", () => {
  it("compares numbers, not text", () => {
    expect(isOlder("0.1.9", "0.1.10")).toBe(true);
    expect(isOlder("0.1.126", "0.1.126")).toBe(false);
    expect(isOlder("0.2.0", "0.1.900")).toBe(false);
    expect(isOlder("0.1.126-staging.4", "0.1.127")).toBe(true);
    expect(isOlder("dev", "0.1.1")).toBe(false);
  });
});

describe("normalizeServer", () => {
  it("adds https and drops a trailing slash", () => {
    expect(normalizeServer("api.baalda.com/")).toBe("https://api.baalda.com");
    expect(normalizeServer("http://127.0.0.1:3010")).toBe("http://127.0.0.1:3010");
    expect(normalizeServer("https://x.test/base//")).toBe("https://x.test/base");
  });
});

describe("explain", () => {
  it("turns the server's answers into plain sentences", () => {
    expect(explain(401, null)).toMatch(/signed out/);
    expect(explain(403, { error: "token_not_allowed" })).toMatch(/only sync its own vault/);
    expect(explain(429, { code: "rate_limited" })).toMatch(/Wait/);
    expect(explain(403, { error: "token_sync_off" })).toMatch(/doesn't take tokens/);
    expect(explain(500, { message: "boom" })).toBe("The server said no (500: boom).");
  });
});

describe("call: which answers are worth asking again", () => {
  const answer = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers }),
    );
  const outcome = async (p: Promise<unknown>) => {
    try {
      await p;
      return null;
    } catch (e) {
      return e as CliError;
    }
  };
  afterEach(() => vi.restoreAllMocks());

  it("a restarting server (502, 503, 504, 408) is asked again, even for a raw call", async () => {
    for (const status of [502, 503, 504, 408]) {
      answer(status, "<html>Bad gateway</html>");
      const e = await outcome(call("https://s.example", "GET", "/health", { raw: true }));
      expect(e).toBeInstanceOf(NetworkError);
      expect(e!.message).toContain("busy or restarting");
      vi.restoreAllMocks();
    }
  });

  it("a rate limit keeps its own words and the server's Retry-After", async () => {
    answer(429, { error: "rate_limited" }, { "retry-after": "30" });
    const e = (await outcome(call("https://s.example", "GET", "/api/vaults"))) as NetworkError;
    expect(e).toBeInstanceOf(NetworkError);
    expect(e.message).toBe("Too many tries. Wait a few minutes and try again.");
    expect(e.retryAfterMs).toBe(30_000);
  });

  it("a server error (500) is asked again too, keeping the server's words, even for a raw call", async () => {
    answer(500, { error: "internal", message: "boom" });
    const e = await outcome(call("https://s.example", "GET", "/api/vaults"));
    expect(e).toBeInstanceOf(NetworkError);
    expect(e!.message).toContain("boom");
    expect(e!.code).not.toBe(EXIT.signedOut);
    vi.restoreAllMocks();
    answer(500, "<html>oops</html>");
    const raw = await outcome(call("https://s.example", "GET", "/health", { raw: true }));
    expect(raw).toBeInstanceOf(NetworkError);
    expect(raw!.message).toContain("had a problem (500)");
  });

  it("a refusal (4xx) is not asked again; a 401 means signed out", async () => {
    answer(403, { error: "token_not_allowed" });
    const e = await outcome(call("https://s.example", "GET", "/api/vaults"));
    expect(e).not.toBeInstanceOf(NetworkError);
    expect(e!.code).toBe(EXIT.error);
    vi.restoreAllMocks();
    answer(401, { error: "unauthorized" });
    expect((await outcome(call("https://s.example", "GET", "/api/vaults")))!.code).toBe(EXIT.signedOut);
  });

  it("no answer at all is asked again; an update needed is not", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("fetch failed"));
    expect(await outcome(call("https://s.example", "GET", "/health"))).toBeInstanceOf(NetworkError);
    vi.restoreAllMocks();
    answer(426, { error: "client_outdated" });
    const e = await outcome(call("https://s.example", "GET", "/api/vaults"));
    expect(e).not.toBeInstanceOf(NetworkError);
    expect(e!.code).toBe(EXIT.updateNeeded);
  });
});
