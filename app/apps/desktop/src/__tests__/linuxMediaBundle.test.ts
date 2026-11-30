// The AppImage carries its own GStreamer plugins (#424).
//
// Without `bundleMediaFramework` the AppImage shipped GStreamer core from the
// build host with no plugins, loaded the user's newer plugins and crashed when
// a note embedded audio or video. The flag only copies what the build host has
// installed, so both Linux build jobs must also install the plugin packages.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const appRoot = resolve(__dirname, "../..");
const repoRoot = resolve(appRoot, "../../..");
const conf = JSON.parse(readFileSync(resolve(appRoot, "src-tauri/tauri.conf.json"), "utf8"));

describe("Linux media framework in the AppImage", () => {
  it("bundles the media framework", () => {
    expect(conf.bundle.linux.appimage.bundleMediaFramework).toBe(true);
  });

  for (const wf of ["release.yml", "staging-release.yml"]) {
    it(`${wf} installs the GStreamer plugins the AppImage bundles`, () => {
      const text = readFileSync(resolve(repoRoot, ".github/workflows", wf), "utf8");
      for (const pkg of [
        "gstreamer1.0-plugins-base",
        "gstreamer1.0-plugins-good",
        "gstreamer1.0-plugins-bad",
        "gstreamer1.0-libav",
      ]) {
        expect(text).toContain(pkg);
      }
    });
  }
});
