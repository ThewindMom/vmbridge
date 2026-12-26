import { useEffect, useState } from "react";
import type { AmpOrb, AmpSizes, AmpState } from "@vmbridge/contracts";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { hoursPerMonth } from "@/lib/vm-status";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Item, ItemContent, ItemTitle } from "@/components/ui/item";
import { useAction } from "@/hooks/use-action";
import { ConfirmButton } from "./Accounts.tsx";
import { api } from "./api.ts";
import { AmpLogo, ProviderLogo } from "./brand.tsx";
import { Section } from "./Page.tsx";
import { rate } from "./price.tsx";

const labels = { off: "Off", connecting: "Connecting", connected: "Connected", failed: "Not connected" };

export function Amp({ state, added, onProviders }: { state: AmpState; added: boolean; onProviders: () => void }) {
  const [token, setToken] = useState("");
  const action = useAction();
  return (
    <>
      <Section title="Amp orb provider" icon={<AmpLogo className="size-7" />} actions={<Badge variant="secondary" className={state === "connected" ? "text-success" : state === "failed" ? "text-destructive" : ""}>{labels[state]}</Badge>}>
        {!added ? (
          <div className="flex flex-col items-start gap-4">
            <p className="text-sm text-muted-foreground">Add Agent37 to run Amp threads on your own instances.</p>
            <Button onClick={onProviders}>Open Providers</Button>
          </div>
        ) : state === "off" ? (
          <form className="flex flex-col items-start gap-4" onSubmit={(event) => {
            event.preventDefault();
            void action.run(async () => {
              await api("/amp", { body: { token: token.trim() } });
              setToken("");
            });
          }}>
            <Field>
              <FieldLabel htmlFor="amp-token">Orb provider token</FieldLabel>
              <Input id="amp-token" type="password" autoComplete="off" required value={token} onChange={(event) => setToken(event.target.value)} />
              <FieldDescription>Use a separate <a href="https://ampcode.com/docs/orbs/self-hosted" target="_blank" rel="noreferrer">Amp provider</a>. Install the Amp CLI on this host and prepare the amp-orb template in Agent37 first.</FieldDescription>
            </Field>
            <Button disabled={!token.trim() || action.busy}>Connect Amp</Button>
          </form>
        ) : (
          <div className="flex flex-wrap items-center gap-3">
            <p className="min-w-48 flex-1 text-sm text-muted-foreground">{state === "failed" ? "Check the Amp CLI and provider token. Disconnect to enter a new token." : "Amp starts, pauses and deletes orbs on Agent37. VM Bridge reconnects when it restarts."}</p>
            <ConfirmButton label="Disconnect" title="Disconnect Amp?" disabled={action.busy} onConfirm={() => void action.run(() => api("/amp", { method: "DELETE" }))}>
              VM Bridge will forget the token and stop accepting jobs. Existing orbs keep billing. Delete them in Amp first if you no longer need them.
            </ConfirmButton>
          </div>
        )}
        {action.error && <FieldError>{action.error}</FieldError>}
      </Section>
      <SizePicker />
      {added && <Orbs />}
    </>
  );
}

const tiers = { default: "Default", vm: "VM", performance: "Performance" };
const dollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const monthly = (hourly: number) => dollars.format(hourly * hoursPerMonth);

function SizePicker() {
  const [catalog, setCatalog] = useState<AmpSizes>();
  const [picked, pick] = useState<string>();
  const [filter, setFilter] = useState<string>();
  const [failed, setFailed] = useState(false);
  const action = useAction();
  useEffect(() => {
    let active = true;
    void api<AmpSizes>("/amp/sizes").then((data) => { if (active) setCatalog(data); }, () => { if (active) setFailed(true); });
    return () => { active = false; };
  }, []);
  if (!catalog) return <Section title="Orb size">{failed ? <FieldError>Couldn’t load sizes. Reload the page to try again.</FieldError> : <p role="status">Loading sizes…</p>}</Section>;

  const { sizes, fallback } = catalog;
  const saved = sizes.find((size) => size.name === fallback)!;
  const selected = sizes.find((size) => size.name === picked) ?? saved;
  const tier = filter ?? saved.type;
  const delta = selected.runningHourly - saved.runningHourly;
  const columns = "grid grid-cols-[1fr_4rem_4rem] items-center gap-x-2 px-3 @lg:grid-cols-[1fr_6rem_5rem_5rem]";
  return (
    <Section title="Orb size" actions={<Badge variant="secondary">Fallback: {fallback}</Badge>}>
      <p className="text-sm text-muted-foreground">VM Bridge uses this size for new orbs only when Amp sends no type. Existing orbs keep their size.</p>
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap gap-1" role="group" aria-label="Filter sizes">
          {Object.entries({ ...tiers, all: "All" }).map(([key, label]) => (
            <Button key={key} size="sm" variant={tier === key ? "secondary" : "ghost"} aria-pressed={tier === key} disabled={action.busy} onClick={() => {
              setFilter(key);
              if (key !== "all" && key !== selected.type) pick(undefined);
              action.setError(null);
            }}>{label}</Button>
          ))}
        </div>
        <div className="@container rounded-xl border text-sm tabular-nums">
          <div className={`${columns} py-2 text-right text-xs text-muted-foreground`}>
            <span className="text-left">Size</span><span className="hidden @lg:block">Hourly</span><span>Run / mo</span><span>Sleep / mo</span>
          </div>
          <RadioGroup className="gap-0" aria-label="Fallback orb size" value={selected.name} onValueChange={pick} disabled={action.busy}>
            {sizes.filter((size) => tier === "all" || tier === size.type).map((size) => (
              <label key={size.name} className={`${columns} cursor-pointer border-t py-2.5 text-right last:rounded-b-xl hover:bg-muted/50 has-[[aria-checked=true]]:bg-accent`}>
                <span className="flex items-center gap-2.5 text-left">
                  <RadioGroupItem value={size.name} aria-label={size.name} />
                  <span className="min-w-0 break-words"><span className="font-medium">{size.name}</span>
                    <span className="block text-xs text-muted-foreground @lg:hidden">{rate(size.runningHourly)}</span>
                  </span>
                </span>
                <span className="hidden @lg:block">{rate(size.runningHourly)}</span>
                <span>{monthly(size.runningHourly)}</span><span className="text-muted-foreground">{monthly(size.asleepHourly)}</span>
                <span className="col-span-full pl-6.5 text-left text-xs text-muted-foreground">{size.cpu} vCPU · {size.memory} GB RAM · {size.disk} GB disk</span>
              </label>
            ))}
          </RadioGroup>
        </div>
        <p className="text-xs text-muted-foreground">Agent37 estimates in USD for 730 hours running or sleeping. Disk is included in both.</p>
        {selected !== saved && (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm" aria-live="polite">{selected.name} costs {monthly(Math.abs(delta))} {delta < 0 ? "less" : "more"} per month running than {fallback}.</p>
            <Button disabled={action.busy} onClick={() => void action.run(async () => {
              const next = await api<{ fallback: string }>("/amp/sizes", { method: "PUT", body: { fallback: selected.name } });
              setCatalog({ sizes, fallback: next.fallback });
            })}>Save fallback</Button>
          </div>
        )}
        {action.error && <FieldError>{action.error}</FieldError>}
      </div>
    </Section>
  );
}

function Orbs() {
  const [rows, setRows] = useState<AmpOrb[] | null>(null);
  const [error, setError] = useState(false);
  const [revision, refresh] = useState(0);
  useEffect(() => {
    let active = true;
    void api<AmpOrb[]>("/amp").then((next) => { if (active) setRows(next); }, () => { if (active) setError(true); });
    return () => { active = false; };
  }, [revision]);
  return (
    <Section title="Agent37 orbs" icon={<ProviderLogo id="agent37" className="size-6" />} actions={
      <Button variant="outline" size="sm" disabled={!rows && !error} onClick={() => { setRows(null); setError(false); refresh(revision + 1); }}>Refresh</Button>
    }>
      {error ? <FieldError>Couldn’t load orbs. Check your Agent37 connection and refresh.</FieldError> : !rows ? <p role="status">Loading orbs…</p> : !rows.length ? (
        <p className="text-sm text-muted-foreground">No orbs yet. Choose this provider in Amp when you start a thread.</p>
      ) : (
        <>
          {rows.map(({ id, orb, size, resources, status, hourly }) => (
            <Item key={id} variant="outline" className="max-sm:flex-col max-sm:items-stretch">
              <ItemContent className="min-w-0">
                <ItemTitle className="max-w-full break-all">{orb}</ItemTitle>
                <p className="text-sm text-muted-foreground">{size ?? "Unknown size"}{resources && ` · ${resources.cpu} vCPU · ${resources.memory} GB RAM · ${resources.disk} GB disk`}</p>
                <p className="text-xs text-muted-foreground">Instance {id}</p>
              </ItemContent>
              <div className="flex items-center justify-between gap-1 sm:flex-col sm:items-end">
                <Badge variant="secondary" className="capitalize">{status}</Badge>
                <span className="text-sm tabular-nums">{rate(hourly)}</span>
              </div>
            </Item>
          ))}
          <p className="text-sm text-muted-foreground">Estimated at Agent37’s standard rates. Sleeping, stopped and waking orbs only pay for disk.</p>
        </>
      )}
    </Section>
  );
}
