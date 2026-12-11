import { randomUUID } from 'node:crypto';
import type { ChatModerationApi, VoiceModerationApi } from '../../app/modules/ModuleFactory.ts';
import { textChannels, voiceChannels } from '../../config/channels.ts';
import type { AccountOverview } from '../../infrastructure/database/repositories/AdminRepository.ts';
import { GUEST_PASSWORD_HASH } from '../../infrastructure/database/repositories/AdminRepository.ts';
import type { AuthTokenRepository } from '../../infrastructure/database/repositories/AuthTokenRepository.ts';
import type { ChannelMessageRepository } from '../../infrastructure/database/repositories/ChannelMessageRepository.ts';
import type { Account, ChannelMessage } from '../../infrastructure/database/types/models.ts';
import type { PresenceUser, UserRegistry } from '../presence/UserRegistry.ts';
import type { AccessPolicy, Rank } from './AccessPolicy.ts';
import { AdminActionError } from './AdminService.ts';
import { ADMIN_TEXT, type AdminFields, type AdminUserRow, type AuditEntry, type AuditTarget, type AuditTargetType, type Role } from './types.ts';

const DEFAULT_AVATAR_COLOR = '#7655F5';
const REASON_MAX = 200;
const MAX_TIMEOUT_MINUTES = 10_080;
const DAY_MS = 86_400_000;

/** A refusal on a protected target: acked as an error and written to the audit as `refused`. */
export class RefusedError extends AdminActionError {
  readonly target: AuditTarget;

  constructor(message: string, target: AuditTarget) {
    super(message);
    this.target = target;
  }
}

/** Socket emits the service needs (a socket.io Server satisfies it). */
export interface AdminIo {
  emit(event: string, ...args: unknown[]): unknown;
  to(room: string): { emit(event: string, ...args: unknown[]): unknown };
  readonly sockets: { readonly sockets: ReadonlyMap<string, { emit(event: string, ...args: unknown[]): unknown; disconnect(close?: boolean): unknown }> };
}

export interface ModerationDeps {
  policy: AccessPolicy;
  users: UserRegistry;
  io: AdminIo;
  broadcastPresence: () => void;
  tokens: AuthTokenRepository;
  messages: ChannelMessageRepository;
  /** Optional members: the legacy chat/voice lack them, and the events needing them answer `invalid`. */
  chat: Partial<ChatModerationApi>;
  voice: Partial<VoiceModerationApi> | void;
  /** `init:data` extras of every module (the `*Sessions` maps). */
  buildInitialState: () => Record<string, unknown>;
  /** Arena (game) lobby summary of a voice channel, or null. */
  arenaSession: (channelId: string) => unknown;
}

// --- payload validation: anything off is `invalid` ---

const invalid = (): AdminActionError => new AdminActionError(ADMIN_TEXT.invalid);

function reqString(f: AdminFields, key: string, max: number): string {
  const v = f[key];
  if (typeof v !== 'string') throw invalid();
  const s = v.trim();
  if (!s || s.length > max) throw invalid();
  return s;
}

function optString(f: AdminFields, key: string, max: number): string | null {
  const v = f[key];
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string' || v.length > max) throw invalid();
  return v.trim() || null;
}

function intIn(f: AdminFields, key: string, min: number, max: number, def?: number): number {
  const v = f[key];
  if ((v === undefined || v === null) && def !== undefined) return def;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw invalid();
  return v;
}

function oneOf<T extends string>(f: AdminFields, key: string, values: readonly T[], def: T): T {
  const v = f[key];
  if (v === undefined || v === null) return def;
  if (!values.includes(v as T)) throw invalid();
  return v as T;
}

const KIND_BY_KEY: Readonly<Record<string, string>> = {
  casinoSessions: 'casino', watchSessions: 'watch', chessSessions: 'chess', browserSessions: 'browser',
  empireSessions: 'empire', phobiaSessions: 'phobia', sweepersSessions: 'sweepers'
};
const KIND_LABEL: Readonly<Record<string, string>> = {
  arena: 'Aréna', chess: 'Sakk', casino: 'Kaszinó', watch: 'Közös nézés', browser: 'Közös böngésző',
  empire: 'Miskolc Empire', phobia: 'Miskolc Phobia', sweepers: 'Miskolc Sweepers'
};
const channelName = (id: string): string =>
  voiceChannels.find((c) => c.id === id)?.name ?? textChannels.find((c) => c.id === id)?.name ?? id;

/**
 * The admin-overhaul actions (plan §3.1): roles, user list, kick/timeout/ban, avatar reset and
 * rename, channel message moderation, announcements, audit reading and live stats. Callers must
 * have checked that `me` is an admin; every rank rule (plan D2/D3) is enforced here.
 */
export class ModerationService {
  readonly #d: ModerationDeps;

  constructor(deps: ModerationDeps) {
    this.#d = deps;
  }

  // --- roles ---

  roles(me: PresenceUser): Record<string, unknown> {
    const { policy } = this.#d;
    const admins = new Map<string, { accountId: string; username: string; role: 'owner' | 'admin'; grantedBy: string | null; grantedAt: number | null; online: boolean }>();
    for (const r of policy.repo.listRoles()) {
      admins.set(r.accountId, { accountId: r.accountId, username: r.username, role: policy.isOwnerName(r.username) ? 'owner' : 'admin', grantedBy: r.grantedBy, grantedAt: r.grantedAt, online: false });
    }
    for (const acc of policy.repo.searchAccounts(null, 'all', policy.now())) {
      if (policy.isOwnerName(acc.username)) admins.set(acc.id, { accountId: acc.id, username: acc.username, role: 'owner', grantedBy: null, grantedAt: null, online: false });
    }
    for (const u of this.#d.users.values()) {
      const a = u.authenticated && u.accountId ? admins.get(u.accountId) : undefined;
      if (a) a.online = true;
    }
    const list = [...admins.values()].sort((a, b) => (a.role === b.role ? a.username.localeCompare(b.username) : a.role === 'owner' ? -1 : 1));
    return {
      me: { accountId: me.accountId, username: me.username, isOwner: this.#actorRank(me) === 2 },
      admins: list,
      adminCount: policy.adminCount()
    };
  }

  roleGrant(f: AdminFields, me: PresenceUser): Record<string, unknown> {
    const { policy } = this.#d;
    const acc = this.#account(f);
    if (acc.passwordHash === GUEST_PASSWORD_HASH) throw new AdminActionError(ADMIN_TEXT.guestAccount);
    if (policy.isBanned(acc.id)) throw new AdminActionError(ADMIN_TEXT.bannedAccount);
    if (policy.isOwnerName(acc.username) || policy.repo.getRole(acc.id)) throw new AdminActionError(ADMIN_TEXT.alreadyAdmin);
    const at = policy.now();
    policy.repo.grantRole(acc.id, me.username, at);
    this.#setLiveAdmin(acc.id, true);
    return { admin: { accountId: acc.id, username: acc.username, role: 'admin', grantedBy: me.username, grantedAt: at } };
  }

  /** Revoke, including self-demote; owners and the last admin are protected. */
  roleRevoke(f: AdminFields): Record<string, unknown> {
    const { policy } = this.#d;
    const acc = this.#account(f);
    const target = accountTarget(acc);
    if (policy.isOwnerName(acc.username)) throw new RefusedError(ADMIN_TEXT.ownerLocked, target);
    if (!policy.repo.getRole(acc.id)) throw new AdminActionError(ADMIN_TEXT.notAdmin);
    if (policy.adminCount() <= 1) throw new RefusedError(ADMIN_TEXT.lastAdmin, target);
    policy.repo.revokeRole(acc.id);
    this.#setLiveAdmin(acc.id, false);
    return { accountId: acc.id };
  }

  // --- users ---

  usersList(f: AdminFields): Record<string, unknown> {
    const { policy, users } = this.#d;
    const query = optString(f, 'query', 24);
    const filter = oneOf(f, 'filter', ['all', 'online', 'admins', 'banned', 'muted'] as const, 'all');
    const limit = intIn(f, 'limit', 1, 100, 50);
    const offset = intIn(f, 'offset', 0, Number.MAX_SAFE_INTEGER, 0);
    const now = policy.now();

    const byAccount = new Map<string, PresenceUser[]>();
    const loose: PresenceUser[] = [];
    for (const u of users.values()) {
      if (u.accountId) byAccount.set(u.accountId, [...(byAccount.get(u.accountId) ?? []), u]);
      else loose.push(u);
    }
    // Sessions that claim an account id with no account row are listed as guests.
    const existing = new Set(policy.repo.searchAccounts(null, 'all', now, [...byAccount.keys()]).map((a) => a.id));
    for (const [id, list] of byAccount) if (!existing.has(id)) loose.push(...list);

    // shortcut: loads every matching account and pages in memory (online-first needs live state); fine up to ~10k accounts.
    const sqlFilter = filter === 'banned' || filter === 'muted' ? filter : 'all';
    const accounts = policy.repo.searchAccounts(query, sqlFilter, now, filter === 'online' ? [...existing] : null);
    let rows = accounts.map((a) => this.#accountRow(a, byAccount.get(a.id) ?? []));
    if (filter === 'admins') rows = rows.filter((r) => r.role !== 'user');
    if (filter === 'all' || filter === 'online') {
      const q = query?.toLowerCase();
      for (const u of loose) if (!q || u.username.toLowerCase().includes(q)) rows.push(this.#guestRow(u));
    }
    rows.sort((a, b) => Number(b.online) - Number(a.online) || a.username.localeCompare(b.username, undefined, { sensitivity: 'base' }));
    return { users: rows.slice(offset, offset + limit), total: rows.length };
  }

  // --- sanctions ---

  kick(f: AdminFields, me: PresenceUser): Record<string, unknown> {
    const reason = optString(f, 'reason', REASON_MAX);
    const hasAccount = f['accountId'] !== undefined && f['accountId'] !== null;
    const hasSession = f['sessionId'] !== undefined && f['sessionId'] !== null;
    if (hasAccount === hasSession) throw invalid();
    let socketIds: string[];
    let targetRank: Rank;
    let target: AuditTarget;
    if (hasSession) {
      const sid = reqString(f, 'sessionId', 64);
      const session = this.#d.users.get(sid);
      if (!session) throw new AdminActionError(ADMIN_TEXT.unknownUser);
      target = { type: 'session', id: sid, label: session.username };
      if (sid === me.id || (!!me.accountId && session.accountId === me.accountId)) throw new RefusedError(ADMIN_TEXT.protectedTarget, target);
      socketIds = [sid];
      targetRank = this.#d.policy.sessionRank(session);
    } else {
      const acc = this.#account(f);
      target = accountTarget(acc);
      this.#notSelf(acc, me, target);
      socketIds = this.#sessionsOf(acc.id).map((u) => u.id);
      targetRank = this.#d.policy.accountRank(acc.id, acc.username);
    }
    const actor = this.#actorRank(me);
    // Strict rank order, except that an owner may kick another owner's session.
    if (!(actor > targetRank || (actor === 2 && targetRank === 2))) throw new RefusedError(ADMIN_TEXT.protectedTarget, target);
    return { disconnected: this.#terminate(socketIds, 'kick', reason, me.username) };
  }

  timeout(f: AdminFields, me: PresenceUser): Record<string, unknown> {
    const { policy } = this.#d;
    const acc = this.#account(f);
    const minutes = intIn(f, 'minutes', 0, MAX_TIMEOUT_MINUTES);
    const reason = optString(f, 'reason', REASON_MAX);
    const forceLeave = this.#d.voice?.forceLeave;
    if (minutes > 0 && !forceLeave) throw invalid();
    this.#outranks(acc, me);
    const until = minutes > 0 ? policy.now() + minutes * 60_000 : null;
    policy.repo.setMute(acc.id, until, me.username, reason);
    for (const u of this.#sessionsOf(acc.id)) {
      this.#d.io.to(u.id).emit('moderation:muted', { until, reason: until === null ? null : reason });
      if (until !== null && u.voiceChannel) forceLeave?.(u.id);
    }
    return { mutedUntil: until };
  }

  ban(f: AdminFields, me: PresenceUser): Record<string, unknown> {
    const { policy } = this.#d;
    const acc = this.#account(f);
    const reason = optString(f, 'reason', REASON_MAX);
    const target = accountTarget(acc);
    this.#notSelf(acc, me, target);
    const rank = policy.accountRank(acc.id, acc.username);
    if (rank === 2) throw new RefusedError(ADMIN_TEXT.protectedTarget, target);
    if (rank === 1) throw new RefusedError(ADMIN_TEXT.demoteFirst, target);
    policy.repo.ban(acc.id, me.username, reason, policy.now());
    this.#d.tokens.deleteAccountTokens(acc.id);
    const name = acc.username.toLowerCase();
    const ids = [...this.#d.users.values()]
      .filter((u) => u.accountId === acc.id || (!u.authenticated && u.username.toLowerCase() === name))
      .map((u) => u.id);
    return { disconnected: this.#terminate(ids, 'ban', reason, me.username) };
  }

  unban(f: AdminFields): Record<string, unknown> {
    this.#d.policy.repo.unban(this.#account(f).id);
    return {};
  }

  resetAvatar(f: AdminFields, me: PresenceUser): Record<string, unknown> {
    const acc = this.#account(f);
    this.#outranks(acc, me);
    this.#d.policy.accounts.updateAccount(acc.id, { username: acc.username, avatarColor: acc.avatarColor || DEFAULT_AVATAR_COLOR, avatarUrl: null });
    this.#updateSessions(acc.id, (u) => { u.avatarUrl = null; });
    return {};
  }

  rename(f: AdminFields, me: PresenceUser): Record<string, unknown> {
    const { policy } = this.#d;
    const acc = this.#account(f);
    const raw = f['username'];
    if (typeof raw !== 'string') throw invalid();
    const username = raw.trim();
    if (username.length < 2 || username.length > 24) throw new AdminActionError(ADMIN_TEXT.nameInvalid);
    if (policy.isOwnerName(username)) throw new AdminActionError(ADMIN_TEXT.nameReserved);
    const conflict = policy.accounts.getAccountByUsername(username);
    if (conflict && conflict.id !== acc.id) throw new AdminActionError(ADMIN_TEXT.nameTaken);
    this.#outranks(acc, me);
    policy.accounts.updateAccount(acc.id, { username, avatarColor: acc.avatarColor, avatarUrl: acc.avatarUrl });
    this.#updateSessions(acc.id, (u) => { u.username = username; });
    return { username };
  }

  // --- channel messages ---

  chatRecent(f: AdminFields): { messages: ChannelMessage[] } {
    const channelId = this.#channel(f);
    return { messages: this.#d.messages.getRecent(channelId, intIn(f, 'limit', 1, 100, 50)) };
  }

  chatDelete(f: AdminFields): { deleted: string[] } {
    const channelId = this.#channel(f);
    const messageId = reqString(f, 'messageId', 100);
    const deleted = this.#deleteMessages(channelId, [messageId]);
    if (deleted.length === 0) throw new AdminActionError(ADMIN_TEXT.unknownMessage);
    return { deleted };
  }

  chatPurge(f: AdminFields): { deleted: string[] } {
    const channelId = this.#channel(f);
    const count = intIn(f, 'count', 1, 100);
    return { deleted: this.#deleteMessages(channelId, this.#d.messages.getLatestIds(channelId, count)) };
  }

  // --- announcements, audit, stats ---

  /** `allow` is the announcement rate limit, consumed only by a valid request. */
  announce(f: AdminFields, me: PresenceUser, allow: () => boolean = () => true): { id: string } {
    const text = reqString(f, 'text', 500);
    const level = oneOf(f, 'level', ['info', 'warn'] as const, 'info');
    if (!allow()) throw new AdminActionError(ADMIN_TEXT.rateLimited);
    const id = randomUUID();
    this.#d.io.emit('server:announcement', { id, text, level, by: me.username, at: this.#d.policy.now() });
    return { id };
  }

  audit(f: AdminFields): { entries: AuditEntry[]; nextBefore: number | null } {
    const limit = intIn(f, 'limit', 1, 200, 50);
    const before = f['before'] === undefined || f['before'] === null ? undefined : intIn(f, 'before', 1, Number.MAX_SAFE_INTEGER);
    const rows = this.#d.policy.repo.queryAudit({
      limit, before, action: optString(f, 'action', 64) ?? undefined, actor: optString(f, 'actor', 24) ?? undefined
    });
    const entries = rows.map((r): AuditEntry => ({
      id: r.id,
      at: r.at,
      actor: r.actorUsername,
      actorAccountId: r.actorAccountId,
      action: r.action,
      targetType: r.targetType as AuditTargetType | null,
      targetId: r.targetId,
      targetLabel: r.targetLabel,
      details: r.details,
      outcome: r.details?.['outcome'] === 'refused' ? 'refused' : 'ok'
    }));
    return { entries, nextBefore: rows.length === limit ? (rows[rows.length - 1]?.id ?? null) : null };
  }

  stats(): Record<string, unknown> {
    const { policy, users, io } = this.#d;
    const now = policy.now();
    const sessions = [...users.values()];
    const authenticated = sessions.filter((u) => u.authenticated === true).length;

    const activities: Array<{ kind: string; channelId: string | null; label: string }> = [];
    for (const c of voiceChannels) {
      if (this.#d.arenaSession(c.id)) activities.push({ kind: 'arena', channelId: c.id, label: `${KIND_LABEL['arena']} · ${c.name}` });
    }
    const state = this.#d.buildInitialState();
    for (const [key, kind] of Object.entries(KIND_BY_KEY)) {
      const map = state[key];
      if (!map || typeof map !== 'object') continue;
      for (const [channelId, session] of Object.entries(map)) {
        if (session) activities.push({ kind, channelId, label: `${KIND_LABEL[kind] ?? kind} · ${channelName(channelId)}` });
      }
    }

    const counts = this.#d.messages.counts(now - DAY_MS);
    return {
      at: now,
      uptimeSec: Math.floor(process.uptime()),
      online: {
        sockets: io.sockets.sockets.size,
        sessions: sessions.length,
        authenticated,
        guests: sessions.length - authenticated,
        admins: sessions.filter((u) => u.isAdmin === true).length
      },
      voice: voiceChannels.map((c) => ({
        channelId: c.id,
        name: c.name,
        members: sessions.filter((u) => u.voiceChannel === c.id).map((u) => ({ id: u.id, username: u.username, isMuted: u.isMuted }))
      })),
      activities,
      messages: {
        total: counts.reduce((n, c) => n + c.count, 0),
        last24h: counts.reduce((n, c) => n + c.recent, 0),
        perChannel: textChannels.map((c) => ({ channelId: c.id, name: c.name, count: counts.find((x) => x.channelId === c.id)?.count ?? 0 }))
      },
      moderation: policy.repo.moderationCounts(now)
    };
  }

  /** Current name of an account (audit labels), or null. */
  accountName(accountId: string): string | null {
    return this.#d.policy.accounts.getAccountById(accountId)?.username ?? null;
  }

  // --- helpers ---

  #account(f: AdminFields): Account {
    const acc = this.#d.policy.accounts.getAccountById(reqString(f, 'accountId', 64));
    if (!acc) throw new AdminActionError(ADMIN_TEXT.unknownUser);
    return acc;
  }

  #channel(f: AdminFields): string {
    const channelId = reqString(f, 'channelId', 64);
    if (!textChannels.some((c) => c.id === channelId)) throw new AdminActionError(ADMIN_TEXT.unknownChannel);
    return channelId;
  }

  /** The caller passed the `isAdmin` check, so it is at least an admin (legacy auth sets it by name only). */
  #actorRank(me: PresenceUser): Rank {
    return this.#d.policy.sessionRank(me) === 2 ? 2 : 1;
  }

  #notSelf(acc: Account, me: PresenceUser, target: AuditTarget): void {
    if (acc.id === me.accountId) throw new RefusedError(ADMIN_TEXT.protectedTarget, target);
  }

  /** Kick/timeout/rename/reset avatar: not yourself, and only a strictly lower rank. */
  #outranks(acc: Account, me: PresenceUser): void {
    const target = accountTarget(acc);
    this.#notSelf(acc, me, target);
    if (this.#actorRank(me) <= this.#d.policy.accountRank(acc.id, acc.username)) throw new RefusedError(ADMIN_TEXT.protectedTarget, target);
  }

  #sessionsOf(accountId: string): PresenceUser[] {
    return [...this.#d.users.values()].filter((u) => u.accountId === accountId);
  }

  /** Live role change on every authenticated session of the account, then `user:role-updated` to each. */
  #setLiveAdmin(accountId: string, isAdmin: boolean): void {
    for (const u of this.#sessionsOf(accountId)) {
      if (u.authenticated !== true) continue;
      u.isAdmin = isAdmin || this.#d.policy.isOwnerName(u.username);
      this.#d.io.to(u.id).emit('user:role-updated', { isAdmin: u.isAdmin });
    }
  }

  #updateSessions(accountId: string, change: (u: PresenceUser) => void): void {
    for (const u of this.#sessionsOf(accountId)) {
      change(u);
      this.#d.io.to(u.id).emit('user:profile-updated', u);
    }
    this.#d.broadcastPresence();
  }

  #terminate(socketIds: readonly string[], reason: 'kick' | 'ban', message: string | null, by: string): number {
    let n = 0;
    for (const id of socketIds) {
      const socket = this.#d.io.sockets.sockets.get(id);
      if (!socket) continue;
      socket.emit('session:terminated', { reason, message, by });
      socket.disconnect(true);
      n++;
    }
    return n;
  }

  #deleteMessages(channelId: string, ids: readonly string[]): string[] {
    const del = this.#d.chat.deleteMessages;
    if (!del) throw invalid();
    const deleted = ids.length ? del(channelId, ids) : [];
    if (deleted.length) this.#d.io.emit('chat:messages-deleted', { channelId, ids: deleted });
    return deleted;
  }

  #accountRow(a: AccountOverview, sessions: PresenceUser[]): AdminUserRow {
    const role: Role = this.#d.policy.isOwnerName(a.username) ? 'owner' : a.hasRole ? 'admin' : 'user';
    return {
      kind: 'account',
      accountId: a.id,
      sessionIds: sessions.map((u) => u.id),
      username: a.username,
      avatarColor: a.avatarColor || DEFAULT_AVATAR_COLOR,
      avatarUrl: a.avatarUrl || null,
      role,
      guestAccount: a.guestAccount,
      online: sessions.length > 0,
      voiceChannel: sessions.find((u) => u.voiceChannel)?.voiceChannel ?? null,
      createdAt: a.createdAt,
      lastSeenAt: a.lastSeenAt,
      banned: a.bannedAt !== null,
      bannedReason: a.banReason,
      mutedUntil: a.mutedUntil
    };
  }

  #guestRow(u: PresenceUser): AdminUserRow {
    return {
      kind: 'guest',
      accountId: null,
      sessionIds: [u.id],
      username: u.username,
      avatarColor: u.avatarColor,
      avatarUrl: u.avatarUrl || null,
      role: 'user',
      guestAccount: false,
      online: true,
      voiceChannel: u.voiceChannel,
      createdAt: null,
      lastSeenAt: null,
      banned: false,
      bannedReason: null,
      mutedUntil: this.#d.policy.mutedUntil(u)?.until ?? null
    };
  }
}

const accountTarget = (acc: Account): AuditTarget => ({ type: 'account', id: acc.id, label: acc.username });
