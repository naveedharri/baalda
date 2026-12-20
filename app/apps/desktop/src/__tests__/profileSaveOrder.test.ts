// Profile saves run one after another (#462 follow-up): a picture picked right
// after typing a new name (the name saves on blur) carries the current name for
// older servers, so it must be built after the name save landed, or it would
// send the old name and undo the rename.

import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ name: "Ada", image: null as string | null }));
const api = vi.hoisted(() => ({
  updateUser: vi.fn(async (_body: { name?: string; image?: string | null }) => {}),
}));
const currentSession = vi.hoisted(() =>
  vi.fn(async () => ({ user: { id: "u1", name: state.name, image: state.image, email: "a@example.com" } })),
);

vi.mock("../lib/auth/authManager", () => ({
  authManager: { api, currentSession, getServerUrl: () => "http://localhost:3010" },
  api,
}));

import { useStore } from "../store";

beforeEach(() => {
  vi.clearAllMocks();
  state.name = "Ada";
  state.image = null;
  useStore.setState({ session: { user: { id: "u1", name: "Ada", image: null, email: "a@example.com" } } as never });
});

describe("updateProfile", () => {
  it("a picture picked while a new name is still saving keeps the new name", async () => {
    let release!: () => void;
    api.updateUser.mockImplementationOnce(async (body) => {
      await new Promise<void>((r) => (release = r));
      if (body.name !== undefined) state.name = body.name;
    });
    api.updateUser.mockImplementation(async (body) => {
      if (body.name !== undefined) state.name = body.name;
      if (body.image !== undefined) state.image = body.image;
    });

    const nameSave = useStore.getState().updateProfile({ name: "Ada Lovelace" });
    const pictureSave = useStore.getState().updateProfile({ image: "character:baalda-3" });
    await new Promise((r) => setTimeout(r, 10));
    release();
    await Promise.all([nameSave, pictureSave]);

    expect(state).toEqual({ name: "Ada Lovelace", image: "character:baalda-3" });
    expect(api.updateUser).toHaveBeenCalledTimes(2);
    expect(api.updateUser.mock.calls[1][0]).toEqual({ name: "Ada Lovelace", image: "character:baalda-3" });
  });

  it("a failed save does not stop the next one", async () => {
    api.updateUser.mockRejectedValueOnce(new Error("invalid_name"));
    api.updateUser.mockImplementation(async (body) => {
      if (body.image !== undefined) state.image = body.image;
    });
    await expect(useStore.getState().updateProfile({ name: "x" })).rejects.toThrow("invalid_name");
    await useStore.getState().updateProfile({ image: "character:baalda-1" });
    expect(state.image).toBe("character:baalda-1");
  });
});
