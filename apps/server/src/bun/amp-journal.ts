import { Database } from "bun:sqlite";
import type { AmpLifecycle } from "@vmbridge/contracts";
import { join } from "node:path";
import { BunSql } from "./sqlite.ts";

// Dispatch processes share this journal with the controller, not the dashboard's settings database.
export class AmpJournal extends BunSql {
  constructor(dir: string) {
    super(new Database(join(dir, "amp.sqlite"), { create: true }));
    this.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS jobs(orb TEXT PRIMARY KEY, until_ms INTEGER);
      CREATE TABLE IF NOT EXISTS machines(id TEXT PRIMARY KEY, orb TEXT, expected TEXT, attempts INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS events(at INTEGER, orb TEXT, id TEXT, action TEXT);
      CREATE TABLE IF NOT EXISTS copies(name TEXT PRIMARY KEY, kind TEXT, orb TEXT, source TEXT, cache TEXT, status TEXT, bytes INTEGER, snapshot TEXT);
      CREATE TABLE IF NOT EXISTS scan(singleton INTEGER PRIMARY KEY, checked INTEGER, failed INTEGER, review TEXT);`);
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

  event(orb: string, id: string, action: string) {
    this.run("INSERT INTO events VALUES(?,?,?,?)", Date.now(), orb, id, action);
    this.run("DELETE FROM events WHERE rowid <= (SELECT max(rowid)-500 FROM events)");
  }

  report(snapshots: boolean): AmpLifecycle {
    const scan = this.one<{ checked: number | null; failed: number; review: string }>("SELECT * FROM scan");
    return {
      snapshots,
      checked: scan?.checked ?? null,
      failed: !!scan?.failed,
      review: JSON.parse(scan?.review ?? "[]"),
      events: this.all("SELECT * FROM events ORDER BY rowid DESC LIMIT 30"),
      copies: this.all("SELECT name,kind,orb,status,bytes FROM copies ORDER BY rowid DESC"),
    };
  }
}
