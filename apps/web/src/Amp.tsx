import { useEffect, useState } from "react";
import type { AmpHealth, AmpLifecycle, AmpOrb, AmpSizes, AmpState } from "@vmbridge/contracts";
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
  const [health,setHealth]=useState<AmpHealth|null>();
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
      <SizePicker health={added ? health : undefined} />
      {added && <Orbs health={health} setHealth={setHealth} />}
    </>
  );
}

const tiers = { default: "Default", vm: "VM", performance: "Performance" };
const dollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const monthly = (hourly: number) => dollars.format(hourly * hoursPerMonth);

function SizePicker({health}:{health?:AmpHealth|null}) {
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
      {health && <p className="text-sm" role="status">{Math.max(0,health.limit-health.used)} GB available · {health.instances} of {health.instanceLimit} instances in use.
        {!health.templateReady && ' Check the amp-orb template and entrypoint.'}
        {health.instances>=health.instanceLimit && ' Instance limit reached.'}
        {health.pastDue && ' Payment overdue.'}</p>}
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
                <span className="col-span-full pl-6.5 text-left text-xs text-muted-foreground">{size.cpu} vCPU · {size.memory} GB RAM · {size.disk} GB disk
                  {health && size.memory>health.limit-health.used && <span className="text-destructive"> · {size.memory>health.limit?'Above account limit':'Not enough free RAM'}</span>}
                </span>
              </label>
            ))}
          </RadioGroup>
        </div>
        <p className="text-xs text-muted-foreground">Agent37 estimates in USD for 730 hours running or sleeping. Disk is included in both.</p>
        <details className="text-sm">
          <summary className="cursor-pointer font-medium">Set up sizes and idle cleanup in Amp</summary>
          <p className="mt-2 text-muted-foreground">In <a className="underline" href="https://ampcode.com/settings/orbs" target="_blank" rel="noreferrer">Amp settings</a>, edit this provider. Add these names under Orb types and choose a default type. Leave Default Orb unchanged.</p>
          <p className="my-2 select-all font-mono text-xs leading-5">{sizes.map(({ name }) => <span key={name} className="inline-block pr-2">{name} </span>)}</p>
          <p className="text-muted-foreground">Idle Orb Cleanup is optional (3–30 days). Seven days also applies to orbs already idle that long. Save non-Git files first. Archiving alone only pauses an orb.</p>
        </details>
        {selected !== saved && (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm" aria-live="polite">{selected.name} costs {monthly(Math.abs(delta))} {delta < 0 ? "less" : "more"} per month running than {fallback}.</p>
            <Button disabled={action.busy || (!!health && selected.memory>health.limit)} onClick={() => void action.run(async () => {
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

function Orbs({health,setHealth}:{health?:AmpHealth|null;setHealth:(health:AmpHealth|null)=>void}) {
  const [rows, setRows] = useState<AmpOrb[] | null>(null);
  const [report, setReport] = useState<AmpLifecycle | null>();
  const action = useAction();
  const change = (method: string, body: object) =>
    void action.run(async () => {
      setReport(await api<AmpLifecycle>("/amp/lifecycle", { method, body }));
      refresh(value=>value+1);
    });
  const [error, setError] = useState(false);
  const [revision, refresh] = useState(0);
  useEffect(() => {
    let active = true;
    void api<AmpHealth>("/amp/health").then(
      (data) => active && setHealth(data),
      () => active && setHealth(null),
    );
    void api<AmpOrb[]>("/amp").then(
      (next) => {
        if (active) setRows(next);
      },
      () => {
        if (active) setError(true);
      },
    );
    void api<AmpLifecycle>("/amp/lifecycle").then(
      (next) => {
        if (active) setReport(next);
      },
      () => {
        if (active) setReport(null);
      },
    );
    return () => {
      active = false;
    };
  }, [revision]);
  return (
    <>
      <Section
        title="Agent37 orbs"
        icon={<ProviderLogo id="agent37" className="size-6" />}
        actions={
          <Button
            variant="outline"
            size="sm"
            disabled={action.busy || (!rows && !error)}
            onClick={() => {
              setRows(null);
              setError(false);
              refresh(revision + 1);
            }}
          >
            Refresh
          </Button>
        }
      >
        {health ? (
          <p className="text-sm tabular-nums">
            Agent37 balance: {dollars.format(health.balance)} · {health.used} of {health.limit} GB RAM in use across the account
            {health.pastDue && " · Payment overdue"}
          </p>
        ) : (
          health === null && <FieldError>Account capacity unavailable.</FieldError>
        )}
        {error ? (
          <FieldError>Couldn’t load orbs. Check your Agent37 connection and refresh.</FieldError>
        ) : !rows ? (
          <p role="status">Loading orbs…</p>
        ) : !rows.length ? (
          <p className="text-sm text-muted-foreground">No orbs yet. Choose this provider in Amp when you start a thread.</p>
        ) : (
          <>
            {rows.map(({ id, orb, size, resources, status, hourly,wakeUntil,archived,coldBoot }) => (
              <Item key={id} variant="outline" className="max-sm:flex-col max-sm:items-stretch">
                <ItemContent className="min-w-0">
                  <ItemTitle className="max-w-full break-all">{orb}</ItemTitle>
                  <p className="text-sm text-muted-foreground">
                    {size ?? "Unknown size"}
                    {resources && ` · ${resources.cpu} vCPU · ${resources.memory} GB RAM · ${resources.disk} GB disk`}
                  </p>
                  <p className="text-xs text-muted-foreground">Instance {id}{archived && ' · Archived'}{coldBoot && ' · Cold boot recorded'}</p>
                  {['sleeping','stopped'].includes(status) && (wakeUntil && wakeUntil>Date.now() ?
                    <Button className="self-start" size="sm" variant="outline" disabled={action.busy} onClick={()=>change('POST',{operation:'cancelWake',id})}>Cancel wake exception · expires {new Date(wakeUntil).toLocaleTimeString()}</Button> :
                    <ConfirmButton className="self-start text-foreground" label="Allow one over-budget wake" title="Allow a billable wake?" disabled={action.busy} onConfirm={()=>change('POST',{operation:'allowWake',id})}>
                      <span className="text-foreground">For 10 minutes, the next over-budget wake of {id} can run. Amp may use it to save Git work before cleanup. An ordinary resume can also use it. This does not start the machine.</span>
                    </ConfirmButton>)}
                  {report && ["running", "sleeping", "stopped"].includes(status) && (
                    <ConfirmButton
                      className="self-start text-foreground"
                      label="Save recovery copy"
                      title={`Save a copy of ${id}?`}
                      disabled={action.busy}
                      onConfirm={() => change("POST", { id })}
                    >
                      Agent37 stores the entire filesystem, including credentials and ignored files, for $0.08 per GB per month until you delete the
                      template. You can select it for the next fresh instance of this orb.
                    </ConfirmButton>
                  )}
                </ItemContent>
                <div className="flex items-center justify-between gap-1 sm:flex-col sm:items-end">
                  <Badge variant="secondary" className="capitalize">
                    {status}
                  </Badge>
                  <span className="text-sm tabular-nums">{rate(hourly)}</span>
                </div>
              </Item>
            ))}
            <p className="text-sm text-muted-foreground">Estimated at Agent37’s standard rates. Sleeping, stopped and waking orbs only pay for disk.</p>
          </>
        )}
        {action.error && <FieldError>{action.error}</FieldError>}
      </Section>
      {report ? (
        <>
          <Section title="Lifecycle" actions={<Badge variant="secondary">{report.review.length} to review</Badge>}>
            {report.failed && <FieldError>Last check failed. The records below may be out of date.</FieldError>}
            <p className="text-sm text-muted-foreground">
              {report.checked ? `Last checked ${new Date(report.checked).toLocaleString()}.` : "No inventory check yet."} The connector checks every two
              minutes. It only retries deletions requested by Amp.
            </p>
            <Button variant="outline" className="self-start" size="sm" disabled={action.busy} onClick={() => change("POST", { operation: "scan" })}>
              Run lifecycle check
            </Button>
            {report.timings?.map((t) => (
              <p className="text-xs tabular-nums" key={t.operation}>
                {t.operation} · {t.ms} ms average across {t.count} operations
              </p>
            ))}
            {report.review.map(({ id, orb, reason }) => (
              <Item key={id} variant="outline">
                <ItemContent className="min-w-0">
                  <ItemTitle>{reason}</ItemTitle>
                  <p className="break-all text-xs text-muted-foreground">
                    {orb} · {id}
                  </p>
                </ItemContent>
                {reason === "Missing from Agent37" ? (
                  <ConfirmButton
                    label="Forget"
                    title="Forget missing machine?"
                    disabled={action.busy}
                    onConfirm={() => change("POST", { operation: "forget", id })}
                  >
                    Keep usage history and remove only the missing local record for {id}.
                  </ConfirmButton>
                ) : reason === "No local dispatch record" ? (
                  <ConfirmButton label="Adopt" title="Track this orb?" disabled={action.busy} onConfirm={() => change("POST", { operation: "adopt", id })}>
                    Track {id} locally after checking its Amp ownership again.
                  </ConfirmButton>
                ) : (
                  reason.startsWith("Delete ") && (
                    <ConfirmButton
                      label="Retry delete"
                      title="Retry Amp deletion?"
                      disabled={action.busy}
                      onConfirm={() => change("POST", { operation: "retry", id })}
                    >
                      This retries permanent deletion of {id} only if Amp still requests it.
                    </ConfirmButton>
                  )
                )}
              </Item>
            ))}
            {!!report.events.length && (
              <details className="text-sm">
                <summary className="cursor-pointer font-medium">Recent events</summary>
                <ol className="mt-2 max-h-72 divide-y overflow-auto">
                  {report.events.map(({ at, orb, id, action }, i) => (
                    <li className="py-2" key={i}>
                      <div className="flex flex-wrap items-center justify-between gap-1">
                        <span>{action}</span>
                        <time className="text-xs text-muted-foreground">{new Date(at).toLocaleString()}</time>
                      </div>
                      <p className="break-all text-xs text-muted-foreground">
                        {orb}
                        {id && ` · ${id}`}
                      </p>
                    </li>
                  ))}
                </ol>
              </details>
            )}
          </Section>
          <Section title="Project snapshots" actions={<Badge variant="secondary">{report.snapshots ? "On" : "Off"}</Badge>}>
            <p className="text-sm text-muted-foreground">
              Reuse prepared files for new orbs of the same size when Amp requests a snapshot. Agent37 charges $0.08 per GB per month until you delete each
              copy.
            </p>
            {report.snapshots ? (
              <Button className="self-start" size="sm" variant="outline" disabled={action.busy} onClick={() => change("PUT", { snapshots: false })}>
                Turn off snapshots
              </Button>
            ) : (
              <ConfirmButton
                className="self-start text-foreground"
                label="Enable snapshots"
                title="Save project files on Agent37?"
                disabled={action.busy}
                onConfirm={() => change("PUT", { snapshots: true })}
              >
                Each snapshot includes the whole disk, including setup credentials. Other threads using this project snapshot can read those files. Turning
                this off leaves stored copies billable.
              </ConfirmButton>
            )}
            {report.retention && (
              <details className="text-sm">
                <summary className="cursor-pointer font-medium">
                  Automatic cleanup · {Object.values(report.retention).some(Boolean) ? "On" : "Off"}
                </summary>
                <p className="my-3 text-muted-foreground">
                  Keep the newest project snapshots within all limits. Zero disables a limit. Recovery copies are never removed automatically.
                </p>
                <form
                  key={JSON.stringify(report.retention)}
                  className="flex flex-wrap items-end gap-3"
                  onSubmit={(event) => {
                    event.preventDefault();
                    const data = new FormData(event.currentTarget);
                    if (window.confirm("Save limits? The next check permanently deletes project snapshots over these limits."))
                      change("PUT", { days: Number(data.get("days")), count: Number(data.get("count")), usd: Number(data.get("usd")) });
                  }}
                >
                  {(["days", "count", "usd"] as const).map((key, i) => (
                    <label className="w-32 text-xs" key={key}>
                      {["Max age (days)", "Max copies", "Max USD/month"][i]}
                      <Input
                        className="mt-1"
                        name={key}
                        required
                        type="number"
                        min="0"
                        step={key === "usd" ? "0.01" : "1"}
                        defaultValue={report.retention![key]}
                      />
                    </label>
                  ))}
                  <Button disabled={action.busy}>Save limits</Button>
                </form>
              </details>
            )}
            {report.copies.length > 0 && (
              <div className="divide-y text-sm">
                <h3 className="pb-2 font-medium">Stored copies</h3>
                {report.copies.map(({ name, kind, orb, status, bytes, armed }) => (
                  <div key={name} className="flex flex-wrap items-center gap-2 py-3">
                    <div className="min-w-48 flex-1 break-all">
                      <p className="capitalize">
                        {kind} · {status}
                        {bytes !== null && (
                          <span className="normal-case">
                            {" "}
                            · {(bytes / 2 ** 30).toFixed(2)} GB · {dollars.format((bytes / 2 ** 30) * 0.08)}/mo
                          </span>
                        )}
                      </p>
                      <p className="text-xs text-muted-foreground">
                        {orb}
                        <br />
                        {name}
                      </p>
                    </div>
                    {armed ? (
                      <Button variant="outline" disabled={action.busy} onClick={() => change("POST", { operation: "cancel", name })}>
                        Cancel recovery
                      </Button>
                    ) : (
                      kind === "recovery" &&
                      status === "ready" && (
                        <ConfirmButton
                          label="Restore on next creation"
                          title="Use this filesystem?"
                          disabled={action.busy}
                          onConfirm={() => change("POST", { operation: "restore", name })}
                        >
                          Only a new instance with the same orb ID will use this copy, including stored credentials. This replaces any previous selection.
                          Waking an existing instance won’t restore it.
                        </ConfirmButton>
                      )
                    )}
                    <ConfirmButton
                      label="Remove"
                      title={`Remove this ${kind} copy?`}
                      disabled={action.busy || !!armed || status === "unexpected template"}
                      onConfirm={() => change("DELETE", { name })}
                    >
                      This permanently removes the Agent37 template {name}. Existing machines keep their files.
                    </ConfirmButton>
                  </div>
                ))}
              </div>
            )}
          </Section>
        </>
      ) : (
        report === null && <FieldError>Lifecycle records unavailable. Refresh to try again.</FieldError>
      )}
    </>
  );
}
