import { config } from "../config.js";

/**
 * The largest single WebSocket message each socket accepts. `ws` buffers a
 * whole message before anyone sees it, and its default is 100 MiB, so without
 * these a caller who had not even signed in could have the server hold 100 MiB
 * per socket.
 *
 * - Note sockets (/sync and HOCUSPOCUS_PORT): one note's update. Anything above
 *   the note ceiling is refused anyway (`beforeHandleMessage`); the headroom
 *   keeps that refusal (and its own close code) in charge up to twice the cap.
 * - Vault channel: the `hello` carrying this device's manifest is the one
 *   large message (about 100 bytes per note, measured on real vaults). A
 *   whole vault uploaded at once still sends one line per note, so the default
 *   (`VAULT_CHANNEL_MAX_MB`, 64) fits ~600,000 notes, six times the managed
 *   ceiling (ABUSE_MAX_NOTES); a self-host can raise it.
 */
export const syncWsMaxPayload = (): number => (config.maxNoteMb * 2 + 1) * 1024 * 1024;
export const vaultChannelMaxPayload = (): number => config.vaultChannelMaxMb * 1024 * 1024;
