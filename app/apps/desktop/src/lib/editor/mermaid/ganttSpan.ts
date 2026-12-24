// A gantt chart with `excludes` is worked out one day at a time, from each
// task's start to its end, on the app's only thread. This estimates how many
// days that is, from the text alone, so a chart of many centuries is refused
// before it is drawn. It errs on the high side; charts people make stay far
// below the limit.

/** Days a chart with `excludes` may cover, all tasks together. */
export const MAX_GANTT_DAYS = 200_000;

const DAYS: Record<string, number> = { ms: 0, s: 1 / 86_400, m: 1 / 1_440, h: 1 / 24, d: 1, w: 7, M: 31, y: 366 };

/** Days mermaid would step through for `source`; 0 when it steps through none. */
export function ganttDays(source: string): number {
  if (!/\bgantt\b/i.test(source) || !/\bexcludes\b/i.test(source)) return 0;
  let days = 0;
  let dated = 0;
  let first = Infinity;
  let last = -Infinity;
  const year = (y: number) => {
    first = Math.min(first, y);
    last = Math.max(last, y);
  };
  const twoDigitYears = /dateFormat[^\n]*(^|[^Y])YY([^Y]|$)/m.test(source);
  for (const line of source.split("\n")) {
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    let hasDate = false;
    for (const part of line.slice(colon + 1).split(",")) {
      const text = part.trim();
      const duration = /^(\d+(?:\.\d+)?)(ms|[Mdhmswy])$/.exec(text);
      if (duration) {
        days += Number(duration[1]) * DAYS[duration[2]];
        continue;
      }
      for (const [digits] of text.matchAll(/\d{4,}/g)) {
        hasDate = true;
        // `20240131` starts with its year; any other long number is a moment.
        year(digits.length === 4 || digits.length === 8 ? Number(digits.slice(0, 4)) : digits.length === 6 ? 2_000 : Infinity);
      }
      if (/^until\b/i.test(text) || (twoDigitYears && /\d/.test(text))) hasDate = true;
    }
    if (hasDate) dated++;
  }
  if (twoDigitYears) {
    year(1_969);
    year(2_068);
  }
  if (dated > 0 && last > first) days += dated * (last - first + 1) * 366;
  if (dated > 0 && !Number.isFinite(last)) return Infinity;
  return days;
}
