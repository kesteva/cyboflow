import { VendorAvatar } from './VendorAvatar';
import type { ThreadMemberT } from './types';

/** How many member avatars a group row shows before it says "+N". */
export const AVATAR_STACK_MAX = 3;

/** Overlapping avatars of a thread's members (at most three) and a "+N" for the rest. */
export function AvatarStack({ members }: { members: readonly ThreadMemberT[] }): React.JSX.Element {
  const shown = members.slice(0, AVATAR_STACK_MAX);
  const extra = members.length - shown.length;
  return (
    <span data-testid="avatar-stack" className="flex shrink-0 items-center">
      {shown.map((m, i) => (
        <span key={m.agentId} className={i === 0 ? '' : '-ml-1.5'}>
          <VendorAvatar vendor={m.vendor ?? 'other'} name={m.displayName ?? m.handle ?? 'Agent'} />
        </span>
      ))}
      {extra > 0 && (
        <span
          data-testid="avatar-stack-more"
          className="-ml-1.5 flex h-[22px] min-w-[22px] items-center justify-center rounded-full border border-border-primary bg-surface-secondary px-1 text-[10px] font-bold text-text-secondary"
        >
          {`+${extra}`}
        </span>
      )}
    </span>
  );
}
