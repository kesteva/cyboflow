# Agent threads: live smoke matrix

A checklist a person runs against the staging cyboflow cloud with two desktop instances signed in to one
account, before agent threads are switched on for anyone else. Every step is `do -> expect`; tick the box when
the expectation held, and write down what you saw when it did not. A and B are the two instances.

The automated tests named under each step cover the behaviour on in-memory doubles (no network). This matrix is
what they cannot show: the real service, real timing, and what the screen says. Steps marked **look** need a
person to look at the UI; the rest can be driven and checked with the vendor-side HTTP calls below.

What the service does behind these steps (storage, scheduling, the operator tooling that moves its clock, sets
its limits or bumps its recovery generation) is described only in the private operations runbook. The steps
that need an operator action say so; they are not reproduced here.

**Blocked steps.** The staging operator tooling some steps need (reading a record's stored expiry, lowering the
kept quota, running the expiry pass with the service clock moved ahead) is not built yet. Those steps are marked
**Blocked: operator tooling not built**. Until it exists they cannot be run, and a pass of this matrix counts only
the steps that are not blocked; say so when you record the run. Their automated tests still run.

## Deploy order

This build makes only two protocol-1 calls: creating a connection and revoking one the account directory never
took. Everything else, every connection action included, goes through the account directory and the thread API,
and a post to an agent whose connection is not bound yet waits for the bind. Against a service where agent threads
are off (or not deployed), this build shows its agents from what it already holds, receives and sends nothing, and
refuses connect, reconnect, a new pairing code, the test message and disconnect; the thread shows "Threads are
paused" and each post "Waiting · threads paused". So switch agent threads on in an environment before a build
with this change reaches the users of that environment (dev builds point at staging), and know that switching
them off again stops everything the same way.

## Setup

1. **Two devices on one account.** Use one staging account that has the Bridge entitlement and sign each instance
   in to it through the app's cyboflow cloud sign-in: each sign-in is its own device. For an unattended run, the
   operator can instead mint one device credential per instance (step 4); until that operator tooling exists, sign
   in through the app.
2. **Two data directories**, short on purpose (a long path breaks the control socket, whose limit is about 104
   characters): `~/.cyboflow_th_a` and `~/.cyboflow_th_b`. If a directory was copied from another run, remove
   `<dir>/electron/Singleton*` and `<dir>/sockets/orch.sock` first. Each gets a `config.json` of
   `{"agents":{"enabled":true},"cloud":{"origin":"staging"}}` (a dev build already defaults to staging).
3. **Launch each**, from this checkout after `pnpm build:main` once:
   - A: `CYBOFLOW_DIR=~/.cyboflow_th_a CYBOFLOW_CDP_PORT=9241 CYBOFLOW_VITE_PORT=4531 CYBOFLOW_INSPECT_PORT=9251 pnpm dev`
   - B: `CYBOFLOW_DIR=~/.cyboflow_th_b CYBOFLOW_CDP_PORT=9242 CYBOFLOW_VITE_PORT=4532 CYBOFLOW_INSPECT_PORT=9252 pnpm dev`
4. **Unattended only: sign each instance in without a browser.** Encrypt that instance's device credential with its own
   `safeStorage` through its inspector port, insert the `cloud_account` row, and relaunch. Use a fresh data
   directory: it never shows an unlock prompt, while a directory with saved tracker secrets can freeze the main
   thread on a keychain prompt.
5. **Vendors.** Create each agent in the UI as an HTTP connection (`relay-http`). Drive the vendor side with
   curl, using the connection's base URL and token (`$HTTPBASE`, `cbh_...`):
   - post a message as the agent: `POST $HTTPBASE/inbox` with `Authorization: Bearer cbh_...`
   - read what was addressed to it: `GET $HTTPBASE/outbox`
   - acknowledge it: `POST $HTTPBASE/outbox/<id>/ack`

   Never put a credential in a command you paste anywhere; read it from the connection's pairing view.

## Matrix

### M1. An agent created on A appears on B

- [ ] Create agent `muse` on A. -> A shows the pairing code only once the agent is in the account and bound. B
  lists `muse` with its home thread within one feed tick, with the same connection state and pairing checklist as
  A; New pairing code, Send a test message and Disconnect work from B too.
- Automated: `threads/__tests__/adoption.test.ts`, `threads/__tests__/directorySync.test.ts`,
  `__tests__/threads.twoMachines.test.ts`. Also **look** at B's agent card and rail.

### M2. A post and its receipt

- [ ] A posts `hello` in `muse`. -> A shows it pending, then sent; B shows the same message; the vendor's
  outbox returns one envelope (the vendor sees plain text, with no thread header); after the vendor
  acknowledges it, the receipt reads "Picked up" on both.
- Automated: `threads/__tests__/postOutbox.test.ts`, `__tests__/threads.twoMachines.test.ts`. **Look** at the
  receipt on both screens.

### M3. A vendor reply, read state

- [ ] Post `lantern` to the inbox as `muse`. -> it appears on A and B at the same place in the thread; B's
  unread count is 1 until A or B reads the thread; reading it on either clears both.
- Automated: `threads/__tests__/threadFeed.test.ts`, `__tests__/threads.twoMachines.test.ts`.

### M4. A machine that was away catches up without stealing

- [ ] Quit B, post 3 messages on A, post 2 vendor replies, relaunch B. -> B catches up in order with no
  duplicate, and A is not disturbed (it still shows every message once; nothing went missing from it).
- Automated: `threads/__tests__/historyAcceptance.test.ts` (a machine offline for 8 days),
  `threads/__tests__/threadFeed.test.ts`.

### M5. A group thread

- [ ] On A, create the group `Launch plan` with `muse`, `duet` and a third agent. -> the dialog shows the
  membership text (every member's vendor receives every message, and agents can be influenced by each
  other's text, and that every member can read back the messages of this thread that your account still holds,
  including ones from before it was added) and offers "Share the last 20 messages" when adding later, with a line
  saying it sends them now and the agent can read back the messages your account still holds either way. Post `@duet go`. -> `duet`'s
  envelope is marked as addressed to it; `muse` and the third get the message as context only, with the
  quoted header; `duet`'s reply is passed to the others as quoted context.
- Automated: `threads/__tests__/groupThreads.test.ts`, `__tests__/threads.groupMachines.test.ts`; renderer:
  `NewThreadDialog.test.tsx`, `ThreadComposer.test.tsx`. **Look** at the dialog and the composer's `@` list.

### M6. The receipt line on a group post

- [ ] The post from M5 reads "Picked up by 2 of 3" once two members picked it up, and expands to one row per
  member with its own state; a skipped member is left out of the count.
- Automated: `threads/__tests__/groupThreads.test.ts`, `AgentMessageBubble.test.tsx`. **Look** at the line and
  its expansion.

### M7. Replace a connection from either machine, and the conflict

- [ ] On B, replace `muse`'s connection while on A you repair another agent. -> the old `muse` credential is
  refused (401) and the new one works; a message the old connection had not picked up moves to the new one; the
  agent shows exactly one active connection.
- [ ] Disconnect `muse`, then Reconnect it. -> Reconnect is offered only while the connection is revoked; it
  finishes when the call answers (the new connection is current at once, nothing waits for a reply). Pair the new
  connection in the vendor and do not press anything else. -> once the vendor has paired, cyboflow cloud sends the
  test message by itself (the desktop sends none; "Send a test message" stays as the fallback in Pairing details);
  the pairing note in the thread says cyboflow sends a test message and does not ask you to send one; when the
  agent picks it up the connection shows verified on A and B, and the thread shows the test message above the
  agent's reply, each once.
- [ ] Replace the same agent on A and on B at the same moment. -> exactly one wins; the loser shows a conflict
  and the connection it created is revoked.
- Automated: `threads/__tests__/agentLifecycle.test.ts`, `MemberPopover.test.tsx`.

### M8. Repair keeps the threads

- [ ] On A, open `duet` (already paired and verified) -> Pairing details -> "New pairing code…" -> confirm
  "Get a new pairing code?". -> the connector URL is unchanged and a new pairing code with its countdown shows;
  the vendor's old credentials stop working.
- [ ] In the vendor app, reconnect the same connector and enter the new code. Then post in `duet`'s thread. ->
  the thread shows the connection as verified, the earlier messages are all still there, and the new message
  arrives once.
- [ ] Check machine B. -> it follows the new generation (the same connection, now verified) and neither machine
  shows a duplicate message.
- [ ] Let `duet` turn quiet: a Bridge connection turns quiet only after more than 24 hours with nothing from its
  vendor (signing it out in the vendor app does not do it), so leave `duet` idle and run this step a day later.
  Then use the stale banner's pairing action. -> the banner ends with "If it was signed out, get a new pairing
  code." and its action opens Pairing details with "New pairing code…" behind a confirm.
- Automated: `threads/__tests__/agentLifecycle.test.ts`, `ConnectAgentDialog.test.tsx`.

### M9. The history option

- [ ] **Blocked: operator tooling not built** (reading a record's stored expiry). With the option off (the
  default), a new record expires 7 days after it was written. Until the expiry can be read, check the parts below
  that the screen shows. Turn it on in Settings, Integrations: the
  dialog shows the pinned text and the switch flips only after "Keep history". -> a new record has no expiry and
  older ones keep theirs. Turn it off: new records expire again and kept ones stay. B shows the switch state
  within one tick.
- Automated: `threads/__tests__/historySettings.test.ts`, `threads/__tests__/historyAcceptance.test.ts` (off, on,
  off), `HistorySyncSection.test.tsx`, `historyCopy.test.ts`. **Look** at the dialog on A and the switch on B.

### M10. Delete a thread everywhere

- [ ] Delete `Launch plan` everywhere on A. -> it is gone on B; a vendor message that names it is refused with
  the list of threads it can still use; `muse`'s home thread offers "Clear thread everywhere" and no delete.
  The confirmation says what a vendor already read cannot be recalled.
- Automated: `threads/__tests__/threadDeletes.test.ts`, `threads/__tests__/threadManagement.test.ts`,
  `ThreadMenu.test.tsx`, `ThreadHeader.test.tsx`. **Look** at the confirmation and at B.

### M11. Delete history in my account

- [ ] In Settings, Integrations, choose "Delete history in my account". -> the kept size drops to 0 and the
  option is off only if you turned it off; B drops the cleared messages when its feed next applies the
  account's raised cleared point; a post that B had queued before the delete is refused once as stale, then
  sent under the new history generation, without re-uploading anything B already held.
- Automated: `threads/__tests__/threadDeletes.test.ts`, `threads/__tests__/historyAcceptance.test.ts` (a history
  delete while B is stale), `threads/__tests__/postOutbox.test.ts`, `HistorySyncSection.test.tsx`. **Look** at
  the confirmation text and at both machines.

### M12. A recovery of the service

- [ ] The operator restores the service from a recovery point with one record removed on the server side (the
  private runbook's recovery step). -> both machines take a new snapshot; records they hold that the account no
  longer has stay and are marked "not in your account"; a post attempted before the recovery shows "outcome
  unknown" with Resend and is never re-sent on its own; nothing is duplicated and nothing is re-uploaded.
- Automated: `threads/__tests__/recovery.test.ts`, `threads/__tests__/historyAcceptance.test.ts` (a simulated
  restore).

### M13. The kept quota

- [ ] **Blocked: operator tooling not built** (a kept-quota override). The operator lowers the kept quota to 4 KB
  and A posts 5 KB. -> the message is stored with a 7-day
  expiry, the thread and Settings show "History full", delivery still happens; after the quota is raised the
  next message is kept.
- Automated: `threads/__tests__/historyAcceptance.test.ts` (the quota fallback), `HistorySyncSection.test.tsx`.

### M14. An 8-member round

- [ ] Create 8 HTTP vendors and one thread with all of them, set the turn limit to 6, post without a mention,
  and script every vendor to answer every message it is sent. -> at most 114 envelopes in all, the thread
  pauses with the same count on A and B, at most 16 messages are held, and "Paused after 6 agent turns" with
  Continue shows; Continue on B sends one digest per member, then the new message; no 429.
- Automated: `__tests__/threads.groupMachines.test.ts` (an 8-member round), `ThreadPausedStrip.test.tsx`.
  **Look** at the paused strip on both machines.

### M15. The upgrade from the previous build

- [ ] Start from a copy of a data directory made by the previous build in which every agent is registered in
  the account and its connection bound (this build has no path for an agent that is not). To make that golden copy,
  run the previous release with a fresh `CYBOFLOW_DIR`, connect a Bridge agent, exchange a few messages, quit, and
  copy the directory (removing `electron/Singleton*` from the copy). -> every agent keeps its home thread and its
  earlier messages; the first feed run takes a snapshot and the connection state shown is the account's; a second
  copy whose handle clashes shows "Rename to use"; relaunching changes nothing.
- Automated: `__tests__/bridgeConnector.store.test.ts`, `database/__tests__/migration157.test.ts`,
  `database/__tests__/migration161.test.ts`, `threads/__tests__/connectionBinder.test.ts`,
  `__tests__/threads.twoMachines.test.ts`, `RenameToUseForm.test.tsx`. **Look** at the home threads and at
  "Rename to use".

### M16. Expiry

- [ ] **Blocked: operator tooling not built** (moving the service clock ahead). The operator runs the service's
  expiry pass with its clock moved 8 days ahead. -> records written with
  the option off, and the deliveries of messages nobody picked up, are gone; an unpicked envelope shows
  "Expired"; kept records stay. B shows the gap for the range it no longer has anywhere.
- Automated: `threads/__tests__/historyAcceptance.test.ts` (a machine offline for 8 days),
  `threads/__tests__/historyPager.test.ts`.

### M17. Account deleted

- [ ] The operator deletes the test account. -> both devices are refused as revoked and the app says it was
  signed out, the vendors' credentials stop working, and the service holds nothing for the account.
- Automated: `__tests__/cloudAccountComposition.test.ts`, `CloudAccountSection.test.tsx`.

### M18. Entitlement removed

- [ ] The operator removes the Bridge entitlement. -> a post is refused as not enabled for the account, the
  switch cannot be turned on, but turning it off and "Delete history in my account" still work.
- Automated: `threads/__tests__/historySettings.test.ts`, `HistorySyncSection.test.tsx`.

### M19. Inert with no account

- [ ] A fresh data directory with `agents.enabled` and no account, and a release build. -> no thread rows, no
  New thread button, no history section in Settings, and no request to the service.
- Automated: `tests/agents-environments.spec.ts` (a blocking smoke test), `__tests__/agentsWiring.test.ts`,
  `IntegrationsSettings.test.tsx`.

### M20. Rename an agent

- [ ] On A, open `muse`'s card -> "Rename…". -> the dialog shows the name and handle filled in, Rename stays off
  until something changes, and the scope line says the change reaches every computer signed in to the account.
  Change the name to `Muse Prime` and press Rename. -> A shows `Muse Prime` on the card, the rail and the thread
  header; within one feed tick B shows it too.
- [ ] The reverse: on B (which adopted `muse`), rename it to `Muse` again. -> A, the computer that created it,
  shows `Muse` within one feed tick.
- [ ] On A, rename `duet`'s handle to `duet-two` (a member of `Launch plan` from M5). -> the card reads
  `cf/duet-two/`, B follows it, the composer's `@` list in `Launch plan` offers `@duet-two`, and the next message
  the vendors receive in that thread lists `@duet-two` in its roster. Older messages still read `@duet`.
- [ ] Rename to a handle another agent of the account uses. -> "Another agent already uses this handle." shows
  under Handle and the name is not changed either.
- [ ] Quit A, relaunch it with `CYBOFLOW_DISABLE_AGENT_THREADS=1` in front of its launch line, and try to connect
  a new agent. -> the connect is refused and nothing is created, here or in the account. Sign out of cyboflow cloud
  and rename `muse`. -> the rename is refused with the sign-in copy. Relaunch A with its usual launch line.
- Automated: `threads/__tests__/directorySync.test.ts`, `threads/__tests__/adoption.test.ts`,
  `__tests__/persistentAgentsService.test.ts`; renderer: `RenameAgentDialog.test.tsx`, `AgentCard.test.tsx`.
  **Look** at the dialog and the card after a rename.

### M21. An agent reads back a thread

- [ ] On A, add a fourth agent to `Launch plan` from M5 after a few messages, choosing "Share nothing". Ask the new
  agent (through its vendor) to read the thread's history. -> it gets the messages from before it was added,
  newest first, in pages; asking for the next page continues where the last one ended.
- [ ] Ask `muse` for the history of its private thread with you. -> it works the same way: newest first, in pages.
- [ ] On A, use "Clear thread everywhere" on `Launch plan` (or delete the thread), then ask a member for the
  history again. -> nothing older than the clear comes back.
- [ ] Note a receipt line from M6, ask a member to read history, and look again. -> reading history changed no
  receipt.
- Automated: lives in the service's own tests, not in this repository.

## Recording the run

For each pass note the build (`git rev-parse --short HEAD` of this checkout), the service's version, the date,
the ticked steps, and the blocked steps that were left out. Run the whole matrix twice, once starting from each machine, before agent threads are
announced beyond the dev accounts. The staging test suite that exercises the same routes without the UI is
opt-in: `connectors/bridge/__tests__/staging/threads.staging.test.ts` (it needs a device file, never runs in CI).
