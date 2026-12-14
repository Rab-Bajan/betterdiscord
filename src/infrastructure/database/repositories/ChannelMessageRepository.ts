import { BaseRepository } from '../BaseRepository.ts';
import { formatMessageRow } from '../mappers/messageMappers.ts';
import type { ChannelMessageRow } from '../types/rows.ts';
import type { ChannelMessage, NewChannelMessage } from '../types/models.ts';

const DEFAULT_AVATAR_COLOR = '#7655F5';

const INSERT_SQL = `
  INSERT INTO channel_messages (id, channel_id, sender_id, username, avatar_color, avatar_url, text, attachments, timestamp, created_at)
  VALUES (@id, @channel_id, @sender_id, @username, @avatar_color, @avatar_url, @text, @attachments, @timestamp, @created_at)
`;
const BY_CHANNEL_SQL = `
  SELECT * FROM channel_messages 
  WHERE channel_id = ? 
  ORDER BY created_at ASC 
  LIMIT 200
`;
const RECENT_SQL = `
  SELECT * FROM (SELECT *, rowid AS rid FROM channel_messages WHERE channel_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?)
  ORDER BY created_at ASC, rid ASC
`;
const LATEST_IDS_SQL = 'SELECT id FROM channel_messages WHERE channel_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?';
const DELETE_SQL = 'DELETE FROM channel_messages WHERE channel_id = ? AND id = ?';
const COUNTS_SQL = `
  SELECT channel_id AS channelId, COUNT(*) AS count, SUM(created_at >= ?) AS recent
  FROM channel_messages GROUP BY channel_id
`;

/** Text-channel messages (`channel_messages` table). */
export class ChannelMessageRepository extends BaseRepository {
  /**
   * Stores a message and returns the very same input object. Defaults on insert: avatarColor
   * #7655F5, avatarUrl null, text '', attachments [], createdAt Date.now().
   */
  saveChannelMessage<T extends NewChannelMessage>(msg: T): T {
    this.statement(INSERT_SQL).run({
      id: msg.id,
      channel_id: msg.channelId,
      sender_id: msg.senderId,
      username: msg.username,
      avatar_color: msg.avatarColor || DEFAULT_AVATAR_COLOR,
      avatar_url: msg.avatarUrl || null,
      text: msg.text || '',
      attachments: JSON.stringify(msg.attachments || []),
      timestamp: msg.timestamp,
      created_at: msg.createdAt || Date.now()
    });
    return msg;
  }

  /** The oldest 200 messages of a channel, oldest first. */
  getChannelMessages(channelId: string): ChannelMessage[] {
    const rows = this.statement(BY_CHANNEL_SQL).all(channelId) as ChannelMessageRow[];
    return rows.map(formatMessageRow);
  }

  /** {@link getChannelMessages} for each id, keyed by channel id. */
  loadAllChannelMessages(channelIds: Iterable<string>): Record<string, ChannelMessage[]> {
    const result: Record<string, ChannelMessage[]> = {};
    for (const cid of channelIds) {
      result[cid] = this.getChannelMessages(cid);
    }
    return result;
  }

  /** The newest `limit` messages of a channel, oldest first. */
  getRecent(channelId: string, limit: number): ChannelMessage[] {
    return (this.statement(RECENT_SQL).all(channelId, limit) as ChannelMessageRow[]).map(formatMessageRow);
  }

  /** Ids of the newest `n` messages of a channel, newest first. */
  getLatestIds(channelId: string, n: number): string[] {
    return (this.statement(LATEST_IDS_SQL).all(channelId, n) as { id: string }[]).map((r) => r.id);
  }

  /** Deletes the given messages of one channel; returns the ids that existed. */
  deleteByIds(channelId: string, ids: readonly string[]): string[] {
    const stmt = this.statement(DELETE_SQL);
    return this.db.transaction(() => ids.filter((id) => stmt.run(channelId, id).changes > 0))();
  }

  /** Message count per channel, with how many were created at or after `since`. */
  counts(since: number): Array<{ channelId: string; count: number; recent: number }> {
    return (this.statement(COUNTS_SQL).all(since) as Array<{ channelId: string; count: number; recent: number | null }>)
      .map((r) => ({ ...r, recent: r.recent ?? 0 }));
  }
}
