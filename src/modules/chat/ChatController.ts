import type { Server, Socket } from 'socket.io';
import type { Logger } from '../../core/logging/Logger.ts';
import { SocketController } from '../../core/socket/SocketController.ts';
import type { PresenceUser, UserRegistry } from '../presence/UserRegistry.ts';
import { legacyDefaultedFields } from '../shared/legacyDefaultedPayload.ts';
import type { ChatService } from './ChatService.ts';

/** Decides whether `user` may post; a refusal has already been answered to `socket`. */
export type ChatGuard = (socket: Socket, user: PresenceUser) => boolean;

/** `chat:message` -> persist -> `chat:new-message` to everyone (legacy chatHandler.js), unless the guard refuses. */
export class ChatController extends SocketController {
  readonly #io: Server;
  readonly #users: UserRegistry;
  readonly #chat: ChatService;
  readonly #guard: ChatGuard;

  constructor(io: Server, users: UserRegistry, chat: ChatService, logger: Logger, guard: ChatGuard = () => true) {
    super(logger);
    this.#io = io;
    this.#users = users;
    this.#chat = chat;
    this.#guard = guard;
  }

  register(socket: Socket): void {
    this.listen(socket, 'chat:message', (payload) => { this.#onMessage(socket, payload); });
  }

  #onMessage(socket: Socket, payload: unknown): void {
    const fields = legacyDefaultedFields(payload);
    const user = this.#users.get(socket.id);
    if (!fields || !user) return;
    const { channelId, text, attachments } = fields;
    // Legacy saved with any channelId; a missing one failed in SQLite before broadcasting.
    // The frontend always sends a string id, so anything else is ignored.
    if (typeof channelId !== 'string') return;
    if (!this.#guard(socket, user)) return;
    const message = this.#chat.post(user, { channelId, text, attachments });
    if (message) this.#io.emit('chat:new-message', message);
  }
}
