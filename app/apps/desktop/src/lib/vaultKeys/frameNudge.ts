// A teammate's structural change (a new note, a rename, a delete) makes every
// app in the vault look for people waiting for the vault key: four requests
// each. In a busy vault that was four requests per app per change. The look
// itself is right (a new member's first note is often the first sign of them),
// but one look covers everything that happened just before it, so: the first
// change looks at once, and changes inside the next {@link FRAME_NUDGE_MIN_GAP_MS}
// share ONE more look at the end of that gap. The 2-minute check and the
// member-joined push are untouched.

export const FRAME_NUDGE_MIN_GAP_MS = 30_000;

export interface FrameNudge {
  nudge(): void;
  cancel(): void;
}

export function createFrameNudge(
  run: () => void,
  gapMs: number = FRAME_NUDGE_MIN_GAP_MS,
  now: () => number = Date.now,
): FrameNudge {
  let last = Number.NEGATIVE_INFINITY;
  let timer: ReturnType<typeof setTimeout> | null = null;
  return {
    nudge() {
      if (timer) return; // one is already owed
      const wait = last + gapMs - now();
      if (wait <= 0) {
        last = now();
        run();
        return;
      }
      timer = setTimeout(() => {
        timer = null;
        last = now();
        run();
      }, wait);
    },
    cancel() {
      if (timer) clearTimeout(timer);
      timer = null;
      last = Number.NEGATIVE_INFINITY;
    },
  };
}
