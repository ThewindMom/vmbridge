import type { AmpOrb, AmpSizes } from "@vmbridge/contracts";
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
for (const [cpu, memory] of [[2, 4], [4, 8], [4, 16], [4, 32], [8, 32], [8, 64]] as const) {
  ampSizes.set(`vm-${cpu}x${memory}`, shape("vm", cpu, memory, 60));
  ampSizes.set(`perf-${cpu}x${memory}`, shape("performance", cpu, memory, 60));
}

const image = "us-central1-docker.pkg.dev/amp-prod-0/amp-orb/amp-orb:latest";
const mount = "/mnt/agent37-data";
const owner = "vmbridge-amp";
interface Instance {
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
        method, signal, headers, redirect: "error", body: JSON.stringify(body),
      });
      if (method === "DELETE" && (response.ok || response.status === 404)) return undefined as T;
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

async function orbs(request: ReturnType<typeof agent37>) {
  const { data } = await request<{ data: Instance[] }>("GET", "/instances");
  return data.filter((vm) => vm.metadata?.controller === owner && vm.metadata.amp_orb);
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

export async function listAmp(key: string): Promise<AmpOrb[]> {
  const instances = await orbs(agent37(key, AbortSignal.timeout(30_000)));
  return instances.map(({ id, status, metadata, resources, type }) => {
    const size = metadata?.size ?? null;
    const spec = ampSizes.get(size ?? "");
    const row = { id, status, orb: metadata!.amp_orb!, size };
    if (!resources && !spec) return { ...row, resources: null, hourly: null };
    const { cpu, memory, disk } = resources ?? spec!;
    const { runningHourly, asleepHourly } = prices(type ?? spec?.type, { cpu, memory, disk });
    const hourly = ["sleeping", "stopped", "waking"].includes(status) ? asleepHourly
      : ["running", "starting", "restarting", "updating", "stopping"].includes(status) ? runningHourly : null;
    return { ...row, resources: { cpu, memory, disk }, hourly };
  });
}

/** One job per invocation, with a single deadline below Amp's five-minute limit. */
export async function dispatchAmp(key: string, env: Record<string, string | undefined>, fallback: string) {
  const { ORB_ID: orb, ORB_OPERATION: op, ORB_TOKEN: token } = env;
  if (!orb || !/^amp-[a-z0-9-]{1,180}$/i.test(orb) || !["spawn", "pause", "delete"].includes(op ?? "")) {
    throw new Error("Expected a spawn, pause or delete job from Amp with a valid orb ID.");
  }
  const request = agent37(key, AbortSignal.timeout(285_000));
  const matches = (await orbs(request)).filter((vm) => vm.metadata?.amp_orb === orb);
  if (matches.length > 1) throw new Error("More than one instance owns this orb. Check vmbridge amp list.");
  let vm = matches[0];
  const size = env.ORB_TYPE || vm?.metadata?.size || fallback;
  const spec = ampSizes.get(size);
  if (!vm) {
    if (op !== "spawn") return;
    if (!spec || !token || env.ORB_IMAGE !== image) throw new Error("Expected a known Amp size, spawn credential and the standard Amp image.");
    const template = await request<{ image_ref: string; revision: number; entrypoint: string[] }>("GET", "/templates/amp-orb");
    if (template.image_ref !== image || template.entrypoint?.length !== 2 || template.entrypoint[0] !== "sleep" || template.entrypoint[1] !== "infinity" || !Number.isInteger(template.revision)) {
      throw new Error("Check the amp-orb image and entrypoint in Agent37.");
    }
    const { type, ...resources } = spec;
    vm = await request<Instance>("POST", "/instances", {
      name: orb, template: `amp-orb@${template.revision}`, region: "us", type, resources, mount_path: mount,
      metadata: { controller: owner, amp_orb: orb, size },
    }, `${owner}-${orb}`);
  }
  if (!/^[a-z0-9]+$/i.test(vm.id) || vm.metadata?.controller !== owner || vm.metadata.amp_orb !== orb) {
    throw new Error("Agent37 returned an unexpected instance.");
  }
  const path = `/instances/${vm.id}`;
  if (op === "delete") return request<void>("DELETE", path);
  if (op === "spawn" && (!token || !spec || vm.metadata.size !== size)) {
    throw new Error("Missing spawn credential or size mismatch. Use Change Orb to replace the orb.");
  }
  let transition = false;
  for (;;) {
    if (op === "pause" && ["sleeping", "stopped"].includes(vm.status)) return;
    if (op === "spawn" && vm.status === "running") break;
    if (!transition && ["running", "stopped", "sleeping"].includes(vm.status)) {
      const action = op === "pause" ? "sleep" : "start";
      const ack = await request<{ status: string }>("POST", `${path}/${action}`);
      vm.status = ack.status;
      transition = true;
      continue;
    }
    if (!["provisioning", "starting", "stopping", "waking", "restarting", "updating"].includes(vm.status)) {
      throw new Error("Agent37 could not transition this orb. Check vmbridge amp list.");
    }
    await Bun.sleep(1000);
    vm = await request<Instance>("GET", path);
  }
  // Exec defaults to the image's user. Keep the credential out of the instance's persistent configuration.
  const command = `test "$(id -un)" = user && cd /home/user && export ORB_TOKEN=${quote(token!)} AMP_URL=${quote(env.AMP_URL || "https://ampcode.com")} && exec amp orb bootstrap`;
  const result = await request<{ pid: number }>("POST", `${path}/exec`, { command, background: true });
  if (!(result.pid > 0)) throw new Error("Agent37 did not acknowledge the Amp bootstrap process.");
}
