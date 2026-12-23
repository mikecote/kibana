/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

/* eslint-disable max-classes-per-file */

import { v4 as uuidV4 } from 'uuid';
import type { ElasticsearchClient } from '@kbn/core/server';
import type { ConcreteTaskInstance, TaskConcurrency } from '../../task';
import { TaskCost, TaskStatus } from '../../task';
import type { TaskDefinitionRegistry } from '../../task_type_dictionary';

export const BENCH_TASK_TYPE_PREFIX = 'bench:';

export interface RunRecord {
  id: string;
  taskType: string;
  group?: string;
  key?: string;
  start: number;
  end?: number;
  batched: boolean;
}

/**
 * What the synthetic tasks report about their runs. Every node of a benchmark lives in this
 * process, so one recorder sees the whole cluster.
 */
export class BenchRecorder {
  public runs: RunRecord[] = [];
  private running = new Map<string, number>();
  private limits = new Map<string, number>();
  private lastChange = new Map<string, number>();
  public readonly maxRunning = new Map<string, number>();
  public readonly timeAboveLimitMs = new Map<string, number>();
  public totalRunning = 0;
  // Runs going on per concurrency key: a batch is one run, however many tasks it has
  private runsNow = new Map<string, number>();
  public readonly maxRuns = new Map<string, number>();
  public batchSizes: number[] = [];

  public reset() {
    this.runs = [];
    this.runsNow.clear();
    this.maxRuns.clear();
    this.batchSizes = [];
    this.running.clear();
    this.limits.clear();
    this.lastChange.clear();
    this.maxRunning.clear();
    this.timeAboveLimitMs.clear();
    this.totalRunning = 0;
  }

  public setLimit(key: string, limit: number) {
    this.limits.set(key, limit);
  }

  private account(key: string, delta: number) {
    const now = Date.now();
    const current = this.running.get(key) ?? 0;
    const limit = this.limits.get(key);
    const since = this.lastChange.get(key) ?? now;
    if (limit !== undefined && current > limit) {
      this.timeAboveLimitMs.set(key, (this.timeAboveLimitMs.get(key) ?? 0) + (now - since));
    }
    const next = current + delta;
    this.running.set(key, next);
    this.lastChange.set(key, now);
    this.maxRunning.set(key, Math.max(this.maxRunning.get(key) ?? 0, next));
  }

  public started(task: ConcreteTaskInstanceLike, batched: boolean): RunRecord {
    const record: RunRecord = {
      id: task.id,
      taskType: task.taskType,
      group: task.fairnessKey,
      key: task.concurrency?.key,
      start: Date.now(),
      batched,
    };
    this.runs.push(record);
    this.totalRunning++;
    this.maxRunning.set('*', Math.max(this.maxRunning.get('*') ?? 0, this.totalRunning));
    if (record.key) this.account(record.key, 1);
    return record;
  }

  public runStarted(key: string | undefined, batchSize?: number) {
    if (batchSize != null) this.batchSizes.push(batchSize);
    if (!key) return;
    const now = (this.runsNow.get(key) ?? 0) + 1;
    this.runsNow.set(key, now);
    this.maxRuns.set(key, Math.max(this.maxRuns.get(key) ?? 0, now));
  }

  public runEnded(key: string | undefined) {
    if (key) this.runsNow.set(key, (this.runsNow.get(key) ?? 1) - 1);
  }

  public ended(record: RunRecord) {
    record.end = Date.now();
    this.totalRunning--;
    if (record.key) this.account(record.key, -1);
  }
}

type ConcreteTaskInstanceLike = Pick<
  ConcreteTaskInstance,
  'id' | 'taskType' | 'fairnessKey' | 'concurrency' | 'params'
>;

export const benchRecorder = new BenchRecorder();

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const durationOf = (task: ConcreteTaskInstanceLike) =>
  Number((task.params as { durationMs?: number }).durationMs ?? 0);

/**
 * Task types that only sleep for `params.durationMs`, and tell the recorder.
 */
export function benchTaskDefinitions(): TaskDefinitionRegistry {
  const single = (type: string) => ({
    title: type,
    createTaskRunner: ({ taskInstance }: { taskInstance: ConcreteTaskInstanceLike }) => ({
      async run() {
        const key = taskInstance.concurrency?.key;
        benchRecorder.runStarted(key);
        const record = benchRecorder.started(taskInstance, false);
        await sleep(durationOf(taskInstance));
        benchRecorder.ended(record);
        benchRecorder.runEnded(key);
        return { state: {} };
      },
    }),
  });

  const batch = {
    ...single(`${BENCH_TASK_TYPE_PREFIX}batch`),
    cost: TaskCost.Tiny,
    batch: { maxSize: 25, cost: TaskCost.Normal },
    createBatchTaskRunner: ({
      tasks,
    }: {
      tasks: Array<{ taskInstance: ConcreteTaskInstanceLike }>;
    }) => ({
      async run() {
        const key = tasks[0]?.taskInstance.concurrency?.key;
        benchRecorder.runStarted(key, tasks.length);
        const records = tasks.map(({ taskInstance }) => benchRecorder.started(taskInstance, true));
        // a batch does its work in one go
        await sleep(Math.max(...tasks.map(({ taskInstance }) => durationOf(taskInstance))));
        records.forEach((record) => benchRecorder.ended(record));
        benchRecorder.runEnded(key);
        return Object.fromEntries(
          tasks.map(({ taskInstance }) => [taskInstance.id, { state: {} }])
        );
      },
    }),
  };

  return {
    [`${BENCH_TASK_TYPE_PREFIX}a`]: single(`${BENCH_TASK_TYPE_PREFIX}a`),
    [`${BENCH_TASK_TYPE_PREFIX}b`]: single(`${BENCH_TASK_TYPE_PREFIX}b`),
    [`${BENCH_TASK_TYPE_PREFIX}c`]: single(`${BENCH_TASK_TYPE_PREFIX}c`),
    [`${BENCH_TASK_TYPE_PREFIX}keyed`]: single(`${BENCH_TASK_TYPE_PREFIX}keyed`),
    // one task type for many tenants, told apart by their fairnessKey
    [`${BENCH_TASK_TYPE_PREFIX}tenant`]: single(`${BENCH_TASK_TYPE_PREFIX}tenant`),
    // the same task type, without the ability to run in batches
    [`${BENCH_TASK_TYPE_PREFIX}nobatch`]: {
      ...single(`${BENCH_TASK_TYPE_PREFIX}nobatch`),
      cost: TaskCost.Tiny,
    },
    [`${BENCH_TASK_TYPE_PREFIX}batch`]: batch,
  } as TaskDefinitionRegistry;
}

export function benchTasks({
  type,
  count,
  durationMs = 0,
  priority,
  fairnessKey,
  concurrency,
  runAt = new Date(Date.now() - 1000),
}: {
  type: string;
  count: number;
  durationMs?: number;
  priority?: number;
  fairnessKey?: string;
  concurrency?: TaskConcurrency;
  runAt?: Date;
}): ConcreteTaskInstance[] {
  return Array.from({ length: count }, () => ({
    id: uuidV4(),
    taskType: `${BENCH_TASK_TYPE_PREFIX}${type}`,
    params: { durationMs },
    state: {},
    runAt,
    scheduledAt: runAt,
    attempts: 0,
    status: TaskStatus.Idle,
    startedAt: null,
    retryAt: null,
    ownerId: null,
    enabled: true,
    scope: [],
    traceparent: '',
    ...(priority != null ? { priority } : {}),
    ...(fairnessKey ? { fairnessKey } : {}),
    ...(concurrency ? { concurrency } : {}),
  })) as unknown as ConcreteTaskInstance[];
}

export async function clearBenchTasks(esClient: ElasticsearchClient) {
  await esClient.deleteByQuery({
    index: '.kibana_task_manager',
    query: { prefix: { 'task.taskType': BENCH_TASK_TYPE_PREFIX } },
    refresh: true,
    conflicts: 'proceed',
    wait_for_completion: true,
  });
}

export async function countBenchTasks(esClient: ElasticsearchClient): Promise<number> {
  const { count } = await esClient.count({
    index: '.kibana_task_manager',
    query: { prefix: { 'task.taskType': BENCH_TASK_TYPE_PREFIX } },
  });
  return count;
}

export type RequestCounts = Record<string, number>;

/**
 * Counts what a node sends to Elasticsearch, by API, from the client's own diagnostics.
 * `searches` is the number of searches inside msearch requests, `took` what Elasticsearch
 * spent on them.
 */
export class EsRequestTracker {
  public counts: RequestCounts = {};
  private listeners: Array<() => void> = [];

  public track(esClient: ElasticsearchClient) {
    const client = esClient as unknown as {
      diagnostic: {
        on: (event: string, cb: (err: Error | null, result: unknown) => void) => void;
        off: (event: string, cb: (err: Error | null, result: unknown) => void) => void;
      };
    };
    const onResponse = (_err: Error | null, result: unknown) => {
      const { meta, body } = (result ?? {}) as {
        meta?: { request?: { params?: { path?: string; method?: string; body?: unknown } } };
        body?: { took?: number };
      };
      const params = meta?.request?.params;
      const path = params?.path ?? '';
      const api = classify(path, params?.method);
      this.counts[api] = (this.counts[api] ?? 0) + 1;
      if (api === 'msearch') {
        const payload = typeof params?.body === 'string' ? params.body : '';
        const searches = payload.split('\n').filter(Boolean).length / 2;
        this.counts.searches = (this.counts.searches ?? 0) + searches;
        this.counts.took = (this.counts.took ?? 0) + (body?.took ?? 0);
      }
    };
    client.diagnostic.on('response', onResponse);
    this.listeners.push(() => client.diagnostic.off('response', onResponse));
  }

  public reset() {
    this.counts = {};
  }

  public snapshot(): RequestCounts {
    return { ...this.counts };
  }

  public stop() {
    this.listeners.forEach((off) => off());
    this.listeners = [];
  }
}

function classify(path: string, method = ''): string {
  if (path.includes('_msearch')) return 'msearch';
  if (path.includes('_mget')) return 'mget';
  if (path.includes('_bulk')) return 'bulk';
  if (path.includes('_pit')) return 'pit';
  if (path.includes('_refresh')) return 'refresh';
  if (path.includes('_search')) return 'search';
  if (path.includes('_update_by_query') || path.includes('_delete_by_query')) return 'byQuery';
  if (path.includes('_count')) return 'count';
  if (method === 'GET' || method === 'HEAD') return 'get';
  return 'write';
}

export function sumCounts(counts: RequestCounts, apis: string[]) {
  return apis.reduce((sum, api) => sum + (counts[api] ?? 0), 0);
}

export function percentile(values: number[], p: number): number {
  if (values.length === 0) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

export async function waitFor(
  condition: () => boolean | Promise<boolean>,
  { timeoutMs, intervalMs = 250 }: { timeoutMs: number; intervalMs?: number }
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return true;
    await sleep(intervalMs);
  }
  return false;
}

export { sleep };
