import { useEffect, useSyncExternalStore } from "react";
import { Banner } from "./Banner";
import { useNoticeSlot } from "./useNoticeSlot";
import { relativeTime } from "../lib/health/format";
import {
  answerSignIn,
  currentSignInNotice,
  notNowSignIn,
  startSignInWatch,
  subscribeSignInNotice,
} from "../lib/signIns";

/**
 * A notice, nothing more, about a sign-in made after this computer's
 * (lib/signIns.ts). The new sign-in already works; nothing waits on this.
 * "Sign it out" ends that sign-in; "It was me" answers it. It fades by itself
 * (shown again the next time this window gets focus, until answered) and the same Sign out is
 * always in Account Settings → Profile → Your computers. Mounted once in the
 * notice column; it also runs the watch.
 */
export function NewSignInPrompt() {
  useEffect(() => startSignInWatch(), []);
  const n = useSyncExternalStore(subscribeSignInNotice, currentSignInNotice, currentSignInNotice);
  const visible = useNoticeSlot("new-sign-in", n != null, { onFade: () => n && notNowSignIn(n.id) });
  const when = n ? relativeTime(Date.parse(n.signedInAt), Date.now()) : "";
  return (
    <Banner show={visible}>
      <span>
        New sign-in to your account on {n?.name ?? "another computer"} ({when}). Not you? Sign it out, then change
        your password.
      </span>
      <div className="banner-actions">
        <button className="ghost-pill" onClick={() => n && void answerSignIn(n.id, false).catch(() => undefined)}>
          Sign it out
        </button>
        <button className="primary" onClick={() => n && void answerSignIn(n.id, true).catch(() => notNowSignIn(n.id))}>
          It was me
        </button>
      </div>
    </Banner>
  );
}
