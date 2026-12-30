import { pathKey } from "../pathIdentity";

/**
 * The next free name for a second file: `video.mp4` → `video (1).mp4` →
 * `video (2).mp4`. A name that already ends in such a number counts on from it.
 * Up to two digits only: `report (2024).pdf` is a year, not a second copy.
 */
export function numberedPath(relPath: string, isTaken: (key: string) => boolean): string {
  const slash = relPath.lastIndexOf("/") + 1;
  const name = relPath.slice(slash);
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 ? name.slice(dot) : "";
  const own = dot > 0 ? name.slice(0, dot) : name;
  const counted = /^(.*\S) \((\d{1,2})\)$/.exec(own);
  const stem = counted ? counted[1] : own;
  for (let n = counted ? Number(counted[2]) + 1 : 1; ; n++) {
    const candidate = `${relPath.slice(0, slash)}${stem} (${n})${ext}`;
    if (!isTaken(pathKey(candidate))) return candidate;
  }
}
