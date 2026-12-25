// Secrets from files (#445). Every setting below can also be given as a file:
// `X_FILE=/run/secrets/x` reads the file and uses its contents as `X`, the
// convention Docker and Compose secrets, Swarm and Kubernetes secret volumes
// use. The value is put where the server already reads it, so every reader sees
// exactly what the plain setting would have given.
//
// A named file that can't be read, or is empty, stops the server: treated as
// unset, some settings would quietly fall back to something weaker. Setting both
// `X` and `X_FILE` to different values stops it too; the same value is fine.
// Messages name the setting, never a value or a path.
import { readFileSync } from "node:fs";

/** The settings that may come from a file. */
export const SECRET_SETTINGS = [
  "DATABASE_URL",
  "JWT_SECRET",
  "ACCOUNT_KEY_PEPPER",
  "VAULT_MASTER_KEY",
  "VAULT_MASTER_KEY_PREVIOUS",
  "KEY_RECOVERY_ADMIN_TOKEN",
  "BAALDA_ADMIN_TOKEN",
  "SMTP_URL",
  "RESEND_API_KEY",
  "REDIS_URL",
  "OPENAI_API_KEY",
  "POLAR_ACCESS_TOKEN",
  "POLAR_WEBHOOK_SECRET",
  "GOOGLE_CLIENT_SECRET",
  "MICROSOFT_CLIENT_SECRET",
  "CHATGPT_CLIENT_SECRET",
  "S3_ACCESS_KEY_ID",
  "S3_SECRET_ACCESS_KEY",
] as const;

export class SecretFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SecretFileError";
  }
}

type Env = Record<string, string | undefined>;

/**
 * An empty setting is not set. Compose and hosting panels pass every name they
 * know, blank ones too, and a blank must never read as a number or stop the
 * server.
 */
export function dropEmptySettings(env: Env = process.env): void {
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined && value.trim() === "") delete env[name];
  }
}

/**
 * Fill each `X` from the file `X_FILE` names. Line endings at the end of the
 * file are dropped (`echo secret > file` adds one), nothing else. Safe to run
 * more than once.
 */
export function readSecretFiles(env: Env = process.env, read: (path: string) => string = (p) => readFileSync(p, "utf8")): void {
  for (const name of SECRET_SETTINGS) {
    const path = (env[`${name}_FILE`] ?? "").trim();
    if (!path) continue;
    let text: string;
    try {
      text = read(path);
    } catch {
      throw new SecretFileError(`${name}_FILE names a file the server cannot read`);
    }
    const value = text.replace(/[\r\n]+$/, "");
    if (value.trim() === "") throw new SecretFileError(`${name}_FILE names an empty file`);
    const direct = env[name];
    if (direct !== undefined && direct.trim() !== "" && direct.trim() !== value.trim()) {
      throw new SecretFileError(`${name} and ${name}_FILE are both set, to different values: set only one`);
    }
    env[name] = value;
  }
}
