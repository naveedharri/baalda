import { describe, expect, it } from "vitest";
import { pathKey } from "../../pathIdentity";
import { numberedPath } from "../numberedPath";

describe("numberedPath", () => {
  const next = (p: string, ...taken: string[]) => {
    const keys = new Set(taken.map(pathKey));
    return numberedPath(p, (k) => keys.has(k));
  };

  it("counts up from (1), before the extension, whatever the capitals", () => {
    expect(next("A/video.mp4")).toBe("A/video (1).mp4");
    expect(next("A/video.mp4", "a/Video (1).MP4", "A/video (2).mp4")).toBe("A/video (3).mp4");
    expect(next("Makefile")).toBe("Makefile (1)");
    expect(next("A.b/x.tar.gz")).toBe("A.b/x.tar (1).gz");
  });

  it("goes on from a number already there, but never from a year", () => {
    expect(next("video (1).mp4")).toBe("video (2).mp4");
    expect(next("video (9).mp4", "video (10).mp4")).toBe("video (11).mp4");
    expect(next("report (2024).pdf")).toBe("report (2024) (1).pdf");
  });
});
