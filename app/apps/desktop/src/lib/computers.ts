// "Your computers" (Account Settings → Profile): how each signed-in computer
// is named, which icon it gets and the short line under it. Pure, for tests.
import type { SignInRow } from "./api";
import { relativeTime } from "./health/format";

export type DeviceKind = "mac" | "windows" | "linux" | "mobile" | "other";

export function deviceKind(platform: string | null): DeviceKind {
  if (platform === "macos") return "mac";
  if (platform === "windows") return "windows";
  if (platform === "linux") return "linux";
  // "mobile": the server read an iPhone/iPad. "other" is a desktop on an
  // unknown system (platformClass), so it stays generic.
  if (platform === "mobile") return "mobile";
  return "other";
}

const GENERIC = new Set(["a mac", "a windows computer", "a linux computer", "a computer or app"]);
const KIND_NAMES: Record<DeviceKind, string> = {
  mac: "Mac",
  windows: "Windows computer",
  linux: "Linux computer",
  mobile: "Phone or tablet",
  other: "Browser or app",
};

/** A name the person gave wins; otherwise the kind of computer. */
export function deviceName(row: Pick<SignInRow, "name" | "platform">): string {
  const given = row.name?.trim() ?? "";
  // The server names some mid-sentence ("the Baalda command line on a Mac").
  if (given.startsWith("the Baalda ")) return "T" + given.slice(1);
  if (given && !GENERIC.has(given.toLowerCase())) return given;
  return KIND_NAMES[deviceKind(row.platform)];
}

/** Within this long of its last request a computer counts as active now. */
export const ACTIVE_NOW_MS = 5 * 60_000;

function shortDate(ms: number, now: number): string {
  const d = new Date(ms);
  const sameYear = d.getFullYear() === new Date(now).getFullYear();
  return d.toLocaleDateString(undefined, { day: "numeric", month: "short", ...(sameYear ? {} : { year: "numeric" }) });
}

/** "Active now · Signed in 12 Dec" / "Last seen 3 hours ago · Signed in 1 Nov". */
export function deviceMeta(row: Pick<SignInRow, "lastUsedAt" | "signedInAt" | "thisComputer">, now: number): string {
  const last = Date.parse(row.lastUsedAt);
  const seen =
    row.thisComputer || now - last < ACTIVE_NOW_MS ? "Active now" : `Last seen ${relativeTime(last, now)}`;
  const signedIn = Date.parse(row.signedInAt);
  return Number.isFinite(signedIn) ? `${seen} · Signed in ${shortDate(signedIn, now)}` : seen;
}

/** This computer first, then the most recently used. */
export function sortComputers(rows: SignInRow[]): SignInRow[] {
  return [...rows].sort((a, b) => {
    if (a.thisComputer !== b.thisComputer) return a.thisComputer ? -1 : 1;
    return Date.parse(b.lastUsedAt) - Date.parse(a.lastUsedAt);
  });
}
