import type { Socket } from 'socket.io';
import type { Logger } from '../../core/logging/Logger.ts';
import { SocketController } from '../../core/socket/SocketController.ts';
import type { PresenceUser } from '../presence/UserRegistry.ts';
import { legacyFields } from '../shared/legacyPayload.ts';
import type { AdminRepository } from '../../infrastructure/database/repositories/AdminRepository.ts';
import { InviteRateLimiter } from '../call/InviteRateLimiter.ts';
import type { AdminService } from './AdminService.ts';
import { RefusedError, type ModerationService } from './ModerationService.ts';
import { ADMIN_TEXT, type AdminFields, type AuditTarget } from './types.ts';

/** Ack text when the caller has no admin session (verbatim from adminHandler.js). */
export const ADMIN_FORBIDDEN = 'Nincs jogosultságod ehhez.';
const ADMIN_FALLBACK_ERROR = 'A művelet sikertelen.';
/** Read-only events that are not written to the admin log. */
const UNLOGGED_EVENTS: ReadonlySet<string> = new Set([
  'admin:casino-list', 'admin:dm-reports', 'admin:roles', 'admin:users', 'admin:chat-recent', 'admin:audit', 'admin:stats'
]);
/** Plan D10: per admin socket, 40 admin events / 10 s, and 1 announcement / 30 s. */
const EVENT_LIMIT = { max: 40, windowMs: 10_000 };
const ANNOUNCE_LIMIT = { max: 1, windowMs: 30_000 };

/** Looks up the session of a socket (satisfied by UserRegistry). */
export interface SessionLookup {
  get(socketId: string): PresenceUser | undefined;
}

/** Ack shapes of every admin event. */
export type AdminAck = { ok: false; error: string } | ({ ok: true } & Record<string, unknown>);

type AdminHandler = (fields: AdminFields, me: PresenceUser) => unknown;
/** Audit target of a successful mutating event; absent for read-only events. */
type AuditOf = (fields: AdminFields, result: Record<string, unknown>) => AuditTarget;

const target = (type: AuditTarget['type'], key: string): AuditOf => (f) =>
  ({ type, id: f[key] === undefined || f[key] === null ? null : String(f[key]) });
const withResult = (type: AuditTarget['type'], key: string): AuditOf => (f, r) => ({ ...target(type, key)(f, r), extra: r });

/**
 * Socket events of legacy adminHandler.js. Every event re-checks on the server, per call,
 * that the socket's session has `isAdmin === true` (set only for authenticated admin names),
 * before any payload is looked at. Successful mutating actions are logged as
 * `[Admin] <name>: <event> <payload JSON>`.
 *
 * Acks: `{ ok: true, ...result }` or `{ ok: false, error }` where `error` is the thrown
 * message (also for errors raised inside casino/chess), falling back to a generic text.
 *
 * Admin overhaul: a per-socket rate limit runs right after the admin check, and every mutating
 * event (old and new) writes an `admin_audit_log` row; refusals on a protected target too.
 */
export class AdminController extends SocketController {
  readonly #service: AdminService;
  readonly #sessions: SessionLookup;
  readonly #moderation: ModerationService;
  readonly #audit: AdminRepository;
  readonly #now: () => number;

  constructor(service: AdminService, sessions: SessionLookup, logger: Logger, moderation: ModerationService, audit: AdminRepository, now: () => number = Date.now) {
    super(logger);
    this.#service = service;
    this.#sessions = sessions;
    this.#moderation = moderation;
    this.#audit = audit;
    this.#now = now;
  }

  register(socket: Socket): void {
    const s = this.#service;
    const m = this.#moderation;
    const limiter = new InviteRateLimiter(EVENT_LIMIT.max, EVENT_LIMIT.windowMs);
    const announceLimiter = new InviteRateLimiter(ANNOUNCE_LIMIT.max, ANNOUNCE_LIMIT.windowMs);
    const on = (event: string, handler: AdminHandler, audit?: AuditOf): void => this.#action(socket, limiter, event, handler, audit);

    on('admin:casino-list', () => s.casinoList());
    on('admin:casino-set-balance', (f) => s.casinoSetBalance(f), target('casino-player', 'playerId'));
    on('admin:casino-set-rig', (f) => s.casinoSetRig(f), target('casino-player', 'playerId'));
    on('admin:dm-reports', () => s.dmReports());
    on('admin:dm-report-context', (f) => s.dmReportContext(f));
    on('admin:dm-remove-message', (f) => s.dmRemoveMessage(f), withResult('report', 'reportId'));
    on('admin:dm-resolve', (f, me) => s.dmResolve(f, me.username), target('report', 'reportId'));
    on('admin:chess-force-move', (f) => s.chessForceMove(f), target('channel', 'channelId'));
    on('admin:chess-put', (f) => s.chessPut(f), target('channel', 'channelId'));
    on('admin:chess-set-turn', (f) => s.chessSetTurn(f), target('channel', 'channelId'));

    on('admin:roles', (_f, me) => m.roles(me));
    on('admin:role-grant', (f, me) => m.roleGrant(f, me), this.#accountTarget());
    on('admin:role-revoke', (f) => m.roleRevoke(f), this.#accountTarget());
    on('admin:users', (f) => m.usersList(f));
    on('admin:kick', (f, me) => m.kick(f, me), (f, r) =>
      f['sessionId'] !== undefined && f['sessionId'] !== null
        ? { type: 'session', id: String(f['sessionId']), extra: r }
        : { ...this.#accountTarget()(f, r), extra: r });
    on('admin:timeout', (f, me) => m.timeout(f, me), (f, r) => ({ ...this.#accountTarget()(f, r), extra: r }));
    on('admin:ban', (f, me) => m.ban(f, me), (f, r) => ({ ...this.#accountTarget()(f, r), extra: r }));
    on('admin:unban', (f) => m.unban(f), this.#accountTarget());
    on('admin:reset-avatar', (f, me) => m.resetAvatar(f, me), this.#accountTarget());
    on('admin:rename', (f, me) => m.rename(f, me), this.#accountTarget());
    on('admin:chat-recent', (f) => m.chatRecent(f));
    on('admin:chat-delete', (f) => m.chatDelete(f), withResult('channel', 'channelId'));
    on('admin:chat-purge', (f) => m.chatPurge(f), withResult('channel', 'channelId'));
    on('admin:announce', (f, me) => {
      if (!announceLimiter.tryAcquire(this.#now())) throw new Error(ADMIN_TEXT.rateLimited);
      return m.announce(f, me);
    }, (_f, r) => ({ type: 'server', id: typeof r['id'] === 'string' ? r['id'] : null }));
    on('admin:audit', (f) => m.audit(f));
    on('admin:stats', () => m.stats());
  }

  /** Target = the payload's account, labelled with its current name. */
  #accountTarget(): AuditOf {
    return (f) => {
      const id = typeof f['accountId'] === 'string' ? f['accountId'] : null;
      return { type: 'account', id, label: id ? this.#moderation.accountName(id) : null };
    };
  }

  /**
   * Legacy `adminAction`: authorization, then (new) the rate limit, then the handler; errors
   * become `{ ok: false }` acks. Mutating events (those with `audit`) write an audit row.
   */
  #action(socket: Socket, limiter: InviteRateLimiter, event: string, handler: AdminHandler, audit?: AuditOf): void {
    this.listen(socket, event, (payload): AdminAck => {
      const me = this.#sessions.get(socket.id);
      if (!me || me.isAdmin !== true) return { ok: false, error: ADMIN_FORBIDDEN };
      if (!limiter.tryAcquire(this.#now())) return { ok: false, error: ADMIN_TEXT.rateLimited };
      const body = payload || {};
      const fields = legacyFields(body);
      try {
        const result = handler(fields, me);
        if (!UNLOGGED_EVENTS.has(event)) {
          this.logger.info(`[Admin] ${me.username}: ${event} ${JSON.stringify(body)}`);
        }
        if (audit) this.#writeAudit(me, event, body, audit(fields, (result ?? {}) as Record<string, unknown>), 'ok');
        // Spread exactly like legacy `{ ok: true, ...result }` (a result may even override `ok`).
        return { ok: true, ...(result as Record<string, unknown>) };
      } catch (err) {
        const error = errorMessage(err) || ADMIN_FALLBACK_ERROR;
        if (err instanceof RefusedError) this.#writeAudit(me, event, body, { ...err.target, extra: { error } }, 'refused');
        return { ok: false, error };
      }
    });
  }

  #writeAudit(me: PresenceUser, event: string, body: unknown, t: AuditTarget, outcome: 'ok' | 'refused'): void {
    const payload = typeof body === 'object' && body !== null && !Array.isArray(body) ? body : { payload: body };
    try {
      this.#audit.insertAudit({
        at: this.#now(),
        actorAccountId: me.accountId,
        actorUsername: me.username,
        action: event.slice('admin:'.length),
        targetType: t.type,
        targetId: t.id,
        targetLabel: t.label ?? null,
        details: { ...payload, ...t.extra, outcome }
      });
    } catch (err) {
      // The action already happened; a failed audit write must not turn it into an error ack.
      this.logger.error(`[Admin] audit write failed for ${event}`, err);
    }
  }
}

/** Legacy `err.message`, tolerant of non-Error throwables. */
function errorMessage(err: unknown): string {
  if (typeof err === 'object' && err !== null && 'message' in err) return String((err as { message: unknown }).message || '');
  return '';
}
