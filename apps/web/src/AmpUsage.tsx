import { useEffect, useState } from "react";
import type { AmpCharges, AmpModelUsage, VmUsage } from "@vmbridge/contracts";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { api } from "./api.ts";
import { AmpLogo } from "./brand.tsx";
import { Section } from "./Page.tsx";

const usd = (amount: number) => `${amount < 0 ? "−" : ""}$${Math.abs(amount).toFixed(6)}`;
const duration = (ms: number) => (ms > 0 && ms < 60000 ? "<1 min" : `${Math.round(ms / 60000)} min`);

export function AmpUsage({ vms, from, to }: { vms: VmUsage[]; from: number; to: number }) {
  const [charges, setCharges] = useState<AmpCharges | string>("Checking Agent37…");
  const query = `/amp/usage?from=${from}&to=${to}`;
  const threads = [...new Set(vms.flatMap((vm) => (vm.ampThread ? [vm.ampThread] : [])))].join(",");
  const [reports, setReports] = useState<Record<string, AmpModelUsage | string>>({});
  const [revision, refresh] = useState(0);
  useEffect(() => {
    let current = true;
    setReports({});
    setCharges("Checking Agent37…");
    void (async () => {
      for (const thread of threads.split(",").filter(Boolean)) {
        const data = await api<AmpModelUsage>(`${query}&thread=${thread}`).catch((e: Error) => e.message);
        if (!current) return;
        setReports((old) => ({ ...old, [thread]: data }));
      }
    })();
    api<AmpCharges>(query).then(
      (next) => current && setCharges(next),
      (e: Error) => current && setCharges(e.message),
    );
    return () => {
      current = false;
    };
  }, [query, threads, revision]);
  const tokens = new Map<string, number>();
  for (const report of Object.values(reports))
    if (typeof report !== "string") for (const row of report.breakdown ?? []) tokens.set(row.model, (tokens.get(row.model) ?? 0) + row.input + row.output);
  const total = [...tokens.values()].reduce((a, b) => a + b, 0);

  return (
    <Section
      title="Amp orbs"
      icon={<AmpLogo />}
      actions={
        <Button size="sm" variant="outline" onClick={() => refresh(revision + 1)}>
          Refresh
        </Button>
      }
    >
      <div className="divide-y rounded-xl border text-sm">
        {vms
          .toSorted((a, b) => Number(a.deleted) - Number(b.deleted))
          .map((vm) => {
            const id = vm.vmId.slice(4);
            const charge = typeof charges === "string" ? null : charges.instances.find((row) => row.id === id);
            return (
              <div className="space-y-2 px-4 py-3" key={id}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    {vm.ampThread ? (
                      <a
                        className="font-medium underline underline-offset-4"
                        target="_blank"
                        rel="noopener noreferrer"
                        href={`https://ampcode.com/threads/${vm.ampThread}`}
                      >
                        {id} ↗
                      </a>
                    ) : (
                      id
                    )}
                    <span className="text-muted-foreground">
                      {" "}
                      · {vm.sizeLabel}
                      {vm.deleted ? " · Deleted" : vm.ampState === "awake" ? " · Awake" : " · Asleep"}
                    </span>
                  </div>
                  <div className="tabular-nums">
                    {charge
                      ? `${usd(charge.amount)} settled · ${charge.minutes} min billed awake`
                      : typeof charges === "string"
                        ? ""
                        : "No settled charge yet"}
                  </div>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                  <span>
                    {vm.estimate.partial ? "Estimate unavailable" : `${usd(vm.estimate.amount)} estimated`} · Observed: {duration(vm.awakeMs)} awake ·{" "}
                    {duration(vm.asleepMs)} asleep
                  </span>
                  {charge?.difference !== undefined && (
                    <span>Settled minus estimate (UTC days): {usd(charge.difference)}</span>
                  )}
                </div>
              </div>
            );
          })}
      </div>
      {total > 0 && (
        <div className="space-y-2 text-sm">
          <h3 className="font-medium">Tokens by model · loaded threads</h3>
          {[...tokens]
            .sort((a, b) => b[1] - a[1])
            .map(([model, count]) => (
              <div key={model}>
                <div className="flex justify-between gap-3">
                  <span>{model}</span>
                  <span>{count.toLocaleString()}</span>
                </div>
                <div className="mt-1 h-1.5 rounded bg-muted">
                  <div className="h-full rounded bg-primary" style={{ width: `${(100 * count) / total}%` }} />
                </div>
              </div>
            ))}
        </div>
      )}
      {threads
        .split(",")
        .filter(Boolean)
        .map((thread) => (
          <ModelUsage key={thread} thread={thread} result={reports[thread]} />
        ))}
      <div className="space-y-1 text-xs text-muted-foreground">
        <p>
          {typeof charges === "string"
            ? charges
            : `Agent37 settled ${usd(charges.instances.reduce((sum, row) => sum + row.amount, charges.snapshots))} for tracked orbs and snapshots (${charges.from} to ${charges.to}, whole UTC days). Charges can take two hours to appear.`}
        </p>
        <p>
          Spend and budget use estimates, including disk while asleep. Amp controls starts and wakes. Model usage covers the entire thread in this period
          and is separate from VM spend.
        </p>
      </div>
    </Section>
  );
}

function ModelUsage({ thread, result }: { thread: string; result?: AmpModelUsage | string }) {
  const [status, setStatus] = useState("");
  return (
    <div className="space-y-1 break-words border-t pt-3 text-sm">
      <a href={`https://ampcode.com/threads/${thread}`} target="_blank" rel="noreferrer" className="font-medium underline">
        {(typeof result === "object" && result.title) || thread} ↗
      </a>
      {!result ? (
        <p>Loading thread usage…</p>
      ) : (
        <div role="status" className="w-full text-sm text-foreground tabular-nums">
          {typeof result === "string" ? (
            result
          ) : (
            <>
              {result.savedThrough && <p className="text-muted-foreground">Saved reports through {new Date(result.savedThrough).toLocaleString()}. Totals may be incomplete.</p>}
              {result.models.length > 0 && `${result.models.join(", ")} · `}
              {result.requests.toLocaleString()} requests · {(result.input + result.output).toLocaleString()} tokens ({result.input.toLocaleString()} in,{" "}
              {result.output.toLocaleString()} out) · ${result.credits.toFixed(2)} Amp credits
              {result.listPrice !== null && ` · $${result.listPrice.toFixed(2)} estimated list price`}
              <details className="mt-1 text-xs text-muted-foreground">
                <summary className="cursor-pointer">Repository: {result.repo || "Unassigned"}</summary>
                <form
                  className="mt-2 flex flex-wrap items-center gap-2"
                  onSubmit={async (event) => {
                    event.preventDefault();
                    const repo = String(new FormData(event.currentTarget).get("repo")).trim();
                    setStatus("Saving…");
                    try {
                      await api("/amp/repo", { method: "PUT", body: { thread, repo } });
                      setStatus("Saved. Reload Usage to recalculate totals.");
                    } catch (e) {
                      setStatus((e as Error).message);
                    }
                  }}
                >
                  <Input className="max-w-60" aria-label="Repository" name="repo" placeholder="owner/repository" defaultValue={result.repo ?? ""} />
                  <Button size="sm" disabled={status === "Saving…"}>
                    Save
                  </Button>
                  {status}
                </form>
              </details>
            </>
          )}
        </div>
      )}
    </div>
  );
}
