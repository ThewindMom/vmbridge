# Amp orbs on Agent37 (experimental)

`vmbridge amp` runs the official [Amp orb provider](https://ampcode.com/docs/orbs/self-hosted) in the foreground.
Amp decides when to spawn, pause and delete. VM Bridge handles each job using its saved Agent37 account.
This CLI integration does not start the dashboard or add orbs to the Capy or T3 fleets.

## Before starting

1. On a Unix host, install the Amp CLI and connect Agent37 in VM Bridge. Use a separate `VMBRIDGE_HOME`
   for a development installation. The command reads its database and encryption key without modifying them.
2. Register a private Agent37 template named `amp-orb` with image
   `us-central1-docker.pkg.dev/amp-prod-0/amp-orb/amp-orb:latest` and entrypoint `["sleep", "infinity"]`.
   VM Bridge checks and pins the template revision on create. Instances run in the US with the billed disk
   at `/mnt/agent37-data`, leaving the image's `/home/user` visible.
3. Register a separate Amp provider using the Amp CLI. Do not reuse a token from a running provider.
   Amp reads its own saved token. No change to the default provider is required.
4. Run `vmbridge amp sizes` and add the desired names under **Orb types** in that provider's settings.
   When the provider has no types, new orbs use the fallback saved in **Accounts → Amp**, initially `small`.
   Compare hourly and monthly rates there before saving. Amp's configured types (including its default)
   take precedence, and waking an existing instance keeps its original size. Memory and disk are in GB. Check your account's
   [memory limit and rates](https://www.agent37.com/docs/agents-api/billing) before picking a size.
5. Run `vmbridge amp` and select that provider in a new thread. From a checkout use
   `bun apps/cli/src/index.ts amp` instead. Amp invokes `vmbridge amp dispatch` through a temporary script.

## Run from Accounts instead

On the local server, **Accounts → Amp** can run the provider instead of the foreground command in step 5.
Use a dedicated orb provider token, not an Amp API key. VM Bridge encrypts it with the other saved secrets
and starts the connector on subsequent launches. The Amp CLI must be on the server's PATH. Do not run
two connectors with the same token. Cloudflare Workers cannot run the CLI.

**Connected** means the local CLI's `/readyz` endpoint reports a connection to Amp. It does not verify the
template or guarantee that an orb will boot. **Refresh** lists VM Bridge's Amp orbs in Agent37, even when
the connector is off. The rates are estimates at standard prices, before account discounts. This inventory
is separate from VM Bridge's managed fleet and budget. Disconnecting forgets the token without deleting orbs.

## Lifecycle and costs

Use `vmbridge amp list` to see the orbs this integration owns in the connected account. It does not adopt
machines from another dispatcher. Keep the same Agent37 workspace connected until its orbs are deleted.
Pausing requests Agent37 sleep. A wake can cold-boot if memory restoration fails. Amp starts a fresh
bootstrap on each spawn. Project snapshots, custom images and in-place size changes are not supported.

Sleeping orbs still bill for disk. Deleting a thread or enabling Amp's **Idle Orb Cleanup** sends a delete job.
Stopping the connector does not remove or pause instances. If setup fails after provisioning, check the list
and the Agent37 dashboard for billable instances. A background process ID confirms launch, not Amp connectivity.
