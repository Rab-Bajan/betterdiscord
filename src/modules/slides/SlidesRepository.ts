import { BaseRepository } from '../../infrastructure/database/BaseRepository.ts';
import type { DeckState } from './ops.ts';

/** What the clients see of a deck in the list. */
export interface DeckSummary {
  id: string;
  name: string;
  fileUrl: string;
  createdBy: string;
  createdAt: number;
}

export interface StoredDeck {
  deck: DeckSummary;
  state: DeckState;
  rev: number;
}

const SUMMARY = 'id, name, file_url AS fileUrl, created_by AS createdBy, created_at AS createdAt';
const LIST_SQL = `SELECT ${SUMMARY} FROM slide_decks WHERE channel_id = ? ORDER BY created_at, rowid`;
const LOAD_SQL = `SELECT ${SUMMARY}, rev, state_json AS stateJson FROM slide_decks WHERE channel_id = ? AND id = ?`;
const INSERT_SQL = `
  INSERT INTO slide_decks (id, channel_id, name, file_url, created_by, created_at, rev, state_json)
  VALUES (?, ?, ?, ?, ?, ?, 0, ?)
`;
const SAVE_SQL = 'UPDATE slide_decks SET rev = ?, state_json = ? WHERE id = ?';
const DELETE_SQL = 'DELETE FROM slide_decks WHERE channel_id = ? AND id = ?';

/** The `slide_decks` table (schema: the `slides` migration). */
export class SlidesRepository extends BaseRepository {
  list(channelId: string): DeckSummary[] {
    return this.statement(LIST_SQL).all(channelId) as DeckSummary[];
  }

  load(channelId: string, deckId: string): StoredDeck | null {
    const row = this.statement(LOAD_SQL).get(channelId, deckId) as (DeckSummary & { rev: number; stateJson: string }) | undefined;
    if (!row) return null;
    const { rev, stateJson, ...deck } = row;
    // Written only by insert / save below, from a validated state.
    return { deck, rev, state: JSON.parse(stateJson) as DeckState };
  }

  insert(channelId: string, deck: DeckSummary, state: DeckState): void {
    this.statement(INSERT_SQL).run(deck.id, channelId, deck.name, deck.fileUrl, deck.createdBy, deck.createdAt, JSON.stringify(state));
  }

  save(deckId: string, rev: number, stateJson: string): void {
    this.statement(SAVE_SQL).run(rev, stateJson, deckId);
  }

  /** False when there was no such deck. */
  delete(channelId: string, deckId: string): boolean {
    return this.statement(DELETE_SQL).run(channelId, deckId).changes > 0;
  }
}
