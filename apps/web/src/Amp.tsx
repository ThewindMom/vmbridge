import { useEffect, useState } from "react";
import type { AmpOrb, AmpState } from "@vmbridge/contracts";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Item, ItemContent, ItemTitle } from "@/components/ui/item";
import { useAction } from "@/hooks/use-action";
import { ConfirmButton } from "./Accounts.tsx";
import { api } from "./api.ts";
import { ProviderLogo } from "./brand.tsx";
import { Section } from "./Page.tsx";
import { rate } from "./price.tsx";

const labels = { off: "Off", connecting: "Connecting", connected: "Connected", failed: "Not connected" };

export function Amp({ state, added, onProviders }: { state: AmpState; added: boolean; onProviders: () => void }) {
  const [token, setToken] = useState("");
  const action = useAction();
  return (
    <>
      <Section title="Amp orb provider" actions={<Badge variant="secondary" className={state === "connected" ? "text-success" : state === "failed" ? "text-destructive" : ""}>{labels[state]}</Badge>}>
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
      {added && <Orbs />}
    </>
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
