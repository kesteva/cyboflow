// The feed-deprecated dialog auto-opens once per app launch. The flag lives at
// module level (not in component state or a ref) so a Sidebar remount does not
// re-pop the dialog after the user dismissed it — and in its own module so the
// component file exports components only (react-refresh).
let promptShown = false;

/** True the first time it is called this launch; false every time after. */
export function claimFeedDeprecatedPrompt(): boolean {
  if (promptShown) return false;
  promptShown = true;
  return true;
}

/** Test-only: forget that the feed-deprecated dialog already auto-opened. */
export function _resetFeedDeprecatedPromptForTesting(): void {
  promptShown = false;
}
