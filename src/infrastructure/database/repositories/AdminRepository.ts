import { BaseRepository } from '../BaseRepository.ts';

/** Placeholder hash of accounts created implicitly by a guest's profile update (AuthService). */
export const GUEST_PASSWORD_HASH = 'guest_no_pass';

/** `account_roles` row joined with the account name. */
export interface RoleRecord {
  accountId: string;
  username: string;
  grantedBy: string | null;
  grantedAt: number;
}

/** `account_sanctions` row; a null `bannedAt` means not banned. */
export interface SanctionRecord {
  accountId: string;
  bannedAt: number | null;
  bannedBy: string | null;
  banReason: string | null;
  mutedUntil: number | null;
  mutedBy: string | null;
  muteReason: string | null;
}

/** An account with its role, sanction and last-seen columns (search result). */
export interface AccountOverview {
  id: string;
  username: string;
  avatarColor: string | null;
  avatarUrl: string | null;
  createdAt: number | null;
  guestAccount: boolean;
  hasRole: boolean;
  lastSeenAt: number | null;
  bannedAt: number | null;
  banReason: string | null;
  mutedUntil: number | null;
}

/** Account search filter applied in SQL ('online' and 'admins' need live state, so callers apply them). */
export type AccountFilter = 'all' | 'banned' | 'muted';

/** New audit row; `details` is stored as JSON text. */
export interface NewAuditRow {
  at: number;
  actorAccountId: string | null;
  actorUsername: string;
  action: string;
  targetType: string | null;
  targetId: string | null;
  targetLabel: string | null;
  details: Record<string, unknown> | null;
}

/** Stored audit row (`details` parsed). */
export interface AuditRow extends NewAuditRow {
  id: number;
}

export interface AuditQuery {
  limit: number;
  before?: number | undefined;
  action?: string | undefined;
  actor?: string | undefined;
}

interface SanctionDbRow {
  account_id: string;
  banned_at: number | null;
  banned_by: string | null;
  ban_reason: string | null;
  muted_until: number | null;
  muted_by: string | null;
  mute_reason: string | null;
}

interface OverviewDbRow {
  id: string;
  username: string;
  password_hash: string;
  avatar_color: string | null;
  avatar_url: string | null;
  created_at: number | null;
  has_role: number;
  last_seen_at: number | null;
  banned_at: number | null;
  ban_reason: string | null;
  muted_until: number | null;
}

interface AuditDbRow {
  id: number;
  created_at: number;
  actor_account_id: string | null;
  actor_username: string;
  action: string;
  target_type: string | null;
  target_id: string | null;
  target_label: string | null;
  details: string | null;
}

const ROLE_UPSERT_SQL = `
  INSERT INTO account_roles (account_id, role, granted_by, granted_at) VALUES (?, 'admin', ?, ?)
  ON CONFLICT(account_id) DO NOTHING
`;
const ROLE_DELETE_SQL = 'DELETE FROM account_roles WHERE account_id = ?';
const ROLE_GET_SQL = `
  SELECT r.account_id AS accountId, a.username, r.granted_by AS grantedBy, r.granted_at AS grantedAt
  FROM account_roles r JOIN accounts a ON a.id = r.account_id WHERE r.account_id = ?
`;
const ROLE_LIST_SQL = `
  SELECT r.account_id AS accountId, a.username, r.granted_by AS grantedBy, r.granted_at AS grantedAt
  FROM account_roles r JOIN accounts a ON a.id = r.account_id ORDER BY a.username COLLATE NOCASE
`;
const SANCTION_GET_SQL = 'SELECT * FROM account_sanctions WHERE account_id = ?';
const SANCTION_BY_NAME_SQL = `
  SELECT s.* FROM account_sanctions s JOIN accounts a ON a.id = s.account_id WHERE a.username = ? COLLATE NOCASE
`;
const BAN_SQL = `
  INSERT INTO account_sanctions (account_id, banned_at, banned_by, ban_reason) VALUES (@id, @at, @by, @reason)
  ON CONFLICT(account_id) DO UPDATE SET banned_at = @at, banned_by = @by, ban_reason = @reason
`;
const UNBAN_SQL = 'UPDATE account_sanctions SET banned_at = NULL, banned_by = NULL, ban_reason = NULL WHERE account_id = ? AND banned_at IS NOT NULL';
const MUTE_SQL = `
  INSERT INTO account_sanctions (account_id, muted_until, muted_by, mute_reason) VALUES (@id, @until, @by, @reason)
  ON CONFLICT(account_id) DO UPDATE SET muted_until = @until, muted_by = @by, mute_reason = @reason
`;
const LAST_SEEN_SQL = `
  INSERT INTO account_last_seen (account_id, last_seen_at) VALUES (?, ?)
  ON CONFLICT(account_id) DO UPDATE SET last_seen_at = excluded.last_seen_at
`;
const SEARCH_SQL = `
  SELECT a.id, a.username, a.password_hash, a.avatar_color, a.avatar_url, a.created_at,
    (r.account_id IS NOT NULL) AS has_role, l.last_seen_at, s.banned_at, s.ban_reason, s.muted_until
  FROM accounts a
  LEFT JOIN account_roles r ON r.account_id = a.id
  LEFT JOIN account_sanctions s ON s.account_id = a.id
  LEFT JOIN account_last_seen l ON l.account_id = a.id
  WHERE (@pattern IS NULL OR a.username LIKE @pattern ESCAPE '\\')
    AND (@filter <> 'banned' OR s.banned_at IS NOT NULL)
    AND (@filter <> 'muted' OR s.muted_until > @now)
    AND (@ids IS NULL OR a.id IN (SELECT value FROM json_each(@ids)))
  ORDER BY a.username COLLATE NOCASE
`;
const COUNTS_SQL = `
  SELECT
    (SELECT COUNT(*) FROM account_sanctions WHERE banned_at IS NOT NULL) AS banned,
    (SELECT COUNT(*) FROM account_sanctions WHERE muted_until > ?) AS muted,
    (SELECT COUNT(*) FROM dm_reports WHERE status = 'open') AS openDmReports
`;
const AUDIT_INSERT_SQL = `
  INSERT INTO admin_audit_log (created_at, actor_account_id, actor_username, action, target_type, target_id, target_label, details)
  VALUES (@at, @actorAccountId, @actorUsername, @action, @targetType, @targetId, @targetLabel, @details)
`;
const AUDIT_QUERY_SQL = `
  SELECT * FROM admin_audit_log
  WHERE (@before IS NULL OR id < @before)
    AND (@action IS NULL OR action = @action)
    AND (@actor IS NULL OR actor_username = @actor COLLATE NOCASE)
  ORDER BY id DESC LIMIT @limit
`;

/** Escapes LIKE wildcards so a search for `%` or `_` matches them literally. */
const likeContains = (query: string): string => `%${query.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

const toSanction = (r: SanctionDbRow): SanctionRecord => ({
  accountId: r.account_id,
  bannedAt: r.banned_at,
  bannedBy: r.banned_by,
  banReason: r.ban_reason,
  mutedUntil: r.muted_until,
  mutedBy: r.muted_by,
  muteReason: r.mute_reason
});

const toAudit = (r: AuditDbRow): AuditRow => ({
  id: r.id,
  at: r.created_at,
  actorAccountId: r.actor_account_id,
  actorUsername: r.actor_username,
  action: r.action,
  targetType: r.target_type,
  targetId: r.target_id,
  targetLabel: r.target_label,
  details: r.details ? (JSON.parse(r.details) as Record<string, unknown>) : null
});

/** Admin roles, sanctions, last-seen times, account search and the audit log (tables of ADMIN_MIGRATION). */
export class AdminRepository extends BaseRepository {
  /** Grants the admin role; false when the account already had it. */
  grantRole(accountId: string, grantedBy: string | null, at: number): boolean {
    return this.statement(ROLE_UPSERT_SQL).run(accountId, grantedBy, at).changes > 0;
  }

  /** Removes the admin role; false when there was none. */
  revokeRole(accountId: string): boolean {
    return this.statement(ROLE_DELETE_SQL).run(accountId).changes > 0;
  }

  getRole(accountId: string): RoleRecord | null {
    return (this.statement(ROLE_GET_SQL).get(accountId) as RoleRecord | undefined) ?? null;
  }

  /** Every admin role whose account still exists, by name. */
  listRoles(): RoleRecord[] {
    return this.statement(ROLE_LIST_SQL).all() as RoleRecord[];
  }

  getSanction(accountId: string): SanctionRecord | null {
    const row = this.statement(SANCTION_GET_SQL).get(accountId) as SanctionDbRow | undefined;
    return row ? toSanction(row) : null;
  }

  /** Sanction of the account with this name (case-insensitive), or null. */
  getSanctionByUsername(username: string): SanctionRecord | null {
    const row = this.statement(SANCTION_BY_NAME_SQL).get(username) as SanctionDbRow | undefined;
    return row ? toSanction(row) : null;
  }

  ban(accountId: string, by: string, reason: string | null, at: number): void {
    this.statement(BAN_SQL).run({ id: accountId, at, by, reason });
  }

  /** False when the account was not banned. */
  unban(accountId: string): boolean {
    return this.statement(UNBAN_SQL).run(accountId).changes > 0;
  }

  /** Sets (or with `until` null lifts) a timeout. */
  setMute(accountId: string, until: number | null, by: string | null, reason: string | null): void {
    this.statement(MUTE_SQL).run({ id: accountId, until, by: until === null ? null : by, reason: until === null ? null : reason });
  }

  touchLastSeen(accountId: string, at: number): void {
    this.statement(LAST_SEEN_SQL).run(accountId, at);
  }

  /**
   * Accounts whose name contains `query` (case-insensitive, wildcards literal), optionally only
   * banned / currently muted ones, optionally only the given ids; by name.
   */
  searchAccounts(query: string | null, filter: AccountFilter, now: number, ids: readonly string[] | null = null): AccountOverview[] {
    const rows = this.statement(SEARCH_SQL).all({
      pattern: query ? likeContains(query) : null,
      filter,
      now,
      ids: ids ? JSON.stringify(ids) : null
    }) as OverviewDbRow[];
    return rows.map((r) => ({
      id: r.id,
      username: r.username,
      avatarColor: r.avatar_color,
      avatarUrl: r.avatar_url,
      createdAt: r.created_at,
      guestAccount: r.password_hash === GUEST_PASSWORD_HASH,
      hasRole: r.has_role === 1,
      lastSeenAt: r.last_seen_at,
      bannedAt: r.banned_at,
      banReason: r.ban_reason,
      mutedUntil: r.muted_until !== null && r.muted_until > now ? r.muted_until : null
    }));
  }

  /** Banned accounts, accounts muted past `now`, open DM reports. */
  moderationCounts(now: number): { banned: number; muted: number; openDmReports: number } {
    return this.statement(COUNTS_SQL).get(now) as { banned: number; muted: number; openDmReports: number };
  }

  /** Appends an audit row and returns its id. */
  insertAudit(row: NewAuditRow): number {
    const res = this.statement(AUDIT_INSERT_SQL).run({ ...row, details: row.details ? JSON.stringify(row.details) : null });
    return Number(res.lastInsertRowid);
  }

  /** Newest first, ids below `before`, optionally one action / one actor name. */
  queryAudit({ limit, before, action, actor }: AuditQuery): AuditRow[] {
    const rows = this.statement(AUDIT_QUERY_SQL).all({
      limit,
      before: before ?? null,
      action: action ?? null,
      actor: actor ?? null
    }) as AuditDbRow[];
    return rows.map(toAudit);
  }
}
