import type { Socket } from 'socket.io';
import { textChannels } from '../../config/channels.ts';
import { ChannelMessageRepository } from '../../infrastructure/database/repositories/ChannelMessageRepository.ts';
import type { ModuleFactory } from '../../app/modules/ModuleFactory.ts';
import { AccessPolicy } from '../admin/AccessPolicy.ts';
import { ChatController } from './ChatController.ts';
import { ChatService } from './ChatService.ts';
import type { ChannelMessageStore } from './ChatService.ts';
import type { PresenceUser } from '../presence/UserRegistry.ts';

/** Override for the legacy `chat` module (chatHandler.js). */
export const chatModule: ModuleFactory<'chat'> = (deps) => {
  // The repository's saveChannelMessage accepts any NewChannelMessage; ChatMessage is one.
  const store: ChannelMessageStore = new ChannelMessageRepository(deps.database);
  const service = new ChatService(store, textChannels.map((c) => c.id));
  const policy = AccessPolicy.for(deps);
  // Timed-out accounts: the message is dropped and only the sender hears why.
  const guard = (socket: Socket, user: PresenceUser): boolean => {
    const mute = policy.mutedUntil(user);
    if (mute) socket.emit('moderation:muted', { until: mute.until, reason: mute.reason });
    return !mute;
  };
  return {
    controller: new ChatController(deps.io, deps.users, service, deps.logger.child('Chat'), guard),
    initialStateProvider: { getInitialState: () => ({ channelMessages: service.getChannelMessages() }) },
    api: {
      getChannelMessages: () => service.getChannelMessages(),
      deleteMessages: (channelId, ids) => service.deleteMessages(channelId, ids)
    }
  };
};

export default chatModule;
