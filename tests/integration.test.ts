import { randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { readFile } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { ElicitRequestSchema, LATEST_PROTOCOL_VERSION, type JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { createApplication, localDataPath } from '../src/server/app.js';
import type { LibraryState, Bundle, Hold, Booking, CommitResult, FindResult, HoldResult, IssueResult, ReleaseResult } from '../src/shared/types.js';

type App = Awaited<ReturnType<typeof createApplication>>;
let app: App;
let endpoint: string;
let dataFile: string;
const connections: Array<{ client: Client; transport: StreamableHTTPClientTransport }> = [];
const request = { project: 'planter-box', date: '2026-10-24', start: '13:00', end: '17:00' };

async function initializeSession() {
  const response = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'session-test', version: '1.0.0' } },
  }) });
  expect(response.status).toBe(200);
  await response.text();
  const id = response.headers.get('mcp-session-id');
  expect(id).toBeTruthy();
  return id!;
}
async function listSessionTools(id: string) {
  const response = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'Mcp-Session-Id': id, 'MCP-Protocol-Version': '2025-11-25' }, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) });
  await response.text();
  return response.status;
}

async function connect(action: 'accept' | 'decline' | 'cancel' = 'accept', form = true) {
  const traffic: JSONRPCMessage[] = [];
  const elicited: string[] = [];
  const client = new Client({ name: 'borrowmesh-integration', version: '1.0.0' }, { capabilities: form ? { elicitation: { form: {} } } : {} });
  const transport = new StreamableHTTPClientTransport(new URL(endpoint));
  const start = transport.start.bind(transport);
  transport.start = async () => {
    const handler = transport.onmessage;
    transport.onmessage = message => { traffic.push(structuredClone(message)); handler?.(message); };
    await start();
  };
  if (form) client.setRequestHandler(ElicitRequestSchema, async req => {
    elicited.push(req.params.message);
    return action === 'accept' ? { action, content: { consent: true } } : { action };
  });
  await client.connect(transport);
  connections.push({ client, transport });
  async function call<T = Record<string, unknown>>(name: string, args: Record<string, unknown> = {}): Promise<T> {
    const result = await client.callTool({ name, arguments: args });
    if (result.isError) throw new Error(JSON.stringify(result.content));
    return result.structuredContent as T;
  }
  return { client, transport, traffic, elicited, call };
}
async function choose(call: Awaited<ReturnType<typeof connect>>['call'], corded = true) {
  const found = await call<FindResult>('find_compatible_kit', request);
  expect(found.bundles.length).toBeGreaterThanOrEqual(2);
  expect(found.bundles.length).toBeLessThanOrEqual(3);
  const bundle = found.bundles.find(item => item.requiresConsent === corded)!;
  expect(bundle).toBeDefined();
  const held = await call<HoldResult>('hold_resources', { bundleId: bundle.id });
  expect(held.ok).toBe(true);
  return { bundle, hold: held.hold! };
}
beforeEach(async () => {
  dataFile = `data/tests/http-${randomUUID()}.json`;
  app = await createApplication({ dataFile });
  endpoint = (await app.listen(0)).url;
});
afterEach(async () => {
  for (const { client, transport } of connections.splice(0)) {
    await transport.terminateSession().catch(() => undefined);
    await client.close().catch(() => undefined);
  }
  await app.close();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('real MCP over Streamable HTTP', () => {
  it('admits a new SDK client after more than 64 sessions and evicts the least recently used session', async () => {
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const ids: string[] = [];
    for (let count = 0; count < 64; count++) { now++; ids.push(await initializeSession()); }
    now++;
    expect(await listSessionTools(ids[0])).toBe(200);
    now++;
    await initializeSession();
    now++;
    const fresh = await connect();
    expect((await fresh.client.listTools()).tools).toHaveLength(8);
    expect(await listSessionTools(ids[0])).toBe(200);
    expect(await listSessionTools(ids[1])).toBe(404);
    expect(await listSessionTools(ids[2])).toBe(404);
  });

  it('keeps the 64-session limit when initialization requests arrive concurrently', async () => {
    const ids = await Promise.all(Array.from({ length: 70 }, () => initializeSession()));
    const statuses = await Promise.all(ids.map(id => listSessionTools(id)));
    expect(statuses.filter(status => status === 200)).toHaveLength(64);
    expect(statuses.filter(status => status === 404)).toHaveLength(6);
    expect((await (await connect()).client.listTools()).tools).toHaveLength(8);
  });

  it('sweeps sessions idle for more than 30 minutes and preserves recently active sessions', async () => {
    await app.close();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    app = await createApplication({ dataFile });
    endpoint = (await app.listen(0)).url;
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const idle = await initializeSession();
    const active = await initializeSession();
    now += 30 * 60_000;
    expect(await listSessionTools(active)).toBe(200);
    const close = vi.spyOn(StreamableHTTPServerTransport.prototype, 'close');
    now++;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(close).toHaveBeenCalledTimes(1);
    expect(await listSessionTools(idle)).toBe(404);
    expect(await listSessionTools(active)).toBe(200);
  });

  it('expires an idle session on a request before the next sweep', async () => {
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const id = await initializeSession();
    now += 30 * 60_000 + 1;
    expect(await listSessionTools(id)).toBe(404);
    expect((await (await connect()).client.listTools()).tools).toHaveLength(8);
  });

  it.each([
    ['2025-11-25', '2025-11-25'], ['2026-07-28', '2025-11-25'], ['2025-03-26', '2025-03-26'],
  ])('negotiates requested %s to %s through the SDK', async (requested, expected) => {
    expect(LATEST_PROTOCOL_VERSION).toBe('2025-11-25');
    const response = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: requested, capabilities: {}, clientInfo: { name: 'raw-test', version: '1.0.0' } },
    }) });
    expect(response.status).toBe(200);
    const text = await response.text();
    const messages = text.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
    expect(messages.find(message => message.result)?.result.protocolVersion).toBe(expected);
    const session = response.headers.get('mcp-session-id');
    expect(session).toBeTruthy();
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'Mcp-Session-Id': session!, 'MCP-Protocol-Version': expected };
    expect((await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) })).status).toBe(202);
    const listed = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) });
    expect(await listed.text()).toContain('get_library_state');
  });

  it('advertises exactly eight tools, catalog/bookings resources and the planning prompt', async () => {
    const { client, transport, traffic } = await connect();
    const initialized = traffic.find(message => 'result' in message && message.result.protocolVersion);
    expect(initialized && 'result' in initialized ? initialized.result.protocolVersion : undefined).toBe('2025-11-25');
    expect(transport.sessionId).toBeTruthy();
    const names = (await client.listTools()).tools.map(tool => tool.name);
    expect(names.sort()).toEqual(['get_library_state', 'find_compatible_kit', 'hold_resources', 'commit_bundle', 'release_bundle', 'report_issue', 'get_booking', 'reset_demo'].sort());
    expect(names).not.toContain('check_in_bundle');
    expect((await client.listResources()).resources.map(resource => resource.uri)).toEqual(['borrowmesh://catalog', 'borrowmesh://bookings']);
    const catalog = await client.readResource({ uri: 'borrowmesh://catalog' });
    expect('text' in catalog.contents[0] && JSON.parse(catalog.contents[0].text)).toHaveLength(15);
    expect((await client.listPrompts()).prompts.map(prompt => prompt.name)).toEqual(['plan-weekend-project']);
    expect((await client.getPrompt({ name: 'plan-weekend-project' })).messages).toHaveLength(1);
    const sessionId = transport.sessionId!;
    await transport.terminateSession();
    expect((await fetch(endpoint, { method: 'DELETE', headers: { 'Mcp-Session-Id': sessionId } })).status).toBe(404);
  });

  it('runs canonical flow with consent, persisted retrieval, clamp repair and cancellation serving Jonas', async () => {
    const first = await connect();
    const initial = await first.call<{ state: LibraryState }>('get_library_state');
    expect(initial.state.fictional).toBe(true);
    const { bundle, hold } = await choose(first.call);
    const committed = await first.call<CommitResult>('commit_bundle', { holdId: hold.id });
    expect(committed.ok).toBe(true);
    expect(committed.booking?.bundle.itemIds).toEqual(bundle.itemIds);
    expect(first.elicited).toHaveLength(1);
    expect(first.elicited[0]).toContain('outlet bench');
    await first.transport.terminateSession(); await first.client.close(); connections.splice(0, 1);
    await app.close();
    app = await createApplication({ dataFile });
    endpoint = (await app.listen(0)).url;
    const second = await connect();
    const restored = await second.call<{ booking: Booking }>('get_booking', { bookingId: 'mine' });
    expect(restored.booking).toEqual(committed.booking);
    const clamp = bundle.items.find(item => item.category === 'holding')!;
    const fixed = await second.call<IssueResult>('report_issue', { bookingId: restored.booking.id, itemId: clamp.id, kind: 'broken' });
    expect(fixed.ok).toBe(true);
    expect(fixed.replacement?.id).not.toBe(clamp.id);
    expect(fixed.booking!.bundle.itemIds.filter(id => id !== fixed.replacement!.id)).toEqual(bundle.itemIds.filter(id => id !== clamp.id));
    expect(fixed.booking!.bundle.bench).toEqual(bundle.bench);
    const released = await second.call<ReleaseResult>('release_bundle', { bookingId: restored.booking.id });
    expect(released.ok).toBe(true);
    expect(released.released?.status).toBe('cancelled');
    expect(released.waitlistServed.some(booking => booking.borrowerId === 'jonas')).toBe(true);
    expect(released.state.holds.filter(entry => entry.status === 'active')).toHaveLength(0);
    expect((await second.call<{ booking?: Booking }>('get_booking', { bookingId: 'mine' })).booking).toBeUndefined();
    // Text-only clients need the IDs, and a misspelled argument must not read the default booking.
    const kits = await second.client.callTool({ name: 'find_compatible_kit', arguments: { ...request } });
    const bundles = (kits.structuredContent as unknown as FindResult).bundles;
    for (const bundle of bundles) expect(JSON.stringify(kits.content)).toContain(bundle.id);
    expect((await second.client.callTool({ name: 'get_booking', arguments: { booking: 'mine' } })).isError).toBe(true);
    const reset = await second.call<{ state: LibraryState }>('reset_demo');
    expect(reset.state.bookings).toEqual([]);
    expect(reset.state.waitlist[0].status).toBe('waiting');
  });

  it('holds the advertised return deadline after another client searches a shorter window', async () => {
    const first = await connect();
    const second = await connect();
    const original = (await first.call<FindResult>('find_compatible_kit', request)).bundles[0]!;
    const shorter = (await second.call<FindResult>('find_compatible_kit', { ...request, end: '16:30' })).bundles[0]!;
    expect(shorter.itemIds).toEqual(original.itemIds);
    expect(shorter.bench).toEqual(original.bench);
    expect(original.returnDeadline).toBe('2026-10-24T17:00:00.000Z');
    expect(shorter.returnDeadline).toBe('2026-10-24T16:30:00.000Z');

    const { hold } = await first.call<HoldResult>('hold_resources', { bundleId: original.id });
    expect(hold?.bundle.returnDeadline).toBe(original.returnDeadline);
    expect(hold?.bundle.request).toEqual(original.request);
    const { booking } = await first.call<CommitResult>('commit_bundle', { holdId: hold!.id });
    expect(booking?.bundle.returnDeadline).toBe(original.returnDeadline);
  });

  it.each(['decline', 'cancel'] as const)('%s during elicitation books nothing on disk or in memory', async action => {
    const connection = await connect(action);
    const { hold } = await choose(connection.call);
    const before = await connection.call<{ state: LibraryState }>('get_library_state');
    const outcome = await connection.call<CommitResult>('commit_bundle', { holdId: hold.id });
    expect(outcome.ok).toBe(false);
    expect(outcome.state.bookings).toEqual(before.state.bookings);
    expect(JSON.parse(await readFile(dataFile, 'utf8')).bookings).toEqual([]);
    expect(connection.elicited).toHaveLength(1);
  });

  it('a resource taken mid-hold causes zero partial reservations and offers alternatives', async () => {
    const connection = await connect();
    const { bundle, hold } = await choose(connection.call);
    const state = app.store.snapshot();
    state.loans.push({ id: 'injected-mid-hold', borrowerId: 'mei', itemIds: [bundle.items.find(item => item.category === 'cutting')!.id], start: `${bundle.bench.date}T00:00:00Z`, end: `${bundle.bench.date}T23:59:59Z` });
    await app.store.save(state);
    const outcome = await connection.call<CommitResult>('commit_bundle', { holdId: hold.id });
    expect(outcome.ok).toBe(false);
    expect(outcome.conflicts?.length).toBeGreaterThan(0);
    expect(outcome.alternatives?.length).toBeGreaterThan(0);
    expect(outcome.state.bookings).toHaveLength(0);
    expect(outcome.state.benchReservations).toEqual(state.benchReservations);
    expect(outcome.state.loans).toEqual(state.loans);
  });

  it('serializes competing sessions so only one complete overlapping hold wins', async () => {
    const first = await connect();
    const second = await connect();
    const found = await first.call<FindResult>('find_compatible_kit', request);
    const outcomes = await Promise.all([first, second].map(connection => connection.call<HoldResult>('hold_resources', { bundleId: found.bundles[0].id })));
    expect(outcomes.filter(outcome => outcome.ok)).toHaveLength(1);
    const state = app.store.snapshot();
    expect(state.holds.filter(hold => hold.status === 'active')).toHaveLength(1);
    expect(state.bookings).toHaveLength(0);
  });

  it('does not resurrect an expired hold after a graceful server restart', async () => {
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const first = await connect();
    const { hold } = await choose(first.call);

    now += 11 * 60_000;
    const before = (await first.call<{ state: LibraryState }>('get_library_state')).state;
    expect(before.holds.find(entry => entry.id === hold.id)?.status).toBe('expired');
    await first.transport.terminateSession();
    await first.client.close();
    const closing = app.close();
    try {
      await app.close();
      const persisted = JSON.parse(await readFile(dataFile, 'utf8')) as LibraryState;
      expect(persisted.holds.find(entry => entry.id === hold.id)?.status).toBe('expired');
    } finally {
      await closing;
    }

    now += 60 * 60_000;
    app = await createApplication({ dataFile });
    endpoint = (await app.listen(0)).url;
    const second = await connect();
    const after = (await second.call<{ state: LibraryState }>('get_library_state')).state;
    expect(after.holds.find(entry => entry.id === hold.id)?.status).toBe('expired');
    expect(after.simulatedNow).toBe(before.simulatedNow);
  });

  it('checkpoints again after reopening the same application listener', async () => {
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    await app.close();
    const first = JSON.parse(await readFile(dataFile, 'utf8')) as LibraryState;

    await app.listen(0);
    now += 60_000;
    await app.close();

    const second = JSON.parse(await readFile(dataFile, 'utf8')) as LibraryState;
    expect(Date.parse(second.simulatedNow) - Date.parse(first.simulatedNow)).toBe(60_000);
  });

  it('can stop a listener reopened while the previous listener is closing', async () => {
    const application = await createApplication({ dataFile: `data/tests/http-reopen-${randomUUID()}.json` });
    const listeners = vi.spyOn(application.app, 'listen');
    try {
      await application.listen(0);
      const closing = application.close();
      const [reopened] = await Promise.all([application.listen(0), closing]);
      const health = new URL('/health', reopened.url);
      const live = await fetch(health);
      expect(live.status).toBe(200);
      await live.text();

      await application.close();

      await expect(fetch(health)).rejects.toMatchObject({ cause: { code: 'ECONNREFUSED' } });
    } finally {
      for (const { value: listener } of listeners.mock.results) {
        if (listener.listening) {
          const closed = new Promise<void>(resolve => listener.close(() => resolve()));
          listener.closeAllConnections();
          await closed;
        }
      }
    }
  });

  it('persists a reported broken item truthfully when there is no compatible spare', async () => {
    const connection = await connect();
    const { hold } = await choose(connection.call);
    const committed = await connection.call<CommitResult>('commit_bundle', { holdId: hold.id });
    const issue = await connection.call<IssueResult>('report_issue', { bookingId: committed.booking!.id, itemId: 'bit-3', kind: 'broken' });
    expect(issue.ok).toBe(false);
    expect(issue.booking!.bundle.itemIds).toEqual(committed.booking!.bundle.itemIds);
    const restored = await connection.call<{ booking: Booking }>('get_booking', { bookingId: 'mine' });
    expect(restored.booking.bundle.items.find(item => item.id === 'bit-3')?.condition).toBe('broken');
    const saved = JSON.parse(await readFile(dataFile, 'utf8')) as LibraryState;
    expect(saved.bookings[0].bundle.items.find(item => item.id === 'bit-3')?.condition).toBe('broken');
  });

  it('replaces newly broken clamps while keeping a previously reported broken drill', async () => {
    const connection = await connect();
    const { hold } = await choose(connection.call);
    const { booking } = await connection.call<CommitResult>('commit_bundle', { holdId: hold.id });
    const bookingId = booking!.id;
    const drill = await connection.call<IssueResult>('report_issue', { bookingId, itemId: 'drill-corded', kind: 'broken' });
    expect(drill.booking?.bundle.items.find(item => item.id === 'drill-corded')?.condition).toBe('broken');
    expect(drill.replacement).toBeUndefined();

    const clamps = await connection.call<IssueResult>('report_issue', { bookingId, itemId: 'clamps-standard', kind: 'broken' });
    expect(clamps.replacement?.id, clamps.message).toBe('clamps-wide');
    expect(clamps.booking?.bundle.itemIds).toEqual(booking!.bundle.itemIds.map(id => id === 'clamps-standard' ? 'clamps-wide' : id));
    expect(clamps.booking?.bundle.items.find(item => item.id === 'drill-corded')?.condition).toBe('broken');
    expect(clamps.booking?.bundle.bench).toEqual(booking!.bundle.bench);
    expect((await connection.call<{ booking: Booking }>('get_booking', { bookingId })).booking).toEqual(clamps.booking);
  });

  it('revalidates after pending consent and never commits an obsolete hold after reset', async () => {
    const connection = await connect();
    const { hold } = await choose(connection.call);
    let reached!: () => void; let release!: () => void;
    const waiting = new Promise<void>(resolve => { reached = resolve; });
    const proceed = new Promise<void>(resolve => { release = resolve; });
    connection.client.setRequestHandler(ElicitRequestSchema, async () => { reached(); await proceed; return { action: 'accept', content: { consent: true } }; });
    const pending = connection.call<CommitResult>('commit_bundle', { holdId: hold.id });
    await waiting;
    const other = await connect();
    await other.call('reset_demo');
    release();
    const outcome = await pending;
    expect(outcome.ok).toBe(false);
    expect(outcome.state.bookings).toHaveLength(0);
  });

  it('rejects missing form support for changed setups; unchanged alternatives need no elicitation', async () => {
    const connection = await connect('accept', false);
    const { hold } = await choose(connection.call);
    await expect(connection.call('commit_bundle', { holdId: hold.id })).rejects.toThrow(/form elicitation/);
    await connection.call('reset_demo');
    const standard = await choose(connection.call, false);
    const committed = await connection.call<CommitResult>('commit_bundle', { holdId: standard.hold.id });
    expect(committed.ok).toBe(true);
  });

  it('validates browser origins, Host, protocol version, methods and session IDs', async () => {
    for (const method of ['POST', 'GET', 'DELETE']) {
      expect((await fetch(endpoint, { method, headers: { Origin: 'https://untrusted.example' } })).status).toBe(403);
    }
    expect((await fetch(endpoint, { method: 'POST', headers: { Origin: 'null' } })).status).toBe(403);
    expect((await fetch(endpoint, { method: 'OPTIONS', headers: { Origin: 'http://127.0.0.1:5174' } })).headers.get('access-control-allow-origin')).toBe('http://127.0.0.1:5174');
    const hostStatus = await new Promise<number | undefined>((resolve, reject) => {
      const req = httpRequest(endpoint, { method: 'POST', headers: { Host: 'untrusted.example' } }, res => { res.resume(); resolve(res.statusCode); });
      req.on('error', reject); req.end();
    });
    expect(hostStatus).toBe(403);
    const { transport } = await connect();
    expect((await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'Mcp-Session-Id': transport.sessionId!, 'MCP-Protocol-Version': '1900-01-01' }, body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }) })).status).toBe(400);
    expect((await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })).status).toBe(400);
    expect((await fetch(endpoint, { method: 'PUT' })).status).toBe(405);
    expect(() => localDataPath('../outside.json')).toThrow(/inside/);
  });
});

it('refuses misspelled, missing and impossible arguments, and marks answers as sample data', async () => {
  const { client } = await connect();
  const window = { project: 'planter-box', start: '13:00', end: '17:00' };
  for (const [name, args, message] of [
    ['get_booking', { id: 'booking-zzz' }, /"id"[^]*bookingId \(optional\)/],
    ['find_compatible_kit', { ...window, date: '2026-02-30' }, /real calendar date/],
    ['find_compatible_kit', window, /date \(required\)/],
    ['release_bundle', { booking_id: 'x' }, /"booking_id"[^]*bookingId \(required\)/],
    ['reset_demo', { confirm: true }, /takes no arguments/],
  ] as const) {
    const result = await client.callTool({ name, arguments: args });
    expect(result.isError, name).toBe(true);
    expect(JSON.stringify(result.content).replaceAll('\\"', '"')).toMatch(message);
  }
  expect(JSON.stringify((await client.callTool({ name: 'get_booking' })).content)).toContain('Sample data');
});
