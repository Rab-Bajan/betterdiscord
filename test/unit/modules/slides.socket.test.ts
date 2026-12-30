import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Socket as ClientSocket } from 'socket.io-client';
import { TestApp, waitFor } from '../support/TestApp.ts';

type Ack = Record<string, unknown> & { ok: boolean; error?: string };
interface Opened { state: { slides: { id: string }[]; patches: Record<string, Record<string, unknown>>; added: Record<string, unknown[]> }; rev: number; locks: unknown[]; people: unknown[] }

const ROOM = 'hang-altalanos';
const FILE = '/uploads/1-ab-bemutato.pptx';
let app: TestApp;
let anna: ClientSocket;
let bela: ClientSocket;

before(async () => { app = await TestApp.start(); });
after(async () => { await app.stop(); });
beforeEach(async () => {
  anna?.close();
  bela?.close();
  anna = await member('Anna');
  bela = await member('Bela');
  const { decks } = await call(anna, 'slides:list');
  for (const { id } of decks as { id: string }[]) await call(anna, 'slides:delete', { deckId: id });
});

async function join(client: ClientSocket, channelId = ROOM): Promise<void> {
  const joined = waitFor(client, 'voice:joined');
  client.emit('voice:join', { channelId });
  await joined;
}
async function member(name: string): Promise<ClientSocket> {
  const { client } = await app.joinAsGuest(name);
  await join(client);
  return client;
}
const call = (client: ClientSocket, event: string, fields: object = {}): Promise<Ack> =>
  client.timeout(3000).emitWithAck(event, { channelId: ROOM, ...fields }) as Promise<Ack>;
async function refused(client: ClientSocket, event: string, fields: object): Promise<string> {
  const ack = await call(client, event, fields);
  assert.equal(ack.ok, false, `${event} ${JSON.stringify(fields).slice(0, 200)} must be refused`);
  assert.equal(typeof ack.error, 'string');
  return ack.error ?? '';
}
async function create(slideIds = ['s256', 's257']): Promise<string> {
  const ack = await call(anna, 'slides:create', { name: 'Bemutató', fileUrl: FILE, slideIds });
  assert.equal(ack.ok, true, ack.error);
  return ack['deckId'] as string;
}
async function open(client: ClientSocket, deckId: string): Promise<Opened> {
  const ack = await call(client, 'slides:open', { deckId });
  assert.equal(ack.ok, true, ack.error);
  return ack as unknown as Opened;
}
const patch = (fields: object, shapeId = 'p2') => ({ type: 'patch', slideId: 's256', shapeId, patch: fields });

test('only members of the voice channel may act, and only in a real channel', async () => {
  const deckId = await create();
  const { client: outsider } = await app.joinAsGuest('Kulso');
  const requests: [string, object][] = [
    ['slides:list', {}], ['slides:create', { name: 'x', fileUrl: FILE, slideIds: ['s1'] }], ['slides:delete', { deckId }],
    ['slides:open', { deckId }], ['slides:close', { deckId }], ['slides:op', { deckId, op: patch({ x: 1 }) }],
    ['slides:lock', { deckId, target: null }], ['slides:presence', { deckId, slideId: 's256' }]
  ];
  for (const [event, fields] of requests) await refused(outsider, event, fields);
  await join(outsider, 'hang-chill');
  for (const [event, fields] of requests) await refused(outsider, event, fields);
  // Asking through one's own channel does not reach another channel's deck either.
  for (const event of ['slides:open', 'slides:delete']) await refused(outsider, event, { channelId: 'hang-chill', deckId });
  await join(outsider, 'kitalalt-szoba');
  await refused(outsider, 'slides:create', { channelId: 'kitalalt-szoba', name: 'x', fileUrl: FILE, slideIds: ['s1'] });
  assert.equal((await open(anna, deckId)).rev, 0);
  outsider.close();
});

test('create, list and delete reach the whole room', async () => {
  const listed = waitFor<{ channelId: string; decks: Record<string, unknown>[] }>(bela, 'slides:list', (p) => p.decks.length === 1);
  const deckId = await create();
  const { channelId, decks } = await listed;
  assert.equal(channelId, ROOM);
  assert.deepEqual(decks.map(({ createdAt, ...rest }) => [typeof createdAt, rest]),
    [['number', { id: deckId, name: 'Bemutató', fileUrl: FILE, createdBy: 'Anna' }]]);
  assert.deepEqual((await call(bela, 'slides:list'))['decks'], decks);

  await open(anna, deckId);
  const deleted = waitFor(anna, 'slides:deleted');
  const emptied = waitFor<{ decks: unknown[] }>(anna, 'slides:list', (p) => p.decks.length === 0);
  assert.deepEqual(await call(bela, 'slides:delete', { deckId }), { ok: true });
  assert.deepEqual(await deleted, { channelId: ROOM, deckId });
  assert.deepEqual((await emptied).decks, []);
  await refused(anna, 'slides:op', { deckId, op: patch({ x: 1 }) });
  await refused(anna, 'slides:lock', { deckId, target: { slideId: 's256', shapeId: 'p2' } });
  await refused(anna, 'slides:delete', { deckId });
});

test('create refuses foreign addresses and malformed fields', async () => {
  const good = { name: 'x', fileUrl: FILE, slideIds: ['s1'] };
  for (const fileUrl of [
    'https://evil.example/a.pptx', '//evil.example/a.pptx', '/uploads/../a.pptx', '/uploads/a/b.pptx', '/uploads/a\\b.pptx',
    '/uploads/a.pptx?x=1', '/uploads/a.pptx#x', '/uploads/a?.pptx', '/uploads/a.pptx.html', '/uploads/.pdf', '/uploads/a.pptx\n', 'uploads/a.pptx', 7, null, [FILE]
  ]) await refused(anna, 'slides:create', { ...good, fileUrl });
  for (const slideIds of [
    undefined, 's1', [], ['s1', 's1'], ['n-abcd'], ['s'], [1], ['__proto__'], Array.from({ length: 301 }, (_, i) => `s${i}`)
  ]) await refused(anna, 'slides:create', { ...good, slideIds });
  for (const name of ['', '   ', 'x'.repeat(201), 5, undefined]) await refused(anna, 'slides:create', { ...good, name });
  for (const payload of [null, 'x', 5, [], undefined]) {
    assert.equal(((await anna.timeout(3000).emitWithAck('slides:create', payload)) as Ack).ok, false);
  }
  assert.equal((await call(anna, 'slides:create', { ...good, name: 'x'.repeat(200), fileUrl: '/uploads/A%20b.PPTX' })).ok, true);
});

test('at most 20 decks per channel', async () => {
  for (let i = 0; i < 20; i++) await create();
  assert.match(await refused(anna, 'slides:create', { name: 'x', fileUrl: FILE, slideIds: ['s1'] }), /20/);
});

test('ops go to everyone with a rev that grows by one, before the sender\'s ack', async () => {
  const deckId = await create();
  await open(anna, deckId);
  const seen: unknown[] = [];
  const order: string[] = [];
  bela.on('slides:op', (p: unknown) => seen.push(p));
  anna.on('slides:op', () => order.push('broadcast'));
  const ops = [
    patch({ x: 1.5, y: -2, text: ['Szia', ''], style: { bold: true, size: 18, color: '#A0b1c2', align: 'center' } }),
    { type: 'addShape', slideId: 's256', shape: { id: 'a-kep1', kind: 'image', src: '/uploads/1-kep.JPG' }, patch: { x: 0, y: 0, w: 10, h: 10 } },
    { type: 'addSlide', id: 'n-abcd', index: 1, copyFrom: 's256' },
    { type: 'moveSlide', slideId: 's257', index: 0 },
    { type: 'removeSlide', slideId: 's256' }
  ];
  for (const [i, op] of ops.entries()) {
    const ack = await call(i % 2 ? bela : anna, 'slides:op', { deckId, op });
    order.push('ack');
    assert.deepEqual(ack, { ok: true, rev: i + 1 });
  }
  assert.deepEqual(order.slice(0, 2), ['broadcast', 'ack']);
  const last = await open(bela, deckId);
  assert.equal(last.rev, 5);
  assert.deepEqual(seen.map((p) => (p as { rev: number }).rev), [1, 2, 3, 4, 5]);
  assert.deepEqual(seen.find((p) => (p as { op: { type: string } }).op.type === 'patch'), { channelId: ROOM, deckId, rev: 1, op: ops[0], by: 'Anna' });
});

test('ops: unknown keys are dropped, bad fields and unfit ops change nothing', async () => {
  const deckId = await create();
  const heard = waitFor<{ op: unknown }>(bela, 'slides:op');
  const dirty = { ...patch({ w: 5, href: 'https://evil.example', style: { italic: true, font: 'x' } }), extra: 1 };
  assert.equal((await call(anna, 'slides:op', { deckId, op: dirty })).ok, true);
  assert.deepEqual((await heard).op, patch({ w: 5, style: { italic: true } }));

  const image = (src: unknown) => ({ type: 'addShape', slideId: 's256', shape: { id: 'a-abcd', kind: 'image', src }, patch: {} });
  const shape = (id: unknown, kind: unknown) => ({ type: 'addShape', slideId: 's256', shape: { id, kind }, patch: {} });
  const bad: unknown[] = [
    undefined, null, 'patch', [], {}, { type: 'nuke' }, { type: 'patch', slideId: 's256', shapeId: 'p2' },
    patch({ x: '1' }), patch({ x: 1e10 }), patch({ h: -1e10 }), patch({ x: 1 }, '__proto__'), patch({ x: 1 }, 'constructor'),
    patch({ text: 'x' }), patch({ text: [1] }), patch({ text: Array(501).fill('') }), patch({ text: ['x'.repeat(20_001)] }),
    patch({ style: { size: 0 } }), patch({ style: { size: 401 } }), patch({ style: { color: 'red' } }), patch({ style: { color: '#fff' } }),
    patch({ style: { align: 'up' } }), patch({ style: { bold: 1 } }), patch({ style: 'bold' }), patch({ deleted: 'yes' }),
    image('https://evil.example/a.png'), image('/uploads/a/b.png'), image('/uploads/a.svg'), image('/uploads/a.png?x'), image(undefined),
    shape('p5', 'text'), shape('a-1', 'text'), shape('a-abcd', 'video'),
    { type: 'addSlide', id: 's999', index: 0 }, { type: 'addSlide', id: 'n-abcd' }, { type: 'addSlide', id: 'n-abcd', index: '0' },
    { type: 'addSlide', id: 'n-abcd', index: 0, copyFrom: 's999' }, { type: 'addSlide', id: 'n-abcd', index: 0, copyFrom: 5 },
    { type: 'removeSlide', slideId: 's999' }, { type: 'moveSlide', slideId: 's256', index: 'x' }, { ...patch({ x: 1 }), slideId: 's999' }
  ];
  for (const op of bad) await refused(anna, 'slides:op', { deckId, op });
  await refused(anna, 'slides:op', { deckId: 'nincs', op: patch({ x: 1 }) });
  await refused(anna, 'slides:op', { op: patch({ x: 1 }) });
  const { rev, state } = await open(anna, deckId);
  assert.equal(rev, 1);
  assert.deepEqual(state, {
    slides: [{ id: 's256', source: 's256' }, { id: 's257', source: 's257' }], patches: { s256: { p2: { w: 5, style: { italic: true } } } }, added: {}
  });
});

test('a deck cannot grow without bound', async () => {
  const deckId = await create();
  const big = { text: ['x'.repeat(20_000)] };
  for (let i = 0; i < 10; i++) assert.equal((await call(anna, 'slides:op', { deckId, op: patch(big, `p${i}`) })).ok, true);
  assert.equal((await call(anna, 'slides:op', { deckId, op: { type: 'addSlide', id: 'n-copy', index: 9 } })).ok, true);
  assert.match(await refused(anna, 'slides:op', { deckId, op: { type: 'addSlide', id: 'n-more', index: 9, copyFrom: 's256' } }), /Túl sok/);
  assert.equal((await call(anna, 'slides:op', { deckId, op: { type: 'removeSlide', slideId: 's256' } })).ok, true);
});

test('locks: one holder per shape, one per socket; text and style of a held shape are refused', async () => {
  const deckId = await create();
  const p2 = { slideId: 's256', shapeId: 'p2' };
  await refused(anna, 'slides:lock', { deckId, target: p2 }); // not opened yet
  await open(anna, deckId);
  await open(bela, deckId);
  for (const target of ['p2', { slideId: 's256' }, { slideId: 'x', shapeId: 'p2' }]) await refused(anna, 'slides:lock', { deckId, target });

  const locked = waitFor(bela, 'slides:locks');
  assert.deepEqual(await call(anna, 'slides:lock', { deckId, target: p2 }), { ok: true });
  assert.deepEqual(await locked, { channelId: ROOM, deckId, locks: [{ ...p2, id: anna.id, name: 'Anna' }] });
  assert.match(await refused(bela, 'slides:lock', { deckId, target: p2 }), /Anna/);
  assert.match(await refused(bela, 'slides:op', { deckId, op: patch({ text: ['x'] }) }), /Anna/);
  await refused(bela, 'slides:op', { deckId, op: patch({ style: { bold: true } }) });
  assert.equal((await call(bela, 'slides:op', { deckId, op: patch({ x: 5 }) })).ok, true);
  assert.equal((await call(anna, 'slides:op', { deckId, op: patch({ text: ['x'] }) })).ok, true);

  // Reopening the same deck keeps the lock; taking another shape frees the first; null releases.
  assert.equal((await open(anna, deckId)).locks.length, 1);
  await call(anna, 'slides:lock', { deckId, target: { ...p2, shapeId: 'p3' } });
  assert.equal((await call(bela, 'slides:lock', { deckId, target: p2 })).ok, true);
  await call(anna, 'slides:lock', { deckId, target: null });
  assert.deepEqual((await open(anna, deckId)).locks, [{ ...p2, id: bela.id, name: 'Bela' }]);
});

test('presence follows the slide each viewer looks at', async () => {
  const deckId = await create();
  await refused(anna, 'slides:presence', { deckId, slideId: 's256' }); // not opened yet
  const arrived = waitFor(bela, 'slides:presence');
  await open(anna, deckId);
  assert.deepEqual(await arrived, { channelId: ROOM, deckId, people: [{ id: anna.id, name: 'Anna', slideId: null }] });
  const moved = waitFor<{ people: unknown }>(bela, 'slides:presence');
  assert.deepEqual(await call(anna, 'slides:presence', { deckId, slideId: 's257' }), { ok: true });
  assert.deepEqual((await moved).people, [{ id: anna.id, name: 'Anna', slideId: 's257' }]);
  await refused(anna, 'slides:presence', { deckId, slideId: '__proto__' });
});

test('lock and presence vanish on close, switching deck, leaving or changing the channel, and disconnect', async () => {
  const deckId = await create();
  const other = await create();
  await open(bela, deckId);
  const target = { slideId: 's256', shapeId: 'p2' };
  const exits: [string, (client: ClientSocket) => unknown][] = [
    ['close', (c) => call(c, 'slides:close', { deckId })],
    ['switch deck', (c) => open(c, other)],
    ['voice:leave', (c) => c.emit('voice:leave')],
    ['other channel', (c) => join(c, 'hang-chill')],
    ['disconnect', (c) => c.close()]
  ];
  for (const [how, exit] of exits) {
    const cili = await member('Cili');
    await open(cili, deckId);
    assert.equal((await call(cili, 'slides:lock', { deckId, target })).ok, true, how);
    const freed = waitFor<{ locks: unknown[] }>(bela, 'slides:locks', (p) => p.locks.length === 0);
    const gone = waitFor<{ people: { name: string }[] }>(bela, 'slides:presence', (p) => p.people.every((x) => x.name !== 'Cili'));
    await exit(cili);
    await Promise.all([freed, gone]).catch((err: unknown) => assert.fail(`${how}: ${String(err)}`));
    assert.equal((await call(bela, 'slides:lock', { deckId, target })).ok, true, how);
    await call(bela, 'slides:lock', { deckId, target: null });
    cili.close();
  }
});

test('deleting a locked shape or its slide is refused for everyone but the holder', async () => {
  const deckId = await create(['s256', 's257', 's258']);
  await open(anna, deckId);
  assert.equal((await call(anna, 'slides:lock', { deckId, target: { slideId: 's256', shapeId: 'p2' } })).ok, true);
  const op = (client: ClientSocket, fields: object) => call(client, 'slides:op', { deckId, op: fields });
  const remove = (slideId: string) => ({ type: 'removeSlide', slideId });
  for (const fields of [patch({ deleted: true }), patch({ deleted: false }), remove('s256')]) {
    assert.match(await refused(bela, 'slides:op', { deckId, op: fields }), /Anna/);
  }
  assert.equal((await op(bela, patch({ deleted: true }, 'p3'))).ok, true);
  assert.equal((await op(bela, remove('s257'))).ok, true);
  assert.equal((await op(anna, patch({ deleted: true }))).ok, true);
  assert.equal((await op(anna, remove('s256'))).ok, true);
});

test('opening has its own, smaller limit', async () => {
  const deckId = await create();
  const acks = await Promise.all(Array.from({ length: 20 }, () => call(anna, 'slides:open', { deckId })));
  assert.ok(acks.slice(0, 10).every((a) => a.ok));
  assert.ok(acks.some((a) => !a.ok));
  assert.equal((await call(anna, 'slides:list')).ok, true);
  assert.equal((await call(bela, 'slides:open', { deckId })).ok, true);
});

test('one member cannot flood the server', async () => {
  const acks = await Promise.all(Array.from({ length: 400 }, () => call(anna, 'slides:list')));
  assert.ok(acks.slice(0, 200).every((a) => a.ok));
  assert.ok(acks.some((a) => !a.ok));
  assert.equal((await call(bela, 'slides:list')).ok, true);
});
