/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

/* eslint-disable no-console, @typescript-eslint/no-explicit-any */

import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, writeFileSync } from 'node:fs';
import { cpus, loadavg } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { stringify } from 'yaml';
import { buildRemoteBundle } from './build';
import { discoverRemoteManifests } from './discover';

/**
 * Scenarios for workflow tasks that Task Manager runs in hosts it owns, on one base commit and one
 * machine. One command, ports 9235 (Elasticsearch) and 5635 (Kibana) only:
 *
 *   node scripts/measure_worker_tasks.js --output NEW_DIRECTORY [--scenario 5]
 *
 * Elasticsearch is caller-owned: `node scripts/es snapshot --port 9235 ...`.
 */

type Mode = 'in_process' | 'worker_thread' | 'child_process';

interface Execution {
  tasksPerHost?: number;
  warmHosts?: number;
  maxRunsPerHost?: number;
  maxHeapMb?: number;
}

interface BootOptions extends Execution {
  label: string;
  /** `undefined` boots with `workflowsExecutionEngine.remoteExecution.enabled: false`. */
  mode?: Mode;
}

const es = 'http://127.0.0.1:9235';
const kibana = 'http://127.0.0.1:5635';
const headers = {
  authorization: `Basic ${Buffer.from('elastic:changeme').toString('base64')}`,
  'kbn-xsrf': 'true',
  'content-type': 'application/json',
};

const api = async <T>(path: string, body?: object, method = body ? 'POST' : 'GET'): Promise<T> => {
  const response = await fetch(path.startsWith('http') ? path : `${kibana}${path}`, {
    headers,
    method,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(60_000),
  });
  const text = await response.text();
  assert(response.ok, `${response.status} ${path}: ${text.slice(0, 600)}`);
  return (text ? JSON.parse(text) : {}) as T;
};

const mib = (bytes: number) => +(bytes / 1048576).toFixed(1);
const percentile = (values: number[], q: number): number | null => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return +sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)].toFixed(2);
};
const median = (values: number[]) => percentile(values, 0.5);

/** Every process on the machine: pid, parent pid, resident set in bytes, and its command line. */
const processes = () =>
  execFileSync('ps', ['-A', '-o', 'pid=,ppid=,rss=,command='], { encoding: 'utf8' })
    .split('\n')
    .map((line) => /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line))
    .filter((match): match is RegExpExecArray => match !== null)
    .map(([, pid, ppid, rss, command]) => ({
      pid: Number(pid),
      ppid: Number(ppid),
      rssBytes: Number(rss) * 1024,
      command,
    }));

const hostsOf = (pid: number) =>
  processes().filter((entry) => entry.ppid === pid && entry.command.includes('graph.mjs'));

interface Sample {
  at: number;
  kibanaRss: number;
  hostRss: number;
  hosts: number;
}

/** Samples Kibana's and its child hosts' resident set. A thread's memory is part of Kibana's. */
const sampleMemory = (pid: number, intervalMs = 200) => {
  const samples: Sample[] = [];
  let running = true;
  const take = () => {
    const all = processes();
    const self = all.find((entry) => entry.pid === pid);
    const hosts = all.filter((entry) => entry.ppid === pid && entry.command.includes('graph.mjs'));
    samples.push({
      at: Date.now(),
      kibanaRss: self?.rssBytes ?? 0,
      hostRss: hosts.reduce((total, host) => total + host.rssBytes, 0),
      hosts: hosts.length,
    });
  };
  take();
  const loop = (async () => {
    while (running) {
      await delay(intervalMs);
      take();
    }
  })();
  return {
    samples,
    now: () => {
      take();
      return samples.at(-1)!;
    },
    stop: async () => {
      running = false;
      await loop;
      return samples;
    },
  };
};

/** Polls `/api/status` at a fixed pace. The latency of each request is main's responsiveness. */
const pollStatus = (intervalMs = 15) => {
  const latencies: number[] = [];
  let running = true;
  const loop = (async () => {
    while (running) {
      const started = performance.now();
      try {
        await fetch(`${kibana}/api/status`, { headers, signal: AbortSignal.timeout(120_000) });
        latencies.push(performance.now() - started);
      } catch {
        latencies.push(120_000);
      }
      await delay(Math.max(0, intervalMs - (performance.now() - started)));
    }
  })();
  return {
    stop: async () => {
      running = false;
      await loop;
      return {
        requests: latencies.length,
        p50: percentile(latencies, 0.5),
        p99: percentile(latencies, 0.99),
        max: latencies.length ? +Math.max(...latencies).toFixed(2) : null,
      };
    },
  };
};

const baseConfig = (dataPath: string) => ({
  'server.host': '127.0.0.1',
  'server.port': 5635,
  'server.publicBaseUrl': kibana,
  'elasticsearch.hosts': [es],
  'elasticsearch.username': 'kibana_system',
  'elasticsearch.password': 'changeme',
  'path.data': dataPath,
  'xpack.security.encryptionKey': 'worker-task-local-security-key-0000000',
  'xpack.encryptedSavedObjects.encryptionKey': 'worker-task-local-encrypted-key-00000',
  'xpack.reporting.encryptionKey': 'worker-task-local-reporting-key-000000',
  'telemetry.optIn': false,
  'newsfeed.enabled': false,
  'logging.root.level': 'info',
  'feature_flags.overrides': { 'workflows.kibanaRequest.coreSelfClientEnabled': true },
  'xpack.alertzero.enabled': true,
  'xpack.agenticInvestigations.enabled': true,
  'xpack.proposals.enabled': true,
});

interface Kibana {
  child: ChildProcess;
  pid: number;
  directory: string;
  readyMs: number;
  stop(signal?: NodeJS.Signals): Promise<void>;
}

const boot = async (
  output: string,
  bundleDirectory: string,
  options: BootOptions
): Promise<Kibana> => {
  const directory = join(output, options.label);
  mkdirSync(directory, { recursive: true });
  const configFile = join(directory, 'kibana.yml');
  const tasksPerHost = options.tasksPerHost ?? 1;
  writeFileSync(
    configFile,
    stringify({
      ...baseConfig(join(output, `${options.label}-data`)),
      'workflowsExecutionEngine.remoteExecution.enabled': options.mode !== undefined,
      'xpack.task_manager.task_execution.mode': options.mode ?? 'in_process',
      'xpack.task_manager.task_execution.warm_hosts': options.warmHosts ?? 1,
      'xpack.task_manager.task_execution.max_runs_per_host': options.maxRunsPerHost ?? 1,
      'xpack.task_manager.task_execution.max_heap_mb': options.maxHeapMb ?? 1024,
      'xpack.task_manager.task_execution.tasks_per_host': {
        'workflow:run': tasksPerHost,
        'workflow:resume': tasksPerHost,
      },
    })
  );
  const log = openSync(join(directory, 'kibana.log'), 'a');
  const started = Date.now();
  const child = spawn(
    process.execPath,
    ['scripts/kibana', '--no-base-path', '--no-watch', '--config', configFile],
    {
      env: {
        ...process.env,
        KBN_REMOTE_BUNDLE_DIR: bundleDirectory,
        KBN_REMOTE_ENABLE_TEST_STEPS: '1',
        KBN_RUNNER_ES_NODE: es,
        KBN_RUNNER_INTERNAL_HEADERS: JSON.stringify({
          authorization: `Basic ${Buffer.from('kibana_system:changeme').toString('base64')}`,
        }),
      },
      stdio: ['ignore', log, log],
    }
  );
  closeSync(log);
  assert(child.pid);
  for (let attempt = 0; attempt < 300; attempt++) {
    assert(child.exitCode === null && child.signalCode === null, `Kibana exited: ${directory}`);
    try {
      const status = await api<{ status: { overall: { level: string } } }>('/api/status');
      if (status.status.overall.level === 'available') break;
    } catch {
      /* not listening yet */
    }
    await delay(1000);
  }
  const pid = child.pid;
  return {
    child,
    pid,
    directory,
    readyMs: Date.now() - started,
    stop: async (signal: NodeJS.Signals = 'SIGTERM') => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill(signal);
      for (let attempt = 0; attempt < 160; attempt++) {
        if (child.exitCode !== null || child.signalCode !== null) return;
        await delay(250);
      }
      child.kill('SIGKILL');
      await delay(500);
    },
  };
};

// ---------------------------------------------------------------------------------------------
// Workflows

const bench = (name: string, input: Record<string, unknown>) => ({
  name,
  type: 'test.bench',
  with: input,
});
const noop = (name = 'noop') => ({ name, type: 'data.set', with: { value: 1 } });
const workflowYaml = (name: string, steps: object[]) =>
  stringify({
    version: '1',
    name,
    enabled: true,
    triggers: [{ type: 'manual' }],
    steps,
  });

const install = async (id: string, steps: object[]) => {
  try {
    await api('/api/workflows/workflow', { id, yaml: workflowYaml(id, steps) });
  } catch (error) {
    // Kibana is booted more than once per scenario against one Elasticsearch; same id, same steps.
    if (!String(error).includes('already exists')) throw error;
  }
  return id;
};

const start = async (workflowId: string) => {
  const t0 = performance.now();
  const { workflowExecutionId } = await api<{ workflowExecutionId: string }>(
    `/api/workflows/workflow/${workflowId}/run`,
    { inputs: {} }
  );
  return { executionId: workflowExecutionId, t0, submitMs: performance.now() - t0 };
};

interface ExecutionDoc {
  status: string;
  startedAt?: string;
  finishedAt?: string;
  duration?: number;
  error?: { type?: string; message?: string };
}

const execution = async (executionId: string): Promise<ExecutionDoc | undefined> => {
  const result = await api<{ hits: { hits: Array<{ _source: ExecutionDoc }> } }>(
    `${es}/.workflows-executions*/_search`,
    { query: { ids: { values: [executionId] } } }
  );
  return result.hits.hits[0]?._source;
};

const FINAL = ['completed', 'failed', 'cancelled', 'timed_out', 'skipped'];

const waitFinal = async (executionId: string, timeoutMs: number) => {
  const started = performance.now();
  for (;;) {
    const doc = await execution(executionId);
    if (doc && FINAL.includes(doc.status)) return { doc, waitedMs: performance.now() - started };
    if (performance.now() - started > timeoutMs)
      return { doc: doc ?? { status: 'missing' }, waitedMs: performance.now() - started };
    await delay(100);
  }
};

const runToEnd = async (workflowId: string, timeoutMs = 120_000) => {
  const run = await start(workflowId);
  const { doc } = await waitFinal(run.executionId, timeoutMs);
  return { ...run, doc, wallMs: performance.now() - run.t0 };
};

/**
 * How long after the execution started its first step started. The execution starts on main, so
 * this is what getting the run into its host and the engine loop going cost.
 */
const firstStepMs = async (executionId: string, startedAt?: string) => {
  await api(`${es}/.workflows-step-executions*/_refresh`, undefined, 'POST').catch(() => undefined);
  const steps = await api<{ hits: { hits: Array<{ _source: { startedAt?: string } }> } }>(
    `${es}/.workflows-step-executions*/_search`,
    { size: 50, query: { term: { workflowRunId: executionId } } }
  );
  const starts = steps.hits.hits
    .map((hit) => Date.parse(hit._source.startedAt ?? ''))
    .filter(Number.isFinite);
  if (!starts.length || !startedAt) return null;
  return Math.min(...starts) - Date.parse(startedAt);
};

/** The `task-run` or `task-cancel` event a run left in the event log. Events are written in batches. */
const taskEvents = async (
  executionId: string,
  action: 'task-run' | 'task-cancel',
  attempts = 30
) => {
  for (let attempt = 0; attempt < attempts; attempt++) {
    await api(`${es}/.kibana-event-log-*/_refresh`, undefined, 'POST').catch(() => undefined);
    const result = await api<{ hits: { hits: Array<{ _source: any }> } }>(
      `${es}/.kibana-event-log-*/_search`,
      {
        size: 20,
        sort: [{ '@timestamp': 'asc' }],
        query: {
          bool: {
            filter: [
              { term: { 'event.action': action } },
              // The task id, not a field the run stamps: a killed or cancelled run stamps none.
              { term: { 'kibana.task.id': `workflow:${executionId}:manual` } },
            ],
          },
        },
      }
    ).catch(() => ({ hits: { hits: [] } }));
    if (result.hits.hits.length) return result.hits.hits.map((hit) => hit._source);
    await delay(1000);
  }
  return [];
};

const workerFields = (event: any) => event?.kibana?.task?.data?.worker;

/**
 * Updates the `workflow:run` task of one execution. Its id is `task:workflow:<execution>:<source>`.
 * `_update_by_query` does not reach the task index, so the document is found and updated by id.
 */
const updateTask = async (executionId: string, task: Record<string, unknown>) => {
  const found = await api<{ hits: { hits: Array<{ _id: string; _index: string }> } }>(
    `${es}/.kibana_task_manager*/_search`,
    { size: 1000, _source: false, query: { match_all: {} } }
  );
  const hit = found.hits.hits.find(({ _id }) => _id.includes(executionId));
  if (!hit) {
    console.log(`no task document carries ${executionId}`);
    return 0;
  }
  // The task index is a restricted system index: only Kibana's own user may write to it.
  const response = await fetch(
    `${es}/${hit._index}/_update/${encodeURIComponent(hit._id)}?refresh=true`,
    {
      method: 'POST',
      headers: {
        ...headers,
        authorization: `Basic ${Buffer.from('kibana_system:changeme').toString('base64')}`,
      },
      body: JSON.stringify({ doc: { task } }),
    }
  );
  assert(
    response.ok,
    `task update failed: ${response.status} ${(await response.text()).slice(0, 300)}`
  );
  return 1;
};

/** Makes Task Manager believe another node claimed the task, so it cancels the run it is running. */
const triggerTaskManagerCancel = (executionId: string) =>
  updateTask(executionId, { ownerId: 'another-node' });

/** Brings the task's retry time forward, so the interrupted run is reclaimed without a 5 minute wait. */
const makeTaskDue = (executionId: string) =>
  updateTask(executionId, {
    retryAt: '2020-01-01T00:00:00.000Z',
    runAt: '2020-01-01T00:00:00.000Z',
    status: 'idle',
    ownerId: null,
  });

const waitUntil = async (condition: () => boolean | Promise<boolean>, timeoutMs: number) => {
  const started = performance.now();
  while (!(await condition())) {
    if (performance.now() - started > timeoutMs) return null;
    await delay(100);
  }
  return performance.now() - started;
};

// ---------------------------------------------------------------------------------------------
// Scenarios

type Scenario = (ctx: Context) => Promise<Record<string, unknown>>;

interface Context {
  output: string;
  bundleDirectory: string;
  boot(options: BootOptions): Promise<Kibana>;
}

const MODES: Array<'worker_thread' | 'child_process'> = ['worker_thread', 'child_process'];

/** 2. Start time: no warm host, a fresh warm host and a reused host, per mode. */
const scenario2: Scenario = async (ctx) => {
  const rows: Record<string, unknown> = {};
  const trivial = (id: string) => install(id, [noop()]);
  {
    const k = await ctx.boot({ label: 's2-flag-off' });
    const id = await trivial('s2-off');
    await runToEnd(id);
    const runs = [];
    const firsts: number[] = [];
    for (let i = 0; i < 5; i++) {
      const run = await runToEnd(id);
      runs.push(run.wallMs);
      firsts.push((await firstStepMs(run.executionId, run.doc.startedAt)) ?? -1);
    }
    rows['flag off, on main'] = {
      wallMs: median(runs),
      firstStepAfterStartMs: median(firsts),
      runs: runs.map((n) => +n.toFixed(0)),
    };
    await k.stop();
  }
  for (const mode of ['in_process', ...MODES] as Mode[]) {
    {
      const k = await ctx.boot({ label: `s2-${mode}-cold`, mode, warmHosts: 0, maxRunsPerHost: 1 });
      const id = await trivial('s2-cold');
      await runToEnd(id);
      const walls: number[] = [];
      const spawns: number[] = [];
      const firsts: number[] = [];
      for (let i = 0; i < 5; i++) {
        const run = await runToEnd(id);
        walls.push(run.wallMs);
        firsts.push((await firstStepMs(run.executionId, run.doc.startedAt)) ?? -1);
        const [event] = await taskEvents(run.executionId, 'task-run');
        if (workerFields(event)?.host_origin === 'cold' || mode === 'in_process')
          spawns.push(workerFields(event)?.host_spawn_ms ?? 0);
      }
      rows[`${mode}, no warm host`] = {
        wallMs: median(walls),
        firstStepAfterStartMs: median(firsts),
        hostSpawnMs: median(spawns),
        runs: walls.map((n) => +n.toFixed(0)),
      };
      await k.stop();
    }
    if (mode === 'in_process') continue;
    {
      const k = await ctx.boot({
        label: `s2-${mode}-warm`,
        mode,
        warmHosts: 1,
        maxRunsPerHost: 100,
      });
      const id = await trivial('s2-warm');
      await delay(8000);
      const first = await runToEnd(id);
      const [firstEvent] = await taskEvents(first.executionId, 'task-run');
      const firstStep = await firstStepMs(first.executionId, first.doc.startedAt);
      const reused: number[] = [];
      const reusedFirst: number[] = [];
      const origins: string[] = [];
      for (let i = 0; i < 5; i++) {
        const run = await runToEnd(id);
        const [event] = await taskEvents(run.executionId, 'task-run');
        assert(workerFields(event), 'no worker fields');
        origins.push(workerFields(event).host_origin);
        reused.push(run.wallMs);
        reusedFirst.push((await firstStepMs(run.executionId, run.doc.startedAt)) ?? -1);
      }
      rows[`${mode}, fresh warm host`] = {
        wallMs: +first.wallMs.toFixed(0),
        firstStepAfterStartMs: firstStep,
        hostOrigin: workerFields(firstEvent)?.host_origin,
      };
      rows[`${mode}, reused host (max_runs_per_host 100)`] = {
        wallMs: median(reused),
        firstStepAfterStartMs: median(reusedFirst),
        hostOrigins: origins,
        runs: reused.map((n) => +n.toFixed(0)),
      };
      await k.stop();
    }
  }
  return rows;
};

/** 4 and 9. Memory at idle, peak and settled, and the usage on the event, per mode and host policy. */
const scenario4: Scenario = async (ctx) => {
  const rows: Record<string, unknown> = {};
  for (const mode of MODES) {
    for (const policy of ['fresh host per run', 'reused host'] as const) {
      const k = await ctx.boot({
        label: `s4-${mode}-${policy.startsWith('fresh') ? 'fresh' : 'reused'}`,
        mode,
        warmHosts: 1,
        maxRunsPerHost: policy === 'reused host' ? 100 : 1,
      });
      const light = await install('s4-light', [noop()]);
      const heavy = await install('s4-heavy', [
        bench('burn', { op: 'spin', durationMs: 2000 }),
        bench('hold', { op: 'alloc', sizeMb: 40, holdMs: 2000 }),
      ]);
      await delay(10_000);
      const sampler = sampleMemory(k.pid);
      const idle = sampler.now();
      const events: any[] = [];
      for (const id of [light, heavy, heavy, heavy]) {
        const run = await runToEnd(id);
        const [event] = await taskEvents(run.executionId, 'task-run');
        events.push({ workflow: id, status: run.doc.status, worker: workerFields(event) });
      }
      await delay(6000);
      const settled = sampler.now();
      const samples = await sampler.stop();
      const peak = samples.reduce((best, s) =>
        s.kibanaRss + s.hostRss > best.kibanaRss + best.hostRss ? s : best
      );
      rows[`${mode}, ${policy}`] = {
        idleMiB: { kibana: mib(idle.kibanaRss), hosts: mib(idle.hostRss), hostCount: idle.hosts },
        peakMiB: { kibana: mib(peak.kibanaRss), hosts: mib(peak.hostRss), hostCount: peak.hosts },
        settledMiB: {
          kibana: mib(settled.kibanaRss),
          hosts: mib(settled.hostRss),
          hostCount: settled.hosts,
        },
        events,
      };
      await k.stop();
    }
  }
  return rows;
};

/** 5. A CPU-bound step while `/api/status` is polled every 15 ms. */
const scenario5: Scenario = async (ctx) => {
  const rows: Record<string, unknown> = {};
  for (const mode of [undefined, 'in_process', ...MODES] as Array<Mode | undefined>) {
    const k = await ctx.boot({ label: `s5-${mode ?? 'flag-off'}`, mode, warmHosts: 1 });
    try {
      const id = await install('s5-spin', [bench('spin', { op: 'spin', durationMs: 8000 })]);
      await delay(8000);
      const idlePoll = pollStatus();
      await delay(4000);
      const idle = await idlePoll.stop();
      const poll = pollStatus();
      const run = await runToEnd(id, 90_000);
      const during = await poll.stop();
      rows[`${mode ?? 'flag off'}`] = {
        idle,
        during,
        status: run.doc.status,
        wallMs: Math.round(run.wallMs),
      };
    } catch (error) {
      rows[`${mode ?? 'flag off'}`] = { error: String(error).slice(0, 300) };
    } finally {
      await k.stop();
    }
  }
  return rows;
};

/** 6. Task Manager cancels a run in a CPU-bound step. */
const scenario6: Scenario = async (ctx) => {
  const rows: Record<string, unknown> = {};
  for (const mode of MODES) {
    const k = await ctx.boot({ label: `s6-${mode}`, mode, warmHosts: 0, maxRunsPerHost: 1 });
    const spin = await install('s6-spin', [bench('spin', { op: 'spin', durationMs: 600_000 })]);
    const light = await install('s6-light', [noop()]);
    const run = await start(spin);
    await delay(6000);
    const hostsBefore = mode === 'child_process' ? hostsOf(k.pid).map((h) => h.pid) : [];
    const triggered = await triggerTaskManagerCancel(run.executionId);
    const cancelledAfterMs = await waitUntil(async () => {
      const events = await taskEvents(run.executionId, 'task-cancel', 1).catch(() => []);
      return events.length > 0;
    }, 180_000);
    const hostsGoneMs =
      mode === 'child_process' ? await waitUntil(() => hostsOf(k.pid).length === 0, 30_000) : null;
    const runEvents = await taskEvents(run.executionId, 'task-run');
    const cancelEvents = await taskEvents(run.executionId, 'task-cancel');
    // The task is not rescheduled until it is due; bring it forward so the next attempt recovers it.
    await makeTaskDue(run.executionId);
    const recovered = await waitFinal(run.executionId, 120_000);
    const next = await runToEnd(light);
    const [nextEvent] = await taskEvents(next.executionId, 'task-run');
    rows[mode] = {
      reclaimTriggered: triggered,
      cancelEventAfterMs: cancelledAfterMs === null ? null : Math.round(cancelledAfterMs),
      hostProcessesBefore: hostsBefore.length,
      hostProcessesGoneAfterMs: hostsGoneMs === null ? null : Math.round(hostsGoneMs),
      cancelEventWorker: workerFields(cancelEvents[0]),
      taskRunEventWorker: workerFields(runEvents[0]),
      taskRunReason: runEvents[0]?.event?.reason,
      executionAfterRecovery: recovered.doc,
      nextRun: { status: next.doc.status, worker: workerFields(nextEvent) },
    };
    await k.stop();
  }
  return rows;
};

/** 7. A step that allocates past `max_heap_mb`. */
const scenario7: Scenario = async (ctx) => {
  const rows: Record<string, unknown> = {};
  for (const mode of MODES) {
    const k = await ctx.boot({ label: `s7-${mode}`, mode, warmHosts: 0, maxHeapMb: 128 });
    const hog = await install('s7-hog', [bench('hog', { op: 'alloc', sizeMb: 600, holdMs: 1000 })]);
    const neighbour = await install('s7-neighbour', [
      bench('quiet', { op: 'alloc', sizeMb: 10, holdMs: 6000 }),
    ]);
    const neighbourRun = await start(neighbour);
    await delay(1500);
    const hogRun = await start(hog);
    const hogDone = await waitFinal(hogRun.executionId, 60_000);
    const neighbourDone = await waitFinal(neighbourRun.executionId, 60_000);
    const hogEvents = await taskEvents(hogRun.executionId, 'task-run');
    const status = await api<{ status: { overall: { level: string } } }>('/api/status');
    rows[mode] = {
      hogExecution: hogDone.doc,
      hogTaskRunEvents: hogEvents.map((event) => ({
        outcome: event.event?.outcome,
        message: event.error?.message,
        worker: workerFields(event),
      })),
      neighbourStatus: neighbourDone.doc.status,
      kibanaStatus: status.status.overall.level,
      kibanaAlive: k.child.exitCode === null,
    };
    await k.stop();
  }
  return rows;
};

/** 8. Restart Kibana mid-run. */
const scenario8: Scenario = async (ctx) => {
  const rows: Record<string, unknown> = {};
  for (const mode of MODES) {
    const label = `s8-${mode}`;
    const opts: BootOptions = { label, mode, warmHosts: 1, maxRunsPerHost: 1 };
    const k = await ctx.boot(opts);
    const slow = await install('s8-slow', [
      bench('hold', { op: 'alloc', sizeMb: 20, holdMs: 120_000 }),
    ]);
    const run = await start(slow);
    await delay(8000);
    const before = mode === 'child_process' ? hostsOf(k.pid).length : 0;
    const killedAt = performance.now();
    await k.stop('SIGKILL');
    // A host must not outlive Kibana. Look for any graph.mjs that was parented by it.
    const orphansMs = await waitUntil(
      () => !processes().some((entry) => entry.command.includes('graph.mjs')),
      15_000
    );
    const orphans = processes().filter((entry) => entry.command.includes('graph.mjs')).length;
    const k2 = await ctx.boot({ ...opts, label: `${label}-restarted` });
    await makeTaskDue(run.executionId);
    const recovered = await waitFinal(run.executionId, 180_000);
    rows[mode] = {
      hostProcessesBeforeKill: before,
      hostProcessesGoneAfterMs: orphansMs === null ? null : Math.round(orphansMs),
      orphanHostProcesses: orphans,
      sinceKillMs: Math.round(performance.now() - killedAt),
      executionAfterRestart: recovered.doc,
    };
    await k2.stop();
  }
  return rows;
};

/** 10. Ten concurrent runs with one task per host and with ten, per mode. */
const scenario10: Scenario = async (ctx) => {
  const rows: Record<string, unknown> = {};
  for (const mode of MODES) {
    for (const perHost of [1, 10]) {
      const k = await ctx.boot({
        label: `s10-${mode}-${perHost}`,
        mode,
        warmHosts: 1,
        maxRunsPerHost: 100,
        tasksPerHost: perHost,
      });
      const ids = await Promise.all(
        Array.from({ length: 10 }, (_, i) =>
          install(`s10-${i}`, [bench('hold', { op: 'alloc', sizeMb: 30, holdMs: 5000 })])
        )
      );
      await delay(8000);
      const sampler = sampleMemory(k.pid);
      const idle = sampler.now();
      const poll = pollStatus();
      const started = performance.now();
      const runs = await Promise.all(ids.map((id) => runToEnd(id, 180_000)));
      const batchMs = performance.now() - started;
      const status = await poll.stop();
      await delay(5000);
      const settled = sampler.now();
      const samples = await sampler.stop();
      const peak = samples.reduce((best, s) =>
        s.kibanaRss + s.hostRss > best.kibanaRss + best.hostRss ? s : best
      );
      rows[`${mode}, ${perHost} per host`] = {
        completed: runs.filter((run) => run.doc.status === 'completed').length,
        batchWallMs: Math.round(batchMs),
        perRunWallMs: {
          median: median(runs.map((run) => run.wallMs)),
          max: Math.max(...runs.map((run) => Math.round(run.wallMs))),
        },
        peakHostCount: Math.max(...samples.map((s) => s.hosts)),
        idleTotalMiB: mib(idle.kibanaRss + idle.hostRss),
        peakTotalMiB: mib(peak.kibanaRss + peak.hostRss),
        peakKibanaMiB: mib(peak.kibanaRss),
        peakHostsMiB: mib(peak.hostRss),
        settledTotalMiB: mib(settled.kibanaRss + settled.hostRss),
        statusP99Ms: status.p99,
      };
      await k.stop();
    }
  }
  return rows;
};

/** 11. Ten tasks on one host: one burns CPU while nine others run. */
const scenario11: Scenario = async (ctx) => {
  const rows: Record<string, unknown> = {};
  for (const mode of MODES) {
    const k = await ctx.boot({
      label: `s11-${mode}`,
      mode,
      warmHosts: 1,
      maxRunsPerHost: 100,
      tasksPerHost: 10,
    });
    const quiet = await Promise.all(
      Array.from({ length: 9 }, (_, i) =>
        install(`s11-quiet-${i}`, [bench('hold', { op: 'alloc', sizeMb: 10, holdMs: 4000 })])
      )
    );
    const spinner = await install('s11-spin', [bench('spin', { op: 'spin', durationMs: 20_000 })]);
    await delay(8000);
    const control = await Promise.all(quiet.map((id) => runToEnd(id, 120_000)));
    const spinRun = await start(spinner);
    await delay(1500);
    const neighbours = await Promise.all(quiet.map((id) => runToEnd(id, 180_000)));
    const spinnerInterim = await execution(spinRun.executionId);
    const spinnerFinal = await waitFinal(spinRun.executionId, 60_000);
    // Phase 2: Task Manager cancels a busy run that shares its host. With other runs on the host
    // only `cancelTask` is available, and a synchronous loop never reaches the engine's next check.
    // Run alone on its host, the run would be killed instead.
    const holders = await Promise.all(
      [0, 1, 2].map((i) =>
        install(`s11-hold-${i}`, [bench('hold', { op: 'alloc', sizeMb: 5, holdMs: 100_000 })])
      )
    );
    const held = await Promise.all(holders.map((id) => start(id)));
    await delay(5000);
    const long = await install('s11-spin-long', [
      bench('spin', { op: 'spin', durationMs: 90_000 }),
    ]);
    const longRun = await start(long);
    await delay(3000);
    await triggerTaskManagerCancel(longRun.executionId);
    const cancelAt = performance.now();
    await delay(75_000);
    const afterCancel = await execution(longRun.executionId);
    const holdersMidway = await Promise.all(held.map((run) => execution(run.executionId)));
    const longFinal = await waitFinal(longRun.executionId, 90_000);
    const holdersFinal = await Promise.all(held.map((run) => waitFinal(run.executionId, 120_000)));
    rows[mode] = {
      neighboursAloneMedianMs: median(control.map((run) => run.wallMs)),
      neighboursWithSpinnerMedianMs: median(neighbours.map((run) => run.wallMs)),
      neighboursWithSpinnerMaxMs: Math.max(...neighbours.map((run) => Math.round(run.wallMs))),
      neighbourStatuses: neighbours.map((run) => run.doc.status),
      busyRunStatusWhileNeighboursRan: spinnerInterim?.status,
      busyRunFinal: spinnerFinal.doc.status,
      cancelOfBusySharedRun: {
        spinMs: 90_000,
        statusAbout75sAfterCancelRequest: afterCancel?.status,
        neighbourStatusesAbout75s: holdersMidway.map((doc) => doc?.status),
        finalStatus: longFinal.doc.status,
        neighbourFinalStatuses: holdersFinal.map((run) => run.doc.status),
        endedAfterCancelRequestMs: Math.round(performance.now() - cancelAt),
      },
    };
    await k.stop();
  }
  return rows;
};

/** 12. In `in_process` mode, Task Manager cancels a run. */
const scenario12: Scenario = async (ctx) => {
  const k = await ctx.boot({ label: 's12-in_process', mode: 'in_process' });
  const steps = Array.from({ length: 40 }, (_, i) =>
    bench(`hold-${i}`, { op: 'alloc', sizeMb: 1, holdMs: 5000 })
  );
  const id = await install('s12-steps', steps);
  const run = await start(id);
  await delay(4000);
  // Task Manager notices the reclaim at its next retry-at update, up to a minute later.
  const triggered = await triggerTaskManagerCancel(run.executionId);
  const cancelEventAfterMs = await waitUntil(async () => {
    const events = await taskEvents(run.executionId, 'task-cancel', 1).catch(() => []);
    return events.length > 0;
  }, 180_000);
  const final = await waitFinal(run.executionId, 120_000);
  const runEvents = await taskEvents(run.executionId, 'task-run');
  const result = {
    reclaimTriggered: triggered,
    cancelEventAfterMs: cancelEventAfterMs === null ? null : Math.round(cancelEventAfterMs),
    execution: final.doc,
    executionEndedAfterMs: Math.round(final.waitedMs),
    taskRunReason: runEvents[0]?.event?.reason,
    taskRunWorker: workerFields(runEvents[0]),
  };
  await k.stop();
  return result;
};

const scenarios: Record<string, Scenario> = {
  '2': scenario2,
  '4': scenario4,
  '5': scenario5,
  '6': scenario6,
  '7': scenario7,
  '8': scenario8,
  '10': scenario10,
  '11': scenario11,
  '12': scenario12,
};

export const runWorkerTaskScenarios = async (): Promise<void> => {
  const args = process.argv.slice(2);
  const option = (name: string) => args[args.indexOf(name) + 1];
  assert(args.includes('--output'), 'Required: --output NEW_OR_RESUMED_DIRECTORY');
  const output = resolve(option('--output'));
  const selected = args.includes('--scenario')
    ? option('--scenario').split(',')
    : Object.keys(scenarios);
  mkdirSync(output, { recursive: true });
  await api(`${es}/_cluster/health`);
  const bundleDirectory = join(output, 'bundles');
  if (!existsSync(join(bundleDirectory, 'workflows', 'graph.mjs'))) {
    await buildRemoteBundle({
      manifests: discoverRemoteManifests(process.cwd()),
      graph: {
        id: 'workflows',
        root: 'workflows.taskRoot',
        dependencies: ['workflows.stepCatalog'],
        contributions: ['workflows.step', 'workflows.connector', 'core.savedObjects.types'],
      },
      sourceDigestKinds: ['core.savedObjects.types'],
      outdir: join(bundleDirectory, 'workflows'),
      reportingCeilingBytes: 14_000_000,
    });
  }
  const booted: Kibana[] = [];
  const ctx: Context = {
    output,
    bundleDirectory,
    boot: async (options) => {
      const instance = await boot(output, bundleDirectory, options);
      booted.push(instance);
      return instance;
    },
  };
  for (const name of selected) {
    const scenario = scenarios[name];
    assert(scenario, `Unknown scenario ${name}`);
    console.log(
      `scenario ${name} starting; load ${loadavg()
        .map((n) => n.toFixed(2))
        .join(' ')}`
    );
    const started = Date.now();
    try {
      const result = await scenario(ctx);
      writeFileSync(
        join(output, `scenario-${name}.json`),
        JSON.stringify(
          {
            scenario: name,
            cpuCount: cpus().length,
            loadavg: loadavg(),
            tookMs: Date.now() - started,
            result,
          },
          null,
          2
        )
      );
      console.log(`scenario ${name} done in ${Math.round((Date.now() - started) / 1000)}s`);
    } catch (error) {
      writeFileSync(
        join(output, `scenario-${name}.error.txt`),
        String((error as Error).stack ?? error)
      );
      console.log(`scenario ${name} FAILED: ${String(error).slice(0, 300)}`);
    } finally {
      // A failed scenario must not leave Kibana, or its hosts, running.
      await Promise.all(booted.splice(0).map((instance) => instance.stop('SIGKILL')));
    }
  }
};
