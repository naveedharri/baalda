/**
 * How long to wait before sending a batch of local changes again after the
 * server failed it. The batch path used to go again every 2 s for as long as
 * the failure lasted (each round re-reading every note and sending up to three
 * requests of up to 4 MiB): a server answering 500 with the vault channel still
 * up was asked about 20 times a minute by every app with a batch waiting.
 * 15 s doubling to 5 min; never gives up, since nothing else would send these
 * notes before the next reconnect.
 */
export const LOCAL_BATCH_RETRY_FIRST_MS = 15_000;
export const LOCAL_BATCH_RETRY_MAX_MS = 5 * 60_000;

export function localBatchRetryDelayMs(failedRounds: number): number {
  const n = Math.max(0, Math.min(20, Math.floor(failedRounds)));
  return Math.min(LOCAL_BATCH_RETRY_MAX_MS, LOCAL_BATCH_RETRY_FIRST_MS * 2 ** n);
}
