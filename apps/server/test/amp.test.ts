import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatchAmp, listAmp, reconcileAmp, removeCopy } from "../src/amp.ts";
import { AmpJournal } from "../src/bun/amp-journal.ts";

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
const spawn = {
  ORB_ID: orb,
  ORB_OPERATION: "spawn",
  ORB_TYPE: "perf-8x32",
  ORB_TOKEN: "first-fake-credential",
  ORB_IMAGE: "us-central1-docker.pkg.dev/amp-prod-0/amp-orb/amp-orb:latest",
};

test("delete retries survive restart but never follow a reused orb ID or a new spawn", async () => {
  const vm = { id: "old", status: "running", metadata: { controller: "vmbridge-amp", amp_orb: orb, size: spawn.ORB_TYPE } };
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
    dispatchAmp("fixture", { ...spawn, ORB_ID: "amp-other", ORB_TYPE: size, ORB_SNAPSHOT_ID: pause.ORB_SNAPSHOT_ID }, "small", db, true);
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
  expect((await listAmp("fixture"))[0]?.hourly).toBeCloseTo(120 / 730, 8);
  const job = (op: string) => dispatchAmp("fixture", { ORB_ID: orb, ORB_OPERATION: op }, "small", db);
  await job("pause");
  await job("pause");
  expect(await listAmp("fixture")).toEqual([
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
  expect((await listAmp("fixture"))[0]?.size).toBe("perf-8x32");
});

test("Amp refuses an unknown size before provisioning and suppresses provider error bodies", async () => {
  globalThis.fetch = (async (_input) => Response.json({ data: [] })) as typeof fetch;
  await expect(dispatchAmp("fixture", { ...spawn, ORB_TYPE: "perf-2x8" }, "small", db)).rejects.toThrow("known Amp size");
  globalThis.fetch = (async (_input) => Response.json({ error: spawn.ORB_TOKEN }, { status: 403 })) as typeof fetch;
  await expect(dispatchAmp("fixture", spawn, "small", db)).rejects.toThrow(/^Agent37 GET \/instances failed \(HTTP 403\)\.$/);
});