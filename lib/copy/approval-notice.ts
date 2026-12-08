// PURE: the banner shown on the ad copy step when generated extensions are waiting
// for the merchant's approval. It reads only the stored approved flags, so it can
// never claim something is approved that is not.

export interface ApprovalNotice {
  pending: number;
  total: number;
  title: string;
  message: string;
}

/**
 * Null when there is nothing waiting (no extensions, or every one already approved).
 * Nothing unapproved is ever sent at launch, so the message says exactly that.
 */
export function approvalNotice(assets: readonly { approved: boolean }[]): ApprovalNotice | null {
  const total = assets.length;
  const pending = assets.filter((asset) => !asset.approved).length;
  if (total === 0 || pending === 0) return null;
  const noun = pending === 1 ? "extension is" : "extensions are";
  return {
    pending,
    total,
    title: `${pending} generated ${noun} waiting for your approval`,
    message:
      "Sitelinks, callouts and snippets were written for this campaign. Nothing unapproved is sent when you launch, " +
      "so approve the ones you want to use (or approve them all), or leave them out.",
  };
}
