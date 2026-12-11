import type { DirectMessage } from '../../infrastructure/database/types/models.ts';

/** Admin surface of the casino module (`casino.admin`, casinoHandler.js). Results are passed through. */
export interface CasinoAdmin {
  listAccounts(): unknown;
  setBalance(playerId: string, balance: unknown, freeSpins: unknown): unknown;
  setRig(playerId: string, rig: unknown): unknown;
}

/** Admin surface of the chess module (`chess.admin`, chessHandler.js). Results are passed through. */
export interface ChessAdmin {
  forceMove(channelId: unknown, from: unknown, to: unknown, switchTurn: boolean): unknown;
  putPiece(channelId: unknown, square: unknown, piece: unknown): unknown;
  setTurn(channelId: unknown, turn: unknown): unknown;
}

/** The modules admin depends on, shaped exactly like legacy `setupAdmin(io, { casino, chess, dm })`. */
export interface AdminModules {
  casino: { admin: CasinoAdmin };
  chess: { admin: ChessAdmin };
  dm: { notifyMessageRemoved(dmKey: string, messageId: string): void };
}

/** Raw payload fields of an admin event (legacy `payload || {}` destructured). */
export type AdminFields = Readonly<Record<string, unknown>>;

/** One entry of `admin:dm-reports`. */
export interface DmReportSummary {
  id: string;
  reporter: string;
  reportedUser: string;
  reason: string | null;
  createdAt: number | null;
}

/** `admin:dm-report-context` result. */
export interface DmReportContext {
  report: { id: string; reporter: string; reason: string | null; status: string; reportedMessageId: string };
  messages: DirectMessage[];
}

/** Client-facing texts of the admin overhaul (plan §3). */
export const ADMIN_TEXT = Object.freeze({
  rateLimited: 'Túl sok művelet, várj egy kicsit.',
  invalid: 'Érvénytelen kérés.',
  unknownUser: 'Ismeretlen felhasználó.',
  protectedTarget: 'Ezt a felhasználót nem módosíthatod.',
  ownerLocked: 'A tulajdonos jogai nem vonhatók vissza.',
  lastAdmin: 'Az utolsó admin nem távolítható el.',
  alreadyAdmin: 'Már admin.',
  notAdmin: 'Nem admin.',
  guestAccount: 'Vendég fiók nem lehet admin.',
  bannedAccount: 'Kitiltott fiók nem lehet admin.',
  demoteFirst: 'Adminnal ezt nem teheted – előbb vond vissza az admin jogot.',
  nameInvalid: 'A felhasználónév 2 és 24 karakter közötti legyen!',
  nameTaken: 'Ez a név már foglalt egy másik felhasználó által!',
  nameReserved: 'Ez a név fenntartott.',
  unknownChannel: 'Ismeretlen csatorna.',
  unknownMessage: 'Az üzenet már nem létezik.'
});

export type Role = 'owner' | 'admin' | 'user';

export type AuditTargetType = 'account' | 'session' | 'channel' | 'message' | 'report' | 'casino-player' | 'server';

/** Row of `admin:users`. */
export interface AdminUserRow {
  kind: 'account' | 'guest';
  accountId: string | null;
  sessionIds: string[];
  username: string;
  avatarColor: string;
  avatarUrl: string | null;
  role: Role;
  guestAccount: boolean;
  online: boolean;
  voiceChannel: string | null;
  createdAt: number | null;
  lastSeenAt: number | null;
  banned: boolean;
  bannedReason: string | null;
  mutedUntil: number | null;
}

/** Entry of `admin:audit`. */
export interface AuditEntry {
  id: number;
  at: number;
  actor: string;
  actorAccountId: string | null;
  action: string;
  targetType: AuditTargetType | null;
  targetId: string | null;
  targetLabel: string | null;
  details: Record<string, unknown> | null;
  outcome: 'ok' | 'refused';
}

/** What an audit row says about the target of an action. */
export interface AuditTarget {
  type: AuditTargetType | null;
  id: string | null;
  label?: string | null;
  /** Merged into the row's details next to the payload. */
  extra?: Record<string, unknown>;
}
