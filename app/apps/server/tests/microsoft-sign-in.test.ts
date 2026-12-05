import { describe, expect, it } from "vitest";
import {
  MICROSOFT_CONSUMER_TENANT_ID,
  microsoftUserFields,
  normaliseMicrosoftPhoto,
  singleTenantId,
  type MicrosoftClaims,
} from "../src/auth/microsoft-profile.js";
import { auth, buildSocialProviders } from "../src/auth/auth.js";
import { isValidProfileImage, PROFILE_IMAGE_MAX_CHARS } from "../src/auth/profile-image.js";
import { safeErrorCode } from "../src/http/routes/desktop-oauth.js";

// Microsoft sign-in (#404). The rule that matters is WHEN a Microsoft sign-in
// may join an existing Baalda account with the same address: only when
// Microsoft vouches for the address, or the server is limited to one company
// and the person is a member there. Anything looser lets a stranger with their
// own Entra tenant take over an account ("nOAuth").

const T1 = "11111111-2222-4333-8444-555555555555";
const T2 = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

/** The rule written out plainly, independently of the module, to compare. */
function reference(claims: MicrosoftClaims, tenantId: string | undefined) {
  const isGuid = (s: string) =>
    s.length === 36 &&
    s.split("-").map((p) => p.length).join(",") === "8,4,4,4,12" &&
    [...s.replaceAll("-", "")].every((ch) => "0123456789abcdefABCDEF".includes(ch));
  const tenant =
    tenantId && isGuid(tenantId) && tenantId.toLowerCase() !== MICROSOFT_CONSUMER_TENANT_ID
      ? tenantId.toLowerCase()
      : null;
  const looksLikeEmail = (s: string) => {
    if (/\s/.test(s)) return false;
    const parts = s.split("@");
    if (parts.length !== 2 || parts[0] === "" || parts[1] === "") return false;
    const d = parts[1];
    for (let i = 1; i <= d.length - 2; i++) if (d[i] === ".") return true;
    return false;
  };
  let member = false;
  if (tenant && typeof claims.tid === "string" && claims.tid.toLowerCase() === tenant) {
    if (claims.acct === 0 || claims.acct === "0") member = true;
    else if (claims.acct === undefined) member = claims.idp === undefined;
  }
  const claimed =
    typeof claims.email === "string" && looksLikeEmail(claims.email.trim()) ? claims.email.trim() : undefined;
  const fallback =
    claimed === undefined &&
    typeof claims.preferred_username === "string" &&
    looksLikeEmail(claims.preferred_username.trim())
      ? claims.preferred_username.trim().toLowerCase()
      : undefined;
  const inList = (list: unknown, e: string) =>
    Array.isArray(list) && list.some((v) => typeof v === "string" && v.toLowerCase() === e.toLowerCase());
  let verified = false;
  if (claimed) {
    verified =
      claims.email_verified === true ||
      inList(claims.verified_primary_email, claimed) ||
      inList(claims.verified_secondary_email, claimed) ||
      claims.xms_edov === true ||
      claims.xms_edov === "true" ||
      claims.xms_edov === 1 ||
      claims.xms_edov === "1" ||
      member;
  } else if (fallback) {
    verified = member;
  }
  return { email: claimed ?? fallback, emailVerified: verified };
}

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const POOLS = {
  tenantId: [undefined, "common", "organizations", "consumers", T1, T1.toUpperCase(), MICROSOFT_CONSUMER_TENANT_ID, "contoso.onmicrosoft.com", "1111"],
  email: [undefined, "a@x.com", " A@X.com ", "victim@bank.com", "bad", "a@b", "b.", "x y@z.com", "a@.b.c", "a@b.", 5, ""],
  preferred_username: [undefined, "a@x.com", "USER@Corp.com", "live.com#a@x.com", "not-an-email", 7],
  tid: [undefined, MICROSOFT_CONSUMER_TENANT_ID, T1, T1.toUpperCase(), T2, 7],
  acct: [undefined, 0, 1, "0", "1", null],
  idp: [undefined, "https://sts.windows.net/" + T2 + "/", "live.com"],
  email_verified: [undefined, true, false, "true", 1],
  // The wire shapes: Microsoft sends "1" (a string) for personal accounts.
  xms_edov: [undefined, true, false, "true", "false", "True", 1, 0, "1", "0", "", "yes"],
  verified_primary_email: [undefined, [], ["a@x.com"], ["A@X.COM"], ["victim@bank.com"], "a@x.com", [5]],
  verified_secondary_email: [undefined, [], ["a@x.com"]],
} as const;

function pick<T>(rand: () => number, pool: readonly T[]): T {
  return pool[Math.floor(rand() * pool.length)];
}

describe("microsoftUserFields matches its plain definition (generated claims)", () => {
  for (const seed of [1, 7, 42, 2026, 90210]) {
    it(`seed ${seed}: 4000 random tokens`, () => {
      const rand = mulberry32(seed);
      for (let i = 0; i < 4000; i++) {
        const claims: MicrosoftClaims = {};
        for (const key of Object.keys(POOLS) as (keyof typeof POOLS)[]) {
          if (key === "tenantId") continue;
          const v = pick(rand, POOLS[key] as readonly unknown[]);
          if (v !== undefined) (claims as Record<string, unknown>)[key] = v;
        }
        const tenantId = pick(rand, POOLS.tenantId);
        const got = microsoftUserFields(claims, { tenantId });
        const want = reference(claims, tenantId);
        expect({ email: got.email, emailVerified: got.emailVerified }, JSON.stringify({ claims, tenantId })).toEqual(
          want,
        );
      }
    });
  }
});

describe("a stranger's tenant can never claim someone else's address", () => {
  it("on common/organizations, an email with nothing vouching for it is unverified, whatever tid/acct/idp say", () => {
    for (const tenantId of ["common", "organizations", "consumers", "contoso.onmicrosoft.com"]) {
      for (const tid of [T1, T2, MICROSOFT_CONSUMER_TENANT_ID]) {
        for (const acct of [undefined, 0, 1]) {
          const out = microsoftUserFields({ email: "victim@bank.com", tid, acct }, { tenantId });
          expect(out.emailVerified).toBe(false);
        }
      }
    }
  });

  it("a server limited to one company trusts only that company's members, not guests or other tenants", () => {
    expect(microsoftUserFields({ email: "a@corp.com", tid: T1 }, { tenantId: T1 }).emailVerified).toBe(true);
    expect(microsoftUserFields({ email: "a@corp.com", tid: T1, acct: 0 }, { tenantId: T1 }).emailVerified).toBe(true);
    expect(microsoftUserFields({ email: "a@corp.com", tid: T1, acct: 1 }, { tenantId: T1 }).emailVerified).toBe(false);
    expect(
      microsoftUserFields({ email: "a@corp.com", tid: T1, idp: "https://sts.windows.net/x/" }, { tenantId: T1 })
        .emailVerified,
    ).toBe(false);
    expect(microsoftUserFields({ email: "a@corp.com", tid: T2 }, { tenantId: T1 }).emailVerified).toBe(false);
  });

  it("the consumer tenant id is never treated as one company", () => {
    expect(singleTenantId(MICROSOFT_CONSUMER_TENANT_ID)).toBeNull();
    expect(singleTenantId("common")).toBeNull();
    expect(singleTenantId(T1.toUpperCase())).toBe(T1);
  });

  it("a personal account's real token (xms_edov as the text \"1\") counts as checked", () => {
    // Shaped like a real personal-account ID token (consumer tenant).
    const real = {
      ver: "2.0",
      iss: `https://login.microsoftonline.com/${MICROSOFT_CONSUMER_TENANT_ID}/v2.0`,
      tid: MICROSOFT_CONSUMER_TENANT_ID,
      email: "someone@gmail.com",
      preferred_username: "someone@gmail.com",
      xms_edov: "1",
    };
    expect(microsoftUserFields(real, { tenantId: "common" }).emailVerified).toBe(true);
    // Never on a "no" or anything odd.
    for (const no of ["0", "false", "", "yes", 0, false, null]) {
      expect(microsoftUserFields({ ...real, xms_edov: no }, { tenantId: "common" }).emailVerified).toBe(false);
    }
  });

  it("Microsoft vouching (xms_edov, verified lists) is what lets a sign-in link", () => {
    expect(microsoftUserFields({ email: "a@x.com", xms_edov: true }, { tenantId: "common" }).emailVerified).toBe(true);
    expect(
      microsoftUserFields({ email: "a@x.com", verified_primary_email: ["A@X.COM"] }, { tenantId: "common" })
        .emailVerified,
    ).toBe(true);
    expect(
      microsoftUserFields({ email: "a@x.com", verified_primary_email: ["victim@bank.com"] }, { tenantId: "common" })
        .emailVerified,
    ).toBe(false);
  });

  it("a stand-in address from the sign-in name never links on a multi-company server", () => {
    const out = microsoftUserFields({ preferred_username: "A@X.com", xms_edov: true }, { tenantId: "common" });
    expect(out).toMatchObject({ email: "a@x.com", emailVerified: false });
  });
});

describe("Microsoft profile photo", () => {
  it("cleans Better Auth's 'base64, ' value into one the profile validator accepts", () => {
    const out = normaliseMicrosoftPhoto("data:image/jpeg;base64, QUJD\nREVG");
    expect(out).toBe("data:image/jpeg;base64,QUJDREVG");
    expect(isValidProfileImage(out)).toBe(true);
  });

  it("drops what the validator would refuse, so a sign-up never stores it", () => {
    for (const bad of [
      "data:image/gif;base64,QUJD",
      "data:image/jpeg;base64," + "A".repeat(PROFILE_IMAGE_MAX_CHARS),
      "javascript:alert(1)",
      "",
      42,
    ]) {
      expect(normaliseMicrosoftPhoto(bad)).toBeUndefined();
    }
  });

  it("whatever comes in, what goes out is either nothing or valid", () => {
    const rand = mulberry32(5);
    const bits = ["data:image/jpeg;base64, ", "data:image/png;base64,", "QUJD", " ", "\n", "==", "https://p/x.jpg", "%", "data:"];
    for (let i = 0; i < 3000; i++) {
      let s = "";
      const n = 1 + Math.floor(rand() * 5);
      for (let j = 0; j < n; j++) s += pick(rand, bits);
      const out = normaliseMicrosoftPhoto(s);
      if (out !== undefined) expect(isValidProfileImage(out), s).toBe(true);
    }
  });
});

describe("provider wiring", () => {
  it("adds Microsoft only when both its creds are set", () => {
    const base = {
      googleClientId: undefined,
      googleClientSecret: undefined,
      microsoftClientId: undefined,
      microsoftClientSecret: undefined,
      microsoftTenantId: "common",
    };
    expect(buildSocialProviders(base)).toEqual({});
    expect(buildSocialProviders({ ...base, microsoftClientId: "id" }).microsoft).toBeUndefined();
    const ms = buildSocialProviders({ ...base, microsoftClientId: "id", microsoftClientSecret: "s", microsoftTenantId: T1 })
      .microsoft!;
    expect(ms).toMatchObject({ clientId: "id", clientSecret: "s", tenantId: T1, prompt: "select_account" });
    expect(ms.scope).not.toContain("offline_access");
    expect(ms.mapProfileToUser({ email: "a@corp.com", tid: T1 })).toMatchObject({ emailVerified: true });
  });

  it("never trusts Microsoft by name for account linking", () => {
    const trusted = auth.options.account?.accountLinking?.trustedProviders ?? [];
    expect(trusted).toContain("google");
    expect(trusted).not.toContain("microsoft");
  });
});

describe("sign-in error codes forwarded to the app", () => {
  it("keeps Better Auth's codes and reduces anything else to unknown", () => {
    expect(safeErrorCode("account_not_linked")).toBe("account_not_linked");
    expect(safeErrorCode("email_doesn't_match")).toBe("email_doesn't_match");
    expect(safeErrorCode("SIGNUP_DISABLED")).toBe("signup_disabled");
    expect(safeErrorCode("<script>")).toBe("unknown");
    expect(safeErrorCode("a b")).toBe("unknown");
    expect(safeErrorCode("x".repeat(65))).toBe("unknown");
  });
});
