// SPDX-License-Identifier: Apache-2.0

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  AttachmentLocalOnlyNoticeView,
  attachmentNoticeVisible,
} from "../AttachmentSyncNotice";

describe("AttachmentLocalOnlyNoticeView", () => {
  it("requires both a server refusal and a detected local attachment", () => {
    expect(attachmentNoticeVisible(true, true)).toBe(true);
    expect(attachmentNoticeVisible(true, false)).toBe(false);
    expect(attachmentNoticeVisible(false, true)).toBe(false);
  });
  it("explains that other-format notes remain previewable while text notes keep syncing", () => {
    const html = renderToStaticMarkup(
      createElement(AttachmentLocalOnlyNoticeView, {
        show: true,
        showUpgrade: true,
        onUpgrade: vi.fn(),
      }),
    );

    expect(html).toContain("Only on this computer");
    expect(html).toContain("files you keep beside your notes stay on this computer");
    expect(html).toContain("the pictures and files inside them, still reach your team");
    expect(html).not.toMatch(/device|sync to|Team to/);
    expect(html).toContain("Get file syncing");
    expect(html).not.toContain("Health");
  });

  it("does not offer managed billing when the server has billing disabled", () => {
    const html = renderToStaticMarkup(
      createElement(AttachmentLocalOnlyNoticeView, {
        show: true,
        showUpgrade: false,
        onUpgrade: vi.fn(),
      }),
    );

    expect(html).toContain("Only on this computer");
    expect(html).not.toContain("Get file syncing");
  });

  it("renders nothing until the server explicitly refuses attachment sync", () => {
    const html = renderToStaticMarkup(
      createElement(AttachmentLocalOnlyNoticeView, {
        show: false,
        showUpgrade: true,
        onUpgrade: vi.fn(),
      }),
    );

    expect(html).toBe("");
  });
});
