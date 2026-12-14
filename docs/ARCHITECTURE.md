# Architecture

## Purpose

Cyboflow is a macOS desktop app that orchestrates Claude Code as a multi-agent workflow runner.
It is **self-contained**: the five user-facing flows — **Launch** (interviews a brand-new project
into a brief, an idea set, and first epics/tasks), **Planner**, **Sprint**,
**Compound** (mines merged runs for durable learnings, launched from the Insights view), and
**Ship** (planner + sprint end to end) — and their prompt bodies ship inside the app source
(`main/src/orchestrator/workflows/`). There is **no
runtime dependency on the SoloFlow plugin cache** (`~/.claude/plugins/cache/soloflow/...`). The
app spawns Claude Code in an isolated git worktree per run, streams and parses its structured
output, and concentrates everything that needs human attention — tool-use approvals, agent
findings, human-gate decisions, and manual tasks — into a single workspace-scoped **review
queue**. That review queue, backed by a DB-canonical `review_items` inbox, is the product
differentiator.

Launch, Planner, Sprint, and Ship write the app's own DB-canonical **3-table entity model** (`ideas` /
`epics` / `tasks`) via the `cyboflow_*` MCP tools — never `.soloflow/IDEA-NNN.md` or
`TASK-NNN.md` files. All entities share a single 5-stage board (see "Data Model"). The
`__quick__` sentinel flow remains an internal, picker-hidden lightweight path.

This codebase is forked from `stravu/crystal` at tag `0.3.5` (commit `1e18e0b`). Crystal
branding, IPC transport, and Crystal-specific features are being progressively replaced. See
`docs/cyboflow_system_design.md` for the full product spec and cut decisions. `compound` and
`ship` were rebuilt natively (`compound.md`, `ship.md`); only the `prune` SoloFlow flow remains
dropped, its prose preserved under `docs/workflows-future/` for a future rebuild.

## Entry Points

- **`main/src/index.ts`** — Electron main process bootstrap; registers IPC handlers, starts
  the orchestrator services, opens the BrowserWindow.
- **`main/src/preload.ts`** — Electron preload script; exposes the IPC bridge to the renderer
  via `contextBridge`.
- **`frontend/src/main.tsx`** — React renderer bootstrap; mounts `<App />`.
- **`frontend/src/App.tsx`** — Root React component; top-level routing and layout.

## Top-Level Layout

- **`main/`** — Electron main process (Node.js). All orchestration, database writes, PTY session
  management, git operations, and IPC handlers live here.
- **`frontend/`** — React renderer (Vite + Tailwind). UI panels, Zustand stores, and frontend
  utilities. Never touches the database or filesystem directly.
- **`shared/`** — TypeScript types shared between `main/` and `frontend/`. The contract layer.
- **`docs/`** — Product spec, research package, reference designs, archived plans.
- **`tests/`** — Playwright E2E tests run against a live Electron instance.
- **`scripts/`** — Build tooling: `inject-build-info.js`, `configure-build.js`.
- **`build/`** — Electron Builder config files: `afterSign.js`, `entitlements.mac.plist`.

## Major Components / Layers

### Orchestrator (`main/src/orchestrator/`)

`Orchestrator` (`main/src/orchestrator/Orchestrator.ts`) is the single lifecycle entry
point for the cyboflow main process. It is constructed via constructor injection. The
dependency bag (`OrchestratorDeps` in `main/src/orchestrator/types.ts`) has three required
collaborators and four optional narrow interfaces:

- **`db: DatabaseLike`** — narrow interface over better-sqlite3; no concrete import.
- **`logger: LoggerLike`** — structured log surface (info/warn/error/debug).
- **`runQueues: RunQueueRegistry`** — per-run mutation queue; `drainAll()` is awaited in `stop()`.
- **`claudeManager?: ClaudeManagerLike`** *(optional)* — narrow `hasActiveRunForId(runId)` interface used by `StuckDetector` to classify `orphan_pty` reasons. When omitted, that classification is effectively disabled.
- **`applyReviewItem?`** *(optional)* — the review-item write chokepoint, used at orchestrator
  start to drain legacy idle-session review items. When omitted, that one-time drain is skipped.
- **`omp?: OmpControlPlaneAdapter`** *(optional)* — read-only OMP fleet adapter; when omitted,
  the orchestrator layer has no OMP awareness.
- **`stuckEvents?: StuckEventSink`** *(optional)* — sink for `runs:stuck` notifications forwarded
  to the renderer; when omitted the detector still writes the DB and emits telemetry, only the
  renderer push is skipped.

There is no `permissionServer` dependency: the `stale_socket` `StuckReason` rung it would have
backed was examined and deliberately **retired** on 2026-08-21 rather than left disabled — the
condition it hunts for cannot survive to be observed (see the "RETIRED RUNG" note on
`StuckReason` in `stuckDetector.ts`). The concrete socket bridge itself is live as
`OrchSocketServer` (the orchestrator-side half of the Cyboflow MCP IPC link, wired in `index.ts`).

`start()` is idempotent; `stop()` drains all run queues before resolving.

**Event bus decision (SPRINT-006):** No shared `eventBus: EventEmitter` exists on
`OrchestratorDeps`. Cross-component events (e.g., `runs:stuck` from `StuckDetector`) use
per-component `EventEmitter` instances created internally by each producer — not a
top-level shared bus. Future `ApprovalRouter → renderer` notifications follow the same
per-producer pattern: each component owns its emitter and callers subscribe directly.

Standalone-typecheck invariant: the entire `main/src/orchestrator/` subtree must compile
without transitive imports from `electron`, `better-sqlite3`, or any service in
`main/src/services/*`. This keeps the orchestrator extractable to a standalone Node process
for the team-tier v2 target (ROADMAP-001 §6.3).

**Injected collaborators.** When orchestrator/tRPC code needs a `services/*` collaborator, its
shape is declared as a structural mirror under `main/src/orchestrator/trpc/contracts/*` (e.g.
`sessionOps.ts`, `effectiveAgents.ts`), the concrete implementation is bound once in
`main/src/index.ts` onto `ContextDeps` (`trpc/context.ts`), and procedures read it off `ctx`
with a PRECONDITION_FAILED guard when unwired. Example: `runs.getStepModels`
(`orchestrator/runStepModels.ts`, the per-step model rail) receives
`ctx.resolveRunEffectiveAgents` + `ctx.stepModelGates`, and reduces each step through
`orchestrator/stepSpawnTarget.ts` — the same pure function the programmatic spawn seam uses —
so the rail reports what actually spawns.

**Frozen exemptions.** `standaloneInvariant.test.ts` holds the exact set of files still allowed
to import `electron` or a `services/*` value at value position — a list that may shrink but not
grow (a stale entry fails the test). `runEventBridge.ts` is NOT on it: its former
`services/streamParser` import relocated to `shared/streamParser` (alongside `encodeCwd`,
`modelContext`, and `agentProviderGuard`), clearing that exemption entirely. The three still
frozen:

- **`trpc/ipcAdapter.ts`** — the Electron host adapter binding the orchestrator tRPC router to
  `BrowserWindow` IPC; a standalone service substitutes a different transport adapter rather
  than extracting this one.
- **`mcpServer/scriptPath.ts`** — needs `app.isPackaged`, and is consumed BY services
  (`claudeCodeManager`, `interactiveClaudeManager`, `mcpOrphanTripwire`) at no-arg call sites, so
  the dependency runs the other way and injection would thread through five chains.
- **`verify/codexVerificationAgentQuery.ts`** — runtime use of the Codex app-server schema
  helper and usage observer; the Codex provider surface lives entirely under
  `services/panels/codex`.

Do NOT add value imports from `services/*` to any other file under `orchestrator/**` without
extending this list.

#### Entity write chokepoints (single-writer-via-orchestrator)

Four single-table write chokepoints own ALL mutations to their table — nothing UPDATEs
`ideas`/`epics`/`tasks`/`review_items`/`artifacts`/`idea_components` directly. Each keys a
per-PROJECT `p-queue({concurrency: 1})`, mutates + appends an `entity_events` delta inside one
transaction, and emits its changed-event AFTER commit, upholding the standalone-typecheck
invariant (`DatabaseLike` injected, no `electron` / `better-sqlite3` / `services/*` imports); the
queue/transaction/emit mechanics are canonical in `docs/CODE-PATTERNS.md` → "Entity-aware write
chokepoint" — this section frames only what each one owns:

- **`taskChangeRouter.ts` (`TaskChangeRouter.applyChange`)** — the 3-table entity model
  (`ideas`/`epics`/`tasks`). Entity-aware (table identity is the discriminator, resolved by id
  lookup when the caller omits it); lineage (`parent_epic_id`, `originating_idea_id`) is
  FK-enforced and cycle-checked. See "Off-board buckets" below for the `decomposed_at`/
  `approved_at` visibility stamps this chokepoint also owns.
- **`reviewItemRouter.ts` (`ReviewItemRouter.applyReviewItem`)** — `review_items`. The sanctioned
  exception is the folded run-pause co-write in `reviewItemListing.ts`: approval/question/
  human-gate code writes the review item synchronously inside the same transaction as the legacy
  gate row, so both commit or roll back together, still emitting through the same
  `entity_events`/`emitReviewItemChangedById` contract. `promote-to-task` is a two-chokepoint
  operation (resolves here AND mints a task via `TaskChangeRouter`), orchestrated in the
  `reviewItems` tRPC router.
- **`artifactRouter.ts` (`ArtifactRouter.apply`)** — the run-scoped `artifacts` table (migration
  035); see "Run artifacts" below.
- **`ideaComponentRouter.ts` (`IdeaComponentRouter.applyChange`)** — the `idea_components` ledger
  (migration 101) tracking each idea's idea-spec/prototype/architecture/epics/stories progress.

#### Programmatic plane: direct step dispatch

A programmatic step turn runs its role DIRECTLY by default: the turn is the `cyboflow-<key>` role,
not a dispatcher that delegates to it (`programmatic/stepDispatch.ts`). `SpawnStepRunner` resolves
the role's effective system prompt (the same `resolveRunEffectiveAgents` layering as the agent
overlay) and sends it, followed by a host addendum, as the spawn's `systemPromptAppend` — Claude's
`systemPrompt.append`, Codex's thread `developerInstructions`. `composeStepPrompt` then says "do the
work yourself" instead of "delegate", and the Codex runtime adapter switches to a direct-step
envelope that forbids `spawn_agent` for the step's work. A direct Claude turn is also denied the
`Task`, `Agent` and `Workflow` tools; Codex cannot remove `spawn_agent`, so there the rule is prompt-only.

A step stays delegated when it spawns on OMP or pi, when its role has no resolvable prompt, for
`verify-setup/prove` (its contract already runs in-turn and the read-only role would contradict it),
and for any `address-review` step (its fix → full suite → re-delegate loop is written for two
agents). `CYBOFLOW_DISABLE_DIRECT_STEPS=1` reverts every step to delegated. Each step logs its
dispatch (and, when delegated, why). The orchestrated plane is unaffected. Known gaps: dispatch mode
is not yet stored per invocation, and Insights still undercounts delegated Codex steps (child-thread
usage is dropped — `docs/proposals/codex-workflow-efficiency.md` Increment 1), so a step that moves
to direct can appear to use MORE Codex tokens than it did delegated.

#### Programmatic plane: systemic pauses and run-scoped agent-target overrides

A programmatic step that dies on a usage/session/rate limit parks the run behind a blocking
`gate:systemic-pause:<stepId>` decision item (`programmatic/systemicPauseGate.ts`, wired by
`systemicPauseGateWiring.ts`) whose `DecisionPayload` (gate `'systemic-pause'`) names what was
blocked: the agent keys, the provider/runtime the failed spawn ran on, whether a fan-out is parked,
and the `origin`. The pause card offers **Retry now** (a plain resolve), **Switch runtime & retry**,
and **Stop waiting** (a dismiss; a `reject` outcome on this source is mapped to a dismiss by
`resolveReviewItemHandler.ts` in both composition roots, because the gate reads any resolve as a
retry). The switch (`switchRunAgentsHandler.ts`, tRPC `runs.switchPausedStepAgents`) validates the
target, its provider's Settings toggle, and its readiness (installed and signed in) BEFORE its one
write, then resolves the pause; switch and revert are serialized per run, so an overlapping second
switch runs after the first resolved the pause and refuses (`item_not_pending`) instead of
last-write-winning the column. That write goes to `workflow_runs.agent_target_overrides_json`
(migration 144): an explicitly MUTABLE operator directive, unlike the launch stamps, and the
highest-precedence target layer of `resolveRunEffectiveAgents`. The layers run builtin →
project `agent_overrides` → the frozen spec's `agentConfigs` → variant deltas → run overrides, with
prompt addenda appended last. It therefore binds on the very next spawn and also re-targets the
visual verifier; `visual-verify` is skipped when the target provider has no verify runtime (only
Claude and Codex have one). A fan-out retry replays every parked lane from inner step 0, so a
fan-out pause covers EVERY inner-chain agent and offers no step-only scope. The run page's override
chip reverts via `runs.clearRunAgentTargets`, which takes effect at the next spawn. The per-step model
rail on the workflow canvas (`runs.getStepModels`, resolved through the same effective-agent layering)
is fetched once per run, so a switch and a revert each bump a renderer-side per-run counter
(`frontend/src/stores/runAgentTargetsStore.ts`) that the run pane and the chip re-fetch on; the step
cards flip to the switched runtime/model without a main-process subscription, since those two
mutations are the layer's only writers. While parked, the run row stays 'running'; the canvases
read the pending pause item (`frontend/src/utils/systemicPause.ts`) and render that step's card as
PAUSED (amber) with the paused pill, and the landing home's "Needs your input" row for the item
offers the same Retry now / Switch & retry… (opens the session) / Stop waiting trio. Two Claude-only
surfaces are NOT moved by a switch: the lane-triage consult and the run monitor both run on the
run's supervisor. An `origin: 'triage'` pause says so, offers no switch (the handler refuses one with
`origin_triage`), and a monitor "switch agents" chat action was deferred because it could not
execute under a Claude limit. Known gaps: run close-out kills only the
launch-stamped provider's manager after a mid-run provider flip (pre-existing with per-step mixing),
and Insights and A/B buckets still key on the launch stamps, not on the agents that actually ran. Dev lever for smoking the whole path without burning a real limit:
`CYBOFLOW_FAKE_SYSTEMIC_STEP=<stepId>` (optionally `CYBOFLOW_FAKE_SYSTEMIC_ERROR=<text>`) makes
`spawnStepRunner.ts` fail that step's CLAUDE spawn with a fake epoch-suffixed usage-limit error
instead of spawning (the text still goes through the real classifier); a step switched onto
another provider spawns for real, which is what proves the switch. Live-smoked 2026-09-23 on a
fresh data dir: pause → switch (provider and step scope) → resume on Codex, revert, Retry now,
Stop waiting.

#### Visual verification (`main/src/orchestrator/verify/`)

`VerificationScheduler` (`verificationScheduler.ts`) is the DB-backed
`verification_requests` queue + `ResourceLeasePool` + drain loop a sprint/ship
lane's `visual-verify` step fires into (fire-and-continue MCP seam,
`cyboflow_request_verification`) and never blocks on. Since the
verification-agent redesign (`docs/proposals/verification-agent-redesign.md`)
the DEFAULT v1 engine dispatches every request to `VerificationAgentRunner`
(`verificationAgentRunner.ts`): `task-verify` composes a `VerificationTaskV1`
(build/serve commands + behaviors to check) on PASS, the scheduler provisions a
temporary `git worktree` at a recorded snapshot sha, deploys the
workflow-defined `visual-verify` Claude agent into it (Bash/Read/Grep/Glob
only, zero MCP servers, hermetic SDK settings), and the agent builds, serves,
drives the UI through a bundled Playwright-backed driver CLI
(`verify/driver/`), and returns a structured `VerificationReportV1` judged
against its own screenshots. `verdictDelivery.ts` merges the report into the
run's `screenshots` artifact (`ArtifactRouter`), advances or loops back the
sprint lane (`mergeGateLaneAdvance.ts`), and raises/supersedes a
`review_items` finding carrying the real failure evidence.

Dispatch keys on `isAgentEngineRequest`: the REQUEST row's own
`chain_json === '["agent"]'` first, falling back to the per-run stamp
(`workflow_runs.verify_chain=['agent']`) — never a live flag, so an in-flight
run always finishes on the engine it started on. A flow run's request writes
`chain_json` `'[]'`, so its dispatch reads the run stamp.
The ONE exception is the `__quick__` chat sentinel: it is minted once on the
session's first chat turn and `verify_chain` has no UPDATE path (see the
header on `visualVerificationResolver.ts`), so a quick run's posture is
instead resolved LIVE at enqueue time (`handleRequestVerification`, gated on
the optional `getVisualVerifyConfig` dep) and written VERBATIM onto the
request row's `chain_json`. A request row is never re-enqueued, so this is
every bit as immutable as the run stamp it substitutes for — the dispatch key
is still frozen at first write, just at request granularity instead of run
granularity for this one case. The agent engine is the only engine: the
earlier capture-backend + VLM-judge engine (and its golden-baseline compare)
was deleted, so a request that is not on the agent engine — a run stamped with
a capture-backend chain before the agent engine shipped, or an unreadable
stamp — is terminalized `skipped` with `RETIRED_ENGINE_SKIP_REASON` rather than
left queued. Agent deployments count against one per-project verification
budget (`projects.visual_verify_budget_calls` /
`verification_requests.judge_calls_used`, migration 056).

**Quick sessions are the first user-conversation-triggered path into this
queue, and firing one is deliberately UN-GATED at the PreToolUse layer.** In
native auto permission mode every `mcp__cyboflow__*` tool — including
`cyboflow_request_verification` — is allowed deterministically BEFORE the
auto-mode classifier even runs (`CYBOFLOW_MCP_TOOL_PREFIX` /
`claudeCodeManager.ts`'s always-installed dynamic PreToolUse hook), so a
verification fired from chat spends real per-project budget and deploys a
real SDK verification agent with NO PreToolUse prompt in front of it. What
bounds this: a pinned request runs a runbook whose build/serve commands were
human-reviewed at verify-setup time (the setup-flow layer below), and an
explore request (no proven runbook) runs agent-chosen commands under the
explore guardrails (a `kill`/`simctl` lifecycle deny, the PATH dependency
shim, the literal driver port); the verifier runs against an
isolated, detached snapshot worktree, never the live checkout; it carries
zero MCP servers; `Bash` sits in its tool ceiling but is deliberately excluded
from its SDK `allowedTools` auto-approve list (`verificationAgentQuery.ts`), so
every Bash call still routes through `canUseTool` and the §7.2 guard below;
the per-project budget above still applies uniformly; and — the load-bearing
one — a human is present in the conversation actually asking for the check.
That last point is what makes the missing PreToolUse prompt acceptable here;
revisit this posture if quick sessions ever become reachable by a
non-interactive or untrusted caller.

`cyboflow_get_verifications` is the complementary NON-BLOCKING cold read
(`VerificationScheduler.listRequestsForRun`, run-scoped in SQL): it answers
"what has this run already verified", the one question the blocking
`cyboflow_await_verification` cannot serve once the caller no longer holds the
specific request id — e.g. a quick chat session after a context compaction
drops it.

Two deliberate decisions on this path, recorded so they are not re-litigated:

- **The runbook gate has ONE enforcement point, at drain** (and only for a task
  that `derivesEnvironment`, i.e. carries a build or serve). Since
  runbook-optional verification it selects an execution mode rather than
  skipping — see the setup-flow paragraph below. It is
  deliberately NOT also checked at enqueue. The cost is one throwaway queue row
  per attempt on a project whose runbook is unproven; the benefit is that the
  two enqueue paths (this MCP seam and the programmatic
  `enqueueTaskVerification`) can never drift into applying two versions of one
  rule. Add a second check only if you are prepared to keep both in lockstep.
- **Quick requests drain at the SAME priority as live sprint lanes.** Only
  `setup_proof` is deprioritized (the §5.4 priority classes above), so a quick
  request lands in class 0 FIFO alongside a sprint's merge gates and, against a
  small agent-slot pool, a chatty quick session can delay them. Accepted as-is;
  revisit by giving quick traffic its own class if that becomes a real queue.

Every way a run can END cancels its outstanding verifications, through one
implementation (`VerificationScheduler.cancelForRun`) reached from two bags:
**dismiss/cancel** via `cancelRunHandler.ts`, and **Merge / Create-PR** via
`RunCloseoutDeps.cancelVerificationsForRun` in the `runs` router. Close-out
cancels alongside the other live-process teardown, BEFORE the worktree
mutation — a draining verification would otherwise both deliver a finding +
screenshots artifact onto an already-closed-out run and hold a snapshot
worktree cut from the worktree being removed. Fail-soft on both paths: the
verification queue is downstream of the run's terminal state and never blocks
a close-out.

The setup-flow layer (`docs/proposals/verification-setup-flow.md`, phases 0–3
implemented) sits on top of the agent engine: failures are classified
`env | deliverable | ambiguous` (`failureClassifier.ts` — env requires
harness-derived evidence and converts a blocking FAIL into a lane-advancing
skip; everything model-authored stays blocking), a pre-deploy preflight
(`preflight.ts`) + per-(project, modality) capability ledger with a circuit
breaker (`capabilityStore.ts`, migration 095) stop repeat environment burns,
and a **proven runbook** (`.cyboflow/verify-runbook.json` portable half +
`verify_runbook_local` machine-local record, `runbookStore.ts`/`runbookHash.ts`,
migration 096 — content-addressed pin stamped at enqueue, validated by the
runner, proven by an engine-observed passing setup run) makes a build/serve
request run **pinned**, on the proven recipe. Without one, gate 3 of
`agentEngine.evaluateAgentGates` selects **explore** instead of skipping
(`docs/proposals/runbook-optional-verification.md`; `web` and `mobile` always,
`cdp-app` only when a registered record names a `dataDirEnv` lever,
`native-screen` never): the composed commands become hints, the contract
(`verifyHarnessContract.ts`) turns mode-conditional, and a pass is capped at
`low_confidence` unless the harness bound the verbatim composed serve (or
verified mobile `bundle-identity`). A passing explore run can leave a
`learned` runbook draft (`learnedRecipe.ts`/`learnedRunbook.ts`) that the
lane's next request proves as a learned pin. The kill switch
`visualVerify.requireProvenRunbook` / `CYBOFLOW_VERIFY_REQUIRE_RUNBOOK=1`
restores the skip. Requests resolve a **modality**
(`web | cdp-app | native-screen | mobile`) driving slot-pool concurrency
(`agentSlots` + `VERIFY_SCREEN_LEASE`), per-modality **attestation** (driver
`attest` commands + `VERIFY_ATTEST_NONCE`; no verified identity ⇒ no clean
pass), observe-only native-screen, and a `mobile` drive rung chosen by
`visualVerify.mobileDriveEngine` (the Xcode 27 DeviceInteraction bridge,
owned by the runner in main under `orchestrator/verify/xcode/`, else Maestro,
else observe-only). Dependency mutation inside snapshots is
triple-guarded (§7.2): enqueue rejection + a default-deny `canUseTool` Bash
guard (`dependencyCommandGuard.ts`) + `depPreparer.ts`'s keyed read-side
dependency mirror that snapshots symlink instead of the live worktree. The
`verify-setup` built-in flow (5th `CYBOFLOW_WORKFLOW_NAMES` entry) derives,
registers (`cyboflow_register_verify_runbook`), and proves runbooks inline via
the blocking `cyboflow_await_verification` seam; `acceptanceMatrix.test.ts`
scripts the failure-injection acceptance rows.

### Services (`main/src/services/`)

Core business logic services. Key components:
- **`cliManagerFactory.ts` / `panels/claude/claudeCodeManager.ts`** — Claude Code session
  lifecycle via the **Agent SDK** (`@anthropic-ai/claude-agent-sdk` `query()` in-process).
  No `claude` CLI binary is spawned and no PTY is used on this path. `ClaudeCodeManager`
  extends `AbstractCliManager` and overrides its spawn surface so the SDK's async-iterator
  drives session output directly (see the header docstring above the `ClaudeCodeManager`
  class declaration in `claudeCodeManager.ts`).
  Approval routing flows through SDK **PreToolUse hooks**, not the deprecated
  `--permission-prompt-tool` CLI flag — see `permissionModeMapper.ts` (`buildPreToolUseHook`)
  and `preToolUseHookHelper.ts` (`routePreToolUseThroughApprovalRouter`).
- **`panels/cli/AbstractCliManager.ts`** — Intentional extension surface (per
  `cyboflow_system_design.md` §3, "What the fork provides directly usable"). Still owns the
  PTY spawn path (`spawnPtyProcess`); several
  live concrete subclasses extend it today: `ClaudeCodeManager` (SDK substrate),
  `InteractiveClaudeManager`, the per-provider PTY+SDK manager pairs
  (`CodexPtyManager`/`CodexSdkManager` in `panels/codex/`, `OmpPtyManager`/`OmpSdkManager` in
  `panels/omp/`, `PiPtyManager`/`PiSdkManager` in `panels/pi/`), and `DemoCliManager`. Contrast
  with `AbstractAIPanelManager` (`panels/ai/AbstractAIPanelManager.ts`), which IS a collapse
  candidate — Crystal-era Claude+Codex UI scaffolding.
- **`panels/claude/interactiveClaudeManager.ts`** — The **interactive (subscription-billed)**
  Claude substrate (IDEA-013), a sibling of the SDK `ClaudeCodeManager`. It drives a REAL
  interactive `claude` REPL over the inherited `AbstractCliManager` PTY machinery (no headless
  `-p` flag, no stream-json output flag) and recovers structured panel fidelity out of band via
  a `TranscriptTailSource`. `workflow_runs.substrate` ('sdk' | 'interactive') is stamped at
  launch and dispatched by the `SubstrateDispatchFacade`.
- **`panels/codex/codexPtyManager.ts` / `panels/codex/codexSdkManager.ts`** — Codex is one of
  four **agent providers**, not just a CLI tool: `AGENT_PROVIDERS = ['claude', 'codex', 'omp',
  'pi']` (`shared/types/agentRuntime.ts`). `CodexPtyManager` runs Codex as an interactive PTY
  quick-session runtime; `CodexSdkManager` runs it through Codex's embedded SDK workflow
  runtime (its App Server protocol). Both extend `AbstractCliManager` and are registered/routed
  via `cliManagerFactory.ts`. Per-agent workflow runtime pins come from a workflow
  definition's `agentConfigs` overlay (`WorkflowAgentConfig.runtime === 'codex-sdk'` +
  `codexModel`, `shared/types/workflows.ts`).
- **`panels/omp/ompPtyManager.ts` / `panels/omp/ompSdkManager.ts`** and
  **`panels/pi/piPtyManager.ts` / `panels/pi/piSdkManager.ts`** — the third and fourth agent
  providers, OMP and pi, each following the same interactive-PTY / embedded-SDK-workflow split
  as Codex above and registered the same way via `cliManagerFactory.ts`.

#### Interactive-substrate workflow step tracking

The Workflow Progress panel advances on interactive-substrate runs through the **exact same
MCP-driven chain** the SDK substrate uses (scope decision #3: step tracking comes from
`cyboflow_report_step`, NOT from parsing the transcript stream). The MAIN orchestrating
interactive `claude` session calls the `cyboflow_report_step` MCP tool → `OrchSocketServer` →
`handleReportStep` → `buildStepTransitionEvent` (`stepTransitionBridge.ts`) →
`stepTransitionEvents.emit('transition', …)` → the `onStepTransition` subscription →
`mergeTransition` (`useWorkflowPhaseState.ts`), advancing the panel with zero renderer changes.
Two substrate-specific seams make this work and are the only interactive-side additions:
- **`CYBOFLOW_RUN_ID = workflow_runs.id`** is injected into the interactive PTY env (the real
  run id, NOT the discovered Claude session UUID) so the handler binds a real `workflow_runs`
  row.
- **Prompt-body prepend**: interactive `claude` has no SDK `systemPrompt.append` channel, so the
  per-run step-reporting instruction (`buildStepReportingAppend`, built from the run's EFFECTIVE
  `resolveWorkflowDefinition(name, spec_json)` — the dynamic, user-editable step-id model) is
  concatenated to the HEAD of the prompt written to PTY stdin. This is the interactive analogue
  of the SDK manager's `composeSystemPromptAppend` (`claudeCodeManager.ts`). Fail-soft: a
  non-SoloFlow / broken-spec run resolves to a `null` definition and prepends nothing.

**v1 limit — main-session-only step reporting.** Only the MAIN orchestrating session can call
`cyboflow_report_step`. Agent-tool **subagents** run in isolated sub-sessions that inherit
**neither** the `mcpServers` config **nor** the parent's hook scope (the same inherited IDEA-029
limit), so they cannot report steps — even though the PreToolUse shell hook itself does fire for
subagents (Probe A2). This ties directly to the **S5/TASK-810** subagent gating decision:
interactive selection is restricted for subagent-spawning workflows OR the `Task` tool is
force-denied, so a delegated step is always reported from the main session. Per-subagent step
reporting is explicitly out of scope for v1.

#### Dual-substrate seam, components, and rollback (IDEA-013)

A workflow run executes under **exactly one CLI substrate**, resolved **ONCE** and stamped
immutably onto `workflow_runs.substrate` at launch. The seam has three load-bearing layers:

- **Resolution** — `substrateResolver.ts` (`resolveSubstrate`) walks an override ladder
  (workflow frontmatter → per-project config → `ConfigManager.defaultSubstrate` global →
  `CYBOFLOW_SUBSTRATE` env) and floors to `DEFAULT_SUBSTRATE` (`'sdk'`). With no override
  anywhere, EVERY run resolves `'sdk'` and the SDK path stays byte-identical (zero-behavior-change
  invariant). `WorkflowRegistry.createRun` calls it once and stamps the result; there is
  intentionally **no UPDATE path** — substrate is per-run-immutable.
- **Selection surfacing** — the renderer carries the user's per-run choice via the
  `cyboflow.runs.start` tRPC input (`substrate?: 'sdk' | 'interactive'`, AppRouter-inferred,
  no local mirror) → `RunLauncher.launch` → the resolver. A global default lives in
  `ConfigManager.defaultSubstrate` (accessor floors to `'sdk'`; the field is deliberately NOT
  seeded into the constructor defaults so existing `config.json` files stay byte-identical).
  The `WorkflowPicker` selector defaults to `'sdk'` and surfaces the interactive v1 caveats.
- **Dispatch — `SubstrateDispatchFacade` (S4 / the boot-seam facade source).** It is the SINGLE
  `RunExecutor` `source` EventEmitter AND its `ClaudeSpawnerLike`. Per run it resolves
  `run.substrate` via `WorkflowRegistry.getRunById` and dispatches `spawnCliProcess` / `abort` to
  the matching `AbstractCliManager` (`ClaudeCodeManager` for `'sdk'`, `interactiveClaudeManager`
  for `'interactive'`), then **fans-in** both managers' `'output'`/`'exit'` events and re-emits
  each payload **unchanged by reference**. Because the payload is preserved object-identically,
  `runEventBridge.ts` needs **zero edits** and the `cyboflow:stream:<runId>` envelope is
  shape-identical across substrates. The `AbstractCliManager` base methods
  `spawnPtyProcess` / `setupProcessHandlers` / `killProcessTree` are LIVE and load-bearing for
  the interactive sibling — do NOT prune them or mark them `@cyboflow-hidden`.

**Warm persistent SDK sessions (per-turn subprocess respawn eliminated).** The SDK substrate
keeps ONE `query()`/claude subprocess alive across turns of the same conversation instead of
respawning per turn (which cost ~5s of bootstrap — settings scan, MCP handshakes, `--resume`
reload — on every prompt). The seam is invisible above `ClaudeCodeManager`: `spawnCliProcess`
keeps its per-turn await contract (resolves on THAT turn's terminal `result`; rejects with
`SdkSessionTerminalError` for a failed flow turn), so `RunExecutor`/`session.ts`/`events.ts`
are unchanged. Internally a non-lane spawn parks WARM at its result boundary
(`createPersistentPromptInput` holds stdin open; the for-await loop spans turns); a follow-up
spawn that is a resume-continuation of the SAME conversation (quick `isResume` / workflow
`resumeSessionId` matching the captured claude session id) with an UNCHANGED options
fingerprint (model, betas, settings overlay, MCP config, deny guards, permission allow-rules,
system prompt, env, permission mode) is PUSHED into the live query; anything else — fresh
conversation, fingerprint drift, idle TTL (15 min), terminal error, kill switch
`CYBOFLOW_DISABLE_WARM_SDK=1` — closes the warm process and cold-spawns with `--resume`
(worst case = the old per-turn behavior). `'spawned'`/`session_info`/`'exit'` are emitted per
LOGICAL TURN (not per OS process), so the whole `events.ts` quick-session lifecycle is
byte-identical; the bookkeeping maps (`processes`/`sdkRuns`/`pipelines`/`spawnKeysByRunId`)
stay populated while warm so every kill path reaches the warm process; boot recovery is
unaffected (warm state is in-memory and dies with the app; first post-restart turn always
cold-spawns with `--resume`). Fan-out lanes and programmatic DAG steps stay single-shot.
Per-turn `[Timing] sdk turn …` log lines record cold/warm path + submit→first-event latency.

**Testing note.** Any change under `main/src/services/panels/claude/` MUST run
`pnpm test:integration` (the Tier-3 mocked-SDK `*.itest.ts` suite, a blocking CI job) in
addition to `pnpm test:unit` — the `.itest.ts` files are structurally excluded from
`test:unit`'s vitest include pattern (`main/vitest.config.ts` collects only `*.test.ts` /
`*.spec.ts`), so `test:unit` alone never runs them.

**Structured-panel preservation (Q3).** The structured Claude panel renders interactive runs
with **zero frontend change**. The interactive substrate produces a `claude` transcript JSONL
whose per-line schema diverges from the SDK wire shape; `TranscriptSource` /
`TranscriptTailSource` tail it and `transcriptNormalizer.ts` reshapes each line into the SAME
`{panelId,sessionId,type:'json',data,timestamp}` envelope the SDK manager emits — so by the time
events reach `narrow()` and the bridge, the two substrates are indistinguishable. The
**transcript-vs-wire schema divergence is absorbed entirely by the normalizer**; `MessageProjection`
coalescing (the `emittedAssistantMessages` map) then folds the interactive **full-content**
lines that share a `message.id` into one rendered message, exactly as it folds SDK **partial
deltas**. `WorkflowProgressTimeline.tsx` and `useWorkflowPhaseState.ts` are byte-identical across
substrates (the `RunRightRail` parity test proves no change is needed).

**IDEA-029 dependency.** Interactive step tracking and PreToolUse gating reuse the IDEA-029
orchestrator MCP runtime (`OrchSocketServer` + `McpQueryHandler` + `cyboflow_report_step` + the
async-deferred `shell-approval-request` branch). The interactive seam consumes that runtime —
it does not duplicate it; `index.ts` / `mcpQueryHandler.ts` / `claudeCodeManager.ts` /
`runExecutor.ts` are owned by IDEA-029 / earlier slices.

**v1 limits (interactive substrate):**
- **Resume is fresh-session-only** — interactive `claude` does not expose a stable
  resume-by-id handle (upstream `claude-code#44607`); a re-opened run starts a NEW session
  rather than rehydrating the prior one.
- **Main-session-only step reporting** — only the MAIN orchestrating session reports steps
  (subagents inherit neither the `mcpServers` config nor hook scope; see above).
- **AskUserQuestion is native-TUI-only** — multiple-choice questions surface in the terminal,
  not the structured panel (no `QuestionRouter` bridge on this path).
- **Subagent gating per S5** — interactive selection is restricted for subagent-spawning
  workflows OR `Task` is force-denied (per-subagent surfacing is out of scope).
- **Coarser streaming granularity** — output arrives at **turn-level**, not token-level deltas
  (no `--include-partial-messages` on the interactive path).
- **`encodeCwd` collision caveat** — the transcript directory is keyed by an encoded cwd
  (upstream `claude-code#19972`); two worktrees that encode to the same key could collide. The
  deterministic per-run worktree path makes this practically unreachable in v1, but it is an
  UNRESOLVED upstream edge.
- **ToS / concurrency assumption is UNCONFIRMED (Probe H)** — running multiple concurrent
  subscription-billed interactive sessions is assumed acceptable but has NOT been confirmed
  against Anthropic's terms; this is a known open risk, not a guarantee.

**Rollback.** Substrate is per-run-immutable, so rollback is "pick `'sdk'` for a NEW run", never
a mutation of an existing run. Because the schema is substrate-agnostic (the column is one stamp
at launch; `raw_events` / `workflow_runs` / step transitions carry no substrate-specific shape),
flipping back to `'sdk'` preserves all prior interactive-run history unchanged — no migration, no
data loss. The `dualSubstrateIntegration.test.ts` rollback case locks this.

- **`terminalPanelManager.ts`** — The terminal panel's PTY host
  (`@homebridge/node-pty-prebuilt-multiarch`).
- **`simpleTaskQueue.ts`** — In-process concurrency queue (no Redis). Wraps `p-queue`.
  Used for session mutation serialization.
- **`worktreeManager.ts`** — `git worktree add -b ...` lifecycle; collision-safe naming;
  background cleanup.
- **`database.ts`** — `better-sqlite3` wrapper, WAL mode, hand-rolled migration runner.
  Also owns `seedDefaultBoard(projectId)`, which seeds the default board + its **4 canonical
  stages** (1 Idea / 6 Ready for development / 9 Done / 10 Won't do, hidden) for each NEW
  project after migration `042_collapse_board`. It MUST stay field-for-field in sync with the
  post-042 board; a cross-check test asserts `seedDefaultBoard` === the migrated 4-stage seed.
- **`sessionManager.ts`** — Coordinates session state across services.

In-repo workflow prompt bodies live in `main/src/orchestrator/workflows/` (`planner.md`,
`sprint.md`, `compound.md`, `ship.md`, plus `builtInWorkflows.ts`). `buildBuiltInWorkflows()`
returns one
`WorkflowDescriptor` per `CYBOFLOW_WORKFLOW_NAMES` entry (typed `CyboflowWorkflowName`, guarded
by `isCyboflowWorkflowName` — both exported from `shared/types/workflows.ts`), with
`workflow_path` resolved relative to the compiled bundle (`join(__dirname, '<name>.md')`).
`copy:assets` (in `main/package.json`)
places these `.md` files at `dist/main/src/orchestrator/workflows/*.md` so the path resolves in
both dev and packaged builds. This is what severs the old runtime dependency on the SoloFlow
plugin cache.

> The synchronous permission/socket bridge is now live as `OrchSocketServer`
> (`main/src/orchestrator/mcpServer/orchSocketServer.ts`), wired in `index.ts`. It carries the
> async-deferred `shell-approval-request` branch on the interactive substrate and holds the
> socket reply open until the user decides (the `socketReply` invariant).

#### The `cyboflow_*` MCP tool seam

Flow agents reach cyboflow through `cyboflowMcpServer.ts`, a **standalone node subprocess**
(esbuild-bundled self-contained by `scripts/bundle-mcp-server.mjs`, so it cannot import electron,
better-sqlite3, or `main/src/services/**`). It advertises tools to the SDK over stdio and
forwards each call as a JSON envelope over the orch unix socket to `McpQueryHandler` in the main
process, which dispatches on the envelope's `type`.

The visual-verification driver (`orchestrator/verify/driver/driverCli.ts`, the `$VERIFY_DRIVER`
subprocess) is a standalone node subprocess of the same kind and gets the same treatment:
`scripts/bundle-verify-driver.mjs` inlines its sibling modules (`utils/platformProcess`, …) so
it runs from `app.asar.unpacked` with nothing beside it, leaving only `playwright` external —
resolved from cyboflow's own unpacked `node_modules/playwright*` via the NODE_PATH the driver
wrapper binds.

Which tools it advertises depends on `CYBOFLOW_MCP_SCOPE`, resolved once at module init and fixed
for the subprocess's lifetime: **run** (the default flow family), **global-agent** (the
cross-project read + propose-action family), or **design** (the minimal Design Mode family). Scope
is enforced by lookup, not by filtering — a tool the active scope does not advertise throws
`Unknown tool` on direct invocation, not merely absent from ListTools.

The global assistant that uses the **global-agent** scope is hosted on ONE of two runtimes,
resolved per turn by `resolveAssistantRuntime` (shared/types/agentThread.ts): the explicit
`assistantRuntime` setting, else the provider of `defaultAgentRuntime` (so "Codex is my default"
from onboarding carries over), else `claude-sdk`. `AgentThreadService` holds both managers and
spawns with the same hermetic contract on either — `isolation: 'agent'`, `mcpScope:
'global-agent'`, an injected transcript sink, no run row. On Codex that contract is honoured by
the app-server manager's isolation branch: read-only sandbox, `approvalPolicy: never`, the shell,
plugins, apps/connectors and web search disabled through the thread config, the user's own
`config.toml` MCP servers disabled by name (the thread config MERGES with that file), no
`agent_invocations`/`raw_events` bookkeeping, and a local fail-closed policy that accepts only
`cyboflow_*` MCP elicitations (nothing reaches the approval/question routers, which need a
running `workflow_runs` row). Known residuals on Codex 0.153.3: multi-agent spawn cannot be
switched off by config (sub-agents inherit the same confinement), and "code mode" exposes the
MCP tools only inside the `functions.exec` JS runtime — the developer instructions sanction that
path for `cyboflow_*` calls and nothing else. The
stored resume id is provider-bound (`agent_threads.session_runtime`); switching runtimes
cold-starts the conversation. Plan + review log: `docs/proposals/ASSISTANT-CODEX-RUNTIME.md`.

**All three surfaces derive from one registry** (`mcpServer/toolRegistry/`). Each tool is one
`defineTool` entry — name, description, a zod schema, the envelope it forwards, and a
`toEnvelope` mapping the snake_case arguments to the handler's camelCase params. From that entry
the ListTools declaration (zod → JSON Schema, `toolSchema.ts`), the argument validation, and the
`invalid_arguments` reply are all generated; `cyboflowMcpServer.ts` itself holds no per-tool code,
only the generic `findTool → prepare → executeMcpQuery` dispatch and a small table for the one
locally-served tool (`cyboflow_reference`, whose content is compiled in).

The global-agent family carries exactly TWO write-shaped tools with disjoint targets:
`cyboflow_propose_action` (an `agent_proposals` row a human confirms) and `cyboflow_widget_save`
(the user's own `custom_widgets` library — never a view, an entity, or a proposal). The proposal
kinds are `launch-run`, `reprioritize-backlog`, `edit-workflow`, `open-session`,
`create-backlog-items`, `create-workflow`, `triage-findings`, and `start-quick-session`; a
confirmed proposal executes
through `agentThread/proposalExecutor.ts` against the same chokepoints every other write uses.
`create-workflow` mints a custom flow (`WorkflowRegistry.createCustom`) together with the custom
agents its steps bind (`AgentOverrideRouter` `createCustom`, agents first so the bindings resolve,
unwound again if a later step fails); `prepareProposal` validates the definition, the agent
drafts, and every step binding at propose time, and the read tool `cyboflow_agents` is what hands
the assistant the bindable vocabulary (builtins + the project's custom agents).
`triage-findings` batches dismiss / resolve / approve / set-selected ops over up to 200 pending
finding ids through `ReviewItemRouter.applyReviewItem` (findings only — gate kinds are folded
run-pause co-writes and stay out of reach); every id is validated at propose time, and an item
someone else triages between propose and confirm is skipped per item, never a batch failure.
`launch-run` names its flow by `workflowId` or by name (built-in OR custom, resolved among the
flows visible to the project at propose time), and the launch closure maps seeds by the flow's
SHAPE (`shared/workflows/workflowSeedKind.ts`), as do `RunLauncher.launch`'s seed guards — a
custom flow cloned from Sprint takes `taskIds` like Sprint does. `start-quick-session` mints a
USER quick session (`createQuickSessionCore`, the wizard's substrate default and worktree
toggle — never the SDK pin a `launch-run` host session gets) and delivers the proposal's
`brief` as its first prompt the way a typed first message lands on each substrate (SDK: a
registered Chat panel + `startPanel`; PTY: the REPL's positional spawn prompt), via
`agentThread/proposalExecutorQuickSessionDeps.ts`; a delivery failure dismisses the
half-created session, and a PTY spawn that rejects after delivery returned takes the wizard's
fail-soft-but-visible path (seam report + session error). Known limit: the kind is
non-verifiable at crash reconcile (like `create-backlog-items`) — a proposal stranded between
session creation and finalization is failed without dismissing the session, which stays
discoverable in the sidebar but gets no "Open" on the card. The
custom-widget authoring tools (`cyboflow_db_schema`, `cyboflow_widget_preview`,
`cyboflow_widget_save`) route through `CustomViewsService` so a preview runs the exact query path
the page will (see "Custom views" under Data Model and `docs/proposals/CUSTOM-VIEWS.md`).

The entry's `toEnvelope` is typechecked against `EnvelopeParams<T>` — the `McpQueryMessage` union
member for the envelope it names — which closes the seam's real hole: the envelope crosses the
socket as JSON and is re-typed by a blind `parsed as McpQueryMessage` cast, so before the registry
a mis-renamed camelCase key compiled and arrived at the handler as `undefined`. The
declaration/validation/dispatch lockstep is held by
`mcpServer/__tests__/toolRegistryRatchet.test.ts`. Adding a tool means adding one entry; see
`docs/CODE-PATTERNS.md` → "`cyboflow_*` MCP tools are declared ONCE". On the orchestrator side
`McpQueryHandler` only dispatches: each tool family's handler bodies live in
`mcpServer/handlers/` (one class per family, composed with the handler's shared run guards as
closures), so a new tool's handler goes in its family's file, not back into `mcpQueryHandler.ts`
(its size is capped by `main/src/__tests__/fileSizeRatchet.test.ts`).

### Native web viewer (`main/src/services/webViewer/`)

Links from agent chat open as **web tabs** in the center pane, and agents can observe and drive
them over MCP (`docs/proposals/native-web-viewer.md`). A web tab is NOT an iframe: each is a
main-process `WebContentsView` composited **above** the renderer, positioned over an anchor
`<div>` the renderer reports bounds for (CSS px; the manager scales by the window's zoom factor).
Composed in `main/src/webViewerComposition.ts` — a sibling of `index.ts`, like
`verifyComposition.ts`, because it imports `electron` and services and so cannot live under
`orchestrator/**`. The router and the MCP handlers reach it only through the structural seams in
`orchestrator/trpc/contracts/webViewerOps.ts`.

- **`webViewerManager.ts`** — view lifecycle, keyed by an opaque tab id (`web:<uuid>`,
  `makeWebTabId`) that the renderer mints and every layer correlates on. Hiding a tab detaches the
  view (the document keeps running); past the hard caps (`WEB_VIEWER_LIMITS` in `webViewerGuard.ts`,
  applied by `webViewerCaps.ts`: 6 loaded views per session, 12 globally, 24 tabs, an agent-open
  rate limit) the least-recently-used view is
  DESTROYED and the tab reports `evicted` — a URL row that a read re-navigates. An agent read
  pins a tab for 10 minutes, but pins compete within the loaded cap. Every surface reports an
  explicit `state` (`live | hidden | evicted | crashed | auth_required | certificate_error`).
  The manager latches `human_touched` on any keystroke into, or focus of, the view.
- **`webViewerGuard.ts` / `webViewerPartitions.ts`** — http(s) only, navigation/popup policy,
  and two partitions: human tabs share one login jar (persistent, or in-memory when
  `persistLogin` is off), agent tabs get an ephemeral per-session jar. Viewer pages get no
  permissions at all in v1.
- **`webViewerTelemetry.ts`** — per-tab console / network / navigation ring buffers from
  non-detachable sources (`console-message`, navigation events, the partition's `webRequest`
  observers) — deliberately NOT an always-on CDP session. Writers take typed fields only and
  store URLs through `redactUrl` (userinfo/fragment dropped, query values replaced). Readers pass
  a per-kind cursor and get an exact `gap` count for evicted entries.
- **`webViewerConsent.ts`** — agent access. Free only for a tab the calling run opened itself
  that no human has touched, in a cookie jar no human has touched; everything else needs a grant
  keyed `(runId, tabId, principal, navigationEpoch)`. The prompt is a sheet ON THE TAB with its
  own timeout — it never uses `QuestionRouter` (whose supersede and plan-approval side effects a
  consent answer must never trigger). Grants follow an in-page same-origin navigation and drop on
  anything else; `onRunTerminal` (`services/cyboflow/transitions.ts`) revokes a finished run's.
- **`webViewerAgentOps.ts`** — the MCP surface (`cyboflow_web_tabs`, `_read_web_tab`,
  `_open_web_tab`, `_drive_web_tab`; run scope; handlers in
  `orchestrator/mcpServer/handlers/webViewerToolHandlers.ts`, which resolve the caller's session
  from its `workflow_runs` row). Order per call: scope → load (an evicted tab reloads BEFORE
  consent, since a reload's new epoch would drop a grant taken first) → consent for the top
  principal and every other frame principal involved → principal/epoch recheck immediately
  before reading or dispatching. Pre-grant listings carry origin only, never URL or title.
  Drive verbs run as page script, not input events, so an agent never trips its own
  `human_touched` latch.
- **`webViewerPersistence.ts`** — the persisting wrapper the router sees: tab rows and the audit
  trail (migration 147, under Data Model). Session teardown hooks `sessionManager`'s
  `session-deleted`, which fires for an archive too (archive never cascades).

Kill switch: `AppConfig.webViewer` `{ enabled, agentObserve, agentDrive, persistLogin }`,
resolved by `ConfigManager.getWebViewerConfig()` and read live per call. Human browsing ships on;
every agent capability ships off.

### Agents & Environments (persistent agents, cyboflow cloud, Bridge)

Long-lived third-party agents (a vendor's hosted coding agent, a chat assistant) that the user
talks to in a thread, next to cyboflow's own runs. Dev builds only, behind Settings → Feature
controls → Agents (`AppConfig.agents.enabled`; `ConfigManager.isAgentsEnabled()` = dev build AND
the toggle). Three layers, each composed by a sibling of `index.ts` so `orchestrator/**` stays
free of `electron` and `services/*`.

**cyboflow cloud sign-in** (`main/src/services/cloud/`, migration 150 `cloud_account`). One device
registration per data dir: a single-row table holding the account and device ids, the device code
and name, entitlements and the device token as safeStorage ciphertext. Sign-in opens the system
browser from MAIN against a one-shot loopback listener on `127.0.0.1` (random port) with PKCE S256
and a `state` check, then registers the device; the login URL, `state`, verifier and token never
cross IPC (the "Open the browser again" action asks main to re-open the in-memory URL). Consumers
depend only on `CloudAccountHandle` (`cloudAccountHandle.ts`): synchronous `getDevice()`,
`getToken()`, `getState()`, `getEntitlements()`, `markRevoked()`, `requestAccountRefresh()`,
`onBeforeSignOut()` and the `signedIn`/`signedOut`/`revoked`/`stateChanged` events. **Unlock
rule:** `getToken()` never decrypts — it returns null and `getState()` reports `locked` until
`unlock()` succeeds, which happens only on a user action (sign-in, the Settings card, opening the
Agents pane) or once, 10 s after boot, when agents are enabled. A denied or failed decrypt is
never retried in the background; only an explicit **Try again** re-prompts the keychain. Composed in
`cloudAccountComposition.ts` (returns null in release builds); the router `cyboflow.cloud`
(`status`, `signIn`, `cancelSignIn`, `reopenSignInPage`, `signOut`, `refreshAccount`,
`listDevices`, `openDevicesPage`, `unlock`, `onCloudChanged`) reaches it through
`orchestrator/cloudAccountBridge.ts`. Expected HTTP failures come back as values in the status;
5xx is always retryable and never signs the device out. `cloudAccountStore.ts` is the only writer
of `cloud_account`.

**Persistent-agents core** (`main/src/services/persistentAgents/`,
`main/src/orchestrator/persistentAgents/`, migration 151: `persistent_agents`,
`persistent_agent_connections`, `persistent_agent_events` and `persistent_agent_usage` (neither has
a writer or a reader now), `vendor_credentials`; the agent-thread tables below). Vendor-neutral: an
agent owns one current connection to a **connector** (`connectorContract.ts`: connect, disconnect
(the remote revoke), optional control, the live verify checklist and the payload of a re-pairing),
registered in a composition-owned `ConnectorRegistry` (never a process singleton).
`PersistentAgentStore` (its `store/` module directory) is the sole writer of every `persistent_agent*`
table and `vendor_credentials` (`docs/CODE-PATTERNS.md` → the persistent-agent store chokepoint);
every timestamp it writes is ISO-8601 UTC.

For a Bridge agent the **account directory** of cyboflow cloud is the only authority on whether
the agent exists, its name and handle, which connection is current, that connection's state,
pairing facts, verification and bind state. The local rows are a cache of it, written only from
its answers and from the feed (`directoryWrites.ts` applies the connection summary as reported);
what stays local is the thread store, the handle's uniqueness on this computer (it prefixes git
branches), the archive flag and the in-memory pairing code. "Stale" is not stored: it is derived
when the state is read (`shownConnectionState`, a day after the later of the last vendor call and
the verification). `ConnectionService` creates a connection's remote object (the Bridge's v1
create), revokes one the directory never took (the v1 revoke of an unclaimed connection), keeps
the pairing cache (in memory, keyed by the relay connection, dropped once the agent's generation
moves past the one the code was issued under) and, at boot, removes the local rows of a connect
the previous process left half-made. Every user action on a connection runs inline in
`AgentLifecycle` (below) and works the same from any computer of the account, whichever one
created the agent; when the cloud cannot be reached or threads are unavailable it fails with an
error, and nothing is queued locally. Vendor API keys go through `CredentialService` and the
`services/secrets/safeStorageSecret.ts` seam (add / rotate / forget; forget is refused while a
connection references the key). The router `cyboflow.persistentAgents` reaches the service through
`orchestrator/persistentAgentsBridge.ts`; **mutations return result unions** (`{ ok: true, … }` or a
`PersistentAgentsFailure` with a fixed-text message), queries throw mapped `TRPCError`s. No secret
crosses IPC: a Bridge one-time token and its pasteable instructions appear only in the responses of
`connect`, `switchConnection` and `repairPairing`. Inbound vendor text is untrusted: the renderer
shows it as escaped plain text with link domains, never through markdown or a tool-capable
context. Composed in `persistentAgentsComposition.ts`; the toggle applies live (off stops every
worker and the connector wiring with all data kept; on resumes them), and `stop()` is the
synchronous quit-drain hook.

**Agent threads** (`main/src/services/persistentAgents/threads/`; the thread API of cyboflow cloud
under `/bridge/v2`, protocol 2 in `shared/types/relayProtocol.ts`). A thread is a conversation of
the signed-in account, kept by cyboflow cloud as an ordered log; reading never consumes, so every
signed-in machine sees every thread and can post, and this computer's SQLite is its local copy.
Every agent has a **home thread** whose id is the agent's id (private, one member, cleared but
never deleted); any other thread has a client-minted `th_` id and 1–8 agent members. A record's
position is `(epoch, seq)`: `seq` counts per thread, `epoch` changes only when cyboflow cloud is
restored, and every bound and marker compares in write order (`compareWriteOrder`).

- **Tables** (migrations 154–160): `persistent_agent_threads` (summary, round state, clear bound,
  epoch starts, read marker, sync positions, the per-machine "opened here" mark),
  `persistent_agent_thread_members` (current members), `persistent_agent_thread_messages` (records,
  pending posts and the pre-cut-over rows, unique on `(thread_id, epoch, seq)`, `record_id` and
  `(thread_id, client_op_id)`), `persistent_agent_deliveries` (one row per record and member, no
  foreign key to messages), `persistent_agent_feed_state` (cursor, epoch, history option per
  account and origin), `persistent_agent_thread_ranges` (seq ranges held and closed gaps) and
  `persistent_agent_delete_ledger`. Migration 157 copied the pre-thread `persistent_agent_messages`
  into home threads with their order frozen and dropped that table in the same file. The home thread
  of an agent created on this machine (159 stamps those from before it) counts as opened here, so its
  records sync without the thread being viewed; an adopted agent's thread syncs once it is opened on
  this machine.
- **Display order** is decided in main, never by a clock: pre-cut-over rows (band 0) in their old
  order, then records by seq (band 1), then pending posts (band 2) in insert order; a post that
  stopped (failed, or outcome unknown after a restore) is frozen where it was. The renderer sorts by
  the `orderKey` string it is given.
- **Workers**, each one unref'd tick, paused (no request) while agents are off, the threads kill
  switch is set, nobody is signed in or the transport refuses calls: `ThreadFeed` (a snapshot,
  then the feed by cursor; `resync` or `reset` drops the cursor and takes a new snapshot; a thread
  opened on this machine is synced when its head or delivery head moves; read every 60 s while the
  account-wide doorbell socket is open, else 5 s while active backing off to 5 min), `PostOutbox` (a
  pending row, then the idempotent post named by its `clientOpId`, carrying the history generation
  and epoch it expects; a synced user record is matched to its pending row on that id, while every
  other record is matched on its record id alone, since the records written for one act, such as a
  group's join record per member, all carry that act's id), `HistoryPager` (the newest page first, older pages on request, 1 MiB per
  page), `ThreadDeletes` (the delete ledger), `ThreadManagement` (create, rename, archive, turn
  limit, delete or clear; group membership, Continue and Move to thread), `HistorySettings` (the
  account's history option, kept size and quota), `DirectorySync` (renames, and registers a local
  agent the directory does not know yet: what a connect interrupted between its create and its
  registration left; a refusal revokes that connection and removes the local rows; a taken handle
  is stored provisional and renamed by the user; a name given here before the directory has it is
  kept as owed (migration 160), not overwritten by the feed, and sent until the directory accepts
  it; agents created elsewhere are adopted from the feed), `AgentLifecycle` (every user action on a
  connection, each directory call repeated a bounded number of times under one clientOpId with a
  compare-and-set on the agent's generation: **connect** creates the connection, registers the agent
  and binds it, all awaited, and returns the pairing payload only once the bind answered done (a
  registration that was refused revokes the new connection); **reconnect**, only while the current
  connection is revoked or absent, creates a connection and replaces at once; **New pairing code**
  is the directory's repair; **Send a test message** is the directory's probe; **disconnect** is the
  directory's disconnect, awaited) and `ConnectionBinder` (after each applied feed run and at start,
  binds every directory agent of the account whose current connection is live and not bound,
  whichever computer created it; until then posts to its home thread wait). The desktop sends no
  automatic test message: cyboflow cloud sends one once the vendor has paired.
- **Every asynchronous result is pinned** to the identity read when its work started
  (`ThreadsCallOptions.expectIdentity`) and the store applies it only if the feed cursor, epoch or
  resume position it was requested under still holds; a result from another account or epoch
  writes nothing. An answer to a user action (create, rename, membership, Continue) is stored at
  once only when the feed did not move while it was out; the feed brings the same state to every
  machine either way.
- **History option**: off by default (records expire 7 days after they are written), on keeps new
  records until deleted; expiry is fixed when a record is written and switching never changes an
  existing one. Switching on needs `acknowledgedDisclosureVersion = HISTORY_DISCLOSURE_VERSION`
  (the dialog text lives in the renderer). Reading the state, switching off and every delete work
  without the entitlement.
- **Deletes** ("Delete thread everywhere", "Clear" for a home thread, "Delete history in my
  account") are written to the delete ledger before anything is sent; cyboflow cloud fixes the bound
  when it first accepts the opId, and the feed reports completion. After a restore the ledger is
  re-sent once with the original bounds, so it never erases anything written later.
- **Restore handling**: an epoch change takes a new snapshot; records this machine holds that the
  account lost stay, marked "not in your account"; a post attempted before the restore becomes
  "outcome unknown" with Resend and is never re-sent on its own. Nothing is re-uploaded.
- **Group threads** (one log; every member receives every message): creating a thread of
  several agents or adding a member needs `acknowledgedGroupDisclosureVersion =
  GROUP_THREAD_DISCLOSURE_VERSION` (2; the dialogs say that each member's vendor receives every
  message, other agents' replies included, and that every member can read back the thread's messages
  the account still holds, including ones from before it was added). A post names the agents it addresses by id (none =
  everyone); an agent's reply addresses the members it @-mentions. The turn limit (default 6, 0–20)
  is applied by cyboflow cloud: the desktop mirrors the round, turns used, pause and held count and
  never computes the budget. **Continue** names the round this machine shows, so two machines
  cannot open two rounds; a thread neither paused nor holding anything is left alone. **Move to
  thread** takes an agent's message from its home thread (where a reply that named no thread lands)
  into a group the agent is in, addressing only the members named; it is appended there as the
  agent's message, marked moved by the user, and opens a round; the same move again (same message, thread and
  members) is one write, so a double click appends nothing new. Message views carry per-member
  deliveries, `held`/`digested`, the receipt line of a user message (`pickedUp` of `of`, skipped
  members left out), digest records ("N held messages released") linked to the messages they fold,
  and the group threads an agent's home-thread message can be moved to.

**Bridge connector** (`main/src/services/persistentAgents/connectors/bridge/`). Connects agents
that cannot be called directly: the vendor's client talks to the cyboflow Bridge (an MCP URL plus
a pairing code, or an HTTP base plus a one-time token). The only protocol-1 calls left are the
connection create (`POST /bridge/v1/connections`) and the v1 revoke of a connection the account
directory never took; everything else goes through `ThreadsRelayClient`
(`threadsClient.ts`), the `ThreadsTransport` the thread workers depend on, on the same request
pipeline (gate, device token per request, safe origin, the device-wide request budget of 100/min,
size cap, error classification). Reading the state, switching the history option off and deletes
pass a closed entitlement gate. An optional account-wide doorbell WebSocket (`/bridge/v2/doorbell`)
only brings feed reads forward; everything works without it. Until the cloud sign-in is unlocked
(about 10 s after start) and for the Bridge's start delay, calls see a locked account or a stopped
client and make no request. A 5xx or network failure is retryable (a thread-API 5xx, network or
malformed answer never starts the offline clock); a revoked device marks the cloud account revoked; the v1 revoke of a
connection whose bind has begun answers 426 `connection_bound` and is read as "bound elsewhere",
never as "update required". The wire contract is `shared/types/relayProtocol.ts`, the
only source of route names, shapes, error codes, enums and id formats; it is vendored byte-identical
and pinned by a checksum test, and changes land in both repos the same day. `wireBridgeConnector`
registers nothing when there is no cloud account (release builds).

**Gating and kill switches.**

| Condition | Cloud sign-in | Agents core | Nav / pane / credentials | Bridge network |
|---|---|---|---|---|
| Release build | not constructed | never boots | hidden | none |
| Dev, toggle off | idle, no boot unlock | idle | hidden | none |
| Dev, toggle on | boot unlock at +10 s | running | shown | per availability |
| `CYBOFLOW_DISABLE_PERSISTENT_AGENTS=1` | no boot unlock (user actions still unlock) | no boot; reads answer, mutations refuse | hidden | none |
| `CYBOFLOW_DISABLE_BRIDGE=1` | unaffected | running | Bridge connections show "Disabled on this computer" | none |
| `CYBOFLOW_DISABLE_AGENT_THREADS=1` | unaffected | running; thread workers make no request, reads answer, posts stay pending | shown; threads read as paused | no thread API request |

Turning agents off keeps every row; turning it back on resumes the same device and connections.

### System view (`cyboflow.system` / `cyboflow.monitorReap` / `cyboflow.worktreeMonitor`)

A top-level Sidebar view ("System · live process & worktree monitor"; `systemOpen` in
`navigationStore.ts`, `SystemView` in `frontend/src/components/cyboflow/`, rail item absent on
Windows) whose job is **reaping**: killing runaway processes and pruning stale worktrees. Design
and measured cost budget: `docs/design/process-worktree-monitor.md`; live macOS smoke evidence:
`docs/smoke/system-view-live-smoke.md`. It was designed as "Monitor" — `cyboflow.monitor`
(`routers/monitor.ts`) is the unrelated per-run supervisor-chat router, hence the System names.

- **Read side — `cyboflow.system.snapshot`** (`routers/system.ts`, setter-injected provider like
  `health.ts`; concrete provider `services/systemSnapshotProvider.ts`, wired at boot). One query
  returns processes, the worktree registry + disk-usage tri-state, and ports/sockets
  (`orchestrator/systemTypes.ts`). Processes come from ONE `ps` scan per snapshot
  (`services/processSnapshot/processSnapshotService.ts`), unioned with the managers' owned-handle
  lists and classified by `classify.ts` into **owned / foreign / orphan / suspected**. Only
  `orphan` is ever sweep-eligible; `foreign` is read-only and `suspected` (cyboflow-shaped
  ancestry, no spawn marker) is a distinct result variant that cannot be promoted. Ownership
  rests on the spawn marker (`CYBOFLOW_INSTANCE` / `CYBOFLOW_WORKTREE`, stamped at every spawn
  site by `utils/spawnMarker.ts` and enforced by `utils/__tests__/spawnMarkerCoverage.test.ts`);
  the marker reader only exists on linux. On macOS/Windows a process this app holds a manager
  handle for still classifies `owned`, marker-less cyboflow-shaped processes classify
  `suspected` and everything else `foreign`; `orphan` needs a marker naming a dead instance, so
  no sweep-eligible orphans appear on those platforms. Unrelated host processes (`foreign` with
  no instance id) are classified but dropped before the wire, so the snapshot never carries the
  whole host `ps` table; another live instance's children stay, read-only. The worktree registry (`services/worktreeRegistry.ts`, served by
  `cyboflow.worktreeMonitor`) is a derived read model — `sessions` ∪ `workflow_runs` ∪
  `WorktreeManager.listWorktrees()` — with no table of its own. On win32 the router stays
  registered; only `du` sizing is reported `unsupported`.
- **Write side — `cyboflow.monitorReap`: resolve → confirm → execute.** Every destructive action
  (Prune, Kill tree, Kill all of a type — scoped to the selected project's worktrees, Reap all
  stale — orphan processes are machine-wide by design) first calls `resolve`, which builds a
  `ReapManifest` server-side (`services/monitor/reapManifest.ts`: targets, fresh target-scoped
  `du`, dirty/ahead counts from a fresh one-shot `probeWorktreeGit` read — the `GitStatusManager`
  cache is only the fallback when the probe yields nothing — and descendant PID counts) and stashes
  it in memory (~60 s TTL) under a server-minted id. The renderer shows exactly that manifest in
  `ManifestConfirmDialog` / `KillProcessConfirmDialog`, then calls `execute` with **only the
  id**. A fabricated, expired, replayed or drifted id is rejected (`NOT_FOUND` /
  `CONFLICT` with a `MANIFEST_STALE` prefix) with zero destructive effect — the client can never
  execute something it did not see. The branch-delete choice ("Also delete branch", default off)
  is locked at resolve time. `reap-all-stale` only ever targets `orphan` worktrees/processes.
  Execution (`services/monitor/reapExecutor.ts`, `worktreePruner.ts`) kills the descendant tree
  via `killTree` (SIGTERM → SIGKILL after the 5 s grace), reaps Codex brokers, then removes the
  worktree through `WorktreeManager.removeWorktreeByPath`; owner session/run rows are left
  untouched, and a worktree is kept in place if any associated kill failed or survived.
  Survivors come back in the response's `errors`, never as a bare success.
- **Disk-sampling cadence — never the poll loop.** `ps` is ~free per tick, but `du -sk` costs
  ~0.5 s per worktree. `services/diskUsageService.ts` therefore measures lazily, **serially
  (concurrency 1)** and staggered, with a ~5 min TTL (`DISK_USAGE_TTL_MS`), eager `invalidate`
  from `WorktreeManager`'s removal paths, and `requestFresh` (jumps the queue) used only by the
  manifest gate. Status is a tri-state — `measured | measuring | queued` — and the UI never
  renders an unmeasured value as "0 MB". `node_modules` is deliberately included in the
  measurement (it is the reclaim). No timer lives in the router or provider: the renderer's
  `useSystemSnapshot` hook polls every 2.5 s only while the view is mounted (`enabled` gate), so
  with the view closed no `ps` or `du` runs.
- **`in_place` / `is_main_repo` prune guard.** The project's own checkout is never prunable. The
  registry tags such entries `prunable: false` in the returned shape itself; `buildReapManifest`
  rejects them (`not_prunable`), `worktreePruner` refuses them again at execution, and the UI
  renders Prune disabled with a stated reason on both the card footer and the `⋯` menu.

### Telemetry (`main/src/services/telemetry/`)

Opt-out, anonymized. Both SDKs init once at boot from the resolved config (`initTelemetry` in
`telemetry/index.ts`):

- **Errors — Sentry** (`@sentry/electron`). Fires only from **packaged `.dmg` builds**
  (`app.isPackaged`); under `pnpm dev` errors surface in the console, so Sentry stays off.
  Every outbound event/breadcrumb passes through the **scrub chokepoint** (`telemetry/scrub.ts`):
  stack-frame paths reduced to basenames, home dirs → `~`, `server_name`/`extra`/`user`
  dropped, console breadcrumbs dropped — so user source, file paths, repo names, and prompts
  never leave the machine.
- **Usage — Aptabase** (`@aptabase/electron`, no identifiers). Gated by the config flag
  (default on for packaged builds, off under `pnpm dev`) plus a baked app key — every event
  carries the `environment` tag for channel filtering. Renderer events flow through a typed
  closed-union helper
  (`frontend/src/utils/telemetry.ts` → `trackEvent`) over the fire-and-forget `telemetry:track`
  raw-IPC channel → `main/src/ipc/telemetry.ts` → `trackUsage`. Props are scalar/enum only by
  construction (never user content).

**Environment gating** (`telemetry/environment.ts`, `TelemetryEnvironment = 'local' | 'dev' | 'stable'`)
resolves from `app.isPackaged` + the stamp in `buildInfo.json`. `scripts/inject-build-info.js`
stamps **every** packaged build: `CYBOFLOW_BUILD_ENV` (`stable`/`dev`/`local`) wins when set
(e.g. the Windows installer workflow sets it to the variant); otherwise
the stamp follows the build **variant** (`build:mac:dev*` → `dev`, every other `build:mac*` →
`stable`) — so a hand-built `.dmg` handed to a tester reports a filterable environment instead
of hiding under `local` (pre-fix `build:mac` artifacts, e.g. 0.1.14, still report `local`).
Set `CYBOFLOW_BUILD_ENV=local` explicitly for a throwaway build that must not pollute release
telemetry. This `environment` is telemetry-only and **distinct from the `variant` field**
(About-dialog/updater metadata).

| Build | environment | Errors | Usage |
|---|---|---|---|
| `pnpm dev` (unpackaged) | `local` | off | off |
| explicit `CYBOFLOW_BUILD_ENV=local` `.dmg` (or pre-fix unstamped) | `local` | on (tagged `local`) | on |
| any `build:mac*` `.dmg` (stable release) | `stable` | on (tagged `stable`) | on |
| `build:mac:dev*` `.dmg` (Cyboflow Dev release) | `dev` | on (tagged `dev`) | on |

Credentials come from env (`SENTRY_DSN`, `APTABASE_APP_KEY`, e.g. `.envrc.local`); a missing key
disables that SDK. Opt-out lives in config (`telemetry.errorReportingEnabled` /
`usageMetricsEnabled`, both default `true`) alongside a one-time anonymous `installId`; UI in
**Settings → Privacy & Telemetry**. Init reads config at boot, so toggles take effect next launch.

### IPC Layer

Two parallel surfaces are wired today:

1. **Raw Electron IPC** under `main/src/ipc/` — one file per domain (`session.ts`, `git.ts`,
   `panels.ts`, `cyboflow.ts`, etc.). `main/src/ipc/index.ts` registers all handlers at boot.
2. **tRPC via `trpc-electron`** under `main/src/orchestrator/trpc/` — the root `appRouter`
   in `router.ts` exposes all procedures under a single `cyboflow` namespace
   (`cyboflow.runs.*`, `cyboflow.approvals.*`, `cyboflow.workflows.*`, `cyboflow.events.*`,
   `cyboflow.health.*`). The renderer uses the typed tRPC client via the bridge wired by
   `exposeElectronTRPC()` in `main/src/preload.ts` and attached by
   `attachOrchestratorTrpcToWindow` in `main/src/index.ts`.

The tRPC surface is now the canonical transport for all `cyboflow.*` channels. The
`trpc-cutover-and-legacy-tree-cleanup` epic (TASK-713 through TASK-717) completed the
migration: the four raw-IPC channels (`cyboflow:listWorkflows`, `cyboflow:startRun`,
`cyboflow:listRuns`, `cyboflow:mcp-health`) have been replaced by
`cyboflow.workflows.list`, `cyboflow.runs.start`, `cyboflow.runs.list`, and
`cyboflow.health.mcpServer` respectively. The unwired duplicate tRPC tree that previously
lived in `main/src/trpc/` has been deleted (TASK-717).

#### cyboflow.* transport status

**Raw-IPC stub** — handler present in `main/src/ipc/cyboflow.ts` but returns NOT_IMPLEMENTED:
- `cyboflow:approveRun` — a dead legacy raw-IPC stub. Approve/deny is now served live by the
  tRPC `cyboflow.approvals.*` procedures (below) routed through `ApprovalRouter`; this raw
  channel is unused by the renderer and kept only so the handler registration stays exhaustive.

The renderer is fully cut over to tRPC for all data-plane `cyboflow.*` procedures except
the `cyboflow:stream:<runId>` push channel.

**tRPC live** — all procedures in `main/src/orchestrator/trpc/routers/` with real
implementations wired today:
- `cyboflow.workflows.list` — list/seed workflows for a project.
- `cyboflow.workflows.get` — fetch a single workflow by ID.
- `cyboflow.runs.list` — list `workflow_runs` rows for a project (newest first).
- `cyboflow.runs.start` — launch a new workflow run.
- `cyboflow.runs.cancel` — cancel an in-flight run via `setCancelDeps()` injection.
- `cyboflow.runs.cancelAndRestart` — cancel a stuck run and enqueue a fresh run.
- `cyboflow.runs.getStuckInspection` — diagnostic data for a stuck run (stuck reason,
  pending approval payload, latest raw_events rows). Delegates to
  `getStuckInspectionHandler` in `main/src/orchestrator/inspectorQueries.ts`.
- `cyboflow.runs.sprintLanes` / `cyboflow.runs.onSprintLaneChanged` — sprint lane rows for a
  run + the per-run lane push subscription (backed by `SprintLaneStore`, injected via
  `setSprintLaneDeps()`; see "Sprint lanes" under Data Model).
- `cyboflow.health.mcpServer` — point-in-time MCP server health snapshot.
- `cyboflow.approvals.listPending` — list all pending approvals across runs.
- `cyboflow.approvals.approve`, `cyboflow.approvals.reject` — resolve an in-flight
  decisionPromise via `ApprovalRouter.respond()`.
- `cyboflow.approvals.approveRestOfRun`, `cyboflow.approvals.rejectRestOfRun` — per-run
  batch decision procedures.
- `cyboflow.events.onApprovalCreated`, `cyboflow.events.onApprovalDecided`,
  `cyboflow.events.onStreamEvent`, `cyboflow.events.setBadgeCount` — push subscriptions
  and badge management.
- `cyboflow.tasks.*` — entity-model reads + writes (board buckets across ideas/epics/tasks,
  detail editors, lineage edits). All writes delegate to `TaskChangeRouter.applyChange`.
- `cyboflow.tracker.*` — the Linear/Plane/Dart sync surface: stateless wizard probes, `connect`,
  connected-view reads (`connections` / `conflicts`), settings/disconnect/`syncNow`,
  `resolveConflict`, and the `onTrackerChanged` project subscription. The router reaches the
  sync service through the injectable facade in `main/src/orchestrator/trackerSyncBridge.ts`
  (its standalone-typecheck invariant forbids importing `services/`); entity writes still land
  through `TaskChangeRouter.applyChange` with a `linear`/`plane`/`dart` actor.
- `cyboflow.reviewItems.list` / `.get` — project review-inbox reads; `.resolve` / `.dismiss` —
  triage mutations through `ReviewItemRouter` (resolve returns `{ reviewItemId, resumed }`
  where `resumed` reflects aggregate-unblock); `.promoteToTask` — the only TWO-chokepoint
  operation (mints a task via `TaskChangeRouter` AND resolves the item via `ReviewItemRouter`).

All procedures are consumed by their respective Zustand stores and React components.

### Renderer (`frontend/src/`)

- **`components/panels/`** — Per-panel React components. Panel-type subdirs present today:
  `ai/` (shared chat-panel prop types in `AbstractAIPanel.tsx` + chat primitives in
  `ai/components/`), `claude/`, `logPanel/`. The Crystal-era
  `codex/` panel has already been removed.
- **Run center pane (tabbed surface)** — for an active run, `CyboflowRoot` mounts `RunCenterPane`
  (replacing the former WorkflowCanvas-over-RunBottomPane stack): a `CenterPaneTabStrip` over a
  content area over a collapsible `TerminalDock`. The pinned **Flow** tab hosts `WorkflowCanvas`
  (or `SprintSwimlaneCanvas` for sprint runs); **file** tabs render `FileTabRenderer` (a 3-col diff
  grid over `parseFileHunks`, opened from the right-rail File Explorer); **artifact** tabs render
  `ArtifactTabRenderer` (+ `LiveCanvasEmbed` for ui-prototype). Per-session tab state lives in the
  in-memory `centerPaneStore` (keyed by the run's parent session). The dock collapses via
  `display:none` and NEVER unmounts `RunBottomPane`/`InteractiveTerminalView` (xterm keep-alive).
- **`stores/`** — Zustand slices, one per domain. The directory listing is the source of truth
  (36 files today, one hand-maintained list would rot); worth naming: `backlogStore` (the
  3-table entity board buckets) and `reviewQueueStore` + `reviewQueueSlice` +
  `reviewItemsSlice` (the unified review-queue inbox across finding/permission/decision/
  human_task — the product differentiator). See `frontend/src/stores/` for the current set.
- **`utils/api.ts`** — Thin IPC call wrapper used by all frontend components for raw IPC.
- **`utils/cyboflowApi.ts`** — Helper for the raw `cyboflow:*` channels.
- **`trpc/client.ts`** *(via `trpc-electron` client)* — Typed entry point for
  `cyboflow.*` procedures defined in `main/src/orchestrator/trpc/routers/`.

### Shared Types (`shared/types/`)

Both packages import from here via `../../../shared/types/...`. Changing types here is a
cross-package concern.

- **Inherited from Crystal:** `panels.ts`, `aiPanelConfig.ts`.
- **Cyboflow-era:** `cyboflow.ts`, `workflows.ts`, `approval.ts`, `approvals.ts`,
  `cliSpawn.ts` (the CLI-manager spawn contract: `CliSpawnOutcome`, `LaneSpawnEnv`),
  `mcpHealth.ts`, `stuckDetection.ts`, `stuckInspection.ts`, `claudeStream.ts`,
  `unifiedMessage.ts`, `substrate.ts`, `tasks.ts` (the 3-table entity model: `IdeaRow` /
  `EpicRow` / `TaskRow`, `TaskChangeAction`, board types), `reviews.ts` (`ReviewItem`,
  the per-kind payload union, `ReviewItemChangeAction`).
- **Transport contract:** `trpc.ts` re-exports the inferred `AppRouter` type from
  `main/src/orchestrator/trpc/router.ts` so the renderer's `trpc/client.ts` is fully typed
  without importing main-process code.

## Frameworks & External Dependencies

- **Electron 44** — Desktop shell. `electron-builder` for packaging/signing; `@electron/rebuild`
  for native module rebuilds against Electron's Node ABI.
- **React 19 + Vite 6** — Renderer. Tailwind CSS for styling; `clsx` + `tailwind-merge` via `cn()`.
- **Zustand 5** — Renderer state. One slice per domain; no Redux.
- **better-sqlite3 13** — SQLite, synchronous, WAL mode (N-API prebuild). Data-dir resolution is per-kind
  (`getCyboflowDirectory()`, `main/src/utils/cyboflowDirectory.ts`) — see `docs/UPDATES.md` for
  the full table. The legacy `~/.crystal/` path has already been removed.
- **@anthropic-ai/claude-agent-sdk 0.3.x** (exact pin in `package.json`) — In-process Claude Code invocation via `query()`
  and `PreToolUse` hooks for approval routing. This is the live path; no `claude` CLI binary
  is spawned.
- **@openai/codex 0.153.3** — Direct dependency (both root and `main/package.json`) that
  bundles per-platform native `codex` CLI executables (resolved by
  `panels/codex/codexExecutablePath.ts`), not merely a thin API client. `CodexPtyManager` /
  `CodexSdkManager` (`panels/codex/`) spawn it as an external process — one of four agent
  providers alongside Claude, OMP, and pi (see **Services**). It is asar-unpacked
  (`node_modules/@openai/codex*/**` in `package.json` `build.asarUnpack`) so the packaged app can
  execute the bundled binary outside the archive.
- **@homebridge/node-pty-prebuilt-multiarch 0.12.0** — PTY sessions. Pre-built binaries;
  rebuilt for Electron ABI by `electron-builder install-app-deps` postinstall. Used by the
  terminal panel (`terminalPanelManager`), the run user-shells (`runShellManager`) and the
  interactive CLI substrates (`AbstractCliManager` and its per-provider PTY managers).
- **@modelcontextprotocol/sdk 1.29.0** — For the cyboflow MCP server (runs as a stdio
  subprocess; entry point asar-unpacked, see below).
- **trpc-electron 0.1.2** — Typed `electron-trpc` bridge between the renderer client and
  the main-process `appRouter`.
- **p-queue 7.4.1** (via `simpleTaskQueue.ts` wrapper) — Per-run mutation serialization.
- **@sentry/electron 7.13.0 + @aptabase/electron 0.3.1** — Anonymized, opt-out telemetry.
  Sentry = crash/error reporting (main + renderer + native crashes); Aptabase = privacy-first
  usage metrics (no identifiers). Both init in the main process behind opt-out config flags +
  client credentials (`SENTRY_DSN`, `APTABASE_APP_KEY`); absent either → silent no-op. Creds
  resolve from the runtime env var (pnpm dev) **or**, when absent, the keys BAKED into
  `buildInfo.json` at build time by `inject-build-info.js` — the only source in a distributed
  packaged app, whose runtime env has none of the build shell's vars. See the **Telemetry**
  component below.
- **Playwright** — E2E tests only.

## Data Model

Schema in `main/src/database/schema.sql`; incremental migrations run in two phases inside
`DatabaseService.initialize()` (see `main/src/database/database.ts`):

- **Phase 1 — inline migrations** inside `runMigrations()`: hand-written `ALTER TABLE` /
  `CREATE TABLE` blocks gated on `PRAGMA table_info` checks and on `user_preferences` marker
  keys (e.g. `claude_panels_migrated`, `diff_panels_migrated`,
  `unified_panel_settings_migrated`, `folder_session_order_fix_applied`). These are the
  legacy Crystal-era migrations and run unconditionally on every boot (each block is
  idempotent via the marker check).

- **Phase 2 — file-based migrations** via `runFileBasedMigrations()` (added in TASK-151),
  called at the tail of `runMigrations()`: reads `main/src/database/migrations/NNN_*.sql`
  files (numeric prefix `NNN`), sorts them by prefix, and applies each whose
  `file_migration_applied:<filename>` key is not yet in `user_preferences`. The ledger
  uses the same `user_preferences` table as the inline markers; the
  `file_migration_applied:` prefix namespaces file-runner entries from inline ones.
  On upgrade installs, `runFileBasedMigrations()` also backfills
  `file_migration_applied:003_add_tool_panels.sql`, `...004...`, and `...005...` when
  the corresponding inline markers are present, so those files are never double-applied.
  Each file runs STATEMENT BY STATEMENT inside one transaction, with the ledger stamp
  written in that same transaction, and the runner is FAIL-CLOSED: only an
  already-applied `ALTER … ADD COLUMN` / `CREATE …` is skipped, and any other error
  aborts boot with a blocking dialog rather than running the app against a schema its
  code does not match. Authoring rules: `docs/CODE-PATTERNS.md` → "SQLite migrations:
  idempotence is per STATEMENT".

Core tables inherited from Crystal: `sessions`, `tool_panels`, `execution_diffs`, `projects`.
Cyboflow-era run-substrate tables (migration `006_cyboflow_schema.sql`): `workflows`,
`workflow_runs`, `raw_events`, `approvals` — designed in system design §5. (006 also created a
`messages` table that never had a writer; migration 148 dropped it.)

#### Entity model — 3 tables + a single shared board (migration 015)

The DB-canonical backlog is a **3-table entity model**, one table per type — table identity IS
the type discriminator (no `type` column):

- **`ideas`** — captured input. Carries a nullable `scope` size hint (`'small' | 'large'`, set
  at idea-spec time). No lineage FK.
- **`epics`** — `originating_idea_id` FK→`ideas`. Created only on the LARGE-idea branch.
- **`tasks`** — `parent_epic_id` FK→`epics` + `originating_idea_id` FK→`ideas` (small-idea
  branch carries the idea directly) + `entry_stage_id` (planning stage captured at first
  execution; revert target).

Each table carries its own columns plus a single markdown `body` column, a `priority`, a
`category` classification (`'feature' | 'bug' | 'chore'`, default `'feature'` — migration
059, mirroring `priority`), a `version` (optimistic concurrency), and a
`(board_id, stage_id)` placement onto **one shared board**. Migration `042_collapse_board` narrowed the board to 4 canonical stages, and
migration `066_in_development_stage` re-introduced the derived position-7 **In development**
stage — **5 canonical stages** today, kept at their original positions (seeded by
`seedDefaultBoard`); they form a union view across all three entity types:

| # | Stage | Owner | Notes |
|---|-------|-------|-------|
| 1 | Idea | idea | Raw input captured · decomposed ideas leave the board (see `decomposed_at`) |
| 6 | Ready for development | epic / task | Approved · queued — entities are CREATED here on plan approval |
| 7 | In development | epic / task | Derived, never hand-set — recomputed from run associations (see `docs/CODE-PATTERNS.md` → "Derived-stage recompute follow-ons") |
| 9 | Done | epic / task | Merged & archived — terminal; an epic rolls up here once all its children are Done |
| 10 | Won't do | any | terminal · hidden by default |

> **Removed positions: 2,3,4,5,8,12.** The former intermediate planning stages
> (Research / Idea spec / Epics extracted / Tasks extracted) and the `derived`
> Ready-to-merge stage are now invisible app state rather than board columns (position-7
> In development returned via migration 066); the old position-12 `Decomposed` terminal is now the `ideas.decomposed_at` stamp,
> and position-11 `Archived` was already removed by `024_archive_in_place` (in-place
> `archived_at` flag). Stages are DATA rows in `board_stages` (no enum/CHECK); the entity
> `stage_id` FK is `ON DELETE RESTRICT`, so 042 RELOCATES every occupant of a removed
> position to a kept stage on the same board BEFORE deleting the row (mirrors 024).

**Off-board buckets (042).** Three nullable TEXT stamps replace the dropped intermediate stages
and gate backend visibility: **`ideas.decomposed_at`** (a decomposed idea leaves the board,
reachable only via children, gate-driven, no cascade), **`epics`/`tasks.approved_at`** (`NULL` =
PENDING = backend-invisible + sprint-ineligible until the approve-plan gate REVEALS it per
entity through the chokepoint's `approved` toggle), and **`workflow_runs.plan_approved_at`** (the
create seam's pending-vs-visible switch; draft cleanup is REJECT-only at the gate and
triple-gated on cancel/dismiss teardown). The deferred-materialization mechanics — the reveal
toggle, `SprintLaneStore.createForRun`'s eligibility filter, the `runs.start` mixed-selection
rejection — are canonical in `docs/CODE-PATTERNS.md` → "Entity-aware write chokepoint" →
"Off-board buckets (migration 042)".

**Pending-draft terminal lifecycle.** A plan-gated run's PENDING drafts land in exactly one
bucket at every terminal state — zero permanent zombies:

| Terminal state | Draft outcome | Seam |
| --- | --- | --- |
| Reject option chosen at approve-plan | DELETED | `deletePendingDraftsOnPlanDecline` (exact reject-option match) |
| Plan approved | REVEALED + seed idea retired | `promoteTasksOnPlanApproval` (reveal awaited before agent resume) |
| `runs.cancel` / `runs.dismiss` of an unapproved run | DELETED | `deletePendingDraftsForRun` sweep |
| Run FAILS terminal | DELETED | shared sweep on the lifecycle `failed` seam |
| Cancel-and-restart | OLD run's drafts DELETED | shared sweep after the old run flips `canceled` |
| Run COMPLETES with `plan_approved_at` still NULL | REVEALED fail-soft | `promotePendingDraftsForRun` at `runs.end` (visible-but-unwanted beats invisible-then-deleted) |

The `ideas.scope` hint (`'small' | 'large'`) is the pre-extraction small-vs-large signal; the
post-extraction source of truth is the presence of epics. All four kept stages are `asserted`
(the `derived` execution stages collapsed away), so a task holds its entry stage until a run
actually merges — see `recomputeTaskExecutionStage` / `recomputeEpicStage` in `CODE-PATTERNS.md`.

- **`entity_events`** — polymorphic append-only audit log (`entity_type IN
  ('idea','epic','task','review_item','artifact')`, `entity_id`, per-`(entity_type, entity_id)`
  UNIQUE `seq`, `kind`, `actor`, optional `run_id`, `changes_json`). Replaces the old task-scoped
  `task_events`. Written ONLY inside the chokepoints' transactions. (Migration 035 widened the CHECK
  to add `'artifact'` via a recreate-rename — editing migration 015 in place would never re-run on a
  migrated DB, and SQLite cannot `ALTER` a CHECK.)
- **Task satellites** — `task_acceptance_criteria`, `task_dependencies`, `task_files`,
  `task_external_links` stay **task-scoped** (FK→`tasks`).
- **`task_ref_counters`** — per-`(project_id, type)` display-ref sequence (`IDEA-NNN`,
  `EPIC-NNN`, `TASK-NNN`).

#### Review queue — the unified human-attention inbox (migration 016)

- **`review_items`** — one project-scoped inbox aggregating everything that needs human
  attention. `kind IN ('finding','permission','decision','human_task','notification')` (the
  fifth kind added by migration 046); `status IN
  ('pending','resolved','dismissed')`; a per-item `blocking` boolean. The entity link is a
  **SOFT polymorphic** `(entity_type, entity_id)` pair — both nullable, `entity_type`
  CHECK-constrained to `(idea|epic|task)`, validated in code (the `ReviewItemRouter`), with NO
  per-type FK split (the referenced row may be deleted; the item survives for the audit trail).
  Lifecycle deltas reuse `entity_events` (no new event table). Kinds:
  - **finding** — emitted by Sprint agents via the `cyboflow_report_finding` MCP tool;
    non-blocking. Surfaced in a SEPARATE UI section so blocking items stay prominent.
  - **permission** — folds the real-time PreToolUse/approval path; `blocking=true`.
  - **decision** — minted by the `approve-idea` / `approve-plan` human gates; resolving one
    AUTO-RESUMES the run, subject to **aggregate-unblock** (a run stays `awaiting_review` until
    ALL of its blocking `review_items` resolve).
  - **human_task** — manual to-do; `blocking` per item. Triage can resolve / dismiss / promote
    a finding to a real task (minted through `TaskChangeRouter`).
  - **notification** — non-blocking FYI rows (migration 046; e.g. dynamic-workflow
    notifications formerly filed as `human_task`).

##### Session close-out and the delivered-session invariant

Archiving a session (`sessions:delete`) dismisses its pending review items —
`dismissPendingReviewItemsForSession`, with `backfillArchivedSessionReviewItems` as the
boot-time backstop. That seam is reached by a plain dismiss AND by the merge / create-PR
close-outs, whose dialogs delete the session once the work is away.

Gates are dismissed unconditionally: a permission prompt or human gate on an archived
session has no live run to resume. **Findings are not**, when the session's work was
DELIVERED — `workflow_runs.outcome IN DELIVERED_RUN_OUTCOMES`
(`merged` | `integrated` | `completed` | `pr_open`, `shared/types/cyboflow.ts`). A finding
describes code, and delivered code is in the tree, so the finding still applies. Before
this carve-out existed, a merge destroyed the findings it had just produced milliseconds
later, and the Insights compounding surface — which only offers findings from a delivered
session — was unreachable by construction. Migration 106 restored the rows already lost.

The invariant: `reviewItems.list({ requireDeliveredSession: true })` (what SHOWS findings)
and `DELIVERED_SESSION_FINDING_CARVE_OUT` (what KEEPS them) read the SAME outcome set. If
they drift, findings are either kept and never shown, or shown after being swept.

`'completed'` is the human's Mark-complete stamp for work that landed by a path the app
never observed (the agent merged it in chat). It is written only by
`stampSessionRunsCompleted`, whose guard is "not already delivered" rather than the
`outcome IS NULL` used elsewhere — the runs needing this correction have almost always
already recorded `canceled` / `interrupted`. The close-out dialogs decide whether to offer
it from `sessions:get-delivery-state`, which pairs that DB stamp with a git probe
(`WorktreeManager.getBranchLandingState`) covering fast-forward, cherry-pick, and squash
landings.

#### Run artifacts (migration 035)

- **`artifacts`** — run-scoped deliverables surfaced as center-pane tabs + a right-rail Artifacts
  panel. One row per `(run_id, atype)` (`atype IN
  ('idea-spec','decomposed-stories','screenshots','ui-prototype','generic','arch-design')`,
  widened by migration `045_arch_design_atype`); `mode` (`template`
  re-derived-on-read vs `canvas` payload-backed), `committed` / `session_only` / `is_new` flags,
  `step_origin`, `source_ref` (soft link to the derived-from entity), `payload_json`, and
  `reported_at` (migration 143 — the LAST report's instant, re-stamped on every report
  including an identical no-op re-report, unlike `revision`; how a reader tells this round's
  critique from a previous walk's surviving one). `run_id`
  FK→`workflow_runs` ON DELETE CASCADE. All writes go through `ArtifactRouter.apply` (see Entity
  write chokepoints); deltas append to `entity_events` with `entity_type='artifact'`. Templated
  artifacts (idea-spec, decomposed-stories, arch-design) re-derive content from the entity model
  (arch-design extracts the idea body's `## Architecture design` section; its mint is
  content-gated on that section existing); auto-minted by
  the orchestrator when a completed step declares `WorkflowStep.outputArtifact`. Session-only
  (uncommitted) artifacts are dropped on session dismiss; committed ones persist. Quick sessions
  surface artifacts too, with no flow run in play: rows attach to the session's persistent
  `'__quick__'` chat sentinel run (`sessions.chat_run_id`) rather than a workflow-driven run, and
  neither MCP handler gates on workflow name or kind.

  Listing is SESSION-scoped wherever the consumer is the center-pane tab store (which is keyed by
  session, not run): `artifacts.listBySession` (JOINs `workflow_runs` on `session_id`) plus the
  `ArtifactChangedEvent.sessionId` field (stamped by `ArtifactRouter.emitChange` from
  `workflow_runs.session_id`, null for a parentless/legacy run) back a `useSessionArtifactsList`
  frontend hook returning a session's deliverables across ALL its runs — the `'__quick__'` chat
  sentinel plus any flow runs that session hosted. `QuickSessionCenterPane` and `RunCenterPane`
  both feed `useArtifactTabsSync` from this session-scoped list (falling back to the run-scoped
  `useArtifactsList` only when a run's parent session is unknown), so tabs survive the
  RunCenterPane ↔ QuickSessionCenterPane host switch: a deliverable minted mid-chat, or by an
  earlier flow run the session hosted, stays reachable in the tab store after that run ends
  instead of being pruned as "vanished" the moment the host with a narrower, run-scoped list takes
  over. The right-rail `ArtifactsPanel` mirrors this dual scope (`runId` xor `sessionId` prop).

#### Sprint lanes (migrations 022 + 023)

A multi-task **sprint** is ONE session-hosted `sprint` run seeded with N task ids: the
launcher creates a `sprint_batches` row plus one **lane** per task in `sprint_batch_tasks`
and stamps `workflow_runs.batch_id`. Stage parallelism is now **spec-derived** on BOTH
planes: `WORKFLOW_DEFINITIONS.sprint`'s (and `.ship`'s) `execute-tasks` step declares a
`step.fanOut` (`over: 'tasks'`, a 5-step `inner` chain, optional `maxConcurrency` — absent ⇒
`SPRINT_BATCH_CAP` = 5, `1` ⇒ serial; see `shared/types/workflows.ts` `FanOutSpec`). The
orchestrated plane (today's default) receives a runtime-generated instruction block derived
from that spec (`main/src/orchestrator/prompts/fan-out-instructions.ts`) telling the
orchestrator agent how to fan out per-task subagents and drive lanes itself in the shared
session worktree, reporting per-task progress (status + `current_step_id`) through the
`cyboflow_update_sprint_task` MCP tool; the programmatic plane's `FanOutDriver` walks the
same spec mechanically. Neither plane hardcodes the concurrency cap or the chain shape in
prose anymore — the workflow editor's fan-out toggle + concurrency control is the single
place that changes it. These lane tables are NOT entity-model tables — they have their own
single write chokepoint, **`SprintLaneStore`** (`main/src/orchestrator/sprintLaneStore.ts`),
and never route through `TaskChangeRouter` (board-stage derivation of the underlying tasks
still does). Lane status `'integrated'` means "task complete + committed in the session
worktree"; the session Merge close-out moves integrated lanes' tasks to Done and marks the
batch terminal. See `docs/proposals/parallel-sprint-design.md` for the full architecture.

#### Workflow A/B testing — variants, experiments, pairwise grading (migrations 048–050)

**Variants (048).** A `workflow_variants` row is a named, frozen snapshot of a workflow's
resolved definition (`spec_json`) plus per-variant config (agent prompt/model deltas in
`agent_overrides_json`, optional `model` / `execution_model` defaults, rotation `weight`).
Status is `draft` (default — pinnable, experiment-usable, never auto-rotated) | `active`
(in rotation) | `paused` | `retired`; **rotation is explicit opt-in** — any launch of a
workflow with ≥1 ACTIVE weight>0 variant gets a server-side weighted-random assignment at
the `RunLauncher.launch` seam (`VariantResolver`, injectable rng) unless the launch pins a
variant or the baseline. Runs stamp `variant_id`/`variant_label` (+ `experiment_id`/
`experiment_arm`) immutably at `createRun`, and **`spec_hash` is computed from the run's
EFFECTIVE spec** (the variant's frozen `spec_json` when present). Every per-run reader of a
workflow definition resolves the frozen spec via **`resolveRunFrozenSpec`**
(`main/src/orchestrator/runFrozenSpec.ts` — revision by `(workflow_id, spec_hash)`, live-spec
fallback); reading live `workflows.spec_json` per-run is a bug class (it also used to let a
mid-run edit change a running definition).

**Experiments (049).** A side-by-side A/B test is an `experiments` row owning ONE
pre-resolved `base_sha` and two arm sessions whose worktrees are pinned to that exact
committish, two arm runs (launched via `experiments.startSideBySide`), and — when
idea-seeded — one hidden per-arm CLONE of the seed idea. Arm entity writes are
**sandboxed**: creates stamp `entities.experiment_id` (+ epics/tasks land `approved_at`
NULL), `selectProjectBacklog` excludes tagged rows server-side, the plan-gate reveal paths
no-op for experiment runs, and a bidirectional `experiment_sandboxed` guard at
`TaskChangeRouter` denies cross-boundary updates in both directions (only orchestrator
promote/fold/sweep paths cross). `experiments.decide({winnerRunId|null})` folds the winner
clone back into the original idea, reveals winner entities, hard-sweeps the loser
(`deleteExperimentArmEntities`), and dismisses the loser session; `rerun` chains a fresh
head-to-head via `rerun_of_experiment_id`, `switchToRotation` activates both variants.
`workflow_runs.merge_sha` is stamped at merge close-out and `ideas/epics/tasks.caused_by_run_id`
is the manual post-merge-bug attribution link.

**Pairwise grading (050).** `experiment_comparisons` (UNIQUE per experiment) is a
self-contained verdict row: both arms' diffs are FROZEN onto it at capture (worktree-
independent), position-randomized judge samples aggregate to a `preference A|B|tie`, and
completion mints a blocking `kind='decision'` review item (gate `experiment-comparison`)
resolved by `decide`. The judge is an **ordered heterogeneous panel** of
`PairwisePanelSlot`s (mirroring `EvalWorker`'s rubric jury) — 2×Claude + 1×Codex in
production, wired at `index.ts`; **K is the panel's LENGTH**, one sample per slot in order,
and both Claude slots share ONE `ClaudePairwiseJudge` while the Codex slot gets its own
`makeCodexEvalJudgeQuery` closure (no `timeoutMs` override, so it inherits the 600s Codex
deadline against the Claude judge's 180s). The row-level `judge_model` scalar is stamped
from the FIRST Claude slot (a Claude judge resolves its model in its constructor; the Codex
one only after its first grade) — per-slot models live on each `per_sample_json` entry.
A slot failure is classified like the rubric jury's (`unavailable` / deterministic
`timeout`,`max-turns` / retryable `failed`) and the slot is dropped; if any sample survived,
a **bounded backfill** (≤2 extra draws, from the first Claude slot that graded OK) repairs
the ballot up to `min(3, panel.length)`, since an even 2-sample ballot turns a 1A/1B split
into an artificial tie. Backfill samples take `sampleIndex = panel.length + ordinal` (panel
survivors keep their gapped SLOT index — `sampleIndex` is a key, not a dense ordinal), and a
one-line degradation note naming each dropped slot is persisted into the `error` column
**on the complete row** (so `error IS NOT NULL` there is a healthy-but-degraded verdict, not
a failure). If NO sample survived and every failure was non-retryable, the whole-comparison
retry loop is skipped outright. The trigger is a workflow-agnostic terminal-status subscriber
(`terminalEvalSubscriber.ts` on `runStatusEvents`, all four settled statuses) that also
widens the run-eval snapshot to variant/experiment-tagged runs — gated by a run_evals
row-existence pre-check plus a step-ownership predicate so `human_influenced` is never
spuriously flipped, and by the `autoGradeVariantRuns` config toggle (default ON).
`PairwiseJudgeWorker` runs on its own serial queue beside `EvalWorker`. Per-variant rotation
stats (`selectVariantStats`, excluding experiment arms) power the Insights `04 Experiments`
section; the compare view is `ExperimentComparisonView` (center-pane overlay routed via
`navigationStore.experimentComparisonId`).

**Rotation experiments (058).** A running randomized rotation is itself a first-class
`experiments` row (`kind='rotation'`): it auto-OPENS when a workflow's weighted pool
reaches ≥2 arms (active weight>0 variants + the opted-in baseline), snapshotting the arm
set into `experiment_rotation_arms` (`'__baseline__'` sentinel row; label/weight
denormalized at open). **Arm-set membership is the experiment's identity**: a membership
change closes the running row as `superseded` and opens a lineage-chained successor
(`rerun_of_experiment_id`) — or silently replaces it when zero runs were attributed; pure
weight changes never close. The reconcile chokepoint lives INSIDE
`WorkflowRegistry.setVariantStatus/setBaselineRotation/deleteVariant/updateVariant`
(transactional with the write; boot reconciles all workflows). Attribution: only genuine
weighted rotation picks stamp `workflow_runs.rotation_experiment_id`
(`VariantResolver.resolveForLaunch` returns `VariantAssignment` provenance; pins/restarts
never stamp) — deliberately SEPARATE from `workflow_runs.experiment_id`, which drives the
side-by-side entity sandbox and must never see rotation runs. `experiments.decideRotation`
stamps decided+promotion FIRST (so the pauses below can't supersede it), adopts the
winning variant's spec (retire iff spec-only), and pauses every real-variant arm —
including a non-retired winner — so rotation can't instantly reopen; `abandonRotation`
mirrors it winnerless. Read surface: `selectRotationArmStats` /
`selectRotationExperimentRuns` / `selectRotationDashboardRows` (fan-out-safe
`selectVariantStats` shape, arm snapshot as driving set so zero-run arms render).
UI: rotation rows in Insights 04, a rotation mode of `ExperimentComparisonView`
(`RotationComparisonBody`: per-arm stats/run drill-down/declare-winner), and a
confirm-before-supersede modal in `VariantManagerSection` gating membership-changing
config writes while a rotation runs.

#### Migration files

Migrations are numbered `NNN_*.sql` files directly under `main/src/database/migrations/`,
applied in numeric order by `runFileBasedMigrations()` (see "Phase 2" above). The directory
listing is the source of truth for which migrations exist — it is intentionally NOT enumerated
here, since a hand-maintained file list rots the moment a new migration lands. A few are
structurally load-bearing enough to be worth naming: `015_entity_model_rebuild.sql` (the 3-table
entity model + `entity_events`), `016_review_items.sql` (the unified review inbox), and
`042_collapse_board.sql` (narrows the board to its 4 kept stages — see "Entity model" and
"Off-board buckets" above for the full detail on each). 015 and 016 are forward-only with no
backfill (no prod data existed); the destructive DROP+recreate in 015 is intentional and safe.

`copy:assets` (in `main/package.json`) copies BOTH `*.sql` migrations and the workflow `*.md`
prompt bodies into the build output, so new migrations and prompt files ship in packaged builds.

### Custom views (migration 132)

Users compose named **views** of the Human review queue and Project overview pages out of
**widgets** (`docs/proposals/CUSTOM-VIEWS.md`; the vocabulary deliberately avoids "variant", which
means a workflow A/B variant here). Three tables:

- `custom_views` — one row per saved view: `surface` (`review-queue` | `project-overview`),
  a case-insensitively unique `name` per surface, `layout_json` (`ViewLayout` from
  `shared/types/customViews.ts`), and a `revision` CAS token every `updateView` and every widget
  action check. The unmodified page is the sentinel view `default`, never stored; the active view
  per surface lives in `user_preferences` under `customViews.active.<surface>`.
- `custom_widgets` — the user's widget library. `published_spec_json` is what every surface
  renders; `draft_spec_json` + `authoring_session_id` hold the assistant's in-progress edit for
  ONE authoring session, so a draft never clobbers a published widget and a late save from an
  earlier session cannot bind to a newer slot.
- `widget_action_log` — a 1:1 side table on `agent_proposals` marking proposals created by a
  widget CTA (`operation_id` UNIQUE makes each click idempotent across transport retries).
  `agent_proposals` itself is NOT altered: migrations 125 and 138 recreate it from a fixed column
  list (each widening the `kind` CHECK), so an added column would not survive a ledger-wiped
  replay — and any future recreate must run with foreign keys OFF, or this table's FK cascades. `AgentThreadDbStore.listProposals`
  LEFT JOINs this table to keep widget clicks off the assistant rail; `listProposalsByStatus`
  (crash recovery) stays unfiltered.

Every widget is a declarative `WidgetSpec`: named `sources` (read-only SQL with `:params`, or an
allowlisted `insightsQueries` helper), per-source `transforms`, a `render` (a page section from
the catalog, a generic shape, or author HTML), and `actions` whose kinds are the proposal kinds
plus `navigate`. SQL runs on the same `{ readonly: true }` sibling connection and SELECT-only
validator as the assistant's `cyboflow_db_query` (`main/src/orchestrator/readOnlyQuery.ts`; the
widget profile additionally rejects `EXPLAIN` and `WITH RECURSIVE`). `WidgetDataService` caches
by a hash of the setting-resolved spec, honours a per-request `refreshSec`, and pauses a key
whose run exceeded 2 s until the spec changes or the user retries — repeat suppression, not a
pre-emptive budget (better-sqlite3 has no interrupt). Widget actions go through
`prepareProposal` (shared with the MCP propose handler) → `agent_proposals` → the same
`executeProposal` state machine the rail's Confirm uses, stamped `actor:'user'`; a
frame-originated request always passes a parent-owned confirm dialog showing the
server-resolved arguments.

Tier-3 (author HTML) widgets are served by `main/src/services/customWidgetServer.ts`, a single
process-global token-gated loopback server modelled on the design-prototype server, into an
`allow-scripts`-only iframe. The server origin is registered with the scripted-frame navigation
guard (`main/src/ipc/artifactFrameGuard.ts`), so any navigation off the origin is blocked with
NO `shell.openExternal` fallback — the reason `srcdoc` was rejected. The frame's origin is opaque
(`'null'`), so the parent authenticates messages by `event.source` identity and the guard, not by
origin string.

### Web viewer tabs + audit (migration 147)

- `session_web_tabs` — one row per web tab, keyed by the tab's opaque id (reused verbatim on
  restore, so grants, telemetry cursors and the renderer strip stay correlated). Restored tabs
  come back unloaded, `human_touched` included. A tab whose session key is not a `sessions` row
  (a run with no parent session) is simply not persisted — `insertTab` is guarded by `EXISTS`.
- `session_web_events` — the web audit trail: opens, closes, evictions, crashes, the human-touch
  latch, every consent request/answer/revocation, gated agent reads (`agent_read`) and every
  drive verb (`agent_drive`). Its own table because `raw_events` is run-scoped and cascade-deleted
  with the run, and a human's tab belongs to no run. `origin` is the redacted origin only;
  `detail` never carries a URL, selector or typed value. Kept across archive; removed only by a
  real session delete.

Neither table is mirrored into `schema.sql`. Numbered 147 because 146 went to usage accounting first.

## Build & Run

```
pnpm dev                  # Electron dev (Vite renderer + Electron main)
pnpm build:main           # Compile the main process — run at least once before `pnpm dev`
pnpm typecheck            # Type-check all workspaces
pnpm lint                 # ESLint across all workspaces
pnpm test:unit            # THE headless code-change AC gate (see below)
pnpm test:integration     # Tier-3 mocked-SDK itest suite; required for panels/claude changes
pnpm test:e2e             # Playwright against the BUILT Electron bundle (needs a display)
pnpm electron:rebuild     # Manual escape hatch for better-sqlite3 ABI drift (normally automatic — see below)
pnpm test:gate            # Day-gate integration test; manual/unscheduled
```

`pnpm dev`'s Electron half (`electron-dev` in `package.json`) waits on the Vite dev server and
then spawns Electron via `scripts/dev-electron.mjs` — a cross-platform Node launcher (so it
starts from `cmd.exe` too) that replaced a POSIX-only `wait-on ... && electron .` shell pipeline;
it owns the `--cdp` / `--inspect` / `--perf` flags (`dev:perf` forwards `--perf`) and strips
`NODE_OPTIONS` before spawning, since the Electron binary rejects some host-Node-only flags.

**`pnpm test:unit`** is the headless code-change AC gate: `pnpm --filter main test` +
`pnpm --filter frontend test` (vitest, both one-shot) + schema-parity checks + build-script
tests, chained by the root `test:unit` script.

**Which tests to run when.** `test:unit` is the gate for a *settled* tree — it is NOT the
per-change command, and it is NOT something every agent should run:

- **Inside a sprint/ship lane** (an implement / write-tests / task-verify subagent): run only
  the tests covering the lane's files — `cd main && npx vitest run <paths>`, or the `frontend`
  equivalent. The flow prompts already require this (`sprint/agents/write-tests.md`,
  `task-verify.md`). Two reasons. **Correctness:** lanes fan out into ONE shared session
  worktree (`SPRINT_BATCH_CAP` = 5 concurrent), so a full-suite run there also executes
  siblings' half-finished uncommitted edits — unrelated failures are noise, and green proves
  nothing about the lane's own task. **Cost:** each `test:unit` is two full vitest suites; a
  Codex sprint was measured running it 14–24× per run (Claude 4–6×), which saturates every
  core. The fork-width half of this is capped separately by
  `shared/types/testConcurrency.ts` (see `vitestForkCap.ts`).
- **Final verification** (`sprint-verify`, or an interactive session finishing a change):
  `pnpm test:unit` once, over the combined/settled state.

Prefer `npx vitest run` per workspace over `pnpm --filter <ws> test` for scoped runs — filter
recursion has broken bin PATH resolution in this repo.

**`pnpm test:integration`** runs the Tier-3 mocked-SDK `*.itest.ts` suite
(`vitest.config.integration.ts`, `main/src/**/*.itest.ts`) — a blocking CI job, and structurally
excluded from `test:unit`'s vitest include pattern (`main/vitest.config.ts` only collects
`*.test.ts` / `*.spec.ts`). REQUIRED, in addition to `test:unit`, for any change under
`main/src/services/panels/claude/` (see the "Testing note" under Dual-substrate above).

**`pnpm test:e2e`** drives the BUILT Electron bundle via Playwright's `_electron.launch()`
(fixture `tests/helpers/electronApp.ts`): it launches `main/dist/main/src/index.js` under
`NODE_ENV=production` against a throwaway `--cyboflow-dir` tmp data dir and attaches to the real
Electron window on screen — no Vite dev server, no `http://localhost:4521`, no Playwright
`webServer`. The `pretest:e2e` hook (`e2e:prereqs`) builds the prerequisites (`build:main` +
`build:frontend` + `electron:rebuild`) so the launched app has `better-sqlite3` on the
**Electron** ABI; the host-Node ABI is restored automatically the next time you run `test:unit`
or `test:integration` (see "The better-sqlite3 ABI ping-pong" below), or by hand with
`node scripts/ensure-sqlite-abi.mjs host`. Two config tiers: `playwright.config.ts` (full,
`workers: 1`, all specs — the app is launched per-test by the fixture) and
`playwright.ci.minimal.config.ts` (smoke: health-check + smoke + permissions specs only). The
seeded specs (`cyboflow-picker.spec.ts`, `standalone-terminal-panels.spec.ts`) boot the app once
to create the DB, then `seedProject()` inserts a project row directly via the `/usr/bin/sqlite3`
CLI (present on every macOS runner; better-sqlite3 can't be imported host-side post-rebuild).
`test:e2e` is **NOT** the headless code-change AC gate — it needs a real display. Run it locally
on macOS, or via `.github/workflows/e2e.yml` (macOS runner): its full tier runs nightly
report-only, while the minimal smoke tier (`test:ci:minimal`) is a blocking required PR check
("E2E smoke (macOS)", promoted 2026-08-14) and part of the release gate.

### The better-sqlite3 ABI ping-pong

**Mostly retired since better-sqlite3 v13 (the Electron 44 upgrade).** v13 is N-API: it ships one
runtime-agnostic prebuild per platform (`prebuilds/darwin-arm64.node`), and that single binary
loads under host Node (ABI 127) **and** Electron (ABI 149). Its loader (`lib/binding.js`) checks
`prebuilds/<platform>-<arch>.node` **first** and falls back to `build/Debug` / `build/Release`
only when no prebuild exists — so on every platform we ship, a locally compiled artifact is never
even loaded, and `pnpm electron:rebuild`, postinstall's `install-app-deps` and CI's
`rebuild-better-sqlite3-host.mjs` are no-ops for better-sqlite3 (its `binding.gyp` skips the
compile outright when a prebuild is present). Steady state is therefore *no* `build/Release`
artifact at all and every `ensure-sqlite-abi.mjs` call passing as a cheap no-op. The machinery
below is retained as a guard for a platform without a prebuild or a future non-N-API addon.
better-sqlite3 is also kept OUT of `pnpm.onlyBuiltDependencies`: pnpm 10.11 ignores the package's
`gypfile: false` and, for an allow-listed package, runs npm's implicit `node-gyp rebuild` at
install — harmless where a toolchain exists, but node-gyp's configure step needs a recognised
Visual Studio on Windows before `binding.gyp` can skip anything, which broke `pnpm install` on
`windows-latest` (VS 2026, unknown to pnpm's bundled node-gyp 11). `pnpm rebuild better-sqlite3`
stays a no-op that exits 0, so `rebuild-better-sqlite3-host.mjs` is unaffected.
`node-pty` is N-API as well and loads under both ABIs; the one post-packaging restore that
remains is an **arch** one, not an ABI one — the x64 mac builds compile an x64 `pty.node` that an
arm64 host cannot dlopen (see `docs/RELEASE-RUNBOOK.md`). The history below explains what the
machine was for:

`NODE_MODULE_VERSION` is a property of the **host binary**, not the module. Pre-v13 there was
exactly one compiled artifact — `node_modules/.../better-sqlite3/build/Release/better_sqlite3.node`
— and two hosts that `dlopen` it: Electron (`pnpm dev`, e2e, packaging) and host Node (vitest).
Whichever rebuilt last wins; the loser dies with a `NODE_MODULE_VERSION` mismatch far from its
cause. There was no way to hold both without a second install tree.

**This is now automatic.** `scripts/ensure-sqlite-abi.mjs <host|electron>` fronts the entry points
that care:

| Entry point | Ensures |
| --- | --- |
| `test:unit`, `test:integration`, `test:gate` | host ABI |
| `electron-dev` (`pnpm dev`) | Electron ABI |

It **probes first** — a real `new Database(':memory:')` in a fresh child process, under host Node
or under Electron-as-Node (`ELECTRON_RUN_AS_NODE=1`) as appropriate. If the artifact already
loads, it exits immediately, so steady state is a ~50ms no-op. Otherwise it swaps in a cached
artifact (`.abi-cache/`, gitignored) — the addon is a single file, so a flip is a copy rather than
a multi-minute recompile. The cache fills itself: before overwriting a working artifact it banks
that artifact under the ABI it satisfies. Keys pin platform, arch, better-sqlite3 version, and the
host's ABI-defining version, so a Node/Electron/better-sqlite3 upgrade **misses** rather than
restoring a stale artifact that would `dlopen`-fail. Only a genuine miss rebuilds, delegating the
host case to `scripts/rebuild-better-sqlite3-host.mjs` (which retries once with a forced source
build — a bare `pnpm rebuild` can silently leave a stale wrong-arch prebuild behind).

Two things it does NOT cover:

- **Direct `npx vitest run`** — the lane-scoped command (see "Which tests to run when") bypasses
  pnpm scripts entirely, so no guard runs. If it dies on `NODE_MODULE_VERSION`, run
  `node scripts/ensure-sqlite-abi.mjs host` by hand.
- **Release and packaging paths** — `build:mac:*`, `e2e:prereqs` and the root `postinstall` are
  deliberately untouched. They already rebuild explicitly, and they are the riskiest scripts in
  the repo to change.

Diagnostics: `node scripts/ensure-sqlite-abi.mjs --check <target>` reports which ABI the installed
artifact satisfies **without** swapping, rebuilding, or writing to the cache — safe against a
checkout whose app is live. `--print-key <target>` prints the cache key.

**Worktree caveat.** Node resolution walks UP the directory tree, so a git worktree with no
`node_modules` of its own resolves the **parent checkout's** better-sqlite3 — one artifact shared
with the parent's dev server and every sibling worktree. Reading it is pre-existing behaviour (a
worktree's vitest already loads the parent's addon); an ABI swap, however, is a write felt by all
of them, so the script announces it. Give a worktree its own `pnpm install` to opt out. Note that
`pnpm electron:rebuild` no-ops in a worktree that has no local `node_modules`.

**`pnpm electron:rebuild`** remains the manual escape hatch, rebuilding for the Electron ABI, as
do the `e2e:prereqs` / `build:mac:*` scripts.

Do NOT assume the root `postinstall` (`node scripts/apply-pty-napi-prebuilds.js && node
scripts/install-app-deps.js` — the first step aliases node-pty's installed prebuild to the name
`@electron/rebuild` looks for, so it never falls through to a node-gyp source build; the second
wraps `electron-builder install-app-deps` and skips it on win32, where a rebuild is neither needed
nor possible without a node-gyp-recognised Visual Studio; see `docs/WINDOWS-BUILD.md` → "node-pty
and `@electron/rebuild`") leaves better-sqlite3 on the Electron ABI. `install-app-deps` reports `finished moduleName=better-sqlite3`, but with
`buildFromSource=false` it can resolve a **host-ABI prebuild** and leave NMV 127 in place —
measured on a fresh worktree install, where `pnpm dev` would then have died on
`NODE_MODULE_VERSION`. Which is the point of the guard: measure the artifact, never infer its ABI
from which command last ran.

**`pnpm test:gate`** is the day-gate integration test; it requires `claude` on PATH plus real
API access and is manual/unscheduled — not part of `test:unit` or CI.

Packaging/releases: per-arch DMGs (no universal build) — see
`docs/RELEASE-RUNBOOK.md`.

### asarUnpack contract

Anything executed as a real file — a spawned subprocess script, a native binary,
a `dlopen`ed addon — cannot live inside the ASAR archive and must be listed in
`package.json` `build.asarUnpack`. The current entries and why each exists:

- `node_modules/**/*.node` — native addons (`better-sqlite3`, `node-pty`
  prebuilds) must be real files for `dlopen`.
- `node_modules/@anthropic-ai/claude-agent-sdk-darwin-*/**` — the Agent SDK's
  per-arch bundled `claude` executable, spawned as an external process both by
  the SDK's `query()` runtime and by the interactive substrate's PTY.
- `node_modules/@openai/codex*/**` — the bundled per-platform `codex` CLI
  binaries (resolved through `app.asar.unpacked` by
  `panels/codex/codexExecutablePath.ts`).
- `node_modules/@steipete/peekaboo-mcp/**` — the bundled Peekaboo CLI the
  `native-screen` modality runs (`main/src/services/visualVerify/peekabooExecutablePath.ts`):
  the grant probe (`peekabooGrantProbe.ts`) and the deployed driver both spawn it.
- `main/dist/main/src/orchestrator/mcpServer/**/*.js` — `cyboflowMcpServer.js`,
  spawned as an external `node` subprocess (the per-session Cyboflow MCP
  server; the worked example below).
- `main/dist/main/src/orchestrator/shellHooks/**/*.js` — the PTY hook scripts
  (Stop / PreToolUse / question hooks) that the interactive `claude` CLI
  executes as external commands; resolved via `process.resourcesPath` in
  `interactiveSettingsWriter.ts`.
- `main/dist/main/src/orchestrator/verify/driver/**/*.js` — the visual-verify
  driver CLI, run as a subprocess by `verificationAgentRunner.ts`.

Post-sign, `build/afterSign.js` sweeps the unpacked tree as a tripwire and
warns if any `*.jar` lands in it (unsigned native code inside JARs can fail
notarization — see `docs/signing/APPLE_DEVELOPER_SETUP.md`).

**The worked example** — `cyboflowMcpServer.js` is spawned as an external
`node` subprocess. Node cannot execute files from inside an ASAR archive, so
the script must be placed **outside** the archive at package time.

In a packaged build, electron-builder places the script at:

```
<app>.app/Contents/Resources/app.asar.unpacked/main/dist/main/src/orchestrator/mcpServer/cyboflowMcpServer.js
```

`scriptPath.ts` (`resolveMcpServerScriptPath`) resolves the script at runtime:

- **Packaged mode** — `path.join(process.resourcesPath, 'app.asar.unpacked/main/dist/main/src/orchestrator/mcpServer/cyboflowMcpServer.js')`.
  No filesystem writes occur; the file is already asar-unpacked.
- **Dev mode** — `path.join(__dirname, 'cyboflowMcpServer.js')` (the tsc-compiled
  sibling in `main/dist/main/src/orchestrator/mcpServer/`).

The result is memoized at module level (`cachedResolvedPath`). The old
read-from-asar / write-to-`~/.cyboflow/` extraction path has been removed (TASK-618).

The tsc emit layout for the main process is `main/dist/main/src/**` (mirroring
the source tree under `main/src/`). Any future subprocess script added under
`main/src/` that must be spawned externally in a packaged build needs a
targeted `asarUnpack` entry using the corresponding `main/dist/main/src/...`
path — avoid broad wildcards to minimise the unpacked-tree size.

See also `docs/packaging/root-deps-policy.md` for the workspace dependency
policy (which deps belong in `main/package.json` vs. root `package.json`, and
the list of confirmed dead dependencies pending removal).

## Planned / Not Yet Built

The approval-router / MCP-runtime gap that this section previously tracked has SHIPPED:
`ApprovalRouter`, the `OrchSocketServer` socket bridge, and the `cyboflow_*` MCP runtime
(including `cyboflow_report_step` and `cyboflow_report_finding`) are all live and wired in
`main/src/index.ts`. The only remaining stub is the dead `cyboflow:approveRun` raw-IPC handler,
superseded by the live tRPC `cyboflow.approvals.*` path (see "cyboflow.* transport status").

### Web viewer — deferred pieces

- **Screenshots of a web tab** (`include: ['screenshot']` on `cyboflow_read_web_tab`): needs a
  capture store under the data dir (0700/0600, quotas, TTL, deletion on revoke/dispose) and a
  CDP forced-frame capture for a hidden, non-painting view. Not built; the read returns text/DOM
  only.
- **Visual verification of embedded page content** must run under the `native-screen` modality:
  a CDP/Playwright page screenshot of the cyboflow window shows the web tab's anchor rect EMPTY,
  because the native view composites above the renderer surface.

### Team-tier v2 — long-horizon

The standalone-typecheck invariant on `main/src/orchestrator/**` keeps the orchestrator
extractable to a standalone Node service (ROADMAP-001 §6.3 — team-tier v2 target). No code
exists yet; the invariant is preventive. It is enforced mechanically in two layers: a
`@typescript-eslint/no-restricted-imports` override over that tree in `main/eslint.config.js`
(errors on `electron` and on any `**/services/**` specifier, with `allowTypeImports` on since
tsc erases those), and the ratchet test
`main/src/orchestrator/__tests__/standaloneInvariant.test.ts`, which scans the same tree for
the dynamic `require('electron')` forms no import rule can see and holds the frozen exemption
list — a list that may shrink but not grow, since a stale entry fails the test. The seam for
new code is the one the rest of the orchestrator already uses: depend on an interface
(`DatabaseLike`-style) or take the value from the boot wiring in `main/src/index.ts`, the way
the SDK-query factories receive their resolved `claudeExecutablePath`.

## Decisions & Trade-offs

See `docs/cyboflow_system_design.md` §2 (stack), §3 (fork rationale, cuts), §4 (principles).
Key standing decisions: macOS-only v1; no Redis; deterministic worktree names;
orchestrator self-contained inside Electron main (extractable to Node service for team tier).
The original v1 "no Codex" cut was later reversed — Codex now ships as an agent provider
alongside Claude, joined since by OMP and pi (see **Services**).
Telemetry is opt-out + anonymized: errors (Sentry) only from packaged builds, usage (Aptabase)
only from releases, all error payloads scrubbed of code/paths/prompts (see **Telemetry**).
