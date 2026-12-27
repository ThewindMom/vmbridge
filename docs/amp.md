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
the connector is off. The rates are estimates at standard prices, before account discounts. The budget
includes these estimates. Disconnecting forgets the token without deleting orbs. After two minutes of
failed readiness checks, VM Bridge restarts the connector when no dispatch job is active. Failures go to
the configured notification address, at most once per failure type and orb every ten minutes.

`vmbridge amp doctor` checks template, capacity, wallet and last inventory scan. `vmbridge ls`, paired
device inventory and the Mac menu show the last observed orbs. Generic VM actions and `ls --json` remain
limited to ordinary VMs. Use Ctrl+K (Cmd+K on Mac) to find a thread by title, ID or repository.

## Lifecycle and costs

Use `vmbridge amp list` to see the orbs this integration owns in the connected account. It does not adopt
machines from another dispatcher. Keep the same Agent37 workspace connected until its orbs are deleted.
Pausing requests Agent37 sleep. A wake can cold-boot if memory restoration fails. Amp starts a fresh
bootstrap on each spawn. To change sizes use **Change Orb** in Amp. This replaces the instance rather than
resizing it in place. The provider does not support custom images.

Sleeping orbs still bill for disk. Deleting a thread or enabling Amp's **Idle Orb Cleanup** sends a delete job.
New machines and existing orbs on their next wake use a 30-minute Agent37 auto-sleep fallback with URL
auto-wake disabled. Outbound work alone does not reset it. While connected, VM Bridge sends a command to
each tracked running orb every two minutes. The command also reads the GitHub owner/name from the primary
checkout. Manual assignment in Usage takes precedence. A prolonged outage can pause active work. No
timeout deletes files. Failed fresh launches are removed before bootstrap acknowledgement; failed resumes
keep their disks. A background process ID confirms launch, not Amp connectivity.

When the monthly stop is enabled, it blocks new starts and wakes. Amp does not distinguish cleanup from
ordinary wakes. If Git saving is blocked, **Allow one over-budget wake** in Accounts → Amp authorizes
one billable wake of that instance for ten minutes. It neither starts it nor limits how long it can run.
An ordinary wake can consume the exception. Pause and deletion never need it.

The signed-in local Amp CLI checks archive status and saves daily model reports for recent activity.
If a thread later disappears, Usage labels available non-overlapping reports as potentially incomplete.
Requests are not counted as agent turns. A missing report does not mean zero spend.

In [Amp provider settings](https://ampcode.com/settings/orbs), edit the provider to register the size names
shown in **Accounts → Amp → Set up sizes and idle cleanup**. The provider's default type is independent of
the account's Default Orb. [Idle cleanup](https://ampcode.com/docs/orbs/self-hosted#idle-orb-cleanup) is
off by default. Its 3–30 day threshold also applies to old threads immediately. Amp saves eligible Git work
before idle deletion and swaps, but self-hosted orbs lose ignored files and non-repository data, including
`.amp/in/orb-backup/`. Archiving pauses the machine; it does not delete the disk.

## Review and recovery

While the provider runs, VM Bridge compares Agent37 with its local `amp.sqlite` journal at startup and
every two minutes. Refresh the Amp tab to see the last scan and recent events. A missing local record can
mean an orb predates the journal. Check the thread and instance ID before acting. The scan cannot tell
whether a thread still exists in Amp. It never deletes machines based on inactivity or an inventory mismatch.
Only an Amp delete job or a failed fresh launch can start retries. The connector retries up to five times for the original instance
after rechecking ownership. A new spawn or pause cancels the pending deletion. Keep one provider per data
directory and Agent37 workspace. Keep the journal when moving the controller.

Each journal owns a unique controller label. Legacy labels require a matching local machine record or
explicit adoption. Rotate keys only within the same Agent37 account: the replacement must see all tracked
machines and private copies. A missing machine remains in estimates until reviewed or explicitly deleted.

`vmbridge backup` includes the journal. Protect the archive like a credential. To recover a **missing**
journal, stop VM Bridge and any foreground provider, verify that the original controller is offline and
extract `amp.sqlite` to a separate private directory. With the correct Agent37 account already configured,
run `vmbridge amp recover-journal /path/to/amp.sqlite`. It refuses to overwrite a journal or accept a
machine or snapshot identity mismatch. It clears outstanding jobs, deletion retries, retention, one-time
wakes and recovery selections. Restart VM Bridge, run `vmbridge amp doctor`, review newer machines and
reconfigure retention. Never run two copies of the same controller. To import only missing closed usage,
model reports and attribution into an existing journal, use `vmbridge amp restore-history /path/to/amp.sqlite`.
Neither operation restores the main fleet database or changes provider resources.

**Project snapshots** are off by default. Enable them only if everyone who can use the project snapshot
may read the entire setup disk, including credentials. When Amp requests a snapshot on pause, VM Bridge
sleeps the instance and saves a private Agent37 filesystem template. New orbs reuse it only for the same
Amp snapshot ID and size. A missing or incompatible copy falls back to the base template. Normal wakes use
the original disk. Snapshots do not preserve processes.

Before deleting or swapping an orb, **Save recovery copy** captures its current filesystem separately.
Flush databases first and wait for **ready**. To recover, create a separate instance in Agent37 from the
listed recovery template with its original runtime, region and disk size, then copy out the files you need.
VM Bridge never automatically shares recovery copies with new threads.

[Agent37 charges $0.08 per GB per month](https://www.agent37.com/docs/agents-api/instances/snapshot)
for stored copies. A funded wallet is required. Disabling snapshots, deleting a thread or clearing Amp's
snapshot cache does not remove Agent37 templates. Use **Remove** under **Stored copies** to stop storage
charges. Removing a copy is permanent and does not remove instances already created from it.
