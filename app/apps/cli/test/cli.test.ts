import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseArgs } from "../src/args";
import { folderServer, pickVault, signInPage } from "../src/account";
import { plain } from "../src/out";
import { checkFolder, defaultFolder } from "../src/folder";
import { CliError, EXIT, NetworkError, credentialsPath, envSetting, failureValue, loadSaved, knownFolder, normalizeServer, resolveSignIn, save } from "../src/config";
import { call, explain, whyUnreachable } from "../src/http";
import { isOlder } from "../src/doctor";
import { pickRun } from "../src/background";
import { keysOn } from "../src/serverKeys";
import { caseTwinsAlong, findCaseTwins, pairAmong } from "../src/caseTwins";
import { BACK_LINE, LOST_AFTER_MS, LOST_LINE, connectionNotices, decideVault, newNotSentLines } from "../src/runLines";

const codeOf = (f: () => unknown): number | null => {
  try {
    f();
    return null;
  } catch (e) {
    if (e instanceof CliError) return e.code;
    throw e;
  }
};

describe("the sign-in page the command line opens", () => {
  it("is only this server's own /device page with a plain code", () => {
    const s = "https://api.example.com";
    expect(signInPage(s, "https://api.example.com/device?user_code=ABCDEFGH")).toBe("https://api.example.com/device?user_code=ABCDEFGH");
    expect(signInPage(s, "https://evil.example/device?user_code=ABCDEFGH")).toBeNull();
    expect(signInPage(s, "file:///etc/passwd")).toBeNull();
    expect(signInPage(s, "https://api.example.com/oauth/x")).toBeNull();
    expect(signInPage(s, "https://api.example.com/device?user_code=AB&calc")).toBeNull();
    expect(signInPage(s, "https://api.example.com/device?user_code=AB%26calc")).toBeNull();
    expect(signInPage(s, "not a url")).toBeNull();
    // Nothing but the address and the code is ever opened.
    expect(signInPage(s, "https://a&calc&@api.example.com/device?user_code=ABCDEFGH#&calc")).toBe("https://api.example.com/device?user_code=ABCDEFGH");
  });
  it("terminal text drops control characters but keeps line breaks", () => {
    expect(plain("a\u001b[31mred\u0007\nnext\tline")).toBe("a[31mred\nnext\tline");
  });
});

describe("empty environment settings", () => {
  afterEach(() => {
    delete process.env.BAALDA_SERVER;
    delete process.env.BAALDA_TOKEN;
  });
  it("are read as not set", () => {
    process.env.BAALDA_SERVER = "";
    process.env.BAALDA_TOKEN = "  ";
    expect(envSetting("BAALDA_SERVER")).toBeUndefined();
    expect(envSetting("BAALDA_TOKEN")).toBeUndefined();
    process.env.BAALDA_SERVER = " https://x.example ";
    expect(envSetting("BAALDA_SERVER")).toBe("https://x.example");
  });
});

describe("which vault a sync uses", () => {
  const rows = [
    { id: "a", name: "Alpha" },
    { id: "b", name: "Beta" },
  ] as never[];
  it("takes --vault first, then the folder's vault, then the stamp, then the default", () => {
    expect(decideVault({ rows, flagVault: "Beta", syncedHere: "a" }).id).toBe("b");
    expect(decideVault({ rows, syncedHere: "a", defaultVault: { id: "b", name: "Beta" } }).id).toBe("a");
    expect(decideVault({ rows, stamped: "b", defaultVault: { id: "a", name: "Alpha" } }).id).toBe("b");
    expect(decideVault({ rows, defaultVault: { id: "b", name: "Beta" } }).id).toBe("b");
    expect(decideVault({ rows: [rows[0]] }).id).toBe("a");
  });
  it("says access ended when the folder's vault is no longer there, files kept", () => {
    try {
      decideVault({ rows, syncedHere: "gone", defaultVault: { id: "a", name: "Alpha" } });
      throw new Error("no refusal");
    } catch (e) {
      expect((e as CliError).code).toBe(EXIT.signedOut);
      expect((e as Error).message).toContain("files are kept");
    }
  });
  it("skips a stamp for a vault this person can't see, and asks when it can't tell", () => {
    expect(decideVault({ rows, stamped: "other", defaultVault: { id: "a", name: "Alpha" } }).id).toBe("a");
    expect(() => decideVault({ rows, stamped: "other" })).toThrow(/Which vault/);
    expect(() => decideVault({ rows: [] })).toThrow(/no vaults yet/);
  });
});

describe("what a run that keeps going says", () => {
  it("lists each thing that will not reach the server once, never notes merely waiting", () => {
    const said = new Set<string>();
    const first = newNotSentLines(
      [
        { path: "big.md", why: "over the 10 MB limit" },
        { path: "wait.md", why: "not sent yet" },
      ],
      said,
    );
    expect(first).toEqual(["[not sent] big.md: over the 10 MB limit"]);
    expect(newNotSentLines([{ path: "BIG.md", why: "over the 10 MB limit" }], said)).toEqual([]);
    expect(newNotSentLines([{ path: "big.md", why: "refused" }], said)).toEqual(["[not sent] big.md: refused"]);
  });

  it("says a lost connection after half a minute, once, and its return", () => {
    vi.useFakeTimers();
    try {
      const lines: string[] = [];
      const on = connectionNotices((l) => lines.push(l), () => false);
      on("connecting"); // before the first connection: nothing
      vi.advanceTimersByTime(LOST_AFTER_MS * 2);
      expect(lines).toEqual([]);
      on("synced");
      on("connecting");
      vi.advanceTimersByTime(LOST_AFTER_MS - 1);
      on("synced"); // back in time: nothing said
      vi.advanceTimersByTime(LOST_AFTER_MS);
      expect(lines).toEqual([]);
      on("connecting");
      on("offline");
      vi.advanceTimersByTime(LOST_AFTER_MS);
      on("connecting");
      vi.advanceTimersByTime(LOST_AFTER_MS * 3);
      expect(lines).toEqual([LOST_LINE]);
      on("synced");
      expect(lines).toEqual([LOST_LINE, BACK_LINE]);
      on("no-access"); // a refusal ends the run in its own words
      vi.advanceTimersByTime(LOST_AFTER_MS * 2);
      expect(lines).toEqual([LOST_LINE, BACK_LINE]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("prints a failure as one JSON value", () => {
    expect(failureValue(new CliError("Signed out", EXIT.signedOut))).toEqual({ ok: false, error: "Signed out", exitCode: EXIT.signedOut });
    expect(failureValue(new Error("boom"))).toEqual({ ok: false, error: "boom", exitCode: EXIT.error });
  });
});

describe("names that differ only in capitals", () => {
  it("are found among one folder's names", () => {
    expect(pairAmong(["Plan.md", "notes.md", "plan.md"])).toEqual(["Plan.md", "plan.md"]);
    expect(pairAmong(["Docs", "docs"], "a/b")).toEqual(["a/b/Docs", "a/b/docs"]);
    // Same name in two Unicode forms is one name too.
    expect(pairAmong(["Caf\u00e9.md", "cafe\u0301.md"])).toEqual(["Caf\u00e9.md", "cafe\u0301.md"]);
    expect(pairAmong(["Plan.md", "Plan.txt", "other.md"])).toBeNull();
    // Names Baalda never syncs don't count.
    expect(pairAmong([".Git", ".git", "Node_modules", "node_modules"])).toBeNull();
  });

  it("are found on a disk that can hold them, and not otherwise", () => {
    const root = mkdtempSync(join(tmpdir(), "baalda-twins-"));
    try {
      mkdirSync(join(root, "a", "Docs"), { recursive: true });
      writeFileSync(join(root, "a", "Docs", "x.md"), "1");
      writeFileSync(join(root, "a", "plan.md"), "1");
      expect(findCaseTwins(root)).toBeNull();
      expect(caseTwinsAlong(root, ["a/Docs/x.md"])).toBeNull();
      writeFileSync(join(root, "a", "Plan.md"), "2");
      const holdsBoth = readdirSync(join(root, "a")).length === 3;
      if (holdsBoth) {
        expect(findCaseTwins(root)?.sort()).toEqual(["a/Plan.md", "a/plan.md"]);
        expect(caseTwinsAlong(root, ["a/Plan.md"])?.sort()).toEqual(["a/Plan.md", "a/plan.md"]);
      } else {
        expect(findCaseTwins(root)).toBeNull();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("why a server could not be reached", () => {
  it("is said in words", () => {
    const timeout = Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
    expect(whyUnreachable(timeout)).toBe("no answer within a minute");
    const refused = Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    expect(whyUnreachable(refused)).toContain("nothing answered");
    const name = Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } });
    expect(whyUnreachable(name)).toContain("no server by that name");
    const cert = Object.assign(new TypeError("fetch failed"), { cause: { code: "CERT_HAS_EXPIRED" } });
    expect(whyUnreachable(cert)).toContain("certificate");
  });
});

describe("server addresses", () => {
  afterEach(() => {
    delete process.env.BAALDA_ALLOW_HTTP;
  });
  it("refuses plain http to a server on the internet: the sign-in would cross unprotected", () => {
    expect(codeOf(() => normalizeServer("http://api.example.com"))).toBe(EXIT.error);
    expect(codeOf(() => normalizeServer("http://8.8.8.8:3010"))).toBe(EXIT.error);
    process.env.BAALDA_ALLOW_HTTP = "1";
    expect(normalizeServer("http://api.example.com")).toBe("http://api.example.com");
  });
  it("allows plain http on this computer and private networks", () => {
    for (const s of [
      "http://localhost:3010",
      "http://127.0.0.1:3010",
      "http://[::1]:3010",
      "http://192.168.1.20:3010",
      "http://10.0.0.5",
      "http://172.20.0.3:3010",
      "http://baalda-server:3010",
      "http://notes.local",
    ]) {
      expect(normalizeServer(s)).toBe(s);
    }
    expect(codeOf(() => normalizeServer("http://172.32.0.1"))).toBe(EXIT.error);
  });
  it("adds https and drops a trailing slash; nonsense is said plainly", () => {
    expect(normalizeServer("api.baalda.com/")).toBe("https://api.baalda.com");
    expect(codeOf(() => normalizeServer("http://"))).toBe(EXIT.error);
  });
});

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
    // Names Windows keeps for devices.
    expect(defaultFolder("Con")).toMatch(/Baalda Vaults[\\/]Con vault$/);
    expect(defaultFolder("nul.txt")).toMatch(/Baalda Vaults[\\/]nul.txt vault$/);
    expect(defaultFolder("Console")).toMatch(/Baalda Vaults[\\/]Console$/);
  });
});

describe("which server a folder syncs with", () => {
  const signIn = { kind: "person" as const, token: "t", email: "", userId: "", savedAt: "" };
  const s = {
    version: 1 as const,
    current: "https://b",
    servers: { "https://a": signIn, "https://b": signIn },
    folders: Object.fromEntries(["a", "b", "gone"].map((x) => [`/${x}`, { server: `https://${x}`, orgId: "o", firstSyncedAt: "" }])),
  };
  it("its own, whichever was signed in to last", () => {
    expect(folderServer(s, "/a", {})).toBe("https://a");
    expect(folderServer(s, "/b", {})).toBeUndefined();
    expect(folderServer(s, "/new", {})).toBeUndefined();
    expect(codeOf(() => folderServer(s, "/gone", {}))).toBe(EXIT.signedOut);
  });
  it("a server or a token that is named wins", () => {
    expect(folderServer(s, "/gone", { server: "https://b" })).toBeUndefined();
    expect(folderServer(s, "/gone", { token: "mcp_x" })).toBeUndefined();
  });
});

describe("vault keys on the server", () => {
  it("a server that uses none is fine; only one that leaves them to the app is not", () => {
    expect(keysOn(["token-sync", "cli-sign-in"])).toBe("none");
    expect(keysOn(["server-keys"])).toBe("server");
    expect(keysOn(["vault-keys", "server-keys"])).toBe("server");
    expect(keysOn(["vault-keys"])).toBe("tooOld");
  });
});

describe("which run baalda stop means", () => {
  const run = (folder: string) => ({ pid: 1, folder, background: true, startedAt: "" });
  const [a, b] = [run("/x/a"), run("/x/b")];
  it("the one named, the only one, or all; never a guess between two", () => {
    expect(pickRun([a, b], "/x/b", false)).toEqual([b]);
    expect(pickRun([a, b], "/x/c", false)).toEqual([]);
    expect(pickRun([a], null, false)).toEqual([a]);
    expect(pickRun([], null, false)).toEqual([]);
    expect(pickRun([a, b], null, true)).toEqual([a, b]);
    expect(() => pickRun([a, b], null, false)).toThrow(/Say which/);
  });
  it("ignores capitals on Windows only", () => {
    expect(pickRun([run("C:\\Notes")], "c:\\notes", false, "win32")).toHaveLength(1);
    expect(pickRun([run("/Notes")], "/notes", false, "linux")).toHaveLength(0);
  });
});

describe("a folder synced before", () => {
  const saved = { version: 1 as const, servers: {}, folders: { "C:\\Notes": { server: "s", orgId: "o", firstSyncedAt: "" } } };
  it("is found on Windows whatever the capitals, and exactly elsewhere", () => {
    expect(knownFolder(saved, "c:\\notes", "win32")?.orgId).toBe("o");
    expect(knownFolder(saved, "c:\\notes", "linux")).toBeUndefined();
    expect(knownFolder(saved, "C:\\Notes", "linux")?.orgId).toBe("o");
    expect(knownFolder(saved, "c:\\other", "win32")).toBeUndefined();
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
