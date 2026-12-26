import { afterEach, expect, test } from "bun:test";
import { dispatchAmp, listAmp } from "../src/amp.ts";

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

const orb = "amp-123-test";
const spawn = {
  ORB_ID: orb, ORB_OPERATION: "spawn", ORB_TYPE: "perf-8x32", ORB_TOKEN: "first-fake-credential",
  ORB_IMAGE: "us-central1-docker.pkg.dev/amp-prod-0/amp-orb/amp-orb:latest",
};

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
      expect(body).toMatchObject({ type: "performance", template: "amp-orb@3", resources: { cpu: 8, memory: 32, disk: 60 }, mount_path: "/mnt/agent37-data" });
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
  await dispatchAmp("fixture", spawn, "small");
  expect((await listAmp("fixture"))[0]?.hourly).toBeCloseTo(120 / 730, 8);
  const job = (op: string) => dispatchAmp("fixture", { ORB_ID: orb, ORB_OPERATION: op }, "small");
  await job("pause");
  await job("pause");
  expect(await listAmp("fixture")).toEqual([{ id: "mine", orb, status: "sleeping", size: "perf-8x32", resources: { cpu: 8, memory: 32, disk: 60 }, hourly: expect.closeTo(4.8 / 730, 8) }]);
  await dispatchAmp("fixture", { ...spawn, ORB_TYPE: undefined, ORB_TOKEN: "second-fake-credential", AMP_URL: "https://amp.example" }, "medium");
  expect(commands[0]).toContain("amp orb bootstrap");
  expect(commands[1]).toContain("second-fake-credential");
  expect(commands[1]).toContain("https://amp.example");
  await job("delete");
  await job("delete");
  expect(changes).toEqual(["POST /v1/instances", "POST /v1/instances/mine/sleep", "POST /v1/instances/mine/start", "DELETE /v1/instances/mine"]);
  await dispatchAmp("fixture", { ...spawn, ORB_TYPE: undefined }, "perf-8x32");
  expect((await listAmp("fixture"))[0]?.size).toBe("perf-8x32");
});

test("Amp refuses an unknown size before provisioning and suppresses provider error bodies", async () => {
  globalThis.fetch = (async (_input) => Response.json({ data: [] })) as typeof fetch;
  await expect(dispatchAmp("fixture", { ...spawn, ORB_TYPE: "perf-2x8" }, "small")).rejects.toThrow("known Amp size");
  globalThis.fetch = (async (_input) => Response.json({ error: spawn.ORB_TOKEN }, { status: 403 })) as typeof fetch;
  await expect(dispatchAmp("fixture", spawn, "small")).rejects.toThrow(/^Agent37 GET \/instances failed \(HTTP 403\)\.$/);
});
