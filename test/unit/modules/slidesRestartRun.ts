// One server run of slides.persistence.test.ts: `edit` creates and edits a deck and dies without a clean
// stop; `reopen` finds it again.
import { TestApp, waitFor } from '../support/TestApp.ts';

if (!process.env['SHARKVOIC_DB_PATH']) throw new Error('needs the isolated test DB');
const channelId = 'hang-altalanos';
const app = await TestApp.start();
const { client } = await app.joinAsGuest('Anna');
const joined = waitFor(client, 'voice:joined');
client.emit('voice:join', { channelId });
await joined;
const call = async (event: string, fields: object = {}): Promise<Record<string, unknown>> => {
  const ack = await client.timeout(3000).emitWithAck(event, { channelId, ...fields }) as Record<string, unknown>;
  if (ack['ok'] !== true) throw new Error(`${event}: ${String(ack['error'])}`);
  return ack;
};
const move = { type: 'patch', slideId: 's1', shapeId: 'p2', patch: { x: 5, text: ['Szia'] } };

let result: object;
if (process.argv[2] === 'edit') {
  const { deckId } = await call('slides:create', { name: 'Terv', fileUrl: '/uploads/1-a.pptx', slideIds: ['s1', 's2'] });
  await call('slides:op', { deckId, op: move });
  await call('slides:op', { deckId, op: { type: 'addSlide', id: 'n-copy', index: 1, copyFrom: 's1' } });
  await call('slides:open', { deckId });
  await call('slides:lock', { deckId, target: { slideId: 's1', shapeId: 'p2' } });
  result = await call('slides:open', { deckId });
} else {
  const [deck] = (await call('slides:list'))['decks'] as { id: string }[];
  const opened = await call('slides:open', { deckId: deck?.id });
  result = { ...opened, nextRev: (await call('slides:op', { deckId: deck?.id, op: move }))['rev'] };
}
process.stdout.write(`\nRESULT:${JSON.stringify(result)}\n`, () => process.exit(0));
