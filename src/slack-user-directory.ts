import { WebClient } from "@slack/web-api";

export const DEFAULT_SLACK_DIRECTORY_TTL_MS = 300_000;
export const DEFAULT_SLACK_USER_CACHE_MAX_ENTRIES = 2_000;

export interface SlackDirectoryUser {
  id: string;
  teamId?: string;
  email?: string;
  name?: string;
  handle?: string;
  realName?: string;
  displayName?: string;
  deleted?: boolean;
  isBot?: boolean;
  isAppUser?: boolean;
  isRestricted?: boolean;
  isUltraRestricted?: boolean;
  isStranger?: boolean;
}

export interface RawSlackUser {
  id?: string;
  team_id?: string;
  name?: string;
  real_name?: string;
  deleted?: boolean;
  is_bot?: boolean;
  is_app_user?: boolean;
  is_restricted?: boolean;
  is_ultra_restricted?: boolean;
  is_stranger?: boolean;
  profile?: {
    email?: string;
    display_name?: string;
    real_name?: string;
  };
}

export type SlackUserLoader = () => Promise<readonly SlackDirectoryUser[]>;

export interface SlackUserDirectoryOptions {
  loadUsers?: SlackUserLoader;
  botToken?: string;
  ttlMs?: number;
  maxUsers?: number;
  now?: () => number;
}

export function slackDirectoryUserFromApi(
  user: RawSlackUser,
  fallbackId?: string,
): SlackDirectoryUser | undefined {
  const id = user.id ?? fallbackId;
  if (!id) return undefined;
  const displayName = user.profile?.display_name || undefined;
  const realName = user.profile?.real_name || user.real_name || undefined;
  const handle = user.name || undefined;
  const name = displayName || realName || handle;
  return {
    id,
    ...(user.team_id ? { teamId: user.team_id } : {}),
    ...(user.profile?.email ? { email: user.profile.email } : {}),
    ...(name ? { name } : {}),
    ...(handle ? { handle } : {}),
    ...(realName ? { realName } : {}),
    ...(displayName ? { displayName } : {}),
    ...(user.deleted ? { deleted: true } : {}),
    ...(user.is_bot ? { isBot: true } : {}),
    ...(user.is_app_user ? { isAppUser: true } : {}),
    ...(user.is_restricted ? { isRestricted: true } : {}),
    ...(user.is_ultra_restricted ? { isUltraRestricted: true } : {}),
    ...(user.is_stranger ? { isStranger: true } : {}),
  };
}

export async function loadSlackUsers(
  botToken: string,
  options: { maxUsers?: number } = {},
): Promise<SlackDirectoryUser[]> {
  const maxUsers = Math.max(
    1,
    Math.floor(options.maxUsers ?? DEFAULT_SLACK_USER_CACHE_MAX_ENTRIES),
  );
  const client = new WebClient(botToken);
  const users: SlackDirectoryUser[] = [];
  let cursor: string | undefined;
  do {
    const response = await client.users.list({ limit: 200, ...(cursor ? { cursor } : {}) });
    for (const member of response.members ?? []) {
      if (!member.id || member.deleted || member.is_bot || member.is_app_user) continue;
      const directoryUser = slackDirectoryUserFromApi(member as RawSlackUser);
      if (directoryUser) users.push(directoryUser);
      if (users.length >= maxUsers) return users;
    }
    cursor = response.response_metadata?.next_cursor?.trim() || undefined;
  } while (cursor);
  return users;
}

interface CachedUserEntry {
  user: SlackDirectoryUser;
  expiresAt: number;
}

interface CachedDirectory {
  users: readonly SlackDirectoryUser[];
  byId: ReadonlyMap<string, SlackDirectoryUser>;
  expiresAt: number;
}

/**
 * Shared, TTL-cached, size-bounded Slack user directory serving people lookup,
 * Git identity resolution, and Slack transport participant lookups.
 */
export class SlackUserDirectory {
  private readonly loadUsersFn: SlackUserLoader;
  private readonly ttlMs: number;
  private readonly maxUsers: number;
  private readonly now: () => number;
  private readonly usersById = new Map<string, CachedUserEntry>();
  private readonly pendingUsers = new Map<string, Promise<SlackDirectoryUser | undefined>>();
  private directory?: CachedDirectory;
  private pendingList?: Promise<readonly SlackDirectoryUser[]>;

  constructor(options: SlackUserDirectoryOptions) {
    this.ttlMs = Math.max(0, options.ttlMs ?? DEFAULT_SLACK_DIRECTORY_TTL_MS);
    this.maxUsers = Math.max(
      1,
      Math.floor(options.maxUsers ?? DEFAULT_SLACK_USER_CACHE_MAX_ENTRIES),
    );
    this.now = options.now ?? Date.now;
    this.loadUsersFn =
      options.loadUsers ??
      (() => {
        if (!options.botToken) {
          throw new Error("SlackUserDirectory requires loadUsers or botToken");
        }
        return loadSlackUsers(options.botToken, { maxUsers: this.maxUsers });
      });
  }

  async listUsers(): Promise<readonly SlackDirectoryUser[]> {
    const current = this.now();
    if (this.directory) {
      if (this.directory.expiresAt > current) return this.directory.users;
      this.directory = undefined;
    }
    if (this.pendingList) return this.pendingList;
    const request = this.loadUsersFn()
      .then((users) => {
        const bounded = users.length > this.maxUsers ? users.slice(0, this.maxUsers) : users;
        const byId = new Map<string, SlackDirectoryUser>();
        for (const user of bounded) byId.set(user.id, user);
        this.directory = {
          users: bounded,
          byId,
          expiresAt: this.now() + this.ttlMs,
        };
        return bounded;
      })
      .finally(() => {
        if (this.pendingList === request) this.pendingList = undefined;
      });
    this.pendingList = request;
    return request;
  }

  getCachedUser(id: string): SlackDirectoryUser | undefined {
    const current = this.now();
    const entry = this.usersById.get(id);
    if (entry) {
      if (entry.expiresAt > current) {
        this.usersById.delete(id);
        this.usersById.set(id, entry);
        return entry.user;
      }
      this.usersById.delete(id);
    }
    if (this.directory) {
      if (this.directory.expiresAt > current) {
        return this.directory.byId.get(id);
      }
      this.directory = undefined;
    }
    return undefined;
  }

  cacheUser(user: SlackDirectoryUser): void {
    const current = this.now();
    this.usersById.delete(user.id);
    if (this.usersById.size >= this.maxUsers) {
      for (const [key, entry] of this.usersById) {
        if (entry.expiresAt <= current) this.usersById.delete(key);
      }
      while (this.usersById.size >= this.maxUsers) {
        const oldestKey = this.usersById.keys().next().value;
        if (oldestKey === undefined) break;
        this.usersById.delete(oldestKey);
      }
    }
    this.usersById.set(user.id, { user, expiresAt: current + this.ttlMs });
  }

  async getUser(
    id: string,
    fetchUser?: (id: string) => Promise<SlackDirectoryUser | undefined>,
  ): Promise<SlackDirectoryUser | undefined> {
    const cached = this.getCachedUser(id);
    if (cached) return cached;
    if (!fetchUser) return undefined;
    const pending = this.pendingUsers.get(id);
    if (pending) return pending;
    const request = fetchUser(id)
      .then((user) => {
        if (user) this.cacheUser(user);
        return user;
      })
      .finally(() => {
        if (this.pendingUsers.get(id) === request) this.pendingUsers.delete(id);
      });
    this.pendingUsers.set(id, request);
    return request;
  }
}
