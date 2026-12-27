import { Database } from "bun:sqlite";
import type { AmpModelUsage, AmpState } from "@vmbridge/contracts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ampSizes, dispatchAmp, listAmp, reconcileAmp, recoveryCopy, removeCopy } from "../amp.ts";
import { AmpJournal } from "./amp-journal.ts";
import { Encryption } from "../encryption.ts";
import { compiled, databasePath, dataDir } from "../local.ts";
import { Secrets, Settings } from "../settings.ts";
import { quote } from "../vm/runtime.ts";
import { childEnv } from "./env.ts";
import { localKey } from "./key.ts";
import { BunSql } from "./sqlite.ts";
import { Usage } from "../usage.ts";
import { Store } from "../store.ts";
import { monthStart } from "../budget.ts";

/** Each dispatch reads the current key without starting the dashboard or migrating its database. */
function ampConfig(dir: string) {
  const db = new BunSql(new Database(databasePath(dir), { readonly: true }));
  try {
    const secrets = new Secrets(db, new Encryption(localKey(dir, false).key));
    const key = secrets.get("provider.agent37.apiKey");
    if (!key) throw new Error("Connect Agent37 in VM Bridge before starting the Amp provider.");
    return { key, fallback: Settings.read(db, "ampFallbackSize"), snapshots: Settings.read(db, "ampSnapshots") };
  } finally {
    db.close();
  }
}

export async function ampCommand(command?: string) {
  const dir = dataDir();
  if (command === "restore-history") {
    const source = process.argv.at(-1)!;
    if (!source.endsWith("amp.sqlite")) throw new Error("Specify the extracted amp.sqlite backup.");
    const journal = new AmpJournal(dir);
    try {
      journal.restoreHistory(source);
    } finally {
      journal.close();
    }
    return;
  }
  if (command === "sizes") return console.table(ampSizes);
  if (command && command !== "dispatch" && command !== "list") throw new Error("Use vmbridge amp [sizes|list|dispatch].");
  const { key, fallback, snapshots } = ampConfig(dir);
  if (command === "dispatch") {
    const db = new AmpJournal(dir);
    try {
      await dispatchAmp(key, process.env, fallback, db, snapshots, () => {
        const main = new BunSql(new Database(databasePath(dir), { readonly: true }));
        try {
          const { stopAtLimit, monthlyUsd } = Settings.read(main, "budget");
          if (!stopAtLimit || monthlyUsd === null) return false;
          const usage = new Usage(new Store(main, new Encryption(localKey(dir, false).key)), () => [], undefined, true);
          usage.amp = db;
          const now = Date.now();
          return usage.report(monthStart(now), now, now).total.amount >= monthlyUsd;
        } finally {
          main.close();
        }
      });
    } finally {
      db.close();
    }
    return;
  }
  if (command === "list") return console.table(await listAmp(key));
  const child = launch(dir);
  const stop = () => child.kill("SIGTERM");
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  try {
    if (await child.exited) throw new Error("Amp orb provider stopped with an error.");
  } finally {
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
  }
}

function launch(dir: string, dashboard?: { token: string; address: string }) {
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
    const args = ["amp", "orb", "provider", hook];
    if (dashboard) {
      env.AMP_ORB_PROVIDER_TOKEN = dashboard.token;
      args.push("--health-address", dashboard.address);
    }
    const output = dashboard ? "ignore" : "inherit";
    const child = Bun.spawn(args, { env, stdin: "ignore", stdout: output, stderr: output });
    void child.exited.then(() => rmSync(folder, { recursive: true, force: true }));
    const scan = async () => {
      const db = new AmpJournal(dir);
      try {
        await reconcileAmp(ampConfig(dir).key, db);
      } finally {
        db.close();
      }
    };
    const check = () => void scan().catch(() => console.error("Could not check Amp inventory."));
    check();
    const timer = setInterval(check, 120_000);
    void child.exited.then(() => clearInterval(timer));
    return child;
  } catch (error) {
    rmSync(folder, { recursive: true, force: true });
    throw error;
  }
}

const secret = "amp.providerToken";

// The REST endpoint is lifetime-only. The signed-in CLI supports an exclusive date range.
export function parseAmpUsage(text: string): AmpModelUsage {
  const summary = text.split("\n## Models\n");
  const number = (label: string) => {
    const value = new RegExp(`^${label}: \\$?([\\d,.]+)`, "m").exec(summary[0]!)?.[1];
    if (!value || !Number.isFinite(Number(value.replaceAll(",", "")))) throw new Error("Unknown Amp usage format.");
    return Number(value.replaceAll(",", ""));
  };
  const price = /estimated token list price of \$([\d,]+(?:\.\d+)?)/.exec(summary[0]!)?.[1];
  const models = [...(summary[1]?.split("\n## ")[0] ?? "").matchAll(/^\| ([^|\n]+) \| [\d,]+ \|/gm)].map((m) => m[1]!);
  const title = /^## ([^\n]+)$/m.exec(summary[0]!)?.[1];
  const breakdown = [...(summary[1]?.split("\n## ")[0] ?? "").matchAll(/^\| ([^|\n]+) \| ([\d,]+) \| ([\d,]+) \| ([\d,]+) \|/gm)].map((m) => ({
    model: m[1]!,
    requests: Number(m[2]!.replaceAll(",", "")),
    input: Number(m[3]!.replaceAll(",", "")),
    output: Number(m[4]!.replaceAll(",", "")),
  }));
  return {
    title,
    breakdown,
    requests: number("Requests"),
    input: number("Input tokens"),
    output: number("Output tokens"),
    credits: number("Cost"),
    listPrice: price ? Number(price.replaceAll(",", "")) : null,
    models,
  };
}

export class AmpConnector {
  state: AmpState = "off";
  private child?: ReturnType<typeof launch>;
  private retry?: ReturnType<typeof setTimeout>;
  private stopping = false;
  private failures = 0;

  private reconnect() {
    if (this.stopping || !this.secrets.has(secret)) return;
    this.state = "failed";
    this.retry = setTimeout(() => this.start(), Math.min(300000, 5000 * 2 ** this.failures++));
  }

  constructor(
    private dir: string,
    private secrets: Secrets,
    private changed: () => void,
  ) {}

  private reports = new Map<string, { at: number; result: Promise<AmpModelUsage | null> }>();
  private queue = Promise.resolve();
  async modelUsage(thread: string, from: number, to: number) {
    const key = `${thread}:${Math.floor(from / 60000)}:${Math.floor(to / 60000)}`;
    const cached = this.reports.get(key);
    if (cached && Date.now() - cached.at < 60000) return cached.result;
    for (const [k, row] of this.reports) if (Date.now() - row.at >= 60000) this.reports.delete(k);
    if (this.reports.size >= 100) throw new Error("Amp usage is busy.");
    const result = this.queue.then(async () => {
      const child = Bun.spawn(
        ["amp", "threads", "usage", thread, "--details", "--start", new Date(from).toISOString(), "--end", new Date(to).toISOString()],
        { cwd: this.dir, env: childEnv(), stdin: "ignore", stderr: "pipe", stdout: "pipe", timeout: 20000 },
      );
      const [text, diagnostic, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      if (code && /not found/i.test(diagnostic)) return null;
      if (code) throw new Error("Amp usage unavailable.");
      return parseAmpUsage(text);
    });
    this.queue = result.then(
      () => {},
      () => {},
    );
    this.reports.set(key, { at: Date.now(), result });
    return result;
  }

  async lifecycle(snapshots: boolean, action?: { id: string } | { name: string }) {
    const db = new AmpJournal(this.dir);
    try {
      if (action && "id" in action) await recoveryCopy(ampConfig(this.dir).key, db, action.id);
      else if (action) await removeCopy(ampConfig(this.dir).key, db, action.name);
      return db.report(snapshots);
    } finally {
      db.close();
    }
  }

  start(pasted?: string) {
    clearTimeout(this.retry);
    this.stopping = false;
    const token = pasted ?? this.secrets.get(secret);
    if (!token || this.child) return;
    if (pasted) this.secrets.set(secret, pasted);
    this.state = "connecting";
    try {
      ampConfig(this.dir);
      const socket = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
      const address = `127.0.0.1:${socket.port}`;
      socket.stop();
      const child = (this.child = launch(this.dir, { token, address }));
      const started = Date.now();
      const check = async () => {
        const ready = await fetch(`http://${address}/readyz`, { redirect: "error", signal: AbortSignal.timeout(1500) }).then(
          (response) => {
            void response.body?.cancel();
            return response.status === 200;
          },
          () => false,
        );
        if (this.child !== child) return;
        if (ready) this.failures = 0;
        const state = ready ? "connected" : Date.now() - started < 30_000 ? "connecting" : "failed";
        if (state !== this.state) {
          this.state = state;
          this.changed();
        }
      };
      const timer = setInterval(check, 5000);
      void child.exited.then(() => {
        clearInterval(timer);
        this.child = undefined;
        this.state = "off";
        this.reconnect();
        this.changed();
      });
    } catch {
      this.reconnect();
    }
    this.changed();
  }

  async disconnect() {
    this.secrets.set(secret, null);
    await this.stop();
    if (!this.child) this.state = "off";
    this.changed();
  }

  async stop() {
    this.stopping = true;
    clearTimeout(this.retry);
    const child = this.child;
    if (!child) return;
    child.kill("SIGTERM");
    const timeout = setTimeout(() => child.kill("SIGKILL"), 5000);
    await child.exited;
    clearTimeout(timeout);
  }
}
