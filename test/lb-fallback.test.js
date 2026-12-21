import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runJob } from '../scripts/job.js';
import { buildDataset, reuseLb } from '../scripts/build-dataset.js';
import { fetchLeapingBunny } from '../scripts/fetch-lb.js';
import { computeVerdict } from '../src/verdict.js';

const read = (f) => JSON.parse(readFileSync(new URL(`./fixtures/${f}`, import.meta.url), 'utf8'));
const raw = {
  cfk: { items: read('cfk-raw.json'), parents: read('cfk-parents-raw.json'), fetchedAt: '2026-11-16T15:46:18.010Z', sourceUrl: 'u' },
  lb: { items: read('lb-raw.json'), fetchedAt: '2026-12-14T06:00:00.000Z', sourceUrl: 'u' },
  cfi: { items: read('cfi-raw.json'), fetchedAt: 't', sourceUrl: 'u' },
};
const SMALL = { cfk: 1, lb: 1, cfi: 1 };
const MISSING = Object.assign(new Error('Leaping Bunny offset 0: HTTP 404'), { status: 404, code: 'lb_endpoint_missing' });
const PRIVATE = Object.assign(new Error('Cruelty-Free Kitty page 1: HTTP 401 (cfk_rest_private)'), { status: 401, code: 'cfk_rest_private' });

async function run({ lbError, cfkError, previous, lbDetails = {} } = {}) {
  const writes = [];
  const logs = [];
  let detailCalls = 0;
  const deps = {
    fetchers: {
      cfk: async () => { if (cfkError) throw cfkError; return raw.cfk; },
      lb: async () => { if (lbError) throw lbError; return raw.lb; },
      cfi: async () => raw.cfi,
    },
    loadPrevious: () => previous ?? null,
    loadAliases: () => ({}),
    refreshDetails: async () => { detailCalls++; return lbDetails; },
    write: (out) => writes.push(out),
    log: (m) => logs.push(m),
    minimums: SMALL,
  };
  const error = await runJob(deps).then(() => null, (e) => e);
  return { error, writes, logs, detailCalls: () => detailCalls };
}

const firstRun = async () =>
  (await run({ lbDetails: Object.fromEntries(raw.lb.items.map((i) => [i.BrandId, { year: 2015, categories: ['Cosmetics'] }])) })).writes[0].dataset;
const lbEntries = (d) => d.brands.filter((b) => b.sources.lb).map((b) => b.sources.lb);

test('an lb_endpoint_missing 404 reuses the previous LB entries, warns with the data date and stamps the dataset', async () => {
  const previous = await firstRun();
  assert.ok(lbEntries(previous).some((e) => e.certified_since === 2015 && e.categories));
  const { error, writes, logs } = await run({ lbError: MISSING, previous });
  assert.equal(error, null);
  assert.equal(writes.length, 1);
  const { dataset } = writes[0];
  assert.deepEqual(dataset.lb_stale, { reason: 'lb_endpoint_missing', data_date: '2026-12-14T06:00:00.000Z' });
  assert.equal('cfk_stale' in dataset, false);
  assert.deepEqual(dataset.counts, previous.counts);
  assert.match(logs.find((m) => m.includes('lb_endpoint_missing')), /^warning: .*2026-12-14/);
  assert.deepEqual(lbEntries(dataset), lbEntries(previous));
});

test('the LB detail refresh is skipped and the details cache is not written', async () => {
  const { writes, detailCalls } = await run({ lbError: MISSING, previous: await firstRun() });
  assert.equal(detailCalls(), 0);
  assert.equal('cache' in writes[0], false);
});

test('the reused date stays the original one across consecutive stale runs', async () => {
  const stale = (await run({ lbError: MISSING, previous: await firstRun() })).writes[0].dataset;
  const again = (await run({ lbError: MISSING, previous: stale })).writes[0].dataset;
  assert.equal(again.lb_stale.data_date, '2026-12-14T06:00:00.000Z');
});

test('a successful LB fetch refreshes the entries and clears the stale stamp', async () => {
  const stale = (await run({ lbError: MISSING, previous: await firstRun() })).writes[0].dataset;
  const { error, writes, detailCalls } = await run({ previous: stale });
  assert.equal(error, null);
  assert.equal('lb_stale' in writes[0].dataset, false);
  assert.equal(detailCalls(), 1);
  assert.deepEqual([...new Set(lbEntries(writes[0].dataset).map((e) => e.fetched_at))], [raw.lb.fetchedAt]);
});

test('both Sources stale at once keep both stamps', async () => {
  const previous = await firstRun();
  const { error, writes } = await run({ cfkError: PRIVATE, lbError: MISSING, previous });
  assert.equal(error, null);
  assert.equal(writes[0].dataset.cfk_stale.reason, 'cfk_rest_private');
  assert.equal(writes[0].dataset.lb_stale.reason, 'lb_endpoint_missing');
  assert.deepEqual(writes[0].dataset.counts, previous.counts);
});

test('Verdicts are the same through the fallback', async () => {
  const previous = await firstRun();
  const { dataset } = (await run({ lbError: MISSING, previous })).writes[0];
  assert.equal(dataset.brands.length, previous.brands.length);
  for (const before of previous.brands) {
    const after = dataset.brands.find((b) => b.key === before.key);
    assert.deepEqual(computeVerdict(after), computeVerdict(before));
  }
});

test('other LB failures stay fatal and write nothing', async () => {
  const previous = await firstRun();
  const cases = {
    'HTTP 500': Object.assign(new Error('offset 0: HTTP 500'), { status: 500 }),
    '404 without the endpoint code (e.g. Brands page)': Object.assign(new Error('Brands page: HTTP 404'), { status: 404 }),
    'code on another status': Object.assign(new Error('x'), { status: 403, code: 'lb_endpoint_missing' }),
    'network error': new Error('fetch failed'),
  };
  for (const [name, lbError] of Object.entries(cases)) {
    const { error, writes } = await run({ lbError, previous });
    assert.match(error?.message ?? '', /Leaping Bunny fetch failed/, name);
    assert.equal(writes.length, 0, name);
  }
});

test('lb_endpoint_missing with no previous LB data is fatal', async () => {
  for (const previous of [null, { counts: {}, brands: [{ name: 'X', key: 'x', sources: {} }] }]) {
    const { error, writes } = await run({ lbError: MISSING, previous });
    assert.match(error?.message ?? '', /Leaping Bunny fetch failed/);
    assert.equal(writes.length, 0);
  }
});

test('the fallback leaves other Source failures and count rails fatal', async () => {
  const previous = await firstRun();
  const cfk = await run({ lbError: MISSING, cfkError: new Error('boom'), previous });
  assert.match(cfk.error.message, /Cruelty-Free Kitty fetch failed/);
  assert.equal(cfk.writes.length, 0);
  const regressed = await run({ lbError: MISSING, previous: { ...previous, counts: { ...previous.counts, lb: 1000 } } });
  assert.match(regressed.error.message, /Leaping Bunny returned/);
  assert.equal(regressed.writes.length, 0);
});

test('fetchLeapingBunny reports a 404 on the brand list as lb_endpoint_missing, other statuses plain', async () => {
  const mk = (status) => async (url) =>
    String(url).includes('Brands.aspx')
      ? new Response('<input id="__RequestVerificationToken" value="t">')
      : new Response('Page Not Found', { status });
  const err = await fetchLeapingBunny({ fetchImpl: mk(404), delayMs: 0 }).catch((e) => e);
  assert.equal(err.status, 404);
  assert.equal(err.code, 'lb_endpoint_missing');
  const plain = await fetchLeapingBunny({ fetchImpl: mk(500), delayMs: 0 }).catch((e) => e);
  assert.equal(plain.status, 500);
  assert.equal(plain.code, undefined);
  const page404 = await fetchLeapingBunny({ fetchImpl: async () => new Response('', { status: 404 }), delayMs: 0 }).catch((e) => e);
  assert.equal(page404.code, undefined);
});

test('reused LB entries are not hit again by an LB ignore Alias that was already applied', () => {
  const entry = (name) => ({ brand_id: 1, name, trading_name: name, is_dirty_parent: false, link: `l/${name}`, fetched_at: 't' });
  const aliases = { ignore: [{ source: 'lb', name: 'Muji' }] };
  const { dataset } = buildDataset({ generatedAt: "x", cfk: raw.cfk, lb: reuseLb({ brands: [{ sources: { lb: entry('MUJI') } }] }), aliases });
  assert.ok(dataset.brands.some((b) => b.sources.lb?.name === 'MUJI'));
});
