import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ampCharges, dispatchAmp, expiredProjects, listAmp, reconcileAmp, removeCopy } from "../src/amp.ts";
import { AmpJournal } from "../src/bun/amp-journal.ts";
import { parseAmpUsage } from "../src/bun/amp.ts";
import { analyticsReport } from "../src/analytics.ts";
import { openDatabase } from "../src/bun/sqlite.ts";
import { Store } from "../src/store.ts";
import { Usage } from "../src/usage.ts";
import { testEncryption } from "./key.ts";

const realFetch = globalThis.fetch;
let dir: string;
let db: AmpJournal;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "amp-test-"));
  db = new AmpJournal(dir);
});
afterEach(() => {
  globalThis.fetch = realFetch;
  db.close();
  rmSync(dir, { recursive: true });
});

const orb = "amp-123-test";
test("Amp usage survives deletion, clips across midnight and keeps model requests out of turns", async () => {
  const hour = 3600000;
  const thread = "amp-12345678-1234-4321-abcd-123456789abc";
  const rates = { runningHourly: 0.8, asleepHourly: 0.1 };
  db.observe(thread, "a", "awake", 22 * hour, "medium", rates);
  db.observe(thread, "a", "asleep", 23.5 * hour, "medium", rates);
  db.observe(thread, "a", "asleep", 24 * hour, "medium", rates);
  db.observe(thread, "a", "awake", 25 * hour, "medium", rates);
  db.observe(thread, "a", "deleted", 26 * hour);
  db.close();
  db = new AmpJournal(dir);
  const main = openDatabase(":memory:");
  const store = new Store(main, testEncryption);
  const usage = new Usage(store, () => []);
  usage.amp = db;
  const report = analyticsReport(store, usage, 23 * hour, 27 * hour, "UTC", () => "", 28 * hour);
  expect(report.threads).toBe(1);
  expect(report.ampVms?.[0]).toMatchObject({ deleted: true, awakeMs: 1.5 * hour, asleepMs: 1.5 * hour });
  expect(report.days.map((d) => [d.turns, d.sleeps, d.wakes, d.deleted])).toEqual([
    [0, 1, 0, 0],
    [0, 0, 1, 1],
  ]);
  expect(report.days[0]?.providers[0]?.estimate.amount).toBeCloseTo(0.45, 8);
  expect(report.total.amount).toBeCloseTo(1.35, 8);
  globalThis.fetch = (async (_input) =>
    Response.json({
      instances: [
        { id: "a", compute_micros: 500, awake_minutes: 3 },
        { id: "unrelated", compute_micros: 500000 },
      ],
    })) as typeof fetch;
  expect((await ampCharges("fixture", db, 23 * hour, 27 * hour)).instances).toEqual([{ id: "a", amount: 0.0005, minutes: 3 }]);
  main.close();
});

test("Amp storage costs remain after a snapshot is removed", () => {
  const main = openDatabase(":memory:");
  const usage = new Usage(new Store(main, testEncryption), () => []);
  usage.amp = db;
  db.exec(`INSERT INTO copies VALUES('copy','project','orb','vm',NULL,'requested',NULL,NULL);
    UPDATE copies SET snapshot='snap',bytes=2147483648,status='ready';
    UPDATE storage SET at=0;
    DELETE FROM copies`);
  const report = usage.report(0, 3600000, 7200000);
  expect(report.snapshots[0]).toMatchObject({ kind: "project", count: 1, heldMs: 3600000 });
  expect(report.total.amount).toBeCloseTo(0.16 / 730, 9);
  expect(usage.report(Date.now() + 1000, Date.now() + 2000, Date.now() + 3000).snapshots).toHaveLength(0);
  main.close();
});

test("Amp credits and external list price are distinct", () => {
  expect(
    parseAmpUsage(
      "Cost: $0.02\nInput tokens: 1,234 (100 cache reads)\nOutput tokens: 21\nRequests: 4\nAn estimated token list price of $0.15.\n## Models\n| Example | 4 | 1,234 | 21 | $0.02 |",
    ),
  ).toEqual({
    input: 1234,
    output: 21,
    requests: 4,
    credits: 0.02,
    listPrice: 0.15,
    models: ["Example"],
    breakdown: [{ model: "Example", requests: 4, input: 1234, output: 21 }],
  });
  expect(() => parseAmpUsage("Sign in")).toThrow();
});

const spawn = {
  ORB_ID: orb,
  ORB_OPERATION: "spawn",
  ORB_TYPE: "perf-8x32",
  ORB_TOKEN: "first-fake-credential",
  ORB_IMAGE: "us-central1-docker.pkg.dev/amp-prod-0/amp-orb/amp-orb:latest",
};

test("a spent budget stops new machines and wakes but allows reconnect, pause and delete", async () => {
  const vm = { id: "owned", status: "sleeping", metadata: { controller: db.controller, amp_orb: orb, size: spawn.ORB_TYPE } };
  let listed = false;
  const changes: string[] = [];
  globalThis.fetch = (async (url, init) => {
    if (init?.method === "GET") return Response.json({ data: listed ? [vm] : [] });
    changes.push(new URL(String(url)).pathname);
    return Response.json({ pid: 1, status: "sleeping" });
  }) as typeof fetch;
  const job = (op: string) => dispatchAmp("fixture", { ...spawn, ORB_OPERATION: op }, "small", db, false, () => true);
  await expect(job("spawn")).rejects.toThrow("budget");
  listed = true;
  await expect(job("spawn")).rejects.toThrow("budget");
  vm.status = "running";
  await job("spawn");
  await job("pause");
  await job("delete");
  expect(changes).toEqual(["/v1/instances/owned/exec", "/v1/instances/owned/sleep", "/v1/instances/owned"]);
  expect(db.report(false).timings?.map((t) => t.operation)).toContain("Paused");
});

test("retention excludes recovery copies and keeps newest projects at the storage limit", () => {
  for (const [i, name] of ["older", "recent", "manual"].entries()) {
    db.run("INSERT INTO copies VALUES(?,?,'orb','vm',NULL,'ready',1073741824,NULL)", name, i === 2 ? "recovery" : "project");
    db.run("UPDATE copies SET snapshot=? WHERE name=?", name, name);
    db.run("UPDATE storage SET at=? WHERE name=?", i * 86400000, name);
  }
  const policy = { count: 0, days: 0, usd: 0 };
  expect(expiredProjects(db, policy)).toEqual([]);
  for (const limit of [{ count: 1 }, { days: 2 }, { usd: 0.08 }])
    expect(expiredProjects(db, { ...policy, ...limit }, 2 * 86400000).map((r) => r.name)).toEqual(["older"]);
});

test("delete retries survive restart but never follow a reused orb ID or a new spawn", async () => {
  const vm = { id: "old", status: "running", metadata: { controller: db.controller, amp_orb: orb, size: spawn.ORB_TYPE } };
  const deleted: string[] = [];
  let fail = true;
  globalThis.fetch = (async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (init?.method === "DELETE") {
      deleted.push(path);
      return new Response(null, { status: fail ? 500 : 204 });
    }
    if (path.endsWith("/exec")) return Response.json({ pid: 1 });
    return Response.json(path.endsWith("/instances") ? { data: [vm] } : vm);
  }) as typeof fetch;
  const remove = () => dispatchAmp("fixture", { ORB_ID: orb, ORB_OPERATION: "delete" }, "small", db);
  await expect(remove()).rejects.toThrow("500");
  db.close();
  db = new AmpJournal(dir);
  fail = false;
  await reconcileAmp("fixture", db);
  expect(deleted).toEqual(["/v1/instances/old", "/v1/instances/old"]);
  fail = true;
  vm.id = "second";
  await expect(remove()).rejects.toThrow("500");
  vm.id = "replacement";
  await reconcileAmp("fixture", db);
  expect(db.report(false).review).toEqual([{ orb, id: "replacement", reason: "No local dispatch record" }]);
  expect(deleted).toHaveLength(3);
  await expect(remove()).rejects.toThrow("500");
  await dispatchAmp("fixture", spawn, "small", db);
  await reconcileAmp("fixture", db);
  expect(deleted).toHaveLength(4);
  expect(db.report(false).review).toEqual([]);
  expect(JSON.stringify(db.report(false))).not.toContain(spawn.ORB_TOKEN);
});

test("project snapshots are opt-in, repeatable, size-specific and pinned to the original private copy", async () => {
  const source = { id: "source", status: "sleeping", metadata: { controller: "vmbridge-amp", amp_orb: orb, size: spawn.ORB_TYPE } };
  db.run("INSERT INTO machines(id,orb,expected) VALUES('source',?,'sleeping')", orb);
  const pause = { ORB_ID: orb, ORB_OPERATION: "pause", ORB_SNAPSHOT_ID: "project/setup" };
  let name = "",
    snapshot_id = "original",
    saves = 0;
  const templates: string[] = [];
  globalThis.fetch = (async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith("/snapshot")) {
      saves++;
      name = JSON.parse(String(init?.body)).name;
      return Response.json({ name });
    }
    if (path === `/v1/templates/${name}` && init?.method === "GET")
      return Response.json({
        name,
        status: "ready",
        public: false,
        mode: "filesystem",
        revision: 1,
        scope: "workspace",
        revisions: [{ snapshot_id, size_bytes: 123 }],
      });
    if (path.endsWith("/amp-orb")) return Response.json({ image_ref: spawn.ORB_IMAGE, entrypoint: ["sleep", "infinity"], revision: 2 });
    if (path.endsWith("/exec")) return Response.json({ pid: 2 });
    if (path.endsWith("/instances")) {
      if (init?.method === "GET") return Response.json({ data: [source] });
      const body = JSON.parse(String(init?.body));
      templates.push(body.template);
      return Response.json({ id: "new", status: "running", metadata: body.metadata });
    }
    throw new Error("Unexpected request");
  }) as typeof fetch;
  await dispatchAmp("fixture", pause, "small", db);
  expect(saves).toBe(0);
  await dispatchAmp("fixture", pause, "small", db, true);
  await dispatchAmp("fixture", pause, "small", db, true);
  expect(saves).toBe(1);
  const create = (size: string) =>
    dispatchAmp(
      "fixture",
      { ...spawn, ORB_ID: `amp-other-${templates.length}`, ORB_TYPE: size, ORB_SNAPSHOT_ID: pause.ORB_SNAPSHOT_ID },
      "small",
      db,
      true,
    );
  await create(spawn.ORB_TYPE);
  await create("small");
  snapshot_id = "replaced";
  await create(spawn.ORB_TYPE);
  expect(templates).toEqual([`${name}@1`, "amp-orb@2", "amp-orb@2"]);
  await expect(removeCopy("fixture", db, name)).rejects.toThrow("identity changed");
});

test("Amp creates one pinned VM, sleeps it, wakes it with fresh credentials and deletes only its own orb", async () => {
  const other = [
    { id: "legacy", metadata: { orb_id: orb } },
    { id: "capy", metadata: { controller: "capy", amp_orb: orb } },
  ];
  let vm: { id: string; status: string; metadata: Record<string, string> } | undefined;
  const changes: string[] = [];
  const commands: string[] = [];
  globalThis.fetch = (async (input, init) => {
    const { hostname, pathname } = new URL(String(input));
    const headers = new Headers(init?.headers);
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (hostname === "sandbox.agent37.app") {
      expect(pathname).toBe("/v1/instances/mine/exec");
      expect(headers.get("X-Agent37-Key")).toBe("fixture");
      expect(vm?.status).toBe("running");
      expect(body.background).toBe(true);
      expect(body.user).toBeUndefined();
      commands.push(body.command);
      return Response.json({ pid: 41 });
    }
    expect(hostname).toBe("api.agent37.com");
    expect(headers.get("Authorization")).toBe("Bearer fixture");
    if (init?.method === "GET" && pathname === "/v1/instances") return Response.json({ data: vm ? [...other, vm] : other });
    if (pathname === "/v1/templates/amp-orb") return Response.json({ image_ref: spawn.ORB_IMAGE, entrypoint: ["sleep", "infinity"], revision: 3 });
    changes.push(`${init?.method} ${pathname}`);
    if (pathname === "/v1/instances") {
      expect(headers.has("Idempotency-Key")).toBe(true);
      expect(body).toMatchObject({
        type: "performance",
        template: "amp-orb@3",
        resources: { cpu: 8, memory: 32, disk: 60 },
        mount_path: "/mnt/agent37-data",
      });
      expect(body.metadata.orb_id).toBeUndefined();
      expect(JSON.stringify(body)).not.toContain(spawn.ORB_TOKEN);
      vm = { id: "mine", status: "running", metadata: body.metadata };
      return Response.json(vm, { status: 201 });
    }
    if (init?.method === "DELETE") {
      vm = undefined;
      return Response.json({ deleted: true });
    }
    if (!vm) throw new Error("Missing VM");
    vm.status = pathname.endsWith("/sleep") ? "sleeping" : "running";
    return Response.json({ status: vm.status });
  }) as typeof fetch;
  await dispatchAmp("fixture", spawn, "small", db);
  expect((await listAmp("fixture", db))[0]?.hourly).toBeCloseTo(120 / 730, 8);
  const job = (op: string) => dispatchAmp("fixture", { ORB_ID: orb, ORB_OPERATION: op }, "small", db);
  await job("pause");
  await job("pause");
  expect(await listAmp("fixture", db)).toEqual([
    { id: "mine", orb, status: "sleeping", size: "perf-8x32", resources: { cpu: 8, memory: 32, disk: 60 }, hourly: expect.closeTo(4.8 / 730, 8) },
  ]);
  await dispatchAmp("fixture", { ...spawn, ORB_TYPE: undefined, ORB_TOKEN: "second-fake-credential", AMP_URL: "https://amp.example" }, "medium", db);
  expect(commands[0]).toContain("amp orb bootstrap");
  expect(commands[1]).toContain("second-fake-credential");
  expect(commands[1]).toContain("https://amp.example");
  await job("delete");
  await job("delete");
  expect(changes).toEqual(["POST /v1/instances", "POST /v1/instances/mine/sleep", "POST /v1/instances/mine/start", "DELETE /v1/instances/mine"]);
  await dispatchAmp("fixture", { ...spawn, ORB_TYPE: undefined }, "perf-8x32", db);
  expect((await listAmp("fixture", db))[0]?.size).toBe("perf-8x32");
});

test("an unclaimed legacy orb requires adoption and a different controller is invisible", async () => {
  const vm = { id: "existing", status: "sleeping", metadata: { controller: "vmbridge-amp", amp_orb: orb, size: "small" } };
  globalThis.fetch = (async (_url, init) => {
    expect(init?.method).toBe("GET");
    return Response.json({ data: [vm] });
  }) as typeof fetch;
  await expect(dispatchAmp("fixture", { ORB_ID: orb, ORB_OPERATION: "delete" }, "small", db)).rejects.toThrow("adopt");
  vm.metadata.controller = "vmbridge-amp-someone-else";
  await reconcileAmp("fixture", db, () => true);
  expect(db.report(false).review).toEqual([]);
  expect(await listAmp("fixture", db)).toEqual([]);
});

test("a failed launch only removes a new disk, never an existing machine", async () => {
  let listed = false;
  const vm = { id: "existing", status: "running", metadata: { controller: db.controller, amp_orb: orb, size: spawn.ORB_TYPE } };
  let deletes = 0;
  globalThis.fetch = (async (url, init) => {
    if (init?.method === "DELETE") {
      deletes++;
      return new Response(null, { status: 204 });
    }
    if (String(url).endsWith("/exec")) return Response.json({ pid: 0 });
    if (String(url).endsWith("/amp-orb")) return Response.json({ image_ref: spawn.ORB_IMAGE, entrypoint: ["sleep", "infinity"], revision: 1 });
    if (String(url).endsWith("/instances") && init?.method === "GET") return Response.json({ data: listed ? [vm] : [] });
    return Response.json(vm);
  }) as typeof fetch;
  await expect(dispatchAmp("fixture", spawn, "small", db)).rejects.toThrow("acknowledge");
  expect(deletes).toBe(1);
  expect(db.inventory()).toEqual([]);
  listed = true;
  await expect(dispatchAmp("fixture", spawn, "small", db)).rejects.toThrow("acknowledge");
  expect(deletes).toBe(1);
  expect(db.inventory()[0]?.id).toBe(vm.id);
});

test("history restore keeps model totals and attribution, not control of machines", () => {
  db.run("INSERT INTO history VALUES('T-one',0,100,'{}')");
  db.run("INSERT INTO metadata VALUES('amp-one',1,100,'test/repo')");
  db.run("INSERT INTO machines(id,orb,expected) VALUES('x','amp-one','delete')");
  const copy = mkdtempSync(join(tmpdir(), "amp-history-"));
  const other = new AmpJournal(copy);
  try {
    other.restoreHistory(join(dir, "amp.sqlite"));
    other.restoreHistory(join(dir, "amp.sqlite"));
    expect(other.all("SELECT thread FROM history")).toEqual([{ thread: "T-one" }]);
    expect(other.one("SELECT repo FROM metadata")).toEqual({ repo: "test/repo" });
    expect(other.controller).not.toBe(db.controller);
    expect(other.inventory()).toEqual([]);
  } finally {
    other.close();
    rmSync(copy, { recursive: true });
  }
});

test("Amp refuses an unknown size before provisioning and suppresses provider error bodies", async () => {
  globalThis.fetch = (async (_input) => Response.json({ data: [] })) as typeof fetch;
  await expect(dispatchAmp("fixture", { ...spawn, ORB_TYPE: "perf-2x8" }, "small", db)).rejects.toThrow("known Amp size");
  globalThis.fetch = (async (_input) => Response.json({ error: spawn.ORB_TOKEN }, { status: 403 })) as typeof fetch;
  await expect(dispatchAmp("fixture", spawn, "small", db)).rejects.toThrow(/^Agent37 GET \/instances failed \(HTTP 403\)\.$/);
});
