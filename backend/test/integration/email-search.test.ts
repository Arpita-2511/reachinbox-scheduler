// Elasticsearch indexing and search against the real Docker Elasticsearch and the PostgreSQL test DB.
// Each run uses its own alias ("reachinbox-test-emails-<pid>-*"), removed afterwards; the development
// index is never touched.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { Client as ElasticClient } from '@elastic/elasticsearch';
import request from 'supertest';
import { createLogger } from '../../src/lib/logger.js';
import { SYNC_STATE_ID, aliasTargets, bulkIndexEmails } from '../../src/search/email-index.js';
import { createEmailIndexer } from '../../src/search/email-indexer.js';
import { createEmailSearch } from '../../src/search/email-search.js';
import { rebuildEmailIndex } from '../../src/search/reindex.js';
import { FakeEnqueuer } from '../helpers/fakes.js';
import { createTestApp, createTestDatabase, createUserWithSender, integrationConfig, resetDatabase, signedInAgent } from '../helpers/integration.js';

const config = integrationConfig();
const logger = createLogger(config);
const db = createTestDatabase();
const { prisma } = db;
const es = new ElasticClient({ node: config.elasticsearchUrl, requestTimeout: 10_000, maxRetries: 0 });
// Nothing listens on port 1: every request fails to connect, like a stopped Elasticsearch.
const deadEs = new ElasticClient({ node: 'http://127.0.0.1:1', requestTimeout: 1000, maxRetries: 0 });
const ALIAS = `reachinbox-test-emails-${process.pid}`;

const indexer = () => createEmailIndexer({ prisma, es, alias: ALIAS, logger });
const appWith = (client: ElasticClient) => createTestApp(db, new FakeEnqueuer(), {}, { search: createEmailSearch({ es: client, alias: ALIAS, prisma }) });
const app = appWith(es);
const refresh = () => es.indices.refresh({ index: ALIAS });

/** Deletes this run's indices by exact name (Elasticsearch refuses wildcard deletes by default). */
async function dropTestIndices() {
  const names = Object.keys(await es.indices.get({ index: `${ALIAS}*`, allow_no_indices: true, ignore_unavailable: true }));
  if (names.length) await es.indices.delete({ index: names, ignore_unavailable: true });
}

let alice: Awaited<ReturnType<typeof createUserWithSender>>;
let bob: Awaited<ReturnType<typeof createUserWithSender>>;

before(async () => {
  await es.ping(); // fails fast with a clear error if Elasticsearch is not running
});
beforeEach(async () => {
  await resetDatabase(db);
  await dropTestIndices();
  alice = await createUserWithSender(db, 'alice');
  bob = await createUserWithSender(db, 'bob');
});
after(async () => {
  await dropTestIndices();
  await Promise.all([es.close(), deadEs.close()]);
  await db.close();
});

async function schedule(email: string, batch: { recipients: string[]; subject: string; body: string }, target = app) {
  const agent = await signedInAgent(target, email);
  const res = await agent.post('/api/batches').send({ ...batch, scheduledAt: new Date(Date.now() + 3_600_000).toISOString() }).expect(201);
  return { agent, ids: (res.body.batch.emails as { id: string; toEmail: string }[]) };
}

async function search(agent: Awaited<ReturnType<typeof signedInAgent>>, q: string, status?: string) {
  const res = await agent.get('/api/search/emails').query({ q, ...(status ? { status } : {}) }).expect(200);
  return res.body as { items: { id: string; toEmail: string; subject: string; status: string }[]; total: number };
}

describe('indexing and search', () => {
  it('indexes scheduled emails and finds them by recipient, subject or body words (including a partial last word)', async () => {
    const { agent } = await schedule(alice.user.email, {
      recipients: ['carol.jones@acme.example', 'dave@globex.example'],
      subject: 'Quarterly pricing update',
      body: 'Hello, attached is the renewal proposal for next year.',
    });
    const result = await indexer().syncOnce();
    assert.deepEqual(result.ok && result.indexed, 2);
    await refresh();

    assert.deepEqual((await search(agent, 'carol')).items.map((e) => e.toEmail), ['carol.jones@acme.example'], 'recipient name part');
    assert.deepEqual((await search(agent, 'globex')).items.map((e) => e.toEmail), ['dave@globex.example'], 'recipient domain part');
    assert.equal((await search(agent, 'carol.jones@acm')).total, 1, 'partially typed address');
    assert.equal((await search(agent, 'pricing')).total, 2, 'subject word');
    assert.equal((await search(agent, 'renewal proposal')).total, 2, 'body words');
    assert.equal((await search(agent, 'renewal invoice')).total, 0, 'all words must match');
    const [first] = (await search(agent, 'dave')).items;
    assert.deepEqual([first?.subject, first?.status], ['Quarterly pricing update', 'SCHEDULED'], 'same shape as GET /api/emails');
  });

  it("returns only the signed-in user's emails, even for words both users' emails contain", async () => {
    const a = await schedule(alice.user.email, { recipients: ['shared@example.com'], subject: 'Launch plan', body: 'Confidential launch plan for Alice' });
    const b = await schedule(bob.user.email, { recipients: ['shared@example.com'], subject: 'Launch plan', body: 'Bob launch notes' });
    await indexer().syncOnce();
    await refresh();

    const forAlice = await search(a.agent, 'launch');
    const forBob = await search(b.agent, 'launch');
    assert.deepEqual(forAlice.items.map((e) => e.id), a.ids.map((e) => e.id));
    assert.deepEqual(forBob.items.map((e) => e.id), b.ids.map((e) => e.id));
    assert.equal((await search(b.agent, 'confidential')).total, 0, "Bob cannot find words that only Alice's email contains");
  });

  it('requires authentication and a search term', async () => {
    const res = await request(app).get('/api/search/emails').query({ q: 'x' }).expect(401);
    assert.equal(res.body.error.code, 'UNAUTHENTICATED');
    const agent = await signedInAgent(app, alice.user.email);
    assert.equal((await agent.get('/api/search/emails').expect(400)).body.error.code, 'VALIDATION_ERROR');
    await agent.get('/api/search/emails').query({ q: 'x', status: 'NOPE' }).expect(400);
  });
});

describe('status updates', () => {
  it('re-indexes an email when its status changes, and re-sends nothing that did not change', async () => {
    const { agent, ids } = await schedule(alice.user.email, { recipients: ['erin@example.com', 'frank@example.com'], subject: 'Status test', body: 'Body' });
    const sync = indexer();
    await sync.syncOnce();
    await refresh();
    assert.equal((await search(agent, 'status', 'SENT')).total, 0);

    const erin = ids.find((e) => e.toEmail === 'erin@example.com')!;
    const before = await prisma.email.findUniqueOrThrow({ where: { id: erin.id } });
    await new Promise((r) => setTimeout(r, 5)); // a distinct updated_at
    // The same kind of conditional update the worker performs when a send succeeds.
    await prisma.email.updateMany({ where: { id: erin.id, status: 'SCHEDULED' }, data: { status: 'SENT', sentAt: new Date(), attempts: 1 } });
    const updated = await prisma.email.findUniqueOrThrow({ where: { id: erin.id } });
    assert.ok(updated.updatedAt > before.updatedAt, 'status changes move updated_at (what the sync relies on)');

    const second = await sync.syncOnce();
    assert.deepEqual(second.ok && second.indexed, 1, 'only the changed email is written again');
    await refresh();
    assert.deepEqual((await search(agent, 'status', 'SENT')).items.map((e) => e.toEmail), ['erin@example.com']);
    assert.deepEqual((await search(agent, 'status', 'SCHEDULED,PROCESSING,DEFERRED')).items.map((e) => e.toEmail), ['frank@example.com']);

    const third = await sync.syncOnce();
    assert.deepEqual(third.ok && third.indexed, 0, 'no change, nothing written');
  });

  it('a stale write can never replace a newer document (versioned by updated_at)', async () => {
    const { agent, ids } = await schedule(alice.user.email, { recipients: ['gina@example.com'], subject: 'Versioning', body: 'Body' });
    const stale = await prisma.email.findUniqueOrThrow({ where: { id: ids[0]!.id }, include: { batch: { select: { subject: true, body: true } } } });
    await new Promise((r) => setTimeout(r, 5));
    await prisma.email.updateMany({ where: { id: stale.id }, data: { status: 'SENT', sentAt: new Date() } });
    await indexer().syncOnce();
    // Another worker (or a rebuild) writing the older row afterwards is ignored by Elasticsearch.
    await bulkIndexEmails(es, ALIAS, [stale]);
    await refresh();
    assert.equal((await search(agent, 'versioning', 'SENT')).total, 1);
  });
});

describe('reindex', () => {
  it('rebuilds from PostgreSQL into a new index, swaps the alias and removes the old index', async () => {
    const { agent } = await schedule(alice.user.email, { recipients: ['henry@example.com', 'iris@example.com'], subject: 'Rebuild me', body: 'Body' });
    await indexer().syncOnce();
    const [oldIndex] = await aliasTargets(es, ALIAS);

    const result = await rebuildEmailIndex({ prisma, es, alias: ALIAS, logger });
    assert.equal(result.documents, 2);
    assert.deepEqual(result.replaced, [oldIndex]);
    assert.deepEqual(await aliasTargets(es, ALIAS), [result.index]);
    assert.equal(await es.indices.exists({ index: oldIndex! }), false, 'old index deleted');
    assert.equal((await search(agent, 'rebuild')).total, 2);
  });

  it('migrates a plain index that has the alias name', async () => {
    await es.indices.create({ index: ALIAS });
    await schedule(alice.user.email, { recipients: ['jack@example.com'], subject: 'Legacy', body: 'Body' });
    const result = await rebuildEmailIndex({ prisma, es, alias: ALIAS, logger });
    assert.deepEqual(result.replaced, [ALIAS]);
    assert.deepEqual(await aliasTargets(es, ALIAS), [result.index]);
  });

  it('after a rebuild the running sync loop indexes later changes into the new index', async () => {
    const { agent, ids } = await schedule(alice.user.email, { recipients: ['kim@example.com'], subject: 'After rebuild', body: 'Body' });
    const sync = indexer();
    await sync.syncOnce();
    await rebuildEmailIndex({ prisma, es, alias: ALIAS, logger });
    await prisma.email.updateMany({ where: { id: ids[0]!.id }, data: { status: 'CANCELLED' } });
    const result = await sync.syncOnce();
    assert.ok(result.ok && result.indexed >= 1);
    await refresh();
    assert.equal((await search(agent, 'rebuild', 'CANCELLED')).total, 1);
  });

  it('a lost index is recreated by the sync loop and fully re-synced', async () => {
    const { agent } = await schedule(alice.user.email, { recipients: ['lena@example.com', 'mo@example.com'], subject: 'Lost index', body: 'Body' });
    const sync = indexer();
    await sync.syncOnce();
    await es.indices.delete({ index: (await aliasTargets(es, ALIAS))[0]! });

    await agent.get('/api/search/emails').query({ q: 'lost' }).expect(503);
    const result = await sync.syncOnce();
    assert.deepEqual(result.ok && result.indexed, 2, 'everything indexed again');
    await refresh();
    assert.equal((await search(agent, 'lost')).total, 2);
  });
});

describe('Elasticsearch outage', () => {
  it('scheduling still works, search reports 503, nothing is marked synced, and the index catches up afterwards', async () => {
    await indexer().syncOnce(); // creates the index
    const stateBefore = await es.get({ index: ALIAS, id: SYNC_STATE_ID }, { ignore: [404] });

    // Elasticsearch "down": the API and the sync loop both talk to an unreachable node.
    const downApp = appWith(deadEs);
    const { agent, ids } = await schedule(alice.user.email, { recipients: ['nina@example.com'], subject: 'Outage proof', body: 'Body' }, downApp);
    assert.equal(ids.length, 1, 'the batch was scheduled');
    assert.equal(await prisma.email.count({ where: { id: ids[0]!.id, status: 'SCHEDULED' } }), 1);

    const res = await agent.get('/api/search/emails').query({ q: 'outage' }).expect(503);
    assert.equal(res.body.error.code, 'SEARCH_UNAVAILABLE');

    const failed = await createEmailIndexer({ prisma, es: deadEs, alias: ALIAS, logger }).syncOnce();
    assert.equal(failed.ok, false, 'an outage is reported, not hidden');
    const stateAfter = await es.get({ index: ALIAS, id: SYNC_STATE_ID }, { ignore: [404] });
    assert.deepEqual(stateAfter._source, stateBefore._source, 'the synced position did not move');

    // Elasticsearch "back": the next run indexes what was scheduled during the outage.
    const recovered = await indexer().syncOnce();
    assert.deepEqual(recovered.ok && recovered.indexed, 1);
    await refresh();
    const found = await search(await signedInAgent(app, alice.user.email), 'outage');
    assert.deepEqual(found.items.map((e) => e.id), [ids[0]!.id]);
  });

  it('without a search dependency the endpoint answers 503 instead of failing', async () => {
    const plain = createTestApp(db, new FakeEnqueuer());
    const agent = await signedInAgent(plain, alice.user.email);
    assert.equal((await agent.get('/api/search/emails').query({ q: 'x' }).expect(503)).body.error.code, 'SEARCH_UNAVAILABLE');
  });
});
