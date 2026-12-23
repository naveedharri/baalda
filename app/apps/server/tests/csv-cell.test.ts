// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from "vitest";
import { csvCell } from "../src/http/routes/versions.js";

describe("recovery CSV cells", () => {
  it("never lets text start like a formula", () => {
    expect(csvCell('=HYPERLINK("https://x","y")')).toBe(`"'=HYPERLINK(""https://x"",""y"")"`);
    expect(csvCell("+1")).toBe("'+1");
    expect(csvCell("-2")).toBe("'-2");
    expect(csvCell("@SUM(A1)")).toBe("'@SUM(A1)");
    expect(csvCell("\tx")).toBe(`"'\tx"`);
    expect(csvCell("notes/plain.md")).toBe("notes/plain.md");
    expect(csvCell(-3)).toBe("-3");
  });
});
