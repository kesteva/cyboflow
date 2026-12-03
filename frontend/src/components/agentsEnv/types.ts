/**
 * Backend shapes the Agents & Environments surfaces consume, inferred from the AppRouter. This is the ONLY
 * place renderer code names them, so a contract change fails `tsc -b` here instead of dropping fields at
 * runtime (docs/CODE-PATTERNS.md "IPC / type-parity rules").
 */
import type { inferRouterInputs, inferRouterOutputs } from '@trpc/server';
import type { AppRouter } from '../../../../shared/types/trpc';

type RO = inferRouterOutputs<AppRouter>['cyboflow'];
type RI = inferRouterInputs<AppRouter>['cyboflow'];
type Yield<T> = T extends AsyncIterable<infer U> ? U : never;

export type AgentsFeatureStatus = RO['persistentAgents']['status'];
export type ConnectorViewT = RO['persistentAgents']['listConnectors'][number];
export type AgentViewT = RO['persistentAgents']['listAgents'][number];
export type ConnectionViewT = NonNullable<AgentViewT['connection']>;
export type ThreadPageT = RO['persistentAgents']['getThread'];
export type ThreadMessage = ThreadPageT['messages'][number];
export type ThreadGapT = NonNullable<ThreadPageT['gaps']>[number];
/** One thread as the rail and the header show it (a home thread's id is its agent's id). */
export type ThreadSummaryT = RO['persistentAgents']['listThreads'][number];
export type ThreadMemberT = ThreadSummaryT['members'][number];
export type ThreadRoundT = ThreadSummaryT['round'];
/** One record going to one member: receipts are delivery states, never messages. */
export type DeliveryT = ThreadMessage['deliveries'][number];
export type ThreadSenderT = ThreadMessage['sender'];
/** ready / paused / not_signed_in / other_account; absent on pages built before threads were wired. */
export type ThreadStatusT = NonNullable<ThreadPageT['status']>;
export type ThreadsStatusT = RO['persistentAgents']['threadsStatus'];
export type HistoryStateT = RO['persistentAgents']['historyState'];
export type LoadOlderResultT = RO['persistentAgents']['loadOlder'];
export type CreateThreadInputT = RI['persistentAgents']['createThread'];
export type AddThreadMemberInputT = RI['persistentAgents']['addThreadMember'];
export type RemoveThreadMemberInputT = RI['persistentAgents']['removeThreadMember'];
export type CreateThreadResultT = RO['persistentAgents']['createThread'];
export type DeleteThreadResultT = RO['persistentAgents']['deleteThread'];
export type ContinueThreadResultT = RO['persistentAgents']['continueThread'];
export type MoveToThreadInputT = RI['persistentAgents']['moveToThread'];
export type MoveToThreadResultT = RO['persistentAgents']['moveToThread'];
export type ConnectInputT = RI['persistentAgents']['connect'];
export type ConnectionInputT = ConnectInputT['connection'];
export type RetiredConnectionViewT = AgentViewT['retiredConnections'][number];
export type SwitchResult = RO['persistentAgents']['switchConnection'];
export type OkResultT = RO['persistentAgents']['archiveAgent'];
export type ConnectResult = RO['persistentAgents']['connect'];
export type PairingPayloadT = NonNullable<Extract<ConnectResult, { ok: true }>['pairing']>;
export type RepairPairingResult = RO['persistentAgents']['repairPairing'];
export type VerifyResult = RO['persistentAgents']['verify'];
export type SendResult = RO['persistentAgents']['send'];
export type DisconnectResult = RO['persistentAgents']['disconnect'];
export type ControlResult = RO['persistentAgents']['control'];
export type CredentialViewT = RO['persistentAgents']['listCredentials'][number];
export type CredentialMutationResult = RO['persistentAgents']['rotateCredential'];
export type ForgetCredentialResult = RO['persistentAgents']['forgetCredential'];
export type AgentsChangedEvent = Yield<RO['persistentAgents']['onAgentsChanged']>;
export type ThreadEvent = Yield<RO['persistentAgents']['onThreadEvent']>;
export type CloudStatusT = RO['cloud']['status'];
export type CloudChangedEventT = Yield<RO['cloud']['onCloudChanged']>;
/** The failure arm every persistentAgents mutation can return (= PersistentAgentsFailure). */
export type Failure = Extract<SendResult, { ok: false }>;
