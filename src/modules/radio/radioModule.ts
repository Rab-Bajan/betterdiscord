import type { ModuleFactory } from '../../app/modules/ModuleFactory.ts';
import { RadioController } from './RadioController.ts';

/** TypeScript-only module: no legacy handler, no init data (clients ask with `radio:get` after joining). */
export const radioModule: ModuleFactory<'radio'> = (deps) => ({
  controller: new RadioController(deps.io, deps.users, deps.logger.child('Radio')),
  api: undefined
});

export default radioModule;
