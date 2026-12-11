import type { DatabaseConnection } from '../../app/modules/ModuleFactory.ts';
import { AccountRepository } from '../../infrastructure/database/repositories/AccountRepository.ts';
import { AdminRepository } from '../../infrastructure/database/repositories/AdminRepository.ts';
import { ADMIN_MIGRATION } from '../../infrastructure/database/schema/migrations.ts';
import type { PresenceUser } from '../presence/UserRegistry.ts';

/** owner = 2, admin = 1, user/guest = 0. */
export type Rank = 0 | 1 | 2;

/** What {@link AccessPolicy.for} needs from the module deps. */
export interface AccessPolicyDeps {
  database: DatabaseConnection;
  config: { readonly adminUsernames: readonly string[] };
}

const byConnection = new WeakMap<object, AccessPolicy>();

/**
 * Who is owner/admin, banned or muted. Owners are the ADMIN_USERNAMES names (env, as before);
 * admins are accounts with an `account_roles` row. One instance per database connection, so the
 * admin tables are created on the shared legacy connection by whichever module mounts first.
 */
export class AccessPolicy {
  readonly repo: AdminRepository;
  readonly accounts: AccountRepository;
  readonly #ownerNames: readonly string[];
  readonly #now: () => number;

  constructor(database: DatabaseConnection, ownerNames: readonly string[], now: () => number = Date.now) {
    ADMIN_MIGRATION.apply(database.connection);
    this.repo = new AdminRepository(database);
    this.accounts = new AccountRepository(database);
    this.#ownerNames = ownerNames.map((n) => n.toLowerCase());
    this.#now = now;
  }

  /** The policy of `deps.database`'s connection, created (and the migration applied) on first use. */
  static for(deps: AccessPolicyDeps): AccessPolicy {
    const key = deps.database.connection;
    let policy = byConnection.get(key);
    if (!policy) {
      policy = new AccessPolicy(deps.database, deps.config.adminUsernames);
      byConnection.set(key, policy);
    }
    return policy;
  }

  now(): number {
    return this.#now();
  }

  isOwnerName(name: unknown): boolean {
    return this.#ownerNames.includes(String(name || '').trim().toLowerCase());
  }

  /** Admin rights of an *authenticated* account: owner name or a DB role. */
  isAdmin(accountId: string | null | undefined, username: string): boolean {
    return this.isOwnerName(username) || (!!accountId && this.repo.getRole(accountId) !== null);
  }

  /** Rank of an account by its stored name and role. */
  accountRank(accountId: string, username: string): Rank {
    if (this.isOwnerName(username)) return 2;
    return this.repo.getRole(accountId) ? 1 : 0;
  }

  /** Rank of a live session: guests (unauthenticated) are always 0. */
  sessionRank(user: PresenceUser): Rank {
    if (user.authenticated !== true || !user.accountId) return 0;
    return this.accountRank(user.accountId, user.username);
  }

  /** Owner accounts that exist plus DB admins, each account counted once. */
  adminCount(): number {
    const ids = new Set(this.repo.listRoles().map((r) => r.accountId));
    for (const name of this.#ownerNames) {
      const acc = this.accounts.getAccountByUsername(name);
      if (acc) ids.add(acc.id);
    }
    return ids.size;
  }

  isBanned(accountId: string | null | undefined): boolean {
    return !!accountId && (this.repo.getSanction(accountId)?.bannedAt ?? null) !== null;
  }

  /** A guest `user:join` is refused when its name is a banned account's (case-insensitive) or it claims a banned id. */
  isBannedGuest(username: string, accountId: string | null): boolean {
    return this.isBanned(accountId) || (this.repo.getSanctionByUsername(username)?.bannedAt ?? null) !== null;
  }

  /**
   * Active timeout of a session: by its account id or by an account of the same name (like
   * {@link isBannedGuest}), so a fake id does not dodge a mute. Null when none or expired.
   */
  mutedUntil(user: Pick<PresenceUser, 'accountId' | 'username'>): { until: number; reason: string | null } | null {
    for (const s of [user.accountId ? this.repo.getSanction(user.accountId) : null, this.repo.getSanctionByUsername(user.username)]) {
      if (s && s.mutedUntil !== null && s.mutedUntil > this.#now()) return { until: s.mutedUntil, reason: s.muteReason };
    }
    return null;
  }

  touchLastSeen(accountId: string | null | undefined): void {
    if (accountId) this.repo.touchLastSeen(accountId, this.#now());
  }
}
