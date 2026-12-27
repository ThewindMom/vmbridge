import { useEffect, useState } from "react";
import type { AmpCharges, AmpModelUsage, VmUsage } from "@vmbridge/contracts";
import { Button } from "@/components/ui/button";
import { api } from "./api.ts";
import { AmpLogo } from "./brand.tsx";
import { Section } from "./Page.tsx";

const usd = (amount: number) => `$${amount.toFixed(6)}`;
const duration = (ms: number) => ms > 0 && ms < 60000 ? "<1 min" : `${Math.round(ms / 60000)} min`;

export function AmpUsage({ vms, from, to }: { vms: VmUsage[]; from: number; to: number }) {
  const [charges, setCharges] = useState<AmpCharges | string>("Checking Agent37…");
  const query = `/amp/usage?from=${from}&to=${to}`;
  useEffect(() => {
    let current = true;
    api<AmpCharges>(query).then(
      (next) => current && setCharges(next),
      (e: Error) => current && setCharges(e.message),
    );
    return () => {
      current = false;
    };
  }, [query]);

  return (
    <Section title="Amp orbs" icon={<AmpLogo />}>
      <div className="divide-y rounded-xl border text-sm">
        {vms.toSorted((a,b) => Number(a.deleted) - Number(b.deleted)).map((vm) => {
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
                  {charge ? `${usd(charge.amount)} settled · ${charge.minutes} min billed awake` : typeof charges === "string" ? "" : "No settled charge yet"}
                </div>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                <span>
                  {vm.estimate.partial ? "Estimate unavailable" : `${usd(vm.estimate.amount)} estimated`} · Observed: {duration(vm.awakeMs)} awake · {duration(vm.asleepMs)} asleep
                </span>
                {vm.ampThread && <ModelUsage query={`${query}&thread=${vm.ampThread}`} />}
              </div>
            </div>
          );
        })}
      </div>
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

function ModelUsage({ query }: { query: string }) {
  const [result, setResult] = useState<AmpModelUsage | string | null>(null);
  const loading = result === "Loading…";
  return (
    <>
      <Button
        variant="outline"
        size="sm"
        disabled={loading}
        onClick={async () => {
          setResult("Loading…");
          try {
            setResult(await api<AmpModelUsage>(query));
          } catch (e) {
            setResult((e as Error).message);
          }
        }}
      >
        {loading ? result : result ? "Refresh model usage" : "Load model usage"}
      </Button>
      {result && !loading && (
        <div role="status" className="w-full text-sm text-foreground tabular-nums">
          {typeof result === "string" ? (
            result
          ) : (
            <>
              {result.models.length > 0 && `${result.models.join(", ")} · `}
              {result.requests.toLocaleString()} requests · {(result.input + result.output).toLocaleString()} tokens ({result.input.toLocaleString()} in,{" "}
              {result.output.toLocaleString()} out) · ${result.credits.toFixed(2)} Amp credits
              {result.listPrice !== null && ` · $${result.listPrice.toFixed(2)} estimated list price`}
            </>
          )}
        </div>
      )}
    </>
  );
}
