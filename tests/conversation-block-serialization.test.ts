import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { prisma } from '@/lib/db/prisma';
import { addConversationMessage, blockConversationUser, deleteConversationForUser, deleteConversationMessageForUser, setUserReportModerationStatus, shareSellerContact, unblockConversationUser } from '@/agent/marketplace/repository';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(yes => { resolve = yes; });
  return { promise, resolve };
}
const flush = () => new Promise<void>(resolve => setImmediate(resolve));

function fixture(t: TestContext) {
  const previous = process.env.SMARTSTORE_MARKETPLACE_STORE;
  process.env.SMARTSTORE_MARKETPLACE_STORE = 'database';
  t.after(() => { if (previous === undefined) delete process.env.SMARTSTORE_MARKETPLACE_STORE; else process.env.SMARTSTORE_MARKETPLACE_STORE = previous; });
  const record = { id: 'conversation', buyerId: 'buyer', sellerId: 'seller', listingId: 'listing', status: 'open',
    createdAt: new Date(0), updatedAt: new Date(0), messages: [], listing: null };
  type Block = { id: string; blockerId: string; blockedId: string; conversationId: string; reason: string | null; createdAt: Date };
  let block: Block | null = null;
  const events: string[] = [];
  let inserted = 0;
  let enqueued = 0;
  let beforeEnsure: ((id: string) => Promise<void>) | undefined;
  let beforeInsert: (() => Promise<void>) | undefined;
  let beforeBlockRead: (() => Promise<void>) | undefined;
  const mutexes = new Map<string, Promise<void>>();
  const keys: string[] = [];
  function replace(target: object, key: string, value: unknown) {
    const descriptor = Object.getOwnPropertyDescriptor(target, key);
    Object.defineProperty(target, key, { configurable: true, writable: true, value });
    t.after(() => { if (descriptor) Object.defineProperty(target, key, descriptor); else Reflect.deleteProperty(target, key); });
  }
  const findBlock = async () => block;
  const upsertBlock = async ({ create }: { create: { blockerId: string; blockedId: string; conversationId?: string; reason?: string } }) => {
    block = { id: 'block', conversationId: record.id, reason: null, ...create, createdAt: new Date() };
    events.push('block'); return block;
  };
  const insertMessage = async ({ data }: { data: Record<string, unknown> }) => {
    await beforeInsert?.(); inserted++; events.push('message');
    return { id: 'message', ...data, createdAt: new Date() };
  };
  replace(prisma.user, 'upsert', async ({ where }: { where: { id: string } }) => { await beforeEnsure?.(where.id); return { id: where.id }; });
  replace(prisma.user, 'update', async ({ where }: { where: { id: string } }) => { await beforeEnsure?.(where.id); return { id: where.id }; });
  replace(prisma.conversation, 'findFirst', async () => structuredClone(record));
  replace(prisma.conversation, 'update', async () => record);
  replace(prisma.userBlock, 'findFirst', async () => { const snapshot = block; await beforeBlockRead?.(); return snapshot; });
  replace(prisma.userBlock, 'findMany', async () => { const snapshot = block; await beforeBlockRead?.(); return snapshot ? [snapshot] : []; });
  replace(prisma.userBlock, 'upsert', upsertBlock);
  replace(prisma.conversationMessage, 'create', insertMessage);
  replace(prisma.conversationMessage, 'findFirst', async () => ({ id: 'message', senderId: 'buyer', conversation: structuredClone(record) }));
  replace(prisma, '$transaction', async (work: (tx: unknown) => Promise<unknown>) => {
    const releases: Array<() => void> = [];
    let ownsPair = false;
    const tx = {
      $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
        if (strings.join('?').includes('771207')) {
          const key = String(values[0]); keys.push(key);
          const previous = mutexes.get(key) ?? Promise.resolve();
          const next = deferred(); mutexes.set(key, next.promise);
          await previous; ownsPair = true; releases.push(next.resolve);
        }
        return 1;
      },
      conversation: {
        findFirst: async () => { assert.ok(ownsPair); return structuredClone(record); },
        updateMany: async () => { assert.ok(ownsPair); return { count: record.status === 'open' ? 1 : 0 }; },
        update: async () => { assert.ok(ownsPair); return { id: 'reported-conversation', status: 'closed' }; },
      },
      userReport: {
        findUnique: async () => ({ id: 'report', conversationId: 'reported-conversation', reporterId: 'buyer', targetUserId: 'seller', status: 'open' }),
        updateMany: async () => { assert.ok(ownsPair, 'moderation must take the pair lock before evidence/report locks'); return { count: 1 }; },
        findUniqueOrThrow: async () => ({ id: 'report', reporterId: 'buyer', targetUserId: 'seller', status: 'reviewed',
          reason: 'fraud', details: null, conversationId: 'reported-conversation', resolution: 'restrict', resolvedBy: null,
          resolvedAt: new Date(), createdAt: new Date(), updatedAt: new Date() }),
      },
      userBlock: {
        findFirst: async () => { assert.ok(ownsPair); return findBlock(); },
        findMany: async () => { assert.ok(ownsPair); return block ? [block] : []; },
        findUnique: async () => { assert.ok(ownsPair); return block; },
        upsert: async (args: Parameters<typeof upsertBlock>[0]) => { assert.ok(ownsPair); return upsertBlock(args); },
        delete: async () => { assert.ok(ownsPair); block = null; },
      },
      conversationMessage: { create: insertMessage },
      user: { findUnique: async () => ({ phoneNumber: '0500000000' }) },
      notificationDeliveryJob: { upsert: async () => { enqueued++; } },
    };
    try { return await work(tx); } finally { releases.forEach(release => release()); }
  });
  return {
    record, events, keys,
    pauseEnsure: (value: typeof beforeEnsure) => { beforeEnsure = value; },
    pauseInsert: (value: typeof beforeInsert) => { beforeInsert = value; },
    pauseBlockRead: (value: typeof beforeBlockRead) => { beforeBlockRead = value; },
    inserted: () => inserted, enqueued: () => enqueued,
  };
}

for (const sender of ['buyer', 'seller']) {
  test(`a ${sender} send that passed its preflight cannot commit after the other participant blocks`, async t => {
    const state = fixture(t);
    const entered = deferred(); const resume = deferred();
    state.pauseEnsure(async id => { if (id === sender) { entered.resolve(); await resume.promise; } });
    const pending = addConversationMessage('conversation', sender, 'A local concurrency test message');
    await entered.promise;
    const blocker = sender === 'buyer' ? 'seller' : 'buyer';
    assert.equal((await blockConversationUser('conversation', blocker)).status, 'blocked');
    resume.resolve();
    const result = await pending;
    assert.equal(result.status, 'conversation_blocked');
    assert.equal(result.message, null);
    assert.equal(state.inserted(), 0); assert.equal(state.enqueued(), 0);
    assert.deepEqual(state.events, ['block']);
  });
}

test('a block waits for an already locked send, then prevents the next message in either direction', async t => {
  const state = fixture(t);
  const entered = deferred(); const resume = deferred();
  state.pauseInsert(async () => { entered.resolve(); await resume.promise; });
  const pending = addConversationMessage('conversation', 'buyer', 'A local ordered test message');
  await entered.promise;
  let blocked = false;
  const block = blockConversationUser('conversation', 'seller').then(result => { blocked = true; return result; });
  await flush(); assert.equal(blocked, false, 'block completion must follow the protected send commit');
  resume.resolve();
  assert.equal((await pending).status, 'sent'); assert.equal((await block).status, 'blocked');
  assert.deepEqual(state.events, ['message', 'block']);
  assert.equal(state.enqueued(), 1);
  assert.equal((await addConversationMessage('conversation', 'seller', 'A blocked reverse message')).status, 'conversation_blocked');
  assert.equal(state.inserted(), 1);
  assert.equal(new Set(state.keys).size, 1, 'sending and blocking share the same symmetric pair key');
  assert.equal((await unblockConversationUser('conversation', 'seller')).status, 'unblocked');
  state.pauseInsert(undefined);
  assert.equal((await addConversationMessage('conversation', 'buyer', 'Allowed after unblock')).status, 'sent');
  assert.equal(state.inserted(), 2);
});

test('moderation waits for a send in another conversation of the pair and then blocks later sends', async t => {
  const state = fixture(t); const entered = deferred(); const resume = deferred();
  state.pauseInsert(async () => { entered.resolve(); await resume.promise; });
  const sending = addConversationMessage('conversation', 'buyer', 'A message before administrative restriction');
  await entered.promise;
  let completed = false;
  const restricting = setUserReportModerationStatus('report', 'restrict').then(result => { completed = true; return result; });
  await flush(); assert.equal(completed, false);
  resume.resolve();
  assert.equal((await sending).status, 'sent');
  assert.equal((await restricting).status, 'reviewed');
  assert.deepEqual(state.events, ['message', 'block']);
  assert.equal(state.record.status, 'open', 'the second conversation remains open but the pair is blocked');
  assert.equal((await addConversationMessage('conversation', 'seller', 'A message after administrative restriction')).status, 'conversation_blocked');
  assert.equal(state.inserted(), 1);
});

test('customer block and unblock actions cannot downgrade or remove an administrative restriction', async t => {
  const state = fixture(t);
  assert.equal((await setUserReportModerationStatus('report', 'restrict')).status, 'reviewed');
  const personal = await blockConversationUser('conversation', 'buyer', 'customer_reason');
  assert.equal(personal.block?.reason, 'admin_moderation');
  const unblocked = await unblockConversationUser('conversation', 'buyer');
  assert.equal(unblocked.status, 'conversation_blocked');
  assert.equal(unblocked.blockStatus?.blocked, true);
  assert.equal((await addConversationMessage('conversation', 'seller', 'Still administratively blocked')).status, 'conversation_blocked');
  assert.equal(state.inserted(), 0);
});

test('a conversation closed after the initial read cannot accept the pending send', async t => {
  const state = fixture(t); const entered = deferred(); const resume = deferred();
  state.pauseEnsure(async () => { entered.resolve(); await resume.promise; });
  const pending = addConversationMessage('conversation', 'buyer', 'A local closing test message');
  await entered.promise; state.record.status = 'closed'; resume.resolve();
  assert.equal((await pending).status, 'conversation_closed');
  assert.equal(state.inserted(), 0); assert.equal(state.enqueued(), 0);
});

test('a contact share cannot pass a block committed after its preflight', async t => {
  const state = fixture(t); const entered = deferred(); const resume = deferred();
  state.pauseBlockRead(async () => { entered.resolve(); await resume.promise; });
  const pending = shareSellerContact('conversation', 'buyer');
  await entered.promise;
  assert.equal((await blockConversationUser('conversation', 'seller')).status, 'blocked');
  resume.resolve();
  const result = await pending;
  assert.equal(result.status, 'conversation_blocked'); assert.equal(result.message, null);
  assert.equal(state.inserted(), 0);
});

test('a block waits for a contact share already protected by the pair lock', async t => {
  const state = fixture(t); const entered = deferred(); const resume = deferred();
  state.pauseInsert(async () => { entered.resolve(); await resume.promise; });
  const pending = shareSellerContact('conversation', 'buyer');
  await entered.promise;
  let completed = false;
  const blocked = blockConversationUser('conversation', 'seller').then(result => { completed = true; return result; });
  await flush(); assert.equal(completed, false);
  resume.resolve();
  assert.equal((await pending).status, 'shared'); assert.equal((await blocked).status, 'blocked');
  assert.deepEqual(state.events, ['message', 'block']);
  assert.equal((await shareSellerContact('conversation', 'buyer')).status, 'conversation_blocked');
  assert.equal(state.inserted(), 1);
});

test('closing the conversation after preflight prevents the pending contact share', async t => {
  const state = fixture(t); const entered = deferred(); const resume = deferred();
  state.pauseBlockRead(async () => { entered.resolve(); await resume.promise; });
  const pending = shareSellerContact('conversation', 'seller');
  await entered.promise; state.record.status = 'closed'; resume.resolve();
  assert.equal((await pending).status, 'conversation_closed');
  assert.equal(state.inserted(), 0);
});

test('pending hides and both message deletion modes wait for moderation and observe its committed restriction', { timeout: 5000 }, async t => {
  const state = fixture(t);
  const entered = deferred();
  const resume = deferred();
  const restricting = setUserReportModerationStatus('report', 'restrict', undefined, async () => {
    entered.resolve();
    await resume.promise;
  });
  await entered.promise;
  const deletions = Promise.all([
    deleteConversationForUser('conversation', 'buyer'),
    deleteConversationMessageForUser('conversation', 'message', 'seller', 'for_me'),
    deleteConversationMessageForUser('conversation', 'message', 'buyer', 'for_everyone'),
  ]);
  try {
    await flush();
    assert.equal(state.keys.length, 4);
    assert.equal(new Set(state.keys).size, 1);
  } finally {
    resume.resolve();
  }
  assert.equal((await restricting).status, 'reviewed');
  assert.deepEqual((await deletions).map(row => row.status), Array(3).fill('deletion_restricted'));
  assert.deepEqual(state.events, ['block']);
});
