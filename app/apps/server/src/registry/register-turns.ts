// SPDX-License-Identifier: Apache-2.0
import { Admission } from "../http/admission.js";
import { poolMax } from "../db/pool.js";

/**
 * Turns for registering notes and folders, taken BEFORE a database connection
 * is: registrations of one vault wait for each other on its note count, and
 * waiting there with a connection in hand kept those connections from everyone
 * else. At most two of one vault go at once, and all of them together never
 * hold more than half the connections.
 */
const PER_VAULT = 2;
const WAITING_PER_VAULT = 200;
const WAIT_MS = 30_000;

/** `status` and `code` as the app answers them (`http/app.ts` onError). */
export class RegisterBusyError extends Error {
  readonly status = 503;
  readonly code = "server_busy";
  constructor() {
    super("The server is busy. Try again shortly");
  }
}

const gate = new Admission(Math.max(1, Math.floor(poolMax() / 2)), 5_000, WAIT_MS, PER_VAULT, WAITING_PER_VAULT);

export async function withRegisterTurn<T>(vaultId: string, work: () => Promise<T>): Promise<T> {
  const release = await gate.acquire({ key: vaultId });
  if (!release) throw new RegisterBusyError();
  try {
    return await work();
  } finally {
    release();
  }
}
