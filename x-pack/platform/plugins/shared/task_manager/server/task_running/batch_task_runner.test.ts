/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { executionContextServiceMock } from '@kbn/core/server/mocks';
import { usageCountersServiceMock } from '@kbn/usage-collection-plugin/server/usage_counters/usage_counters_service.mock';
import { bufferedTaskStoreMock } from '../buffered_task_store.mock';
import { configMock } from '../config.mock';
import { EsApiKeyStrategy } from '../api_key_strategy';
import type {
  BatchRunContext,
  BatchRunResults,
  ConcreteTaskInstance,
  TaskEventLogger,
} from '../task';
import { TaskCost, TaskStatus } from '../task';
import { TaskTypeDictionary } from '../task_type_dictionary';
import { mockLogger } from '../test_utils';
import { TaskManagerRunner } from './task_runner';
import { BatchTaskRunner, planBatches } from './batch_task_runner';
import { TaskPool } from '../task_pool';
import { of } from 'rxjs';

const executionContext = executionContextServiceMock.createSetupContract();
const eventLogger = { logEvent: jest.fn() } as unknown as TaskEventLogger;

type BatchRun = (context: BatchRunContext) => Promise<BatchRunResults>;

function setup(batchRun: BatchRun = async ({ tasks }) => resultsFor(tasks.map(idOf))) {
  const logger = mockLogger();
  const definitions = new TaskTypeDictionary(logger);
  const cancelBatch = jest.fn();
  const createBatchTaskRunner = jest.fn((context: BatchRunContext) => ({
    run: () => batchRun(context),
    cancel: cancelBatch,
  }));
  const createTaskRunner = jest.fn();
  definitions.registerTaskDefinitions({
    batchable: {
      title: 'batchable',
      cost: TaskCost.Tiny,
      batch: { maxSize: 3, cost: TaskCost.Normal },
      createTaskRunner,
      createBatchTaskRunner,
    },
    plain: { title: 'plain', createTaskRunner: jest.fn() },
  });
  const store = bufferedTaskStoreMock.create();

  const createRunner = (overrides: Partial<ConcreteTaskInstance> = {}) => {
    const instance = {
      id: `task-${Math.random().toString(36).slice(2)}`,
      taskType: 'batchable',
      runAt: new Date(),
      scheduledAt: new Date(),
      startedAt: new Date(),
      retryAt: null,
      attempts: 1,
      params: {},
      scope: [],
      state: {},
      status: TaskStatus.Running,
      ownerId: null,
      traceparent: '',
      ...overrides,
    } as ConcreteTaskInstance;
    store.partialUpdate.mockImplementation(async (partial) => ({ ...instance, ...partial }));
    store.remove.mockResolvedValue(undefined);
    return new TaskManagerRunner({
      defaultMaxAttempts: 3,
      beforeRun: (context) => Promise.resolve(context),
      logger,
      store,
      instance,
      definitions,
      executionContext,
      usageCounter: usageCountersServiceMock.createSetupContract().createUsageCounter('test'),
      config: configMock.create({ event_loop_delay: { monitor: true, warn_threshold: 5000 } }),
      allowReadingInvalidState: false,
      getPollInterval: () => 500,
      apiKeyStrategy: new EsApiKeyStrategy(),
      eventLogger,
    });
  };

  return {
    definitions,
    store,
    createRunner,
    createBatchTaskRunner,
    createTaskRunner,
    cancelBatch,
    logger,
  };
}

const idOf = (context: { taskInstance: { id: string } }) => context.taskInstance.id;
const resultsFor = (ids: string[]): BatchRunResults =>
  Object.fromEntries(ids.map((id) => [id, { state: { handled: id } }]));

async function runBatch(runners: TaskManagerRunner[], definitions: TaskTypeDictionary) {
  const planned = planBatches(runners, definitions);
  const batch = planned[0] as BatchTaskRunner;
  await batch.markTaskAsRunning();
  await batch.run();
  return batch;
}

describe('planBatches', () => {
  test('puts tasks of a type that allows batches into batches of at most maxSize', () => {
    const { createRunner, definitions } = setup();
    const runners = Array.from({ length: 7 }, () => createRunner());
    const planned = planBatches(runners, definitions);
    expect(planned.every((p) => p instanceof BatchTaskRunner)).toBe(true);
    expect(planned.map((p) => (p as BatchTaskRunner).memberIds.length)).toEqual([3, 3, 1]);
  });

  test('runs a first attempt in a batch even when it is alone, at the cost of a batch', () => {
    const { createRunner, definitions } = setup();
    const [planned] = planBatches([createRunner()], definitions);
    expect(planned).toBeInstanceOf(BatchTaskRunner);
    expect(planned.cost).toBe(definitions.get('batchable')!.batch!.cost);
  });

  test('leaves tasks of other types alone', () => {
    const { createRunner, definitions } = setup();
    const plain = [createRunner({ taskType: 'plain' }), createRunner({ taskType: 'plain' })];
    expect(planBatches(plain, definitions)).toEqual(plain);
  });

  test('runs tasks that failed before on their own', () => {
    const { createRunner, definitions } = setup();
    const retrying = createRunner({ attempts: 2 });
    const fresh = [createRunner(), createRunner()];
    const planned = planBatches([retrying, ...fresh], definitions);
    expect(planned[0]).toBe(retrying);
    expect(planned[1]).toBeInstanceOf(BatchTaskRunner);
    expect((planned[1] as BatchTaskRunner).memberIds).toEqual(fresh.map((r) => r.id));
  });

  test('does not mix interactive tasks with others, or tasks of different concurrency shards', () => {
    const { createRunner, definitions } = setup();
    const urgent = [createRunner({ priority: 100 }), createRunner({ priority: 100 })];
    const normal = [createRunner(), createRunner()];
    const planned = planBatches([urgent[0], normal[0], urgent[1], normal[1]], definitions);
    const members = planned.map((p) => (p as BatchTaskRunner).memberIds);
    expect(members).toEqual([urgent.map((r) => r.id), normal.map((r) => r.id)]);
  });

  test('a batch costs its own cost and takes the properties of its tasks', () => {
    const { createRunner, definitions } = setup();
    const [batch] = planBatches([createRunner(), createRunner()], definitions) as [BatchTaskRunner];
    expect(batch.cost).toBe(TaskCost.Normal);
    expect(batch.isInteractive).toBe(false);
    expect(batch.taskType).toBe('batchable');
    expect(batch.id).toMatch(/^batch:/);
  });
});

describe('BatchTaskRunner', () => {
  test('runs the batch once, with the context of every task', async () => {
    const { createRunner, definitions, createBatchTaskRunner, createTaskRunner } = setup();
    const runners = [createRunner(), createRunner(), createRunner()];
    await runBatch(runners, definitions);

    expect(createBatchTaskRunner).toHaveBeenCalledTimes(1);
    expect(createTaskRunner).not.toHaveBeenCalled();
    const [context] = createBatchTaskRunner.mock.calls[0];
    expect(context.tasks.map(idOf)).toEqual(runners.map((r) => r.id));
    expect(context.signal.aborted).toBe(false);
  });

  test('every task saves its own result', async () => {
    const { createRunner, definitions, store } = setup(async ({ tasks }) => ({
      [idOf(tasks[0])]: { state: { n: 1 }, runAt: new Date(1000) },
      [idOf(tasks[1])]: { state: { n: 2 }, runAt: new Date(2000) },
    }));
    const runners = [createRunner(), createRunner()];
    await runBatch(runners, definitions);

    const updates = store.partialUpdate.mock.calls.map(([partial]) => partial);
    expect(updates).toHaveLength(2);
    expect(updates.map((u) => u.id).sort()).toEqual(runners.map((r) => r.id).sort());
    expect(updates.find((u) => u.id === runners[0].id)?.state).toEqual({ n: 1 });
    expect(updates.find((u) => u.id === runners[1].id)?.state).toEqual({ n: 2 });
  });

  test('a one-off task whose batch result says it is done is removed', async () => {
    const { createRunner, definitions, store } = setup(async ({ tasks }) =>
      Object.fromEntries(tasks.map((t) => [idOf(t), { state: {} }]))
    );
    const runners = [createRunner(), createRunner()];
    await runBatch(runners, definitions);
    expect(store.remove.mock.calls.map(([id]) => id).sort()).toEqual(
      runners.map((r) => r.id).sort()
    );
  });

  test('a task missing from the results fails on its own', async () => {
    const { createRunner, definitions, store } = setup(async ({ tasks }) => ({
      [idOf(tasks[0])]: { state: {} },
    }));
    const runners = [createRunner(), createRunner()];
    await runBatch(runners, definitions);
    // the first is done and removed, the second is retried, so it is updated and not removed
    expect(store.remove.mock.calls.map(([id]) => id)).toEqual([runners[0].id]);
    expect(store.partialUpdate.mock.calls.map(([partial]) => partial.id)).toEqual([runners[1].id]);
  });

  test('a batch that throws fails every task', async () => {
    const { createRunner, definitions, store } = setup(async () => {
      throw new Error('boom');
    });
    const runners = [createRunner(), createRunner()];
    await runBatch(runners, definitions);
    expect(store.remove).not.toHaveBeenCalled();
    expect(store.partialUpdate.mock.calls.map(([partial]) => partial.id).sort()).toEqual(
      runners.map((r) => r.id).sort()
    );
  });

  test('a task that fails individually does not fail the others', async () => {
    const { createRunner, definitions, store } = setup(async ({ tasks }) => ({
      [idOf(tasks[0])]: { state: {}, error: new Error('this one failed') },
      [idOf(tasks[1])]: { state: {} },
    }));
    const runners = [createRunner(), createRunner()];
    await runBatch(runners, definitions);
    expect(store.remove.mock.calls.map(([id]) => id)).toEqual([runners[1].id]);
  });

  test('does not wait for a task that dropped out before handing over its work', async () => {
    const { createRunner, definitions, createBatchTaskRunner } = setup();
    const runners = [createRunner(), createRunner(), createRunner()];
    // invalid params make the runner give up before it reaches the work
    (runners[1] as unknown as { run: () => Promise<unknown> }).run = async () => ({});
    await runBatch(runners, definitions);

    expect(createBatchTaskRunner).toHaveBeenCalledTimes(1);
    expect(createBatchTaskRunner.mock.calls[0][0].tasks.map(idOf)).toEqual([
      runners[0].id,
      runners[2].id,
    ]);
  });

  test('cancelling the batch aborts the signal and cancels the batch run', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { createRunner, definitions, cancelBatch, createBatchTaskRunner } = setup(
      async ({ tasks }) => {
        await gate;
        return resultsFor(tasks.map(idOf));
      }
    );
    const runners = [createRunner(), createRunner()];
    const [batch] = planBatches(runners, definitions) as [BatchTaskRunner];
    await batch.markTaskAsRunning();
    const running = batch.run();
    await new Promise((resolve) => setImmediate(resolve));

    await batch.cancel();
    expect(createBatchTaskRunner.mock.calls[0][0].signal.aborted).toBe(true);
    expect(cancelBatch).toHaveBeenCalledTimes(1);

    release();
    await running;
  });
});

describe('batches in the task pool', () => {
  const createPool = (definitions: TaskTypeDictionary, capacity = 10) =>
    new TaskPool({
      logger: mockLogger(),
      strategy: 'mget',
      capacity$: of(capacity),
      definitions,
    });

  test('a batch uses one slot of the batch cost however many tasks it has', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { createRunner, definitions } = setup(async ({ tasks }) => {
      await gate;
      return resultsFor(tasks.map(idOf));
    });
    const pool = createPool(definitions);
    const batches = planBatches(
      Array.from({ length: 6 }, () => createRunner()),
      definitions
    );
    await pool.run(batches);
    // two batches of six tasks use 4 of the 20 cost units, a task of its own would use 1 each
    expect(pool.usedCapacity).toBe(4);
    release();
  });

  test('names every task of a batch as running', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { createRunner, definitions } = setup(async ({ tasks }) => {
      await gate;
      return resultsFor(tasks.map(idOf));
    });
    const pool = createPool(definitions);
    const runners = [createRunner(), createRunner(), createRunner()];
    await pool.run(planBatches(runners, definitions));

    const running = pool.getCurrentTasksInPool().map((id) => id.split('::')[0]);
    expect(running.sort()).toEqual(runners.map((r) => r.id).sort());
    release();
  });

  test('does not run a task that is already running in a batch', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { createRunner, definitions, createBatchTaskRunner } = setup(async ({ tasks }) => {
      await gate;
      return resultsFor(tasks.map(idOf));
    });
    const pool = createPool(definitions);
    const runners = [createRunner(), createRunner()];
    await pool.run(planBatches(runners, definitions));
    expect(createBatchTaskRunner).toHaveBeenCalledTimes(1);

    // the same tasks claimed again, together or alone
    await pool.run(planBatches([runners[0], runners[1]], definitions));
    await pool.run([runners[1]]);
    expect(pool.getCurrentTasksInPool()).toHaveLength(2);
    release();
  });

  test('two batches of the same type run side by side', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { createRunner, definitions, createBatchTaskRunner } = setup(async ({ tasks }) => {
      await gate;
      return resultsFor(tasks.map(idOf));
    });
    const pool = createPool(definitions);
    await pool.run(
      planBatches(
        Array.from({ length: 6 }, () => createRunner()),
        definitions
      )
    );
    expect(createBatchTaskRunner).toHaveBeenCalledTimes(2);
    expect(pool.getCurrentTasksInPool()).toHaveLength(6);
    release();
  });
});

describe('registering task types with batches', () => {
  const register = (definition: Record<string, unknown>) =>
    new TaskTypeDictionary(mockLogger()).registerTaskDefinitions({
      batchy: { title: 'batchy', createTaskRunner: jest.fn(), ...definition },
    });

  test('accepts a batch with a batch runner', () => {
    const dictionary = new TaskTypeDictionary(mockLogger());
    dictionary.registerTaskDefinitions({
      batchy: {
        title: 'batchy',
        batch: { maxSize: 10 },
        createTaskRunner: jest.fn(),
        createBatchTaskRunner: jest.fn(),
      },
    });
    const definition = dictionary.get('batchy');
    expect(definition?.batch).toEqual({ maxSize: 10 });
    expect(typeof definition?.createBatchTaskRunner).toBe('function');
  });

  test('requires a batch runner', () => {
    expect(() => register({ batch: { maxSize: 10 } })).toThrow(/createBatchTaskRunner/);
  });

  test('can not be combined with maxConcurrency', () => {
    expect(() =>
      register({ batch: { maxSize: 10 }, createBatchTaskRunner: jest.fn(), maxConcurrency: 1 })
    ).toThrow(/batch.*maxConcurrency/);
  });
});
