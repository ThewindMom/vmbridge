import { Database } from "bun:sqlite";
import type { AmpModelUsage, AmpState } from "@vmbridge/contracts";
import { chmodSync, linkSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ampHealth, ampSizes, checkAmpKey, dispatchAmp, listAmp, reconcileAmp, recoveryCopy, removeCopy } from "../amp.ts";
import { AmpJournal, ampThread } from "./amp-journal.ts";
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
  const { key, fallback, snapshots } = ampConfig(dir);
  if (command === "recover-journal") {
    const source = process.argv.at(-1)!;
    if (!source.endsWith("amp.sqlite")) throw new Error("Specify the extracted amp.sqlite backup.");
    const folder = mkdtempSync(join(dir, "recover-"));
    const path = join(folder, "amp.sqlite");
    try {
      const archive = new Database(source, { readonly: true });
      try {
        archive.run("VACUUM INTO ?", [path]);
      } finally {
        archive.close();
      }
      chmodSync(path, 0o600);
      const recovered = new AmpJournal(folder);
      try {
        recovered.exec(`DELETE FROM jobs; DELETE FROM launches; DELETE FROM wake_pass; DELETE FROM restore; DELETE FROM retention; DELETE FROM scan;
          UPDATE machines SET expected='review',attempts=0 WHERE expected='delete'`);
        if (!(await checkAmpKey(key, recovered))) throw new Error("Agent37 does not match this backup. Use restore-history instead.");
      } finally {
        recovered.close();
      }
      linkSync(path, join(dir, "amp.sqlite"));
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
    return;
  }
  if (command === "doctor" || command === "list") {
    const db = new AmpJournal(dir);
    try {
      if (command === "list") return console.table(await listAmp(key, db));
      const { checked, failed, review, copies } = db.report(snapshots);
      return console.log(
        JSON.stringify(
          { health: await ampHealth(key), checked, failed, review, copies: copies.length, orbs: db.inventory(), snapshots, fallback },
          null,
          2,
        ),
      );
    } finally {
      db.close();
    }
  }
  if (command && command !== "dispatch") throw new Error("Use vmbridge amp [sizes|list|doctor|dispatch|restore-history].");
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

function launch(dir: string, dashboard?: { token: string; address: string; ready: () => boolean }) {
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
        await reconcileAmp(ampConfig(dir).key, db, () => child.exitCode === null && (dashboard?.ready() ?? true));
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
    const key = `${thread}:${from}:${to}`;
    const cached = this.reports.get(key);
    if (cached && Date.now() - cached.at < 60000) return cached.result;
    for (const [k, row] of this.reports) if (Date.now() - row.at >= 60000) this.reports.delete(k);
    if (this.reports.size >= 100) throw new Error("Amp usage is busy.");
    const result = this.queue.then(async () => {
      const db = new AmpJournal(this.dir);
      try {
        const child = Bun.spawn(
          ["amp", "threads", "usage", thread, "--details", "--start", new Date(from).toISOString(), "--end", new Date(to).toISOString()],
          { cwd: this.dir, env: childEnv(), stdin: "ignore", stderr: "pipe", stdout: "pipe", timeout: 20000 },
        );
        const [text, diagnostic, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
        if (code) {
          const saved = db.all<{ start: number; end: number; report: string }>(
            "SELECT * FROM history WHERE thread=? AND start>=? AND end<=? ORDER BY start,end DESC",
            thread,
            from,
            to,
          );
          const parts: AmpModelUsage[] = [];
          let through = from;
          for (const row of saved) {
            if (row.start < through) continue;
            parts.push(JSON.parse(row.report));
            through = row.end;
          }
          if (parts.length) {
            const breakdown = new Map<string, NonNullable<AmpModelUsage["breakdown"]>[number]>();
            for (const part of parts)
              for (const item of part.breakdown ?? []) {
                const sum = breakdown.get(item.model) ?? { model: item.model, input: 0, output: 0, requests: 0 };
                sum.input += item.input;
                sum.output += item.output;
                sum.requests += item.requests;
                breakdown.set(item.model, sum);
              }
            return {
              savedThrough: through,
              title: parts.at(-1)?.title,
              breakdown: [...breakdown.values()],
              models: [...new Set(parts.flatMap((p) => p.models))],
              requests: parts.reduce((n, p) => n + p.requests, 0),
              input: parts.reduce((n, p) => n + p.input, 0),
              output: parts.reduce((n, p) => n + p.output, 0),
              credits: parts.reduce((n, p) => n + p.credits, 0),
              listPrice: null,
            };
          }
          if (/not found/i.test(diagnostic)) return null;
          throw new Error("Amp usage unavailable.");
        }
        const report = parseAmpUsage(text);
        db.run("INSERT OR REPLACE INTO history VALUES(?,?,?,?)", thread, from, to, JSON.stringify(report));
        db.run("DELETE FROM history WHERE thread=? AND start=? AND end<? AND end>?", thread, from, to, to - 86400000);
        if (report.title)
          db.run(
            "INSERT INTO attribution(orb,title) VALUES(?,?) ON CONFLICT(orb) DO UPDATE SET title=excluded.title",
            `amp-${thread.slice(2)}`,
            report.title,
          );
        return report;
      } finally {
        db.close();
      }
    });
    this.queue = result.then(
      () => {},
      () => {},
    );
    this.reports.set(key, { at: Date.now(), result });
    return result;
  }

  async syncHistory() {
    const db = new AmpJournal(this.dir);
    try {
      const now = Date.now();
      const rows = db.all<{ orb: string }>(
        `SELECT DISTINCT replace(m.orb,'-tools','') orb FROM meter m LEFT JOIN metadata d ON d.orb=replace(m.orb,'-tools','')
        WHERE m.state IS NOT NULL AND (m.ended IS NULL OR m.ended>?) AND coalesce(d.checked,0)<? ORDER BY coalesce(d.checked,0) LIMIT 8`,
        now - 86400000,
        now - 600000,
      );
      for (const { orb } of rows) {
        const thread = ampThread(orb);
        if (!thread || this.stopping) continue;
        const child = Bun.spawn(["amp", "threads", "search", `id:${thread} archived:true`, "--json"], {
          cwd: this.dir,
          env: childEnv(),
          stdin: "ignore",
          stderr: "ignore",
          stdout: "pipe",
          timeout: 15000,
        });
        const [text, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
        if (!code) {
          const archived = JSON.parse(text).some((t: { id: string }) => t.id === thread);
          db.run(
            "INSERT INTO metadata(orb,archived,checked) VALUES(?,?,?) ON CONFLICT(orb) DO UPDATE SET archived=excluded.archived,checked=excluded.checked",
            orb,
            Number(archived),
            now,
          );
        }
        const today = new Date(now).setHours(0, 0, 0, 0);
        const yesterday = new Date(today);
        yesterday.setDate(yesterday.getDate() - 1);
        for (const [start, end] of [
          [+yesterday, today],
          [today, now],
        ] as const) {
          if (
            !db.one("SELECT 1 FROM meter WHERE orb IN (?,?) AND state='awake' AND at<? AND coalesce(ended,?)>?", orb, `${orb}-tools`, end, now, start)
          )
            continue;
          if (!db.one("SELECT 1 FROM history WHERE thread=? AND start=? AND end=?", thread, start, end))
            await this.modelUsage(thread, start, end).catch(() => null);
        }
      }
      this.changed();
    } finally {
      db.close();
    }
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
      const child = (this.child = launch(this.dir, { token, address, ready: () => this.state === "connected" }));
      const started = Date.now();
      let healthyAt = started;
      const check = async () => {
        const ready = await fetch(`http://${address}/readyz`, { redirect: "error", signal: AbortSignal.timeout(1500) }).then(
          (response) => {
            void response.body?.cancel();
            return response.status === 200;
          },
          () => false,
        );
        if (this.child !== child) return;
        if (ready) {
          this.failures = 0;
          healthyAt = Date.now();
        }
        if (!ready && Date.now() - healthyAt >= 120000 && !this.stopping) {
          const db = new AmpJournal(this.dir);
          try {
            if (!db.one("SELECT 1 FROM jobs WHERE until_ms>?", Date.now())) {
              clearInterval(timer);
              child.kill("SIGTERM");
              const force = setTimeout(() => {
                if (this.child === child) child.kill("SIGKILL");
              }, 5000);
              void child.exited.then(() => clearTimeout(force));
            }
          } finally {
            db.close();
          }
        }
        const state = ready ? "connected" : Date.now() - healthyAt < 60_000 ? "connecting" : "failed";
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
