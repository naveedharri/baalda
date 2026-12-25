import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { SECRET_SETTINGS, SecretFileError, dropEmptySettings, readSecretFiles } from "../src/secret-files.js";

// Secrets from files (#445): X_FILE fills X before anything reads it.

const here = dirname(fileURLToPath(import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "baalda-secret-files-"));
const put = (name: string, text: string) => {
  const p = join(dir, name);
  writeFileSync(p, text);
  return p;
};
afterAll(() => rmSync(dir, { recursive: true, force: true }));

it("a blank setting is not set, so its default applies", async () => {
  const env: Record<string, string | undefined> = { A: "", B: "  ", C: "x", D: "0" };
  dropEmptySettings(env);
  expect(env).toEqual({ C: "x", D: "0" });
  for (const name of ["VAULT_SYNC_PATH", "FREE_PEOPLE", "SIGNUP_EMAIL_DOMAINS"]) vi.stubEnv(name, "");
  vi.resetModules();
  const { config } = await import("../src/config.js");
  expect([config.vaultSyncPath, config.freePeople, config.signupEmailDomains]).toEqual(["/vault-sync", 2, null]);
  vi.unstubAllEnvs();
});

describe("readSecretFiles", () => {
  it("uses the file's contents, without the line endings at its end", () => {
    for (const [text, want] of [
      ["s3cret", "s3cret"],
      ["s3cret\n", "s3cret"],
      ["s3cret\r\n", "s3cret"],
      ["s3cret\n\n", "s3cret"],
      ["two words \n", "two words "],
      ["a\nb\n", "a\nb"],
    ] as const) {
      const env: Record<string, string | undefined> = { JWT_SECRET_FILE: put("jwt", text) };
      readSecretFiles(env);
      expect(env.JWT_SECRET, JSON.stringify(text)).toBe(want);
    }
  });

  it("works for every listed setting", () => {
    for (const name of SECRET_SETTINGS) {
      const env: Record<string, string | undefined> = { [`${name}_FILE`]: put(name, `value-of-${name}\n`) };
      readSecretFiles(env);
      expect(env[name]).toBe(`value-of-${name}`);
    }
  });

  it("leaves everything alone when no _FILE is set, and ignores other _FILE names", () => {
    const env: Record<string, string | undefined> = { JWT_SECRET: "plain", SSL_CERT_FILE: put("cert", "x"), FOO_FILE: put("foo", "y"), JWT_SECRET_FILE: "  " };
    readSecretFiles(env);
    expect(env).toEqual({ JWT_SECRET: "plain", SSL_CERT_FILE: join(dir, "cert"), FOO_FILE: join(dir, "foo"), JWT_SECRET_FILE: "  " });
  });

  it("stops on a file it cannot read or an empty file, naming only the setting", () => {
    const missing = join(dir, "nope", "secret");
    expect(() => readSecretFiles({ ACCOUNT_KEY_PEPPER_FILE: missing })).toThrow(SecretFileError);
    try {
      readSecretFiles({ ACCOUNT_KEY_PEPPER_FILE: missing });
    } catch (e) {
      expect((e as Error).message).toBe("ACCOUNT_KEY_PEPPER_FILE names a file the server cannot read");
      expect((e as Error).message).not.toContain(dir);
    }
    for (const text of ["", "\n", "  \r\n"]) {
      expect(() => readSecretFiles({ JWT_SECRET_FILE: put("empty", text) })).toThrow(/JWT_SECRET_FILE names an empty file/);
    }
  });

  it("stops when both are set to different values; the same value is fine", () => {
    const p = put("db", "postgres://a@b/c\n");
    expect(() => readSecretFiles({ DATABASE_URL: "postgres://other@b/c", DATABASE_URL_FILE: p })).toThrow(
      "DATABASE_URL and DATABASE_URL_FILE are both set, to different values: set only one",
    );
    const env: Record<string, string | undefined> = { DATABASE_URL: "postgres://a@b/c", DATABASE_URL_FILE: p };
    readSecretFiles(env);
    expect(env.DATABASE_URL).toBe("postgres://a@b/c");
  });

  it("gives what the plain setting gives, on generated secrets (several seeds)", () => {
    const chars = "abcXYZ019+/=_-:@.%";
    const ends = ["", "\n", "\r\n", "\n\n"];
    for (const start of [1, 7, 42, 1234]) {
      let seed = start;
      const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
      for (let i = 0; i < 500; i++) {
        let s = "";
        for (let j = 0, n = 1 + Math.floor(rand() * 60); j < n; j++) s += chars[Math.floor(rand() * chars.length)];
        const fromFile: Record<string, string | undefined> = { JWT_SECRET_FILE: put("gen", s + ends[Math.floor(rand() * ends.length)]) };
        readSecretFiles(fromFile);
        expect(fromFile.JWT_SECRET).toBe(s);
        // Running it again (a second import of config) changes nothing.
        readSecretFiles(fromFile);
        expect(fromFile.JWT_SECRET).toBe(s);
      }
    }
  });
});

describe("the running server reads them", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("JWT_SECRET_FILE becomes the signing secret", async () => {
    const secret = "file-secret-0123456789abcdef0123456789";
    vi.stubEnv("JWT_SECRET", "");
    vi.stubEnv("JWT_SECRET_FILE", put("jwt-boot", secret + "\n"));
    vi.resetModules();
    const { config } = await import("../src/config.js");
    expect(config.jwtSecret).toBe(secret);
  });

  it("ACCOUNT_KEY_PEPPER_FILE gives the same pepper as ACCOUNT_KEY_PEPPER", async () => {
    const pepper = Buffer.alloc(32, 7).toString("base64");
    vi.stubEnv("ACCOUNT_KEY_PEPPER", pepper);
    vi.resetModules();
    const fromEnv = (await import("../src/auth/login-pepper.js")).accountKeyPepper();

    vi.stubEnv("ACCOUNT_KEY_PEPPER", "");
    vi.stubEnv("ACCOUNT_KEY_PEPPER_FILE", put("pepper", pepper + "\r\n"));
    vi.resetModules();
    await import("../src/config.js");
    const fromFile = (await import("../src/auth/login-pepper.js")).accountKeyPepper();
    expect(fromEnv).not.toBeNull();
    expect(fromFile && Buffer.from(fromFile).equals(Buffer.from(fromEnv!))).toBe(true);
  });

  it("a named file that is missing stops the server", async () => {
    vi.stubEnv("JWT_SECRET_FILE", join(dir, "missing"));
    vi.resetModules();
    await expect(import("../src/config.js")).rejects.toThrow(/JWT_SECRET_FILE names a file the server cannot read/);
  });
});

describe("every _FILE setting is listed where settings are listed", () => {
  const railway = readFileSync(join(here, "../../../.railway/railway.ts"), "utf8");
  const example = readFileSync(join(here, "../.env.example"), "utf8");
  it.each(SECRET_SETTINGS.map((n) => [n]))("%s_FILE", (name) => {
    expect(railway).toContain(`"${name}_FILE"`);
    expect(example).toContain(name);
  });
});
