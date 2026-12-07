// Tests for the hardened ChatGPT gated delete: per-item re-verify right before
// each PATCH, dead-file recording via the normal ingest path, and check-only
// mode. Synthetic ids/bodies; fetch is mocked, no real network.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';

const adapter = require('../chrome/chatgpt_adapter.js');
const scrySync = require('../chrome/scry_sync.js');
const { SOURCES } = require('../chrome/sources.js');
const {
  createChatGptGate, _setChatGptGate, runChatGptGatedDelete,
  categorizeChatGptReasons, buildChatGptCheckReport, formatChatGptCheckReport,
} = adapter;

const ID1 = '11111111-1111-4111-8111-111111111111';
const ID2 = '22222222-2222-4222-8222-222222222222';
const json = (status, body) => ({ ok: status >= 200 && status < 300, status, headers: new Headers(), json: async () => body });
const goneResp = () => json(404, { detail: { code: 'conversation_deleted' } });

beforeEach(() => { let t = 1_000_000; _setChatGptGate(createChatGptGate({ now: () => t, sleep: async (ms) => { t += ms; }, keepalive: () => {}, warn: () => {} })); });
afterEach(() => {
  _setChatGptGate(createChatGptGate({ spacing: { list: 0, body: 0, asset: 0, delete: 0 } }));
  delete global.fetch;
});

// Mock chatgpt.com: GET body (optionally changing after N fetches), PATCH, GET-after-PATCH = gone.
function world({ bodyFor = (id, n) => ({ conversation_id: id, mapping: { a: { n } } }), rateLimitOnFetch = null } = {}) {
  const log = { patched: [], fetchCount: {}, order: [] };
  const deleted = new Set();
  global.fetch = async (url, init) => {
    const id = url.split('/').pop();
    if (init && init.method === 'PATCH') { log.patched.push(id); log.order.push(`patch:${id}`); deleted.add(id); return json(200, { success: true }); }
    if (deleted.has(id)) return goneResp();
    log.fetchCount[id] = (log.fetchCount[id] || 0) + 1;
    log.order.push(`get:${id}#${log.fetchCount[id]}`);
    if (rateLimitOnFetch && rateLimitOnFetch(id, log.fetchCount[id])) return json(429, {});
    return json(200, bodyFor(id, log.fetchCount[id]));
  };
  return log;
}
const sel = [{ uuid: ID1, name: 'one' }, { uuid: ID2, name: 'two' }];

describe('re-verify right before each delete', () => {
  // Scry clears a body only if it is the version the batch check saw (n === 1).
  const scryVersioned = (calls) => async (items) => {
    calls.push(items.map((i) => i.source_id));
    return { results: items.map((it) => {
      const ok = it.live_body.mapping.a.n === 1;
      return { source_id: it.source_id, deletable: ok, reasons: ok ? [] : ['1 message(s) differ between live and archive — content drift'] };
    }) };
  };

  it('PATCHes an unchanged conversation after a fresh re-check', async () => {
    const log = world({ bodyFor: (id) => ({ conversation_id: id, mapping: { a: { n: 1 } } }) });
    const calls = [];
    const out = await runChatGptGatedDelete({ token: 't', selected: sel, verifyWithScry: scryVersioned(calls), confirm: async () => true });
    expect(out.deleted).toEqual([ID1, ID2]);
    expect(out.changedSinceCheck).toEqual([]);
    // batch (2 items) then one single-item verify per delete, each right before its PATCH
    expect(calls).toEqual([[ID1, ID2], [ID1], [ID2]]);
    expect(log.order.indexOf(`get:${ID1}#2`)).toBeLessThan(log.order.indexOf(`patch:${ID1}`));
  });

  it('does NOT PATCH a conversation that changed between batch verify and delete', async () => {
    // ID2 is edited after its first fetch -> its second (re-check) body differs.
    const log = world({ bodyFor: (id, n) => ({ conversation_id: id, mapping: { a: { n: id === ID2 ? n : 1 } } }) });
    const out = await runChatGptGatedDelete({ token: 't', selected: sel, verifyWithScry: scryVersioned([]), confirm: async () => true });
    expect(log.patched).toEqual([ID1]);
    expect(out.deleted).toEqual([ID1]);
    expect(out.changedSinceCheck).toHaveLength(1);
    expect(out.changedSinceCheck[0].source_id).toBe(ID2);
    expect(out.changedSinceCheck[0].reasons[0]).toMatch(/drift/);
    expect(out.failed).toEqual([]);
  });

  it('a 429 during the re-check stops the run: that id and the rest are notAttempted, nothing PATCHed after', async () => {
    const log = world({ bodyFor: (id) => ({ conversation_id: id, mapping: { a: { n: 1 } } }),
      rateLimitOnFetch: (id, n) => id === ID2 && n >= 2 });
    const out = await runChatGptGatedDelete({ token: 't', selected: sel, verifyWithScry: scryVersioned([]), confirm: async () => true,
      retry: { maxRetries: 0 } });
    expect(log.patched).toEqual([ID1]);
    expect(out.rateLimited).toBe(true);
    expect(out.notAttempted.map((n) => n.source_id)).toEqual([ID2]);
    expect(out.failed).toEqual([]);
  });

  it('a verify failure on the re-check does not delete', async () => {
    const log = world({ bodyFor: (id) => ({ conversation_id: id, mapping: { a: { n: 1 } } }) });
    let n = 0;
    const out = await runChatGptGatedDelete({ token: 't', selected: [sel[0]], confirm: async () => true,
      verifyWithScry: async (items) => { if (++n > 1) throw new Error('verify-deletable HTTP 502'); return { results: [{ source_id: ID1, deletable: true }] }; } });
    expect(log.patched).toEqual([]);
    expect(out.changedSinceCheck[0].reasons[0]).toMatch(/502/);
  });
});

describe('live body goes to Scry exactly as fetched', () => {
  it('deep-equals the fetched JSON in the batch AND the re-check, never pruned/mutated/extended', async () => {
    const fetched = { conversation_id: ID1, title: 'T', current_node: 'n2', extra: [1, { z: null }],
      mapping: { n1: { id: 'n1', parent: null, children: ['n2', 'dead'] }, n2: { id: 'n2', parent: 'n1', children: [] }, dead: { id: 'dead', parent: 'n1', children: [] } } };
    const pristine = JSON.parse(JSON.stringify(fetched));
    global.fetch = async (url, init) => (init && init.method === 'PATCH' ? json(200, {}) : url.endsWith(ID1) && !deleted() ? json(200, JSON.parse(JSON.stringify(fetched))) : goneResp());
    let patched = false; const deleted = () => patched;
    const origFetch = global.fetch;
    global.fetch = async (u, i) => { if (i && i.method === 'PATCH') patched = true; return origFetch(u, i); };
    const sent = [];
    await runChatGptGatedDelete({ token: 't', selected: [{ uuid: ID1, name: 'x' }], confirm: async () => true,
      verifyWithScry: async (items) => { sent.push(...items); return { results: items.map((i) => ({ source_id: i.source_id, deletable: true })) }; } });
    expect(sent).toHaveLength(2);
    for (const it of sent) {
      expect(Object.keys(it).sort()).toEqual(['live_body', 'source_id']);
      expect(it.live_body).toEqual(pristine);
      expect(Object.keys(it.live_body)).toEqual(Object.keys(pristine));
    }
  });
});

describe('check-only', () => {
  it('never PATCHes, never confirms, and returns a report', async () => {
    const log = world({ bodyFor: (id) => ({ conversation_id: id, mapping: {} }) });
    let confirmed = 0;
    const out = await runChatGptGatedDelete({ token: 't', selected: [...sel, { uuid: 'junk', name: 'j' }], checkOnly: true,
      confirm: async () => { confirmed++; return true; },
      verifyWithScry: async (items) => ({ results: items.map((i) => i.source_id === ID1
        ? { source_id: i.source_id, deletable: true, reasons: [] }
        : { source_id: i.source_id, deletable: false, title: 'Two', reasons: ['1 message(s) differ between live and archive — content drift; re-sync before deleting'] }) }) });
    expect(log.patched).toEqual([]);
    expect(confirmed).toBe(0);
    expect(out.deleted).toEqual([]);
    expect(out.report.counts).toMatchObject({ wouldDelete: 1, blocked: 1, refused: 1 });
    expect(out.report.counts.byCategory.drift).toBe(1);
    expect(out.report.counts.byCategory.refused).toBe(1);
    const text = formatChatGptCheckReport(out.report);
    expect(text).toContain(ID1); expect(text).toContain('Two'); expect(text).toMatch(/content changed/);
  });
});

describe('reason categories', () => {
  it('maps the server wording', () => {
    const c = categorizeChatGptReasons;
    expect(c(['2 node(s) have different content in live and archive (a) — content drift; re-sync before deleting'])).toEqual(['drift']);
    expect(c(['live has 1 message(s) the archive lacks (x) — conversation changed at the source; re-sync'])).toEqual(['lacks']);
    expect(c(['not captured in Scry — no conversation row; sync it first'])).toEqual(['lacks']);
    expect(c(['3 referenced file(s) not held in Scry and not proven dead (needs a dead-at-source fetch failure AND export absence): a'])).toEqual(['files_not_held']);
    expect(c(['2 file reference(s) Scry cannot identify — blocked'])).toEqual(['files_unidentified']);
    expect(c(['fidelity: required variant bytes are not held'])).toEqual(['fidelity']);
    expect(c(['message capture incomplete — re-sync'])).toEqual(['fidelity']);
    expect(c(['live fetch returned an empty stub (no messages for a conversation that had content) — retry the fetch, do not delete'])).toEqual(['stub']);
    expect(c(['not a plain ChatGPT conversation UUID (local-/imported ids are never cleared for deletion)'])).toEqual(['refused']);
    expect(c(['something new'])).toEqual(['other']);
  });
  it('report counts fetch-failed separately', () => {
    const r = buildChatGptCheckReport({ cleared: [], blocked: [], fetchFailed: [{ source_id: ID1, name: 'n', error: 'boom' }], refused: [] });
    expect(r.counts.fetchFailed).toBe(1);
    expect(r.counts.byCategory.fetch_failed).toBe(1);
  });
});

describe('record dead files via the normal ingest path', () => {
  const FILE = 'file-AbC123';
  const bodyWithFile = (id) => ({ conversation_id: id, current_node: 'u', mapping: {
    u: { id: 'u', parent: null, children: [], message: { author: { role: 'user' }, recipient: 'all',
      content: { content_type: 'multimodal_text', parts: ['look', { content_type: 'image_asset_pointer', asset_pointer: `file-service://${FILE}` }] } } } } });
  const GLOBALS = ['getChatGptAccessToken', 'fetchChatGptConversation', 'withChatGptRateLimitRetry', 'collectChatGptImagePointers',
    'collectChatGptDocumentAttachments', 'collectChatGptGenuiImages', 'fetchChatGptFileBlobs', 'buildChatGptIngestPayload', 'withRetry', 'postToScry', 'buildFetchReport'];
  const saved = {};
  beforeEach(() => {
    for (const g of GLOBALS) saved[g] = global[g];
    for (const g of ['fetchChatGptConversation', 'withChatGptRateLimitRetry', 'collectChatGptImagePointers', 'collectChatGptDocumentAttachments',
      'collectChatGptGenuiImages', 'fetchChatGptFileBlobs', 'buildChatGptIngestPayload']) global[g] = adapter[g];
    global.withRetry = scrySync.withRetry; global.buildFetchReport = scrySync.buildFetchReport;
    global.FileReader = class { readAsDataURL() { this.result = 'data:image/png;base64,QUJD'; this.onloadend(); } };
  });
  afterEach(() => {
    for (const g of GLOBALS) { if (saved[g] === undefined) delete global[g]; else global[g] = saved[g]; }
    delete global.FileReader;
  });

  it('a blocked conversation with a 404 file is re-ingested with file_failures not_found, then re-verified', async () => {
    // chatgpt.com: conversation body OK; every file route 404; (and a 200 file_not_found variant is classified the same)
    global.fetch = async (url) => (url.includes('/files/') || url.includes('/attachment/')) ? json(404, { detail: 'Not Found' } ) : json(200, bodyWithFile(ID1));
    const posted = [];
    global.postToScry = async (scry, payload) => { posted.push(payload); return { ok: true, status: 200, body: { success: true, status: 'updated', files_stored: 0, failures_recorded: 1 } }; };
    let held = false; const calls = [];
    const verifyWithScry = async (items) => {
      calls.push(items.length);
      const ok = held;
      return { results: items.map((i) => ({ source_id: i.source_id, deletable: ok, title: 'T',
        reasons: ok ? [] : ['1 referenced file(s) not held in Scry and not proven dead (needs a dead-at-source fetch failure AND export absence): ' + FILE] })) };
    };
    const out = await runChatGptGatedDelete({ token: 't', selected: [{ uuid: ID1, name: 'one' }], checkOnly: true, verifyWithScry,
      resync: async (c) => { await SOURCES.chatgpt.syncOne({ token: 't', wantImages: true }, { uuid: c.uuid }, { url: 'http://x' }); held = true; } });
    expect(posted).toHaveLength(1);
    expect(posted[0].file_failures).toEqual([expect.objectContaining({ file_uuid: FILE, reason: 'not_found' })]);
    expect(posted[0].conversation_id).toBe(ID1);
    expect(out.resynced).toEqual([ID1]);
    expect(calls).toEqual([1, 1]); // batch, then the one re-verify
    expect(out.cleared).toEqual([ID1]);
    expect(out.blocked).toEqual([]);
  });

  it('a 200 {status:error,error_code:file_not_found} is also not_found', async () => {
    global.fetch = async (url) => (url.includes('/files/') || url.includes('/attachment/')) ? json(200, { status: 'error', error_code: 'file_not_found' }) : json(200, bodyWithFile(ID1));
    let posted;
    global.postToScry = async (s, p) => { posted = p; return { ok: true, status: 200, body: { success: true } }; };
    await SOURCES.chatgpt.syncOne({ token: 't', wantImages: true }, { uuid: ID1 }, { url: 'http://x' });
    expect(posted.file_failures[0]).toMatchObject({ file_uuid: FILE, reason: 'not_found' });
  });

  it('only files-not-held conversations are re-synced; others are left alone', async () => {
    world({ bodyFor: (id) => ({ conversation_id: id, mapping: {} }) });
    const resynced = [];
    await runChatGptGatedDelete({ token: 't', selected: sel, checkOnly: true,
      verifyWithScry: async (items) => ({ results: items.map((i) => ({ source_id: i.source_id, deletable: false,
        reasons: [i.source_id === ID1 ? '2 referenced file(s) not held in Scry and not proven dead (x)' : '1 message(s) differ between live and archive — content drift'] })) }),
      resync: async (c) => { resynced.push(c.uuid); } });
    expect(resynced).toEqual([ID1]);
  });

  it('a rate limit during re-sync stops further re-syncs and reports them', async () => {
    world({ bodyFor: (id) => ({ conversation_id: id, mapping: {} }) });
    const resynced = [];
    const out = await runChatGptGatedDelete({ token: 't', selected: sel, checkOnly: true,
      verifyWithScry: async (items) => ({ results: items.map((i) => ({ source_id: i.source_id, deletable: false, reasons: ['1 referenced file(s) not held in Scry and not proven dead (x)'] })) }),
      resync: async (c) => { resynced.push(c.uuid); throw new adapter.ChatGptRateLimitError('429', 1000); } });
    expect(resynced).toEqual([ID1]);
    expect(out.rateLimited).toBe(true);
    expect(out.resyncFailed.map((r) => r.source_id)).toEqual([ID1, ID2]);
  });
});

describe('review fixes', () => {
  const fileBlocked = (items) => ({ results: items.map((i) => ({ source_id: i.source_id, deletable: false,
    reasons: ['1 referenced file(s) not held in Scry and not proven dead (x)'] })) });

  it('cancel during re-sync returns cancelled; confirm is never called, no PATCH', async () => {
    const log = world({ bodyFor: (id) => ({ conversation_id: id, mapping: {} }) });
    let cancel = false, confirmed = 0, verifyCalls = 0;
    const out = await runChatGptGatedDelete({ token: 't', selected: sel, confirm: async () => { confirmed++; return true; },
      isCancelled: () => cancel,
      verifyWithScry: async (items) => { verifyCalls++; return fileBlocked(items); },
      resync: async () => { cancel = true; } });
    expect(out.cancelled).toBe(true);
    expect(confirmed).toBe(0);
    expect(verifyCalls).toBe(1); // no re-verify after cancel
    expect(log.patched).toEqual([]);
  });

  it('a non-429 error thrown by the PATCH is reported as possibly succeeded', async () => {
    world({ bodyFor: (id) => ({ conversation_id: id, mapping: {} }) });
    const inner = global.fetch;
    global.fetch = async (u, i) => { if (i && i.method === 'PATCH') throw new TypeError('network down'); return inner(u, i); };
    const out = await runChatGptGatedDelete({ token: 't', selected: [sel[0]], confirm: async () => true,
      verifyWithScry: async (items) => ({ results: items.map((i) => ({ source_id: i.source_id, deletable: true })) }) });
    expect(out.deleted).toEqual([]);
    expect(out.failed[0].error).toMatch(/may have succeeded.*re-check this conversation in ChatGPT/);
  });

  it('entry points: check passes checkOnly:true, delete does not', () => {
    expect(adapter.chatGptEntryOptions('check')).toEqual({ checkOnly: true });
    expect(adapter.chatGptEntryOptions('delete')).toEqual({ checkOnly: false });
    expect(adapter.chatGptEntryOptions()).toEqual({ checkOnly: false });
  });

  it('browse.js wires the buttons through chatGptEntryOptions', () => {
    const src = require('fs').readFileSync('chrome/browse.js', 'utf8');
    expect(src).toContain("deleteSelectedFromChatGpt(chatGptEntryOptions('check'))");
    expect(src).toContain("deleteSelectedFromChatGpt(chatGptEntryOptions('delete'))");
    expect(src).not.toMatch(/deleteSelectedFromChatGpt\(\{\s*checkOnly: true/);
  });

  it('check-only wording says conversations are re-synced', () => {
    const html = require('fs').readFileSync('chrome/browse.html', 'utf8');
    expect(html).toMatch(/Nothing is deleted from ChatGPT\. Conversations blocked on missing files are re-synced to Scry first/);
    expect(formatChatGptCheckReport({ counts: { wouldDelete: 0, blocked: 0, fetchFailed: 0, refused: 0, notAttempted: 0, byCategory: {} },
      wouldDelete: [], blocked: [], notAttempted: [], resynced: [], resyncFailed: [] })).toMatch(/re-synced to Scry first/);
  });
});
