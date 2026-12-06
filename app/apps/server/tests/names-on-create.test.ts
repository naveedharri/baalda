import { beforeEach, describe, expect, it } from "vitest";
import { auth } from "../src/auth/auth.js";
import { pool } from "../src/db/pool.js";
import { resetDb } from "./helpers/db.js";
import { bearerHeaders, createOrg, signUp } from "./helpers/auth.js";
import { NAME_MAX_CHARS } from "../src/auth/names.js";

/** What every teammate's app shows is checked when it is first written too. */
describe("names and pictures on create", () => {
  beforeEach(async () => {
    await resetDb();
  });

  it("sign-up keeps a bad picture out and cleans the name", async () => {
    const res = await auth.api.signUpEmail({
      body: {
        email: "pic@names.io",
        password: "password12345",
        name: "Ann\u0007" + "x".repeat(2000),
        image: "javascript:alert(1)",
      },
      asResponse: true,
    });
    expect(res.status).toBe(200);
    const { rows } = await pool.query<{ name: string; image: string | null }>(
      `SELECT name, image FROM "user" WHERE email = 'pic@names.io'`,
    );
    expect(rows[0]!.image).toBeNull();
    expect(rows[0]!.name.length).toBeLessThanOrEqual(NAME_MAX_CHARS);
    expect(rows[0]!.name.startsWith("Ann ")).toBe(true);
  });

  it("a good picture and name pass unchanged", async () => {
    await auth.api.signUpEmail({
      body: { email: "ok@names.io", password: "password12345", name: "Ann Lee", image: "character:baalda-7" },
    });
    const { rows } = await pool.query<{ name: string; image: string | null }>(
      `SELECT name, image FROM "user" WHERE email = 'ok@names.io'`,
    );
    expect(rows[0]).toEqual({ name: "Ann Lee", image: "character:baalda-7" });
  });

  it("a vault name too long or with control characters is refused on create and rename", async () => {
    const owner = await signUp("owner@names.io");
    await expect(createOrg(owner, "v".repeat(NAME_MAX_CHARS + 1), "too-long")).rejects.toThrow();
    await expect(createOrg(owner, "Line\nbreak", "ctl")).rejects.toThrow();
    const org = await createOrg(owner, "Fine", "fine");
    await expect(
      auth.api.updateOrganization({
        headers: bearerHeaders(owner),
        body: { organizationId: org.id, data: { name: "x".repeat(5000) } },
      }),
    ).rejects.toThrow();
    const renamed = await auth.api.updateOrganization({
      headers: bearerHeaders(owner),
      body: { organizationId: org.id, data: { name: "Still fine" } },
    });
    expect((renamed as { name: string }).name).toBe("Still fine");
  });

  it("a profile name too long is refused on update", async () => {
    const u = await signUp("upd@names.io");
    await expect(auth.api.updateUser({ headers: bearerHeaders(u), body: { name: "n".repeat(5000) } })).rejects.toThrow();
    await auth.api.updateUser({ headers: bearerHeaders(u), body: { name: "New Name" } });
  });
});
