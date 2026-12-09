/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

/*
 * Benchmark for fair claiming, the interactive reserve, concurrency keys and batches.
 *
 * Opt in with TM_KEYED_CLAIMING_BENCH=1, otherwise the suite is skipped:
 *
 *   TM_KEYED_CLAIMING_BENCH=1 node scripts/jest_integration \
 *     x-pack/platform/plugins/shared/task_manager/server/integration_tests/keyed_claiming_bench.test.ts
 *
 * It starts one Elasticsearch and several Kibana nodes in this process, and runs the same
 * scenarios twice: once with the features off ("baseline") and once with them on. Tasks only
 * sleep, and report to a recorder, so what is measured is claiming: who gets to run, how soon,
 * and how many requests Task Manager sends to Elasticsearch to get that done. A single process
 * can't reach the scale of a production cluster, so read the requests per task, not the tasks
 * per minute, when extrapolating.
 *
 * Optional environment variables:
 *   TM_BENCH_NODES    number of Kibana nodes (default 2)
 *   TM_BENCH_RESERVE  slots reserved for interactive tasks in the features phase (default 4)
 *   TM_BENCH_OUT      file to write the results to, as JSON
 */

import { writeFileSync } from 'fs';
import { v4 as uuidV4 } from 'uuid';
import {
  createTestServers,
  type TestElasticsearchUtils,
  type TestKibanaUtils,
} from '@kbn/core-test-helpers-kbn-server';
import type { ElasticsearchClient } from '@kbn/core/server';
import type { TaskClaimingOpts } from '../queries/task_claiming';
import { injectTaskBulk } from './lib';
import { setupKibanaServer } from './lib/setup_test_servers';
import type { RequestCounts } from './lib/bench_harness';
import {
  EsRequestTracker,
  benchRecorder,
  benchTaskDefinitions,
  benchTasks,
  clearBenchTasks,
  countBenchTasks,
  percentile,
  sleep,
  sumCounts,
  waitFor,
} from './lib/bench_harness';

const RUN_BENCH = process.env.TM_KEYED_CLAIMING_BENCH === '1';
const NODE_COUNT = Number(process.env.TM_BENCH_NODES ?? 2);
const RESERVE = Number(process.env.TM_BENCH_RESERVE ?? 4);

jest.mock('../queries/task_claiming', () => {
  const actual = jest.requireActual('../queries/task_claiming');
  return {
    ...actual,
    TaskClaiming: jest.fn().mockImplementation((opts: TaskClaimingOpts) => {
      // Definitions added after instantiation aren't claimed ("partitionIntoClaimingBatches").
      const { benchTaskDefinitions: definitions } = jest.requireActual('./lib/bench_harness');
      opts.definitions.registerTaskDefinitions(definitions());
      return new actual.TaskClaiming(opts);
    }),
  };
});

// keeps the unused import from being dropped by the module mock hoisting
void benchTaskDefinitions;

interface Phase {
  label: 'baseline' | 'features';
  features: boolean;
}

type Metrics = Record<string, number | string>;
interface Results {
  [phase: string]: { [scenario: string]: Metrics };
}

const results: Results = {};
const REQUEST_APIS = ['msearch', 'mget', 'bulk', 'get', 'write', 'search', 'pit', 'refresh'];
const CLAIM_APIS = ['msearch', 'mget', 'bulk'];

const describeBench = RUN_BENCH ? describe : describe.skip;

describeBench('keyed claiming benchmark', () => {
  jest.setTimeout(2 * 60 * 60 * 1000);

  let esServer: TestElasticsearchUtils;
  let nodes: TestKibanaUtils[] = [];
  const tracker = new EsRequestTracker();

  const esClient = (): ElasticsearchClient =>
    nodes[0].coreStart.elasticsearch.client.asInternalUser;

  async function startNode(phase: Phase) {
    const { kibanaServer } = await setupKibanaServer({
      server: { uuid: uuidV4() },
      node: { roles: ['ui', 'background_tasks'] },
      xpack: {
        task_manager: {
          claim_strategy: 'mget',
          poll_interval: 500,
          capacity: 10,
          fair_claiming: phase.features,
          interactive_reserved_capacity: phase.features ? RESERVE : 0,
        },
      },
    });
    tracker.track(kibanaServer.coreStart.elasticsearch.client.asInternalUser);
    return kibanaServer;
  }

  async function inject(tasks: Parameters<typeof injectTaskBulk>[1]) {
    for (let i = 0; i < tasks.length; i += 2000) {
      await injectTaskBulk(esClient(), tasks.slice(i, i + 2000));
    }
    await esClient().indices.refresh({ index: '.kibana_task_manager' });
  }

  const drained = (timeoutMs: number) =>
    waitFor(async () => (await countBenchTasks(esClient())) === 0, { timeoutMs, intervalMs: 500 });

  function resetMeasurements() {
    benchRecorder.reset();
    tracker.reset();
  }

  function perNode(counts: RequestCounts, seconds: number): Metrics {
    const perMinute = (api: string) =>
      Math.round(((counts[api] ?? 0) / NODE_COUNT / seconds) * 60 * 10) / 10;
    return {
      'msearch/node/min': perMinute('msearch'),
      'searches/node/min': perMinute('searches'),
      'mget/node/min': perMinute('mget'),
      'bulk/node/min': perMinute('bulk'),
      'all requests/node/min': Math.round(
        (sumCounts(counts, REQUEST_APIS) / NODE_COUNT / seconds) * 60
      ),
    };
  }

  // --- scenarios -------------------------------------------------------------------------

  async function idle(): Promise<Metrics> {
    resetMeasurements();
    const seconds = 30;
    await sleep(seconds * 1000);
    const counts = tracker.snapshot();
    return {
      ...perNode(counts, seconds),
      'searches per msearch': ratio(counts.searches, counts.msearch),
      'claim writes': (counts.mget ?? 0) + (counts.bulk ?? 0),
    };
  }

  async function lightLoad(): Promise<Metrics> {
    resetMeasurements();
    const start = Date.now();
    await inject([
      ...benchTasks({ type: 'a', count: 20, durationMs: 50 }),
      ...benchTasks({ type: 'b', count: 10, durationMs: 50 }),
    ]);
    const done = await drained(60000);
    const seconds = (Date.now() - start) / 1000;
    const counts = tracker.snapshot();
    return {
      drained: String(done),
      seconds: round(seconds),
      'searches per msearch': ratio(counts.searches, counts.msearch),
      'claim requests per task': ratio(sumCounts(counts, CLAIM_APIS), 30),
    };
  }

  async function flood(): Promise<Metrics> {
    resetMeasurements();
    const start = Date.now();
    await inject(benchTasks({ type: 'a', count: 1500, durationMs: 100 }));
    await sleep(2000);
    const injectedAt = Date.now();
    await inject([
      ...benchTasks({ type: 'b', count: 50, durationMs: 100 }),
      ...benchTasks({ type: 'c', count: 50, durationMs: 100 }),
    ]);

    const finished = (type: string) =>
      benchRecorder.runs.filter((run) => run.taskType === `bench:${type}` && run.end).length;
    await waitFor(() => finished('b') >= 50 && finished('c') >= 50, { timeoutMs: 150000 });
    const latency = (type: string) =>
      Math.max(
        ...benchRecorder.runs
          .filter((run) => run.taskType === `bench:${type}` && run.end)
          .map((run) => run.end! - injectedAt)
      );
    const aDoneWhenSmallGroupsDone = finished('a');
    const metrics: Metrics = {
      'small groups done after (s)': round(Math.max(latency('b'), latency('c')) / 1000),
      'flood tasks done by then': aDoneWhenSmallGroupsDone,
      'b done': finished('b'),
      'c done': finished('c'),
    };
    await clearBenchTasks(esClient());
    await waitFor(() => benchRecorder.totalRunning === 0, { timeoutMs: 20000 });
    metrics['tasks/min'] = Math.round(
      (benchRecorder.runs.filter((run) => run.end).length / ((Date.now() - start) / 1000)) * 60
    );
    return metrics;
  }

  async function equalDemand(): Promise<Metrics> {
    resetMeasurements();
    const each = 400;
    const start = Date.now();
    await inject([
      ...benchTasks({ type: 'a', count: each, durationMs: 100 }),
      ...benchTasks({ type: 'b', count: each, durationMs: 100 }),
      ...benchTasks({ type: 'c', count: each, durationMs: 100 }),
    ]);
    const finished = (type: string) =>
      benchRecorder.runs.filter((run) => run.taskType === `bench:${type}` && run.end).length;
    // look at who got to run when half of the work is done
    await waitFor(() => finished('a') + finished('b') + finished('c') >= each * 1.5, {
      timeoutMs: 180000,
      intervalMs: 100,
    });
    const share = ['a', 'b', 'c'].map(finished);
    const total = share.reduce((sum, count) => sum + count, 0);
    const equal = total / 3;
    const deviation = Math.max(...share.map((count) => Math.abs(count - equal) / equal));
    const done = await drained(240000);
    const seconds = (Date.now() - start) / 1000;
    return {
      drained: String(done),
      'shares at half': share.join('/'),
      'max deviation from equal': round(deviation, 2),
      'tasks/min': Math.round(((each * 3) / seconds) * 60),
      ...esLoad(tracker.snapshot()),
    };
  }

  const esLoad = (counts: RequestCounts): Metrics => ({
    'searches per msearch': ratio(counts.searches, counts.msearch),
    'ES took per msearch (ms)': ratio(counts.took, counts.msearch),
  });

  // Some groups flood, and then a few small groups arrive: how long do the small groups wait?
  async function starvation({
    floods,
    small,
    floodCount,
    smallCount = 40,
  }: {
    floods: Array<{ type: string; fairnessKey?: string }>;
    small: Array<{ type: string; fairnessKey?: string }>;
    floodCount: number;
    smallCount?: number;
  }): Promise<Metrics> {
    resetMeasurements();
    await inject(
      floods.flatMap((spec) => benchTasks({ ...spec, count: floodCount, durationMs: 100 }))
    );
    await sleep(2000);
    const injectedAt = Date.now();
    const smallTasks = small.flatMap((spec) =>
      benchTasks({ ...spec, count: smallCount, durationMs: 100 })
    );
    await inject(smallTasks);
    const smallIds = new Set(smallTasks.map((task) => task.id));
    const finishedSmall = () => benchRecorder.runs.filter((run) => smallIds.has(run.id) && run.end);
    const finished = await waitFor(() => finishedSmall().length >= smallTasks.length, {
      timeoutMs: 180000,
      intervalMs: 100,
    });
    const doneAfter = Math.max(...finishedSmall().map((run) => run.end!)) - injectedAt;
    const floodDone = benchRecorder.runs.filter((run) => !smallIds.has(run.id) && run.end).length;
    const counts = tracker.snapshot();
    await clearBenchTasks(esClient());
    await waitFor(() => benchRecorder.totalRunning === 0, { timeoutMs: 20000 });
    return {
      'small groups finished': String(finished),
      'small groups done after (s)': finished ? round(doneAfter / 1000) : 'timeout',
      'flood tasks done by then': floodDone,
      ...esLoad(counts),
    };
  }

  const twoGroupsFlood = () =>
    starvation({ floods: [{ type: 'a' }, { type: 'b' }], small: [{ type: 'c' }], floodCount: 800 });

  const tenantsFlood = () =>
    starvation({
      floods: [{ type: 'tenant', fairnessKey: 'tenant-1' }],
      small: [
        { type: 'tenant', fairnessKey: 'tenant-2' },
        { type: 'tenant', fairnessKey: 'tenant-3' },
      ],
      floodCount: 1000,
    });

  // A key with short tasks: its limit must not slow it down to the pace of the poll interval,
  // nor hold back the other work of the node.
  async function shortKeyedTasks(phase: Phase): Promise<Metrics> {
    resetMeasurements();
    const limit = 6;
    benchRecorder.setLimit('k3', limit);
    const concurrency = phase.features ? { key: 'k3', limit } : undefined;
    const keyed = benchTasks({ type: 'keyed', count: 300, durationMs: 100, concurrency });
    const others = benchTasks({ type: 'a', count: 100, durationMs: 100 });
    const start = Date.now();
    await inject([...keyed, ...others]);
    const otherIds = new Set(others.map((task) => task.id));
    const othersDone = await waitFor(
      () => benchRecorder.runs.filter((run) => otherIds.has(run.id) && run.end).length >= 100,
      { timeoutMs: 120000, intervalMs: 100 }
    );
    const othersSeconds = (Date.now() - start) / 1000;
    const done = await drained(300000);
    const seconds = (Date.now() - start) / 1000;
    const counts = tracker.snapshot();
    return {
      limit: phase.features ? limit : 'none',
      drained: String(done),
      'max running': benchRecorder.maxRunning.get(phase.features ? 'k3' : '*') ?? 0,
      'seconds above limit': round((benchRecorder.timeAboveLimitMs.get('k3') ?? 0) / 1000),
      'keyed tasks/min': Math.round((keyed.length / seconds) * 60),
      'other tasks done after (s)': othersDone ? round(othersSeconds) : 'timeout',
      ...esLoad(counts),
    };
  }

  // A key on a task type that runs in batches: the limit counts runs, so a batch takes one slot
  // of the key however many tasks it has.
  async function keyedBatches(): Promise<Metrics> {
    resetMeasurements();
    const limit = 4;
    const count = 600;
    const start = Date.now();
    await inject(
      benchTasks({ type: 'batch', count, durationMs: 500, concurrency: { key: 'k5', limit } })
    );
    const done = await drained(240000);
    const seconds = (Date.now() - start) / 1000;
    const sizes = benchRecorder.batchSizes;
    return {
      limit,
      drained: String(done),
      'max runs at once': benchRecorder.maxRuns.get('k5') ?? 0,
      'max tasks in progress': benchRecorder.maxRunning.get('k5') ?? 0,
      batches: sizes.length,
      'average batch size': sizes.length
        ? round(sizes.reduce((sum, size) => sum + size, 0) / sizes.length)
        : 0,
      'tasks/min': Math.round((count / seconds) * 60),
    };
  }

  // A node leaves while a key has a backlog: how far over the limit does it go, and for how
  // long does the key stand still while another node takes over its partitions?
  async function nodeLeaves(): Promise<Metrics> {
    resetMeasurements();
    const limit = 6;
    benchRecorder.setLimit('k4', limit);
    await inject(
      benchTasks({ type: 'keyed', count: 90, durationMs: 4000, concurrency: { key: 'k4', limit } })
    );
    await sleep(15000);
    const leaving = nodes.pop()!;
    const leftAt = Date.now();
    await leaving.stop();
    const watchedUntil = leftAt + 60000;
    await sleep(watchedUntil - Date.now());
    const tasksLeft = await countBenchTasks(esClient());
    // when everything is done, the time after the last task is not a wait
    const lastEnd = Math.max(...benchRecorder.runs.map((run) => run.end ?? 0));
    const gapMs = longestIdleGapMs(
      benchRecorder.runs,
      leftAt,
      tasksLeft > 0 ? watchedUntil : Math.min(watchedUntil, lastEnd)
    );
    return {
      limit,
      nodes: nodes.length,
      'max running': benchRecorder.maxRunning.get('k4') ?? 0,
      'seconds above limit': round((benchRecorder.timeAboveLimitMs.get('k4') ?? 0) / 1000),
      'longest time with nothing running (s)': round(gapMs / 1000),
      'tasks left after 60s': tasksLeft,
    };
  }

  async function interactiveUnderSaturation(): Promise<Metrics> {
    resetMeasurements();
    await inject(benchTasks({ type: 'a', count: 80, durationMs: 15000 }));
    await waitFor(() => benchRecorder.totalRunning >= 12, { timeoutMs: 20000 });
    await sleep(2000);
    const saturation = benchRecorder.totalRunning;

    const injectedAt = Date.now();
    const urgent = benchTasks({
      type: 'b',
      count: 10,
      durationMs: 50,
      priority: 100,
      runAt: new Date(injectedAt - 1000),
    });
    await inject(urgent);
    const ids = new Set(urgent.map((task) => task.id));
    const started = () => benchRecorder.runs.filter((run) => ids.has(run.id));
    await waitFor(() => started().length >= 10, { timeoutMs: 60000 });
    const pickups = started().map((run) => run.start - injectedAt);
    await clearBenchTasks(esClient());
    await waitFor(() => benchRecorder.totalRunning === 0, { timeoutMs: 30000 });
    return {
      'running when injected': saturation,
      'interactive started': pickups.length,
      'pickup p50 (ms)': Math.round(percentile(pickups, 50)),
      'pickup p99 (ms)': Math.round(percentile(pickups, 99)),
    };
  }

  async function keyedLimit(phase: Phase): Promise<Metrics> {
    resetMeasurements();
    const limit = 6;
    benchRecorder.setLimit('k1', limit);
    const concurrency = phase.features ? { key: 'k1', limit } : undefined;
    const start = Date.now();
    const count = 60;
    await inject(benchTasks({ type: 'keyed', count, durationMs: 3000, concurrency }));
    const done = await drained(180000);
    const seconds = (Date.now() - start) / 1000;
    // without a key nothing is limited, so look at everything that ran
    const peak = benchRecorder.maxRunning.get(phase.features ? 'k1' : '*') ?? 0;
    return {
      limit: phase.features ? limit : 'none',
      drained: String(done),
      'max running': peak,
      'seconds above limit': round((benchRecorder.timeAboveLimitMs.get('k1') ?? 0) / 1000),
      'tasks/min': Math.round((count / seconds) * 60),
    };
  }

  async function nodeJoins(phase: Phase): Promise<Metrics> {
    resetMeasurements();
    const limit = 6;
    benchRecorder.setLimit('k2', limit);
    await inject(
      benchTasks({
        type: 'keyed',
        count: 90,
        durationMs: 4000,
        concurrency: { key: 'k2', limit },
      })
    );
    await sleep(15000);
    const extra = await startNode(phase);
    nodes.push(extra);
    const done = await drained(240000);
    return {
      limit,
      nodes: nodes.length,
      drained: String(done),
      'max running': benchRecorder.maxRunning.get('k2') ?? 0,
      'seconds above limit': round((benchRecorder.timeAboveLimitMs.get('k2') ?? 0) / 1000),
    };
  }

  async function batching(): Promise<Metrics> {
    const metrics: Metrics = {};
    const perType: Record<string, { seconds: number; requestsPerTask: number }> = {};
    for (const type of ['nobatch', 'batch']) {
      resetMeasurements();
      const count = 1000;
      const start = Date.now();
      await inject(benchTasks({ type, count, durationMs: 100 }));
      const done = await drained(240000);
      const seconds = (Date.now() - start) / 1000;
      const counts = tracker.snapshot();
      perType[type] = {
        seconds,
        requestsPerTask: sumCounts(counts, CLAIM_APIS) / count,
      };
      metrics[`${type} drained`] = String(done);
      metrics[`${type} seconds`] = round(seconds);
      metrics[`${type} tasks/min`] = Math.round((count / seconds) * 60);
      metrics[`${type} claim requests/task`] = round(perType[type].requestsPerTask, 3);
      metrics[`${type} ran in a batch`] = benchRecorder.runs.filter((run) => run.batched).length;
    }
    return metrics;
  }

  // --- phases ----------------------------------------------------------------------------

  async function runPhase(phase: Phase) {
    nodes = [];
    for (let i = 0; i < NODE_COUNT; i++) nodes.push(await startNode(phase));
    // let the nodes find each other, and start polling
    await sleep(60000);
    await clearBenchTasks(esClient());

    const phaseResults: Record<string, Metrics> = {};
    const scenarios: Array<[string, () => Promise<Metrics>]> = [
      ['idle', idle],
      ['light load', lightLoad],
      ['equal demand', equalDemand],
      ['one group floods', flood],
      ['two groups flood', twoGroupsFlood],
      ['tenants of one task type', tenantsFlood],
      ['short keyed tasks', () => shortKeyedTasks(phase)],
      ['interactive under saturation', interactiveUnderSaturation],
      ['key limit of 6', () => keyedLimit(phase)],
      ['batches', batching],
    ];
    if (phase.features) {
      scenarios.push(['keyed batches', keyedBatches]);
      scenarios.push(['node joins', () => nodeJoins(phase)]);
      scenarios.push(['node leaves', nodeLeaves]);
    }

    for (const [name, scenario] of scenarios) {
      await clearBenchTasks(esClient());
      phaseResults[name] = await scenario();
      // eslint-disable-next-line no-console
      console.log(`[${phase.label}] ${name}: ${JSON.stringify(phaseResults[name])}`);
    }
    results[phase.label] = phaseResults;

    await clearBenchTasks(esClient());
    for (const node of nodes) await node.stop();
    nodes = [];
  }

  beforeAll(async () => {
    const { startES } = createTestServers({
      adjustTimeout: (timeout) => jest.setTimeout(timeout),
      settings: { es: { license: 'trial' } },
    });
    esServer = await startES();
  });

  afterAll(async () => {
    tracker.stop();
    for (const node of nodes) await node.stop();
    await esServer?.stop();
    // eslint-disable-next-line no-console
    console.log(`Keyed claiming benchmark results:\n${JSON.stringify(results, null, 2)}`);
    if (process.env.TM_BENCH_OUT) {
      writeFileSync(process.env.TM_BENCH_OUT, JSON.stringify(results, null, 2));
    }
  });

  it('runs with the features off', async () => {
    await runPhase({ label: 'baseline', features: false });
  });

  it('runs with the features on, and keeps its promises', async () => {
    await runPhase({ label: 'features', features: true });

    const baseline = results.baseline;
    const features = results.features;
    const n = (metrics: Metrics, name: string) => Number(metrics[name]);

    // Nothing new is asked of Elasticsearch when there is little to do
    // (Kibana's own background tasks run during "idle", so compare against the baseline)
    expect(n(features.idle, 'claim writes')).toBeLessThanOrEqual(
      n(baseline.idle, 'claim writes') * 1.25 + 10
    );
    expect(n(features.idle, 'searches per msearch')).toBeLessThanOrEqual(1.05);
    expect(n(features['light load'], 'searches per msearch')).toBeLessThanOrEqual(1.5);
    expect(n(features.idle, 'msearch/node/min')).toBeLessThanOrEqual(
      n(baseline.idle, 'msearch/node/min') * 1.1 + 2
    );

    // Equal demand is shared about equally. Fair claiming cost 7-17% of the throughput of a fully
    // busy node in repeated runs (the baseline itself varies by about 10% between runs), and the
    // reserve takes its share of the slots away from general work, so the floor allows for both.
    const generalShare = (10 - Math.min(RESERVE, 10)) / 10;
    expect(n(features['equal demand'], 'max deviation from equal')).toBeLessThanOrEqual(0.25);
    expect(n(features['equal demand'], 'tasks/min')).toBeGreaterThanOrEqual(
      n(baseline['equal demand'], 'tasks/min') * 0.75 * generalShare
    );

    // A flooding group does not hold back the others
    expect(n(features['one group floods'], 'flood tasks done by then')).toBeLessThan(1500);
    expect(n(features['one group floods'], 'small groups done after (s)')).toBeLessThan(
      n(baseline['one group floods'], 'small groups done after (s)')
    );

    // Several flooding groups, and a flooding tenant, do not hold back the small ones either
    for (const scenario of ['two groups flood', 'tenants of one task type']) {
      expect(n(features[scenario], 'small groups done after (s)')).toBeLessThan(
        n(baseline[scenario], 'small groups done after (s)')
      );
    }

    // A saturated node still picks up interactive tasks
    expect(n(features['interactive under saturation'], 'interactive started')).toBe(10);
    if (RESERVE > 0) {
      expect(n(features['interactive under saturation'], 'pickup p99 (ms)')).toBeLessThanOrEqual(
        5000
      );
    }

    // The key limit holds with short tasks too, and the other work of the node is not held back
    expect(n(features['short keyed tasks'], 'max running')).toBeLessThanOrEqual(6);
    expect(features['short keyed tasks'].drained).toBe('true');
    // A quiet node polls every 3s, which would let a key of 6 run 120 tasks a minute. A slot
    // that frees up starts a claim cycle, at most every 500ms, which allows about 720.
    expect(n(features['short keyed tasks'], 'keyed tasks/min')).toBeGreaterThanOrEqual(360);
    expect(features['short keyed tasks']['other tasks done after (s)']).not.toBe('timeout');

    // A batch takes one slot of its key, so more tasks than the limit are in progress
    expect(features['keyed batches'].drained).toBe('true');
    expect(n(features['keyed batches'], 'max runs at once')).toBeLessThanOrEqual(4);
    expect(n(features['keyed batches'], 'max tasks in progress')).toBeGreaterThan(4);

    // The key limit holds, also while a node joins
    expect(n(features['key limit of 6'], 'max running')).toBeLessThanOrEqual(6);
    expect(n(features['node joins'], 'max running')).toBeLessThanOrEqual(12);
    expect(n(features['node leaves'], 'max running')).toBeLessThanOrEqual(12);

    // Batching saves requests per task
    expect(n(features.batches, 'batch ran in a batch')).toBeGreaterThan(0);
    expect(n(features.batches, 'batch claim requests/task')).toBeLessThan(
      n(features.batches, 'nobatch claim requests/task')
    );
  });
});

function round(value: number, digits = 1) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function ratio(numerator = 0, denominator = 0) {
  return denominator === 0 ? 0 : round(numerator / denominator, 2);
}

// The longest stretch between `from` and `to` in which none of the runs was running
function longestIdleGapMs(runs: Array<{ start: number; end?: number }>, from: number, to: number) {
  const intervals = runs
    .map((run) => [run.start, run.end ?? to] as const)
    .sort((a, b) => a[0] - b[0]);
  let cursor = from;
  let longest = 0;
  for (const [start, end] of intervals) {
    if (end < cursor) continue;
    if (start > cursor) longest = Math.max(longest, Math.min(start, to) - cursor);
    cursor = Math.max(cursor, end);
    if (cursor >= to) break;
  }
  return cursor < to ? Math.max(longest, to - cursor) : longest;
}
