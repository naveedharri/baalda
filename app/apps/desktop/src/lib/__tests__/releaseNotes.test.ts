import { describe, it, expect } from "vitest";
import {
  SILENT_RELEASE_MARKER,
  isSilentRelease,
  notesForVersion,
  releaseNoteLines,
  releaseNoteItems,
  releaseNoteVideo,
  youtubeVideoId,
} from "../releaseNotes";

/** A body shaped like docs/RELEASE_NOTES.md: comment header, newest-first sections. */
const MULTI = `<!--
  Authoring rules that must never reach a user.
  - One \`## <version>\` section per release.
-->

## 0.1.61

- Baalda now updates itself at a quiet moment.
- What's New covers only the version you were given.

## 0.1.60

- Fixed a crash that emptied the whole window.
- The loading bars appear the moment you click a note.

## 0.1.59

- The sync light describes your vault, not the open note.
`;

describe("notesForVersion", () => {
  it("returns only the section matching the version", () => {
    const picked = notesForVersion(MULTI, "0.1.60");
    expect(releaseNoteLines(picked)).toEqual([
      "Fixed a crash that emptied the whole window.",
      "The loading bars appear the moment you click a note.",
    ]);
  });

  it("does not leak the neighbouring sections' points", () => {
    const picked = notesForVersion(MULTI, "0.1.60");
    expect(picked).not.toContain("updates itself");
    expect(picked).not.toContain("sync light");
  });

  it("matches a version written with a leading v", () => {
    expect(releaseNoteLines(notesForVersion(MULTI, "v0.1.59"))).toEqual([
      "The sync light describes your vault, not the open note.",
    ]);
  });

  it("falls back to the first (newest) section when no heading matches", () => {
    expect(releaseNoteLines(notesForVersion(MULTI, "9.9.9"))).toEqual([
      "Baalda now updates itself at a quiet moment.",
      "What's New covers only the version you were given.",
    ]);
  });

  it("falls back to the first section when no version is given", () => {
    expect(releaseNoteLines(notesForVersion(MULTI))).toEqual([
      "Baalda now updates itself at a quiet moment.",
      "What's New covers only the version you were given.",
    ]);
  });

  it("returns a headingless body whole", () => {
    const body = "- One thing changed\n- And another";
    expect(releaseNoteLines(notesForVersion(body, "0.1.61"))).toEqual([
      "One thing changed",
      "And another",
    ]);
  });

  it("strips HTML comments, including the authoring rules header", () => {
    const picked = notesForVersion(MULTI, "0.1.61");
    expect(picked).not.toContain("Authoring rules");
    expect(picked).not.toContain("<!--");
    expect(picked).not.toContain("-->");
  });

  it("strips an HTML comment from a headingless body too", () => {
    const body = "<!-- internal -->\n- Only this line";
    expect(releaseNoteLines(notesForVersion(body, "0.1.61"))).toEqual([
      "Only this line",
    ]);
  });

  it("drops preamble that sits above the first heading", () => {
    const body = "Some intro prose\n\n## 0.1.61\n\n- The real point";
    expect(releaseNoteLines(notesForVersion(body, "0.1.61"))).toEqual([
      "The real point",
    ]);
  });

  it("is empty for an empty body", () => {
    expect(notesForVersion("", "0.1.61")).toBe("");
    expect(notesForVersion(null, "0.1.61")).toBe("");
    expect(notesForVersion(undefined)).toBe("");
  });
});

describe("releaseNoteLines", () => {
  it("caps at five points by default", () => {
    const body = Array.from({ length: 9 }, (_, i) => `- point ${i + 1}`).join(
      "\n",
    );
    const lines = releaseNoteLines(body);
    expect(lines).toHaveLength(5);
    expect(lines[0]).toBe("point 1");
    expect(lines[4]).toBe("point 5");
  });

  it("honours an explicit cap", () => {
    const body = Array.from({ length: 9 }, (_, i) => `- point ${i + 1}`).join(
      "\n",
    );
    expect(releaseNoteLines(body, 2)).toEqual(["point 1", "point 2"]);
  });

  it("unwraps bold markers", () => {
    expect(releaseNoteLines("- Press **⌘K** to **link**")).toEqual([
      "Press ⌘K to link",
    ]);
  });

  it("strips bullet markers of every flavour", () => {
    expect(releaseNoteLines("- dash\n* star\n• dot")).toEqual([
      "dash",
      "star",
      "dot",
    ]);
  });

  it("drops headings and the shippable-fallback placeholder", () => {
    const body =
      "## 0.1.61\n\nSee the assets below to download and install this version.\n- A real point";
    expect(releaseNoteLines(body)).toEqual(["A real point"]);
  });

  it("is empty for a missing body", () => {
    expect(releaseNoteLines(null)).toEqual([]);
    expect(releaseNoteLines(undefined)).toEqual([]);
    expect(releaseNoteLines("")).toEqual([]);
  });

  it("reads the real release body end to end", () => {
    expect(releaseNoteLines(notesForVersion(MULTI, "0.1.61"), 5)).toEqual([
      "Baalda now updates itself at a quiet moment.",
      "What's New covers only the version you were given.",
    ]);
  });
});

describe("isSilentRelease", () => {
  it("is silent when the workflow marked the body", () => {
    const body = `See the assets below to download and install this version.\n${SILENT_RELEASE_MARKER}`;
    expect(isSilentRelease(body, "0.1.70")).toBe(true);
  });

  it("is silent when a staging body carries the marker under its warning", () => {
    const body = `**This is a STAGING build.**\n\n- Staging version: x\n\n${SILENT_RELEASE_MARKER}`;
    expect(isSilentRelease(body, "0.1.70-staging.3")).toBe(true);
  });

  it("is silent when there is nothing to list", () => {
    expect(isSilentRelease(null, "0.1.70")).toBe(true);
    expect(isSilentRelease("See the assets below to download and install this version.", "0.1.70")).toBe(true);
  });

  it("announces a release with notes", () => {
    expect(isSilentRelease(MULTI, "0.1.60")).toBe(false);
  });
});

describe("releaseNoteItems", () => {
  it("splits a leading bold phrase into title and detail", () => {
    const notes = "## 0.1.98\n\n- **Encrypted vaults.** Only your team's devices hold the key.\n- **Safer and steadier**, with security fixes.\n- Plain line with **bold** inside.";
    expect(releaseNoteItems(notes)).toEqual([
      { title: "Encrypted vaults", detail: "Only your team's devices hold the key." },
      { title: "Safer and steadier", detail: "with security fixes." },
      { title: "", detail: "Plain line with bold inside." },
    ]);
  });
});

describe("release video", () => {
  const SECTION = [
    'video: https://youtu.be/AbC123xyz_0 "Access groups in two minutes"',
    "",
    "- **Access groups.** One place for a whole team's access.",
  ].join("\n");

  it("reads the link and the quoted title", () => {
    expect(releaseNoteVideo(SECTION)).toEqual({
      id: "AbC123xyz_0",
      url: "https://www.youtube.com/watch?v=AbC123xyz_0",
      title: "Access groups in two minutes",
    });
  });

  it("is never listed as a note", () => {
    expect(releaseNoteLines(SECTION)).toEqual(["Access groups. One place for a whole team's access."]);
    expect(releaseNoteItems(SECTION)).toEqual([
      { title: "Access groups", detail: "One place for a whole team's access." },
    ]);
  });

  it("takes every common YouTube link shape and refuses the rest", () => {
    for (const url of [
      "https://youtu.be/AbC123xyz_0?si=x",
      "https://www.youtube.com/watch?v=AbC123xyz_0&t=4",
      "https://m.youtube.com/watch?v=AbC123xyz_0",
      "https://youtube.com/shorts/AbC123xyz_0",
      "https://www.youtube-nocookie.com/embed/AbC123xyz_0",
      "https://www.youtube.com/live/AbC123xyz_0",
    ]) expect(youtubeVideoId(url)).toBe("AbC123xyz_0");
    for (const url of [
      "https://vimeo.com/123",
      "https://youtube.com.evil.example/watch?v=AbC123xyz_0",
      "javascript:alert(1)",
      "https://youtu.be/short",
      "not a url",
    ]) expect(youtubeVideoId(url)).toBeNull();
  });

  it("a video without a title, and a non-YouTube line, read as expected", () => {
    expect(releaseNoteVideo("video: https://youtu.be/AbC123xyz_0")?.title).toBe("");
    expect(releaseNoteVideo("video: https://vimeo.com/123 \"x\"")).toBeNull();
  });

  it("a section with only a video still opens What's New", () => {
    expect(isSilentRelease("## 0.1.115\nvideo: https://youtu.be/AbC123xyz_0", "0.1.115")).toBe(false);
    expect(isSilentRelease("## 0.1.115\n", "0.1.115")).toBe(true);
  });
});

// A staging release body as staging-release.yml writes it (2026-11-29): the
// tester warning first, then this build's changes under its own version.
const STAGING_BODY = "**This is a STAGING build. It is not the released Baalda app.**\n\nIt talks to the **staging server** (`STAGING_SERVER_URL`), not to the\nproduction one, and it auto-updates from this rolling `staging`\nprerelease rather than from `releases/latest`.\n\n- Staging version: `0.1.114-staging.600`\n- Base version: `0.1.114`\n- Commit: `x` (`x`)\n\n### ⚠️ Do not open your production vaults with this app\n\nA vault's `.context/config.json` binds that folder to one server's vault\nid and doc-id map. Opening a folder you also use with the released app\npoints the same notes at two different servers, and the result is not a\nmerge — it is divergence you cannot unpick. Make a fresh, throwaway\nfolder for staging.\n\nIt installs alongside the released app (separate bundle identifier,\nseparate app-data directory), so you can keep both. One caveat: both apps\nregister the `baalda://` link scheme and the OS picks a single handler, so\na shared note link may open in the other one.\n\nWindows here is the `-setup.exe` (NSIS) only; an MSI cannot carry a\nprerelease version.\n\n## 0.1.114-staging.600\n\n### What this build changes\n\n- Owners are asked once to save the vault key after the first sync\n- Empty access groups page offers templates\n";

describe("staging What's New", () => {
  it("lists only this build's changes, never the tester warning", () => {
    const v = "0.1.114-staging.600";
    expect(isSilentRelease(STAGING_BODY, v)).toBe(false);
    const items = releaseNoteItems(notesForVersion(STAGING_BODY, v), 5);
    expect(items.map((i) => i.detail)).toEqual([
      "Owners are asked once to save the vault key after the first sync",
      "Empty access groups page offers templates",
    ]);
  });

  it("a build with nothing new is silent", () => {
    expect(isSilentRelease("**This is a STAGING build.**\n\n- Staging version: x\n\n<!-- baalda:silent -->\n", "0.1.114-staging.601")).toBe(true);
  });
});
