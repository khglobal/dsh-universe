// The DSH differences this adapter reads across, detected from what the host offers (never from a version number):
// where a workspace keeps its folder, the names of the document tools, and sessions made by a rewind.
import test from 'node:test';
import assert from 'node:assert/strict';
import { categoryOf } from '@dsh-universe/model';
import { conformanceProblems } from '@dsh-universe/adapter-kit';
import { createAggregator, createSources, dshCategories, memoryKv, startDshHost, type SourceServices } from '../src/index.ts';
import { SECRETS, T0, ses } from './fake.ts';

type Folder = { id: string; path: string; title: string; sessionIds?: string[] };
type Registry = NonNullable<SourceServices['workspaceRegistry']>;

/** DSH 0.2: each `list()` row names its folder. */
const rowsWithPath = (folders: Folder[]): Registry => ({ list: () => folders.map((f) => ({ sessionIds: [], ...f })) });

/** DSH 0.4: a row names its default environment, and the registry's environments name the folder. */
function rowsWithEnvironment(folders: Folder[]): Registry {
  const dirs = new Map(folders.map((f) => ['env-' + f.id, f.path]));
  return {
    list: () => folders.map(({ path: _path, ...f }) => ({ sessionIds: [], ...f, defaultEnvironmentId: 'env-' + f.id })),
    environments: {
      // A method of a class in DSH: it needs its receiver, and it throws for an unknown id.
      dirs,
      mainDirectory(this: { dirs: Map<string, string> }, id: string) {
        const dir = this.dirs.get(id);
        if (dir === undefined) throw new Error('unknown environment');
        return dir;
      },
    } as Registry['environments'],
  };
}

const FOLDERS: Folder[] = [
  { id: 'w-fin', path: '/Users/me/work/finance', title: 'Finance', sessionIds: ['listed'] },
  { id: 'w-ops', path: '/Users/me/work/finance-ops', title: '' },
];

for (const [shape, registry] of [['a folder on the row', rowsWithPath], ['a folder on the environment', rowsWithEnvironment]] as const) {
  test(`workspaces with ${shape}: titles, folder names and the session's workspace`, async () => {
    const src = createSources(() => ({ workspaceRegistry: registry(FOLDERS) }));
    const events = await src.read();
    assert.deepEqual(events, [
      { type: 'workspace', data: { id: 'w-fin', title: 'Finance', displayPath: 'finance' } },
      { type: 'workspace', data: { id: 'w-ops', title: 'finance-ops', displayPath: 'finance-ops' } },
    ]);
    assert.equal(src.knowsWorkspaces(), true);
    assert.equal(src.workspaceOf('listed'), 'w-fin', 'from the registry');
    assert.equal(src.workspaceOf('new', '/Users/me/work/finance-ops/sub'), 'w-ops', 'from the session folder');
    assert.equal(src.workspaceOf('new', '/elsewhere'), '');
  });

  test(`workspaces with ${shape}: a new session goes to its district, and no path leaves the host`, async () => {
    const listeners = new Map<string, (...a: unknown[]) => void>();
    const host = await startDshHost({
      on: (name, fn) => { listeners.set(name, fn); return () => listeners.delete(name); },
      service: (name) => (name === 'workspaceRegistry' ? registry(FOLDERS) : undefined),
      events: memoryKv(), places: memoryKv(), now: () => T0 + 3600_000, noBackfill: true, flushMs: 0, refreshMs: 1e9,
    });
    listeners.get('session/event')!(ses('a', { cwd: '/Users/me/work/finance-ops/sub' }), { type: 'turn/start', time: T0 + 10, data: {} });
    const snap = host.snapshot();
    const claim = snap.placement.claims.find((c) => c.block === snap.placement.lots.a?.split('#')[0]);
    assert.equal(claim?.workspaceId, 'w-ops');
    assert.deepEqual(conformanceProblems(snap.events.map((x) => x.e), SECRETS), []);
    assert.ok(!JSON.stringify(snap).includes('/Users/me'));
    await host.dispose();
  });
}

test('an environment that cannot be read leaves its workspace without a folder and the others as they are', async () => {
  const registry = rowsWithEnvironment(FOLDERS);
  const list = registry.list!;
  registry.list = () => [{ id: 'w-odd', title: 'Odd', defaultEnvironmentId: 'gone', sessionIds: ['s-odd'] }, { id: 'w-none', title: 'None' }, ...list()];
  const src = createSources(() => ({ workspaceRegistry: registry }));
  const events = await src.read();
  assert.deepEqual(events.map((e) => e.data), [
    { id: 'w-odd', title: 'Odd', displayPath: '' },
    { id: 'w-none', title: 'None', displayPath: '' },
    { id: 'w-fin', title: 'Finance', displayPath: 'finance' },
    { id: 'w-ops', title: 'finance-ops', displayPath: 'finance-ops' },
  ]);
  assert.equal(src.workspaceOf('s-odd'), 'w-odd', 'its listed sessions are still its own');
  assert.equal(src.workspaceOf('new', '/Users/me/work/finance'), 'w-fin');
});

test('document tools count as edits under both of their names', () => {
  const table = dshCategories();
  for (const tool of ['render', 'convert', 'recalculate']) {
    assert.equal(categoryOf(table, 'office_' + tool), 'edit', 'DSH 0.2.3-alpha.2: office_' + tool);
    assert.equal(categoryOf(table, 'document_' + tool), 'edit', 'DSH 0.4.0-alpha.1: document_' + tool);
  }
});

test('a session made by a rewind is a session of its own; a side conversation and a subagent stay in the building they came from', () => {
  const a = createAggregator({ categories: dshCategories(), workspaceOf: () => 'w1', now: () => T0 });
  const of = (id: string, origin?: string) => a.session(ses(id, { parentSession: 'p1', ...(origin ? { origin } : {}) }))[0].data as { kind?: string; parentAgentId?: string };
  assert.deepEqual([of('r', 'rewind').kind, of('r', 'rewind').parentAgentId], ['main', undefined]);
  for (const origin of ['side', 'subagent', undefined]) assert.deepEqual([of('k', origin).kind, of('k', origin).parentAgentId], ['subagent', 'p1'], String(origin));
});

test('host: a rewound session gets a building at its first event, like any other session', async () => {
  const listeners = new Map<string, (...a: unknown[]) => void>();
  const host = await startDshHost({
    on: (name, fn) => { listeners.set(name, fn); return () => listeners.delete(name); }, service: () => undefined,
    events: memoryKv(), places: memoryKv(), now: () => T0 + 3600_000, noBackfill: true, flushMs: 0, refreshMs: 1e9,
  });
  const rewound = ses('r', { parentSession: 'p1', origin: 'rewind' });
  listeners.get('session/created')!(rewound);
  assert.equal(host.snapshot().events.length, 0, 'nothing has happened in it yet');
  listeners.get('session/event')!(rewound, { type: 'turn/start', time: T0 + 10, data: {} });
  assert.ok(host.snapshot().placement.lots.r);
  await host.dispose();
});
