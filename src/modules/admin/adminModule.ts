import type { ModuleFactory } from '../../app/modules/ModuleFactory.ts';
import { AuthTokenRepository } from '../../infrastructure/database/repositories/AuthTokenRepository.ts';
import { ChannelMessageRepository } from '../../infrastructure/database/repositories/ChannelMessageRepository.ts';
import { DirectMessageRepository } from '../../infrastructure/database/repositories/DirectMessageRepository.ts';
import { DmReportRepository } from '../../infrastructure/database/repositories/DmReportRepository.ts';
import { AccessPolicy } from './AccessPolicy.ts';
import { AdminController } from './AdminController.ts';
import { AdminService } from './AdminService.ts';
import { ModerationService } from './ModerationService.ts';

/**
 * Replaces legacy `adminHandler(io, { casino, chess, dm })`, taking the same three module
 * apis (legacy or overridden) through `deps.module`, plus the admin overhaul (roles,
 * sanctions, chat moderation, announcements, audit, stats). Legacy returned nothing.
 */
export const adminModule: ModuleFactory<'admin'> = (deps) => {
  const service = new AdminService({
    casino: deps.module('casino'),
    chess: deps.module('chess'),
    dm: deps.module('dm'),
    messages: new DirectMessageRepository(deps.database),
    reports: new DmReportRepository(deps.database)
  });
  const policy = AccessPolicy.for(deps);
  const game = deps.module('game');
  const moderation = new ModerationService({
    policy,
    users: deps.users,
    io: deps.io,
    broadcastPresence: () => deps.presence.broadcastPresence(deps.io),
    tokens: new AuthTokenRepository(deps.database),
    messages: new ChannelMessageRepository(deps.database),
    chat: deps.module('chat'),
    voice: deps.module('voice'),
    buildInitialState: () => deps.socketServer.buildInitialState(),
    arenaSession: (channelId) => game.getSession(channelId)
  });
  return { controller: new AdminController(service, deps.users, deps.logger, moderation, policy.repo), api: undefined };
};

export default adminModule;
