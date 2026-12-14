import type { SlackUserAccessMode } from "./config.ts";
import type { SlackDirectoryUser } from "./slack-user-directory.ts";

export interface SlackUserAccessPolicy {
  mode: SlackUserAccessMode;
  allowedUserIds: ReadonlySet<string>;
  blockedUserIds: ReadonlySet<string>;
  operatorUserIds: ReadonlySet<string>;
  workspaceTeamId?: string;
}

/**
 * Evaluates whether a Slack user is authorized given their resolved directory
 * profile. In `workspace` mode, bots, deactivated accounts, guests
 * (`isRestricted`/`isUltraRestricted`), and external Slack Connect users
 * (`isStranger` or mismatched `teamId`) are rejected fail-closed unless
 * explicitly listed in `allowedUserIds` or `operatorUserIds`.
 */
export function isDirectoryUserAllowed(
  policy: SlackUserAccessPolicy,
  userId: string,
  user?: SlackDirectoryUser,
): boolean {
  if (!userId || userId === "USLACKBOT") return false;
  if (policy.blockedUserIds.has(userId)) return false;
  if (policy.operatorUserIds.has(userId)) return true;
  if (policy.mode === "allowlist") {
    return policy.allowedUserIds.has(userId);
  }
  if (policy.allowedUserIds.has(userId)) return true;
  if (!user) return false;
  if (
    user.deleted ||
    user.isBot ||
    user.isAppUser ||
    user.isRestricted ||
    user.isUltraRestricted ||
    user.isStranger
  ) {
    return false;
  }
  if (policy.workspaceTeamId && user.teamId !== policy.workspaceTeamId) {
    return false;
  }
  return true;
}

/**
 * Resolves user authorization asynchronously, fetching the Slack user profile
 * only when needed in `workspace` mode. Fails closed on lookup failure.
 */
export async function resolveUserAllowed(
  policy: SlackUserAccessPolicy,
  userId: string,
  lookupUser: (id: string) => Promise<SlackDirectoryUser | undefined>,
): Promise<boolean> {
  if (!userId || userId === "USLACKBOT") return false;
  if (policy.blockedUserIds.has(userId)) return false;
  if (policy.operatorUserIds.has(userId)) return true;
  if (policy.mode === "allowlist") {
    return policy.allowedUserIds.has(userId);
  }
  if (policy.allowedUserIds.has(userId)) return true;
  let user: SlackDirectoryUser | undefined;
  try {
    user = await lookupUser(userId);
  } catch {
    return false;
  }
  return isDirectoryUserAllowed(policy, userId, user);
}
