// The address an <audio>/<video> preview plays from.
//
// Everywhere but Linux that is the `asset:` URL `FilePreview` already made.
// On Linux WebKitGTK's player refuses `asset:` (#424), so the file is read into
// a capped `blob:` URL first (`lib/media/blobMedia.ts`), released when the
// preview closes or moves to another file.

import { useEffect, useState } from "react";
import { acquireMediaBlob, MediaTooLarge, mediaNeedsBlob } from "../../lib/media/blobMedia";

export type MediaSource =
  | { kind: "ready"; src: string }
  | { kind: "loading" }
  | { kind: "tooLarge"; bytes: number };

export function useMediaSource(path: string, assetSrc: string): MediaSource {
  const blob = mediaNeedsBlob();
  const [source, setSource] = useState<MediaSource>(
    blob ? { kind: "loading" } : { kind: "ready", src: assetSrc },
  );

  useEffect(() => {
    if (!blob) {
      setSource({ kind: "ready", src: assetSrc });
      return;
    }
    let gone = false;
    let release: (() => void) | null = null;
    setSource({ kind: "loading" });
    acquireMediaBlob(path).then(
      (lease) => {
        if (gone) return lease.release();
        release = lease.release;
        setSource({ kind: "ready", src: lease.url });
      },
      (e: unknown) => {
        if (gone) return;
        // Too large gets its own card; anything else falls back to the old
        // URL, whose error the viewer already turns into a card.
        setSource(
          e instanceof MediaTooLarge
            ? { kind: "tooLarge", bytes: e.bytes }
            : { kind: "ready", src: assetSrc },
        );
      },
    );
    return () => {
      gone = true;
      release?.();
    };
  }, [blob, path, assetSrc]);

  return source;
}
