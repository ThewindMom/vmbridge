import { Database } from "bun:sqlite";
import type { AmpLifecycle } from "@vmbridge/contracts";
import { join } from "node:path";
import { BunSql } from "./sqlite.ts";
import type { VmInterval } from "../usage.ts";
import type { VmEvent } from "../store.ts";

export function ampThread(orb: string) {
  const uuid = /^amp-([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})(?:-tools)?$/i.exec(orb)?.[1];
  return uuid ? `T-${uuid}` : undefined;
}

// Dispatch processes share this journal with the controller, not the dashboard's settings database.
export class AmpJournal extends BunSql {
  readonly controller: string;
  constructor(dir: string) {
    super(new Database(join(dir, "amp.sqlite"), { create: true }));
    this.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS jobs(orb TEXT PRIMARY KEY, until_ms INTEGER);
      CREATE TABLE IF NOT EXISTS machines(id TEXT PRIMARY KEY, orb TEXT, expected TEXT, attempts INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS events(at INTEGER, orb TEXT, id TEXT, action TEXT);
      CREATE TABLE IF NOT EXISTS copies(name TEXT PRIMARY KEY, kind TEXT, orb TEXT, source TEXT, cache TEXT, status TEXT, bytes INTEGER, snapshot TEXT);
      CREATE TABLE IF NOT EXISTS scan(singleton INTEGER PRIMARY KEY, checked INTEGER, failed INTEGER, review TEXT);`);
    this.exec(`CREATE TABLE IF NOT EXISTS meter(id TEXT, orb TEXT, at INTEGER, state TEXT, kind TEXT, ended INTEGER, size TEXT, hourly REAL);
      CREATE TABLE IF NOT EXISTS timing(event INTEGER PRIMARY KEY, operation TEXT, ms INTEGER);
      CREATE TABLE IF NOT EXISTS restore(orb TEXT PRIMARY KEY,name TEXT UNIQUE);
      CREATE TABLE IF NOT EXISTS attribution(orb TEXT PRIMARY KEY,title TEXT,repo TEXT);
      CREATE TABLE IF NOT EXISTS controller(singleton INTEGER PRIMARY KEY, name TEXT);
      CREATE TABLE IF NOT EXISTS wake_pass(id TEXT PRIMARY KEY, expires INTEGER);
      CREATE TABLE IF NOT EXISTS launches(orb TEXT PRIMARY KEY, nonce TEXT);
      CREATE TABLE IF NOT EXISTS metadata(orb TEXT PRIMARY KEY, archived INTEGER, checked INTEGER, repo TEXT);
      CREATE TABLE IF NOT EXISTS history(thread TEXT, start INTEGER, end INTEGER, report TEXT, PRIMARY KEY(thread,start,end));
      CREATE TABLE IF NOT EXISTS durations(span INTEGER PRIMARY KEY, ms INTEGER);
      CREATE TABLE IF NOT EXISTS boots(id TEXT PRIMARY KEY, reason TEXT);
      CREATE TABLE IF NOT EXISTS retention(singleton INTEGER PRIMARY KEY, days INTEGER, count INTEGER, usd REAL);
      CREATE UNIQUE INDEX IF NOT EXISTS meter_open ON meter(id) WHERE ended IS NULL;
      CREATE TABLE IF NOT EXISTS storage(name TEXT PRIMARY KEY, kind TEXT, snapshot TEXT, bytes INTEGER, at INTEGER, ended INTEGER);
      CREATE TRIGGER IF NOT EXISTS storage_update AFTER UPDATE ON copies WHEN NEW.snapshot IS NOT NULL BEGIN
        INSERT INTO storage VALUES(NEW.name,NEW.kind,NEW.snapshot,NEW.bytes,CAST(unixepoch('subsec')*1000 AS INTEGER),NULL)
          ON CONFLICT(name) DO UPDATE SET bytes=coalesce(excluded.bytes,storage.bytes);
        UPDATE storage SET ended=CAST(unixepoch('subsec')*1000 AS INTEGER) WHERE name=NEW.name AND ended IS NULL AND NEW.status='missing';
      END;
      CREATE TRIGGER IF NOT EXISTS storage_delete AFTER DELETE ON copies BEGIN
        UPDATE storage SET ended=CAST(unixepoch('subsec')*1000 AS INTEGER) WHERE name=OLD.name AND ended IS NULL;
      END;`);
    this.run("INSERT OR IGNORE INTO controller VALUES(1,?)", `vmbridge-amp-${crypto.randomUUID()}`);
    this.controller = this.one<{ name: string }>("SELECT name FROM controller")!.name;
    if (this.one<{ user_version: number }>("PRAGMA user_version")?.user_version === 0) {
      this.database
        .transaction(() => {
          if (this.one<{ user_version: number }>("PRAGMA user_version")?.user_version !== 0) return;
          this.exec("PRAGMA user_version=1");
          for (const row of this.all<{ at: number; id: string; orb: string; action: string }>("SELECT * FROM events ORDER BY rowid")) {
            this.record(row.orb, row.id, row.action, row.at);
          }
          this.exec("UPDATE copies SET bytes=bytes WHERE snapshot IS NOT NULL AND status!='missing'");
        })
        .immediate();
    }
  }

  inventory() {
    return this.all<{ id: string; orb: string; status: string; size: string | null; title: string | null; repo: string | null }>(`SELECT m.id,m.orb,
      CASE WHEN m.expected='delete' THEN 'deleting' WHEN l.state='awake' THEN 'running' WHEN l.state='asleep' THEN 'sleeping' ELSE 'unknown' END status,
      l.size,a.title,coalesce(a.repo,d.repo) repo FROM machines m LEFT JOIN meter l ON l.id=m.id AND l.ended IS NULL
      LEFT JOIN attribution a ON a.orb=replace(m.orb,'-tools','') LEFT JOIN metadata d ON d.orb=replace(m.orb,'-tools','')`);
  }

  restoreHistory(path: string) {
    const archive = new Database(path, { readonly: true });
    try {
      // Never replay pending deletions or trust a historical machine as current.
      this.transaction(() => {
        for (const [table, fields] of [
          ["history", "thread,start,end,report"],
          ["metadata", "orb,archived,checked,repo"],
          ["attribution", "orb,title,repo"],
        ] as const) {
          if (archive.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table))
            for (const row of archive.query(`SELECT ${fields} FROM ${table}`).values())
              this.database.query(`INSERT OR IGNORE INTO ${table} VALUES(${row.map(() => "?").join(",")})`).run(...row);
        }
        const ids = archive.query<{ id: string }, []>("SELECT DISTINCT id FROM meter WHERE state='deleted'").all();
        for (const { id } of ids) {
          if (this.one("SELECT 1 FROM meter WHERE id=? UNION ALL SELECT 1 FROM machines WHERE id=?", id, id)) continue;
          for (const row of archive.query("SELECT id,orb,at,state,kind,ended,size,hourly FROM meter WHERE id=? AND ended IS NOT NULL").values(id))
            this.database.query("INSERT INTO meter VALUES(?,?,?,?,?,?,?,?)").run(...row);
        }
        for (const row of archive.query("SELECT name,kind,snapshot,bytes,at,ended FROM storage WHERE ended IS NOT NULL").values())
          this.database.query("INSERT OR IGNORE INTO storage VALUES(?,?,?,?,?,?)").run(...row);
      });
    } finally {
      archive.close();
    }
  }

  private record(orb: string, id: string, action: string, at: number) {
    if (action.endsWith(" failed") || action === "Delete retry deferred" || action === "Budget refused start") {
      this.run("INSERT INTO meter(id,orb,at,kind,ended) VALUES(?,?,?,'error',?)", id, orb, at, at);
    } else if (action === "Created" || action === "Resumed" || action === "Paused" || action === "Deleted" || action === "Delete retry succeeded") {
      this.observe(orb, id, action === "Paused" ? "asleep" : action.startsWith("Delete") ? "deleted" : "awake", at);
    }
  }

  observe(
    orb: string,
    id: string,
    state: "awake" | "asleep" | "deleted",
    at: number,
    size?: string,
    rates?: { runningHourly: number | null; asleepHourly: number },
  ) {
    this.transaction(() => {
      if (size && rates)
        this.run(
          `UPDATE meter SET size=?, hourly=CASE state WHEN 'awake' THEN ? ELSE ? END
        WHERE id=? AND size IS NULL AND state IS NOT NULL`,
          size,
          rates.runningHourly,
          rates.asleepHourly,
          id,
        );
      const last = this.one<{ state: string }>("SELECT state FROM meter WHERE id=? AND ended IS NULL", id);
      if (last?.state === state || (!last && state === "deleted")) return;
      this.run("UPDATE meter SET ended=? WHERE id=? AND ended IS NULL", at, id);
      const kind = state === "deleted" ? "delete" : state === "asleep" ? "sleep" : last ? "wake" : "create";
      const hourly = state === "awake" ? rates?.runningHourly : rates?.asleepHourly;
      this.run("INSERT INTO meter VALUES(?,?,?,?,?,?,?,?)", id, orb, at, state, kind, state === "deleted" ? at : null, size ?? null, hourly ?? null);
    });
  }

  intervals(from: number, to: number, now: number): VmInterval[] {
    return this.all<{
      id: string;
      orb: string;
      state: VmInterval["state"];
      size: string | null;
      hourly: number | null;
      startedAt: number;
      endedAt: number;
      current: VmInterval["state"] | null;
      repo: string | null;
    }>(
      `SELECT id,orb,state,size,hourly,max(at,?1) startedAt,min(coalesce(ended,?3),?2) endedAt,
        coalesce((SELECT repo FROM attribution a WHERE a.orb=replace(m.orb,'-tools','')),(SELECT repo FROM metadata d WHERE d.orb=replace(m.orb,'-tools',''))) repo,
        (SELECT state FROM meter live WHERE live.id=m.id AND live.ended IS NULL) current
        FROM meter m WHERE state IN ('awake','asleep') AND at < ?2 AND coalesce(ended,?3)>?1 AND endedAt>startedAt ORDER BY at,rowid`,
      from,
      to,
      now,
    ).map(({ id, orb, size, current, repo, ...row }) => ({
      ...row,
      vmId: `amp:${id}`,
      name: `Amp · ${id}`,
      provider: "agent37",
      repos: repo ? [repo] : [],
      size: `amp:${size ?? "unknown"}`,
      machine: size ?? "Size unavailable",
      amp: { threadId: ampThread(orb), current },
    }));
  }

  activity(from: number, to: number) {
    return this.all<{ at: number; kind: VmEvent["kind"] | "error"; provider: "agent37"; durationMs: number | null }>(
      "SELECT at,kind,'agent37' provider,ms durationMs FROM meter LEFT JOIN durations ON span=meter.rowid WHERE at>=? AND at<?",
      from,
      to,
    );
  }

  async exclusive(orb: string, work: () => Promise<void>) {
    const until = Date.now() + 600_000;
    if (
      !this.run(
        `INSERT INTO jobs VALUES(?,?) ON CONFLICT(orb) DO UPDATE SET until_ms=excluded.until_ms
      WHERE until_ms < ?`,
        orb,
        until,
        Date.now(),
      )
    )
      throw new Error("An Amp operation is already in progress for this orb. Retry shortly.");
    try {
      await work();
    } finally {
      this.run("DELETE FROM jobs WHERE orb=? AND until_ms=?", orb, until);
    }
  }

  event(orb: string, id: string, action: string, started?: number) {
    const at = Date.now();
    this.transaction(() => {
      this.run("INSERT INTO events VALUES(?,?,?,?)", at, orb, id, action);
      if (started !== undefined) this.run("INSERT OR REPLACE INTO timing VALUES(last_insert_rowid(),?,?)", action, at - started);
      this.record(orb, id, action, at);
      if (started !== undefined && ["Created", "Resumed", "Paused", "Deleted"].includes(action))
        this.run(
          `INSERT OR IGNORE INTO durations SELECT rowid,? FROM meter WHERE id=? AND state IS NOT NULL AND at>=? ORDER BY rowid DESC LIMIT 1`,
          at - started,
          id,
          started,
        );
      this.run("DELETE FROM events WHERE rowid <= (SELECT max(rowid)-500 FROM events)");
      this.run("DELETE FROM timing WHERE event < (SELECT min(rowid) FROM events)");
    });
  }

  report(snapshots: boolean): AmpLifecycle {
    const scan = this.one<{ checked: number | null; failed: number; review: string }>("SELECT * FROM scan");
    return {
      retention: this.one("SELECT days,count,usd FROM retention") ?? { days: 0, count: 0, usd: 0 },
      timings: this.all("SELECT operation,count(*) count,round(avg(ms)) ms FROM timing GROUP BY operation"),
      snapshots,
      checked: scan?.checked ?? null,
      failed: !!scan?.failed,
      review: JSON.parse(scan?.review ?? "[]"),
      events: this.all("SELECT * FROM events ORDER BY rowid DESC LIMIT 30"),
      copies: this.all(
        "SELECT name,kind,orb,status,bytes,EXISTS(SELECT 1 FROM restore r WHERE r.name=copies.name) armed FROM copies ORDER BY rowid DESC",
      ),
    };
  }
}
