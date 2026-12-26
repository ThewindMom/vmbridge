import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ampSizes, dispatchAmp, listAmp } from "../amp.ts";
import { Encryption } from "../encryption.ts";
import { compiled, databasePath, dataDir } from "../local.ts";
import { Secrets } from "../settings.ts";
import { quote } from "../vm/runtime.ts";
import { childEnv } from "./env.ts";
import { localKey } from "./key.ts";
import { BunSql } from "./sqlite.ts";

/** Each dispatch reads the current key without starting the dashboard or migrating its database. */
function agent37Key(dir: string) {
  const db = new BunSql(new Database(databasePath(dir), { readonly: true }));
  try {
    const secrets = new Secrets(db, new Encryption(localKey(dir, false).key));
    const key = secrets.get("provider.agent37.apiKey");
    if (!key) throw new Error("Connect Agent37 in VM Bridge before starting the Amp provider.");
    return key;
  } finally {
    db.close();
  }
}

export async function ampCommand(command?: string) {
  const dir = dataDir();
  if (command === "sizes") return console.table(ampSizes);
  if (command === "dispatch") return dispatchAmp(agent37Key(dir), process.env);
  if (command === "list") return console.table(await listAmp(agent37Key(dir)));
  if (command) throw new Error("Use vmbridge amp [sizes|list|dispatch].");
  agent37Key(dir);
  // Amp runs an executable without arguments. Only the path to the CLI goes in the script.
  const folder = mkdtempSync(join(dir, "amp-"));
  try {
    const hook = join(folder, "dispatch");
    const cli = compiled ? [process.execPath] : [process.execPath, Bun.main];
    writeFileSync(hook, `#!/bin/sh\nexec ${cli.map(quote).join(" ")} amp dispatch\n`, { mode: 0o700 });
    const env = childEnv({ VMBRIDGE_HOME: dir });
    for (const name of ["VMBRIDGE_ENCRYPTION_KEY", "AMP_ORB_PROVIDER_TOKEN", "AMP_URL"]) {
      if (process.env[name]) env[name] = process.env[name]!;
    }
    const child = Bun.spawn(["amp", "orb", "provider", hook], { env, stdin: "ignore", stdout: "inherit", stderr: "inherit" });
    const stop = () => child.kill("SIGTERM");
    process.on("SIGTERM", stop);
    process.on("SIGINT", stop);
    try {
      if (await child.exited) throw new Error("Amp orb provider stopped with an error.");
    } finally {
      process.off("SIGTERM", stop);
      process.off("SIGINT", stop);
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}
