// SPDX-License-Identifier: Apache-2.0
/** The sidebar rows' ⋯: three small solid dots drawn 1:1, the same icon the
 *  file tree uses, so Home, pinned and tree rows show one size and weight. */
export function MoreDotsIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <circle cx="3" cy="8" r="1.25" />
      <circle cx="8" cy="8" r="1.25" />
      <circle cx="13" cy="8" r="1.25" />
    </svg>
  );
}
