import { useStore } from "../store";
import { serverName } from "../lib/vault/folderServer";
import { ConfirmDialog } from "./ConfirmDialog";

/**
 * A folder here is this vault's by its id, but it was used with another
 * server. The same server under a new address looks exactly like a stranger's
 * server naming the vault, so only the person can say.
 */
export function FolderServerHost() {
  const ask = useStore((s) => s.folderServerAsk);
  if (!ask) return null;
  const answer = (use: boolean) => useStore.getState().answerFolderServerAsk(use);
  return (
    <ConfirmDialog
      key={ask.path}
      title={`Use the folder you already have for ${ask.name}?`}
      confirmLabel="Use this folder"
      cancelLabel="Make a new folder"
      tone="accent"
      onConfirm={async () => answer(true)}
      onCancel={() => answer(false)}
    >
      <p>
        The folder on this computer was used with <b>{serverName(ask.from)}</b>. You are now on{" "}
        <b>{serverName(ask.to)}</b>.
      </p>
      <p>
        Use it only if the people who run your Baalda told you the address changed. Otherwise the notes in it go to
        someone else.
      </p>
      <p className="muted">{ask.path}</p>
    </ConfirmDialog>
  );
}
