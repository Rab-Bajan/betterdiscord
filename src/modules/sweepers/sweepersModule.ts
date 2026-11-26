import type { DatabaseConnection, ModuleFactory } from '../../app/modules/ModuleFactory.ts';
import type { Logger } from '../../core/logging/Logger.ts';
import { voiceChannels } from '../../config/channels.ts';
import type { VoiceChannel } from '../../config/channels.ts';
import { MISKOLC_STATS_JSON_MIGRATION, MISKOLC_SWEEPERS_MIGRATION } from '../../infrastructure/database/schema/migrations.ts';
import { cityLayout } from './city/cityLayout.ts';
import { debrisGrid } from './debris/grid.ts';
import { SweepersBroadcaster } from './SweepersBroadcaster.ts';
import type { InputRateLimiter } from './InputRateLimiter.ts';
import { SweepersController } from './SweepersController.ts';
import type { SweepersLimits } from './SweepersController.ts';
import { SweepersRepository } from './SweepersRepository.ts';
import { SweepersService } from './SweepersService.ts';
import type { Clock, Scheduler } from './SweepersService.ts';
import { SWEEPERS_EVENTS } from './types.ts';

/**
 * Creates the sweepers tables on the shared connection (the legacy database.js one, whose
 * schema has none of them). False, with the error logged, when that fails.
 */
export function ensureSweepersSchema(database: DatabaseConnection, logger: Logger): boolean {
  try {
    MISKOLC_SWEEPERS_MIGRATION.apply(database.connection);
    MISKOLC_STATS_JSON_MIGRATION.apply(database.connection);
    return true;
  } catch (err) {
    logger.error('MiskolcSweepers schema migration failed; the module is disabled', err);
    return false;
  }
}

/** Test seams of {@link createSweepersModule}; production uses none of them. */
export interface SweepersModuleOptions {
  clock?: Clock;
  scheduler?: Scheduler;
  channels?: readonly VoiceChannel[];
  /** Per-event limiters, plus the controller's `input` (player_input / vehicle_drive) and `room` (join / leave) ones. */
  limits?: Partial<SweepersLimits> & { input?: InputRateLimiter; room?: InputRateLimiter };
  /** Receives the service once it exists (tests seed rooms through it). */
  onService?: (service: SweepersService) => void;
}

/**
 * MiskolcSweepers (no legacy handler): one co-op world per voice channel. Init `sweepersSessions`,
 * the voice-join `miskolc:session-updated` room state, and `dispose` (final save, stop the tick loop).
 */
export function createSweepersModule(options: SweepersModuleOptions = {}): ModuleFactory<'sweepers'> {
  return (deps) => {
    const logger = deps.logger.child('Sweepers');
    // Without its tables sweepers mounts no controller or providers; the rest of the server still starts.
    if (!ensureSweepersSchema(deps.database, logger)) return { api: { getSweepersSessions: () => ({}), getSession: () => null } };
    // Generate the city and the debris grid once at startup (a few hundred ms each), not inside the first player's join.
    cityLayout();
    debrisGrid();
    const service = new SweepersService({
      store: new SweepersRepository(deps.database),
      events: new SweepersBroadcaster(deps.io),
      logger,
      ...(options.clock ? { clock: options.clock } : {}),
      ...(options.scheduler ? { scheduler: options.scheduler } : {})
    });
    options.onService?.(service);
    const { input, room, ...limits } = options.limits ?? {};
    return {
      controller: new SweepersController(service, deps.users, options.channels ?? voiceChannels, logger, input, room, limits),
      initialStateProvider: { getInitialState: () => ({ sweepersSessions: service.summaries() }) },
      roomStateProvider: {
        getRoomState: (channelId) => [{ event: SWEEPERS_EVENTS.sessionUpdated, payload: { channelId, state: service.summaryOf(channelId) } }]
      },
      dispose: () => service.dispose(),
      api: { getSweepersSessions: () => service.summaries(), getSession: (channelId: string) => service.summaryOf(channelId) }
    };
  };
}

export const sweepersModule: ModuleFactory<'sweepers'> = createSweepersModule();

export default sweepersModule;
