import type { ModuleFactory } from '../../app/modules/ModuleFactory.ts';
import { SLIDES_MIGRATION } from '../../infrastructure/database/schema/migrations.ts';
import { SlidesController } from './SlidesController.ts';
import { SlidesRepository } from './SlidesRepository.ts';

/** TypeScript-only module: no legacy handler, no init data (clients ask with `slides:list`). */
export const slidesModule: ModuleFactory<'slides'> = (deps) => {
  const logger = deps.logger.child('Slides');
  try {
    // The shared connection is the legacy database.js one, whose schema lacks this table.
    SLIDES_MIGRATION.apply(deps.database.connection);
  } catch (err) {
    logger.error('Slides schema migration failed; the module is disabled', err);
    return { api: undefined };
  }
  return { controller: new SlidesController(deps.io, deps.users, new SlidesRepository(deps.database), logger), api: undefined };
};

export default slidesModule;
