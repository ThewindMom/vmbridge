import type { AmpCharges, AmpHealth, AmpMetrics, AmpLifecycle, AmpOrb, AmpSizes, AmpRetention } from "@vmbridge/contracts";
import type { AmpJournal } from "./bun/amp-journal.ts";
import { BudgetReached } from "./budget.ts";
import { agent37Rates, vmCompute } from "./providers/agent37.ts";
import { quote } from "./vm/runtime.ts";

// The SDK's create validates only the four default shapes and cannot set mount_path.
const shape = (type: "default" | "vm" | "performance", cpu: number, memory: number, disk: number) => ({ type, cpu, memory, disk });
export const ampSizes = new Map([
  ["small", shape("default", 2, 4, 12)],
  ["medium", shape("default", 4, 8, 20)],
  ["large", shape("default", 4, 16, 40)],
  ["xlarge", shape("default", 4, 32, 80)],
  ["vm-2x8", shape("vm", 2, 8, 60)],
]);
for (const [cpu, memory] of [
  [2, 4],
  [4, 8],
  [4, 16],
  [4, 32],
  [8, 32],
  [8, 64],
] as const) {
  ampSizes.set(`vm-${cpu}x${memory}`, shape("vm", cpu, memory, 60));
  ampSizes.set(`perf-${cpu}x${memory}`, shape("performance", cpu, memory, 60));
}

const image = "us-central1-docker.pkg.dev/amp-prod-0/amp-orb/amp-orb:latest";
const mount = "/mnt/agent37-data";
const legacy = "vmbridge-amp";
interface Instance {
  status_reason?: string;
  auto_sleep?: boolean;
  id: string;
  status: string;
  type?: string;
  resources?: AmpOrb["resources"];
  metadata?: { controller?: string; amp_orb?: string; size?: string };
}

function agent37(key: string, signal: AbortSignal) {
  return async function request<T>(method: string, path: string, body?: unknown, idempotencyKey?: string): Promise<T> {
    const exec = path.endsWith("/exec");
    const headers = new Headers({ "Content-Type": "application/json" });
    if (exec) headers.set("X-Agent37-Key", key);
    else headers.set("Authorization", `Bearer ${key}`);
    if (idempotencyKey) headers.set("Idempotency-Key", idempotencyKey);
    const host = exec ? "sandbox.agent37.app" : "api.agent37.com";
    for (;;) {
      const response = await fetch(`https://${host}/v1${path}`, {
        method,
        signal,
        headers,
        redirect: "error",
        body: JSON.stringify(body),
      });
      if (method === "DELETE" && (response.ok || response.status === 404)) return undefined as T;
      if (response.status === 404 && method === "GET" && path.startsWith("/templates/vmb-")) return null as T;
      // A wake can race a checkpoint. Only retry requests Agent37 explicitly refused.
      const result = await response.json().catch(() => null);
      if (response.ok && result) return result as T;
      const error = (result as { error?: string | { code: string } } | null)?.error;
      if ([409, 503].includes(response.status) && (typeof error === "string" ? error : error?.code) === "try_again") {
        await Bun.sleep(1500);
        continue;
      }
      // Provider errors can echo the bootstrap command. Never forward response text to setup logs.
      throw new Error(`Agent37 ${method} ${path} failed (HTTP ${response.status}).`);
    }
  };
}

export async function ampCharges(key: string, db: AmpJournal, start: number, end: number): Promise<AmpCharges> {
  const from = new Date(start).toISOString().slice(0, 10);
  const to = new Date(end - 1).toISOString().slice(0, 10);
  const request = agent37(key, AbortSignal.timeout(12000));
  const { instances } = await request<{ instances: { id: string; compute_micros: number; awake_minutes: number }[] | null }>(
    "GET",
    `/usage?from=${from}&to=${to}`,
  );
  if (!instances) throw new Error("Agent37 did not return per-instance charges.");
  // The API also returns unrelated VMs, model costs and wallet-wide totals. Only expose this bridge's orbs.
  const own = new Set(db.all<{ id: string }>("SELECT DISTINCT id FROM meter WHERE state IS NOT NULL").map((row) => row.id));
  const copies = new Set(db.all<{ snapshot: string }>("SELECT snapshot FROM storage").map((row) => row.snapshot));
  const result: AmpCharges = { from, to, instances: [], snapshots: 0 };
  for (const row of instances) {
    if (own.has(row.id)) result.instances.push({ id: row.id, amount: row.compute_micros / 1e6, minutes: row.awake_minutes });
    else if (copies.has(row.id)) result.snapshots += row.compute_micros / 1e6;
  }
  return result;
}

export async function ampHealth(key: string): Promise<AmpHealth> {
  const request = agent37(key, AbortSignal.timeout(15000));
  const [wallet, { data }, template] = await Promise.all([
    request<{ balance_usd: number; memory_limit_gb: number; instance_limit: number; past_due: boolean }>("GET", "/billing"),
    request<{ data: Instance[] }>("GET", "/instances"),
    request<{ image_ref: string; entrypoint: string[]; status: string }>("GET", "/templates/amp-orb").catch(() => null),
  ]);
  return {
    templateReady: template?.image_ref === image && template.entrypoint?.join(" ") === "sleep infinity" && template.status === "ready",
    instances: data.length,
    instanceLimit: wallet.instance_limit,
    balance: wallet.balance_usd,
    limit: wallet.memory_limit_gb,
    pastDue: wallet.past_due,
    used: data.reduce((sum, vm) => sum + (["sleeping", "stopped"].includes(vm.status) ? 0 : (vm.resources?.memory ?? 0)), 0),
  };
}

export async function ampMetrics(key: string, id: string, db: AmpJournal): Promise<AmpMetrics> {
  const request = agent37(key, AbortSignal.timeout(15000));
  if (!/^[a-z0-9]+$/i.test(id) || !(await orbs(request, db)).some((vm) => vm.id === id)) throw new Error("Unknown Amp instance.");
  const { series, limits } = await request<{ series: Record<string, [number, number][]>; limits: Record<string, number> }>(
    "GET",
    `/instances/${id}/metrics?hours=24`,
  );
  return ["cpu_cores", "memory_bytes", "disk_bytes"].flatMap((label) => {
    const points = series[label] ?? [];
    const sample = points.at(-1);
    return sample && limits[label]
      ? [{ label, last: sample[1], peak: Math.max(...points.map((p) => p[1])), limit: limits[label]!, at: sample[0] * 1000 }]
      : [];
  });
}

function owned(db: AmpJournal, vm: Instance, orb: string) {
  return (
    vm.metadata?.amp_orb === orb &&
    (vm.metadata.controller === db.controller ||
      (vm.metadata.controller === legacy && !!db.one("SELECT 1 FROM machines WHERE id=? AND orb=?", vm.id, orb)))
  );
}

export async function checkAmpKey(key: string, db: AmpJournal) {
  const request = agent37(key, AbortSignal.timeout(15000));
  const rows = await orbs(request, db);
  for (const machine of db.inventory()) if (!rows.some((vm) => vm.id === machine.id && vm.metadata?.amp_orb === machine.orb)) return false;
  for (const copy of db.all<{ name: string; snapshot: string | null }>("SELECT name,snapshot FROM copies WHERE status!='missing'")) {
    const remote = await request<Snapshot | null>("GET", `/templates/${copy.name}`);
    if (!copy.snapshot || remote?.revisions?.[0]?.snapshot_id !== copy.snapshot) return false;
  }
  return true;
}

async function orbs(request: ReturnType<typeof agent37>, db: AmpJournal, review = false) {
  const { data } = await request<{ data: Instance[] }>("GET", "/instances");
  return data.filter((vm) => vm.metadata?.amp_orb && (owned(db, vm, vm.metadata.amp_orb) || (review && vm.metadata.controller === legacy)));
}

function prices(type: string | undefined, { cpu, memory, disk }: NonNullable<AmpOrb["resources"]>) {
  const multiplier = type === "performance" ? 4 : type === "vm" ? vmCompute : type === "default" ? 1 : null;
  const asleepHourly = disk * agent37Rates.diskGibHour;
  const compute = cpu * agent37Rates.vcpuHour + memory * agent37Rates.gibHour;
  return { asleepHourly, runningHourly: multiplier === null ? null : asleepHourly + compute * multiplier };
}

export const ampCatalog: AmpSizes["sizes"] = Array.from(ampSizes, ([name, spec]) => {
  const { runningHourly, asleepHourly } = prices(spec.type, spec);
  return { name, ...spec, runningHourly: runningHourly!, asleepHourly };
}).sort((a, b) => a.runningHourly - b.runningHourly);

function meter(db: AmpJournal, vm: Instance) {
  if (!["running", "sleeping", "stopped"].includes(vm.status)) return;
  const size = vm.metadata!.size;
  const spec = ampSizes.get(size ?? "");
  const resources = vm.resources ?? spec;
  db.observe(
    vm.metadata!.amp_orb!,
    vm.id,
    vm.status === "running" ? "awake" : "asleep",
    Date.now(),
    size,
    resources && prices(vm.type ?? spec?.type, resources),
  );
}

export async function listAmp(key: string, db: AmpJournal): Promise<AmpOrb[]> {
  const instances = await orbs(agent37(key, AbortSignal.timeout(30_000)), db);
  return instances.map(({ id, status, metadata, resources, type }) => {
    const size = metadata?.size ?? null;
    const spec = ampSizes.get(size ?? "");
    const row = { id, status, orb: metadata!.amp_orb!, size };
    if (!resources && !spec) return { ...row, resources: null, hourly: null };
    const { cpu, memory, disk } = resources ?? spec!;
    const { runningHourly, asleepHourly } = prices(type ?? spec?.type, { cpu, memory, disk });
    const hourly = ["sleeping", "stopped", "waking"].includes(status)
      ? asleepHourly
      : ["running", "starting", "restarting", "updating", "stopping"].includes(status)
        ? runningHourly
        : null;
    return { ...row, resources: { cpu, memory, disk }, hourly };
  });
}

type Request37 = ReturnType<typeof agent37>;
interface Snapshot {
  name: string;
  status: string;
  revision: number;
  scope: string;
  public: boolean;
  mode: string;
  revisions?: { revision: number; size_bytes: number | null; snapshot_id: string | null }[];
}

async function inspectCopy(db: AmpJournal, request: Request37, name: string) {
  const copy = await request<Snapshot | null>("GET", `/templates/${name}`);
  if (!copy) {
    db.run("UPDATE copies SET status='missing',bytes=NULL WHERE name=?", name);
    return;
  }
  // Never boot a replacement revision, public template, or memory image with another executor in it.
  const saved = db.one<{ snapshot: string | null }>("SELECT snapshot FROM copies WHERE name=?", name);
  const revision = copy.revisions?.[0];
  const valid =
    saved &&
    revision?.snapshot_id &&
    (!saved.snapshot || saved.snapshot === revision.snapshot_id) &&
    copy.name === name &&
    copy.scope === "workspace" &&
    copy.public === false &&
    copy.mode === "filesystem" &&
    copy.revision === 1;
  const status = valid ? copy.status : "unexpected template";
  db.run(
    "UPDATE copies SET status=?,bytes=?,snapshot=coalesce(snapshot,?) WHERE name=?",
    status,
    valid ? revision.size_bytes : null,
    valid ? revision.snapshot_id : null,
    name,
  );
  if (status === "ready" || status === "saving") return `${name}@1`;
}

async function saveCopy(db: AmpJournal, request: Request37, orb: string, id: string, cache: string | null) {
  const started = Date.now();
  const kind = cache ? "project" : "recovery";
  const name = `vmb-${kind}-${crypto.randomUUID()}`;
  db.run("INSERT INTO copies VALUES(?,?,?,?,?,'requested',NULL,NULL)", name, kind, orb, id, cache);
  await request("POST", `/instances/${id}/snapshot`, { name, mode: "filesystem" });
  if (!(await inspectCopy(db, request, name))) throw new Error("Agent37 did not return a private filesystem snapshot.");
  db.event(orb, id, `Saved ${kind} snapshot`, started);
}

export async function recoveryCopy(key: string, db: AmpJournal, id: string) {
  const request = agent37(key, AbortSignal.timeout(60_000));
  const vm = (await orbs(request, db)).find((item) => item.id === id);
  if (!vm || !/^[a-z0-9]+$/i.test(id)) throw new Error("Unknown Amp instance.");
  const orb = vm.metadata!.amp_orb!;
  await db.exclusive(orb, () => saveCopy(db, request, orb, id, null));
}

export async function removeCopy(key: string, db: AmpJournal, name: string) {
  const row = db.one<{ orb: string; source: string }>("SELECT orb,source FROM copies WHERE name=?", name);
  if (!row || !/^vmb-(project|recovery)-[a-f0-9-]{36}$/.test(name)) throw new Error("Unknown Amp snapshot.");
  const request = agent37(key, AbortSignal.timeout(30_000));
  await db.exclusive(row.orb, async () => {
    if (db.one("SELECT 1 FROM restore WHERE name=?", name)) throw new Error("Cancel the pending recovery before removing this copy.");
    await inspectCopy(db, request, name);
    const copy = db.one<{ status: string; snapshot: string | null }>("SELECT status,snapshot FROM copies WHERE name=?", name)!;
    if (copy.status !== "missing") {
      if (!copy.snapshot || copy.status === "unexpected template") throw new Error("Snapshot identity changed. Check Agent37.");
      await request("DELETE", `/templates/${name}`);
    }
    db.run("DELETE FROM copies WHERE name=?", name);
    db.event(row.orb, row.source, "Removed snapshot");
  });
}

export async function reviewAmp(key: string, db: AmpJournal, id: string, action: "retry" | "adopt" | "forget") {
  const issue = db.report(false).review.find((row) => row.id === id);
  if (!issue || !/^[a-z0-9]+$/i.test(id)) throw new Error("Refresh the inventory first.");
  const { orb } = issue;
  await db.exclusive(orb, async () => {
    const matches = (await orbs(agent37(key, AbortSignal.timeout(15000)), db, true)).filter((vm) => vm.metadata?.amp_orb === orb);
    const vm = matches[0];
    if (action === "forget" && !matches.length && issue.reason === "Missing from Agent37") {
      db.run("DELETE FROM machines WHERE id=? AND orb=?", id, orb);
      db.observe(orb, id, "deleted", Date.now());
    } else if (
      matches.length === 1 &&
      vm?.id === id &&
      action === "retry" &&
      db.run("UPDATE machines SET attempts=0 WHERE id=? AND orb=? AND expected='delete'", id, orb)
    ) {
      db.event(orb, id, "Delete retry requested");
    } else if (
      matches.length === 1 &&
      vm?.id === id &&
      action === "adopt" &&
      issue.reason === "No local dispatch record" &&
      !db.one("SELECT 1 FROM machines WHERE orb=? OR id=?", orb, id) &&
      ["running", "sleeping", "stopped"].includes(vm.status)
    ) {
      db.run("INSERT INTO machines(id,orb,expected) VALUES(?,?,?)", id, orb, vm.status);
      meter(db, vm);
      db.event(orb, id, "Adopted");
    } else throw new Error("Ownership or status changed. Review Agent37 before continuing.");
  });
  await reconcileAmp(key, db);
}

export function expiredProjects(db: AmpJournal, policy: AmpRetention, now = Date.now()) {
  const rows = db.all<{ name: string; bytes: number | null; at: number }>(`SELECT c.name,s.bytes,s.at FROM copies c JOIN storage s USING(name)
    WHERE c.kind='project' AND c.status='ready' AND s.ended IS NULL ORDER BY s.at DESC,c.rowid DESC`);
  let cost = 0;
  return rows.filter(({ at, bytes }, index) => {
    cost += ((bytes ?? 0) / 2 ** 30) * 0.08;
    return (
      (policy.count > 0 && index >= policy.count) || (policy.days > 0 && now - at >= policy.days * 86400000) || (policy.usd > 0 && cost > policy.usd)
    );
  });
}

interface Machine {
  id: string;
  orb: string;
  expected: string;
  attempts: number;
}

export async function reconcileAmp(key: string, db: AmpJournal, connected = () => false) {
  const request = agent37(key, AbortSignal.timeout(90_000));
  const review: AmpLifecycle["review"] = [];
  try {
    const known = db.all<Machine>("SELECT * FROM machines");
    const started = Date.now();
    const instances = await orbs(request, db, true);
    const changed = (orb: string, id: string) =>
      db.one("SELECT 1 FROM jobs WHERE orb=? AND until_ms>? UNION ALL SELECT 1 FROM meter WHERE id=? AND at>=?", orb, Date.now(), id, started);
    for (const vm of instances) {
      const { id, status } = vm;
      const orb = vm.metadata!.amp_orb!;
      const row = known.find((m) => m.id === id && m.orb === orb);
      if (row && !changed(orb, id)) meter(db, vm);
      if (instances.filter((m) => m.metadata?.amp_orb === orb).length > 1) {
        review.push({ orb, id, reason: "Duplicate orb ID" });
      } else if (!row) {
        review.push({ orb, id, reason: "No local dispatch record" });
      } else if (row.expected === "delete") {
        if (row.attempts >= 5) {
          review.push({ orb, id, reason: "Delete retries exhausted" });
          continue;
        }
        try {
          await db.exclusive(orb, async () => {
            // A newer spawn or pause cancels an earlier delete, even on the same instance.
            if (!db.run("UPDATE machines SET attempts=attempts+1 WHERE id=? AND orb=? AND expected='delete' AND attempts<5", id, orb)) return;
            if (!/^[a-z0-9]+$/i.test(id)) throw new Error("Invalid instance ID.");
            const current = await request<Instance>("GET", `/instances/${id}`);
            if (current.id !== id || !owned(db, current, orb)) throw new Error("Ownership changed.");
            await request("DELETE", `/instances/${id}`);
            db.run("DELETE FROM machines WHERE id=?", id);
            db.event(orb, id, "Delete retry succeeded");
          });
        } catch {
          review.push({ orb, id, reason: "Delete pending" });
          db.event(orb, id, "Delete retry deferred");
        }
      } else if (row.expected !== status && !(row.expected === "sleeping" && status === "stopped")) {
        review.push({ orb, id, reason: `Expected ${row.expected}, found ${status}` });
      } else if (status === "running" && vm.auto_sleep && connected() && !changed(orb, id) && /^[a-z0-9]+$/i.test(id)) {
        try {
          await db.exclusive(orb, async () => {
            if (!connected() || !db.one("SELECT 1 FROM machines WHERE id=? AND orb=? AND expected='running'", id, orb)) return;
            const current = await request<Instance>("GET", `/instances/${id}`);
            if (current.id === id && current.status === "running" && owned(db, current, orb) && connected()) {
              const { stdout } = await request<{ stdout: string }>("POST", `/instances/${id}/exec`, {
                command: `git -C /home/user/workspace/repo remote get-url origin 2>/dev/null | sed -nE 's#^.*github[.]com[:/]([a-zA-Z0-9_.-]+/[a-zA-Z0-9_.-]+)$#\\1#p'`,
              });
              const repo = stdout?.trim().replace(/\.git$/, "");
              if (repo && /^[\w.-]{1,100}\/[\w.-]{1,100}$/.test(repo))
                db.run(
                  "INSERT INTO metadata(orb,repo) VALUES(?,?) ON CONFLICT(orb) DO UPDATE SET repo=excluded.repo",
                  orb.replace(/-tools$/, ""),
                  repo,
                );
            }
          });
        } catch {
          review.push({ orb, id, reason: "Keepalive failed" });
        }
      }
    }
    for (const { id, orb, expected } of known) {
      if (instances.some((vm) => vm.id === id && vm.metadata?.amp_orb === orb)) continue;
      if (changed(orb, id)) continue;
      if (expected === "delete") {
        db.observe(orb, id, "deleted", Date.now());
        db.run("DELETE FROM machines WHERE id=? AND expected='delete'", id);
      } else review.push({ orb, id, reason: "Missing from Agent37" });
    }
    for (const { name } of db.all<{ name: string }>("SELECT name FROM copies WHERE status != 'missing'")) {
      await inspectCopy(db, request, name);
    }
    const policy = db.one<AmpRetention>("SELECT days,count,usd FROM retention");
    if (policy)
      for (const { name } of expiredProjects(db, policy).slice(0, 5)) {
        try {
          await removeCopy(key, db, name);
        } catch {
          db.event("amp-retention", name, "Snapshot cleanup failed");
        }
      }
    db.run("INSERT OR REPLACE INTO scan VALUES(1,?,0,?)", Date.now(), JSON.stringify(review));
  } catch {
    if (!db.report(false).failed) db.event("amp-inventory", "", "Inventory check failed");
    db.run("INSERT INTO scan VALUES(1,NULL,1,'[]') ON CONFLICT(singleton) DO UPDATE SET failed=1");
  }
}

export async function dispatchAmp(
  key: string,
  env: Record<string, string | undefined>,
  fallback: string,
  db: AmpJournal,
  snapshots = false,
  overBudget = () => false,
) {
  const { ORB_ID: orb, ORB_OPERATION: op } = env;
  if (!orb || !/^amp-[a-z0-9-]{1,180}$/i.test(orb) || (op !== "spawn" && op !== "pause" && op !== "delete")) {
    throw new Error("Expected a spawn, pause or delete job from Amp with a valid orb ID.");
  }
  const snapshot = snapshots && env.ORB_SNAPSHOT_ID;
  const request = agent37(key, AbortSignal.timeout(op === "pause" && snapshot ? 585_000 : 285_000));
  await db.exclusive(orb, async () => {
    if (op !== "delete") db.run("UPDATE machines SET expected='review' WHERE orb=? AND expected='delete'", orb);
    try {
      await dispatch(
        request,
        db,
        { orb, op, fallback, snapshot, token: env.ORB_TOKEN, type: env.ORB_TYPE, image: env.ORB_IMAGE, url: env.AMP_URL },
        overBudget,
        key,
      );
    } catch (error) {
      if (!(error instanceof BudgetReached)) db.event(orb, "", `${op} failed`);
      throw error;
    }
  });
}

interface Job {
  orb: string;
  op: "spawn" | "pause" | "delete";
  fallback: string;
  snapshot?: string | false;
  token?: string;
  type?: string;
  image?: string;
  url?: string;
}

async function dispatch(request: Request37, db: AmpJournal, job: Job, overBudget: () => boolean, keyForCleanup: string) {
  const started = Date.now();
  const { orb, op, token, snapshot } = job;
  const matches = (await orbs(request, db, true)).filter((vm) => vm.metadata?.amp_orb === orb);
  if (matches.length > 1) throw new Error("More than one instance owns this orb. Check vmbridge amp list.");
  let vm = matches[0];
  if (vm && !owned(db, vm, orb)) throw new Error("Review and adopt the legacy instance in Accounts → Amp first.");
  if (!vm && op === "spawn" && db.one("SELECT 1 FROM machines WHERE orb=?", orb))
    throw new Error("Missing machine. Review Agent37 before replacing its disk.");
  if (
    op === "spawn" &&
    (!vm || ["sleeping", "stopped", "stopping"].includes(vm.status)) &&
    overBudget() &&
    !(vm && db.run("DELETE FROM wake_pass WHERE id=? AND expires>?", vm.id, Date.now()))
  ) {
    db.event(orb, vm?.id ?? "", "Budget refused start");
    throw new BudgetReached("VM Bridge monthly budget reached. Raise the limit in Usage before starting this orb.");
  }
  const size = (op === "spawn" && job.type) || vm?.metadata?.size || job.fallback;
  const spec = ampSizes.get(size);
  const cache = snapshot ? JSON.stringify([snapshot, size]) : null;
  let restored: string | undefined;
  if (!vm) {
    if (op !== "spawn") {
      if (op === "delete") {
        for (const { id } of db.all<Machine>("SELECT id FROM machines WHERE orb=?", orb)) db.observe(orb, id, "deleted", Date.now());
        db.run("DELETE FROM machines WHERE orb=?", orb);
      }
      return;
    }
    if (!spec || !token || job.image !== image) throw new Error("Expected a known Amp size, spawn credential and the standard Amp image.");
    const template = await request<{ image_ref: string; revision: number; entrypoint: string[] }>("GET", "/templates/amp-orb");
    if (
      template.image_ref !== image ||
      template.entrypoint?.length !== 2 ||
      template.entrypoint[0] !== "sleep" ||
      template.entrypoint[1] !== "infinity" ||
      !Number.isInteger(template.revision)
    ) {
      throw new Error("Check the amp-orb image and entrypoint in Agent37.");
    }
    const { type, ...resources } = spec;
    const saved = cache && db.one<{ name: string }>("SELECT name FROM copies WHERE cache=? ORDER BY rowid DESC LIMIT 1", cache);
    const recovery = db.one<{ name: string }>(
      "SELECT r.name FROM restore r JOIN copies c ON c.name=r.name AND c.orb=r.orb WHERE r.orb=? AND c.kind='recovery'",
      orb,
    );
    const pin = recovery ? await inspectCopy(db, request, recovery.name) : saved && (await inspectCopy(db, request, saved.name));
    if (recovery && !pin) throw new Error("Selected recovery copy unavailable. Review Accounts → Amp.");
    db.run("INSERT OR IGNORE INTO launches VALUES(?,?)", orb, crypto.randomUUID());
    const nonce = db.one<{ nonce: string }>("SELECT nonce FROM launches WHERE orb=?", orb)!.nonce;
    vm = await request<Instance>(
      "POST",
      "/instances",
      {
        name: orb,
        template: pin || `amp-orb@${template.revision}`,
        region: "us",
        type,
        resources,
        mount_path: mount,
        auto_sleep: true,
        idle_timeout_seconds: 1800,
        auto_wake: false,
        metadata: { controller: db.controller, amp_orb: orb, size },
      },
      nonce,
    );
    if (pin && vm.metadata?.amp_orb === orb && vm.metadata.controller === db.controller) {
      restored = recovery?.name;
      db.event(orb, vm.id, recovery ? "Restored recovery snapshot" : "Restored project snapshot", started);
    }
  }
  if (!/^[a-z0-9]+$/i.test(vm.id) || !owned(db, vm, orb)) {
    throw new Error("Agent37 returned an unexpected instance.");
  }
  const path = `/instances/${vm.id}`;
  const id = vm.id;
  db.run("DELETE FROM launches WHERE orb=?", orb);
  if (op === "spawn" && (!token || !spec || vm.metadata?.size !== size)) {
    throw new Error("Missing spawn credential or size mismatch. Use Change Orb to replace the orb.");
  }
  const expected = op === "spawn" ? "running" : op === "pause" ? "sleeping" : "delete";
  db.run("INSERT OR REPLACE INTO machines(id,orb,expected) VALUES(?,?,?)", id, orb, expected);
  meter(db, vm);
  if (op === "delete") {
    await request("DELETE", path);
    db.run("DELETE FROM machines WHERE id=?", id);
    db.event(orb, id, "Deleted", started);
    return;
  }
  const waking = op === "spawn" && ["sleeping", "stopped", "stopping"].includes(vm.status);
  let accepted = false;
  try {
    let transition = false;
    for (;;) {
      if (op === "pause" && ["sleeping", "stopped"].includes(vm.status)) {
        meter(db, vm);
        db.event(orb, id, "Paused", started);
        if (cache) {
          const previous = db.one<{ name: string }>("SELECT name FROM copies WHERE source=? AND cache=? ORDER BY rowid DESC LIMIT 1", id, cache);
          if (!previous || !(await inspectCopy(db, request, previous.name))) await saveCopy(db, request, orb, id, cache);
        }
        return;
      }
      if (op === "spawn" && vm.status === "running") break;
      if (!transition && ["running", "stopped", "sleeping"].includes(vm.status)) {
        const action = op === "pause" ? "sleep" : "start";
        const ack = await request<Instance>("POST", `${path}/${action}`);
        vm.status_reason = ack.status_reason;
        vm.status = ack.status;
        transition = true;
        continue;
      }
      if (!["provisioning", "starting", "stopping", "waking", "restarting", "updating"].includes(vm.status)) {
        throw new Error("Agent37 could not transition this orb. Check vmbridge amp list.");
      }
      await Bun.sleep(1000);
      vm = await request<Instance>("GET", path);
      if (vm.id !== id || !owned(db, vm, orb)) throw new Error("Ownership changed.");
    }
    meter(db, vm);
    if (waking && vm.auto_sleep === false) await request("PATCH", path, { auto_sleep: true, idle_timeout_seconds: 1800, auto_wake: false });
    if (waking) db.run("DELETE FROM boots WHERE id=?", id);
    if (vm.status_reason === "memory_not_restored") {
      db.event(orb, id, "Cold boot after sleep");
      db.run("INSERT OR REPLACE INTO boots VALUES(?,?)", id, vm.status_reason);
    }
    // Exec defaults to the image's user. Keep the credential out of the instance's persistent configuration.
    const bootstrap = Date.now();
    const command = `test "$(id -un)" = user && cd /home/user && export ORB_TOKEN=${quote(token!)} AMP_URL=${quote(job.url || "https://ampcode.com")} && exec amp orb bootstrap`;
    const result = await request<{ pid: number }>("POST", `${path}/exec`, { command, background: true });
    if (!(result.pid > 0)) throw new Error("Agent37 did not acknowledge the Amp bootstrap process.");
    accepted = true;
    db.event(orb, id, "Bootstrap accepted", bootstrap);
    if (restored) db.run("DELETE FROM restore WHERE orb=? AND name=?", orb, restored);
    db.event(orb, id, matches.length ? "Resumed" : "Created", started);
  } catch (error) {
    if (waking && !accepted) db.run("UPDATE machines SET expected='sleeping' WHERE id=? AND orb=?", id, orb);
    if (op === "spawn" && !matches.length && !accepted) {
      db.run("UPDATE machines SET expected='delete' WHERE id=? AND orb=?", id, orb);
      try {
        const cleanup = agent37(keyForCleanup, AbortSignal.timeout(10000));
        const current = await cleanup<Instance>("GET", path);
        if (current.id !== id || !owned(db, current, orb)) throw new Error("Ownership changed.");
        await cleanup("DELETE", path);
        db.run("DELETE FROM machines WHERE id=?", id);
        db.event(orb, id, "Deleted", started);
      } catch {
        db.event(orb, id, "Delete retry deferred");
      }
    }
    throw error;
  }
}
