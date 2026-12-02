/**
 * @jest-environment node
 */

/* eslint-disable @kbn/eslint/require-license-header */
/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { resolve } from 'node:path';
import { RemoteService } from '@kbn/core-remote-server-internal';
import { executionContextServiceMock } from '@kbn/core/server/mocks';
import { TaskRunHostToken } from '@kbn/task-manager-worker';
import { TaskManagerRunner, TaskErrorSource, getErrorSource } from '.';
import { isUnrecoverableError } from './errors';
import { bufferedTaskStoreMock } from '../buffered_task_store.mock';
import { configMock } from '../config.mock';
import { resolveTaskExecutionConfig } from '../config';
import { EsApiKeyStrategy } from '../api_key_strategy';
import { TaskRunHost } from '../remote/task_run_host';
import { TaskHosts } from '../task_hosts/task_hosts';
import type { ConcreteTaskInstance, TaskEventLogger } from '../task';
import { TaskTypeDictionary } from '../task_type_dictionary';
import { mockLogger } from '../test_utils';
import { WorkerTaskRunner } from './worker_task_runner';
import { FixtureRootToken } from '../task_hosts/__fixtures__/worker_task_plugin/server/remote';

const TASK_MANAGER = resolve(__dirname, '../..');
const FIXTURE = resolve(__dirname, '../task_hosts/__fixtures__/worker_task_plugin');
const TASK_TYPE = 'fixture:task';

type Mode = 'in_process' | 'worker_thread';

/** The parts of a logged `task-run` event these tests read. */
interface TaskRunEventDoc {
  event: { action: string; reason?: string };
  error?: { message: string };
  kibana: {
    task: {
      data: {
        fixture?: string;
        worker: {
          mode: string;
          host_end: string;
          host_origin: string;
          runs_on_host: number;
          cpu_user_ms?: number;
          heap_used_bytes?: number;
        };
      };
    };
  };
}

interface Setup {
  hosts: TaskHosts;
  remote: RemoteService;
  eventLogger: { logEvent: jest.Mock };
  store: ReturnType<typeof bufferedTaskStoreMock.create>;
  runnerFor(
    behavior: string,
    extra?: Partial<ConcreteTaskInstance>
  ): { runner: TaskManagerRunner; run: () => ReturnType<TaskManagerRunner['run']> };
  taskRunEvents(): TaskRunEventDoc[];
  stop(): Promise<void>;
}

const setup = async (mode: Mode, execution: Record<string, unknown> = {}): Promise<Setup> => {
  const logger = mockLogger();
  const remote = new RemoteService(logger);
  remote.discover([TASK_MANAGER, FIXTURE]);
  remote.register({ id: 'fixture', root: FixtureRootToken, contributions: [] });
  remote.bind(TaskRunHostToken, (scopes) => new TaskRunHost(scopes));
  await remote.start();

  const hosts = new TaskHosts(
    remote,
    resolveTaskExecutionConfig({
      task_execution: { mode, warm_hosts: 0, ...execution },
    }),
    logger
  );
  const store = bufferedTaskStoreMock.create();
  const eventLogger = { logEvent: jest.fn() };
  const definitions = new TaskTypeDictionary(logger);
  const tasksPerHost = (execution.tasks_per_host as Record<string, number> | undefined)?.[
    TASK_TYPE
  ];
  definitions.registerTaskDefinitions({
    [TASK_TYPE]: {
      title: 'Fixture worker task',
      // A routed run never calls this.
      createTaskRunner: jest.fn(() => {
        throw new Error('createTaskRunner must not be called for a routed run');
      }),
      worker: { graphId: 'fixture', ...(tasksPerHost ? { tasksPerHost } : {}) },
    },
  });

  return {
    hosts,
    remote,
    eventLogger,
    store,
    runnerFor: (behavior, extra = {}) => {
      const instance = {
        id: `task-${Math.random().toString(36).slice(2)}`,
        taskType: TASK_TYPE,
        sequenceNumber: 1,
        primaryTerm: 1,
        runAt: new Date(),
        scheduledAt: new Date(),
        startedAt: new Date(),
        retryAt: null,
        attempts: 0,
        params: { behavior },
        scope: [],
        state: {},
        status: 'idle',
        user: 'example',
        ownerId: null,
        schedule: { interval: '1m' },
        traceparent: '',
        // A task without an API key has no fake request, so it is not routed to a host.
        apiKey: Buffer.from('id:key').toString('base64'),
        ...extra,
      } as unknown as ConcreteTaskInstance;
      store.update.mockResolvedValue(instance);
      store.partialUpdate.mockResolvedValue(instance);
      const runner = new TaskManagerRunner({
        defaultMaxAttempts: 5,
        beforeRun: (context) => Promise.resolve(context),
        logger,
        store,
        instance,
        definitions,
        executionContext: executionContextServiceMock.createSetupContract(),
        config: configMock.create({ event_loop_delay: { monitor: false, warn_threshold: 5000 } }),
        allowReadingInvalidState: false,
        getPollInterval: () => 500,
        apiKeyStrategy: new EsApiKeyStrategy(),
        eventLogger: eventLogger as unknown as TaskEventLogger,
        createWorkerTaskRunner: ({ worker, ...context }) =>
          new WorkerTaskRunner({
            ...context,
            hosts,
            logger,
            graphId: worker.graphId,
            tasksPerHost: worker.tasksPerHost,
            sampleIntervalMs: 50,
          }),
      });
      return {
        runner,
        run: async () => {
          await runner.markTaskAsRunning();
          return runner.run();
        },
      };
    },
    taskRunEvents: () =>
      eventLogger.logEvent.mock.calls
        .map(([event]) => event)
        .filter((event) => event.event.action === 'task-run'),
    stop: async () => {
      await hosts.stop();
      await remote.stop();
    },
  };
};

const waitFor = async (condition: () => boolean, timeoutMs = 10_000) => {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error('Timed out waiting for a condition');
    await new Promise((resolveWait) => setTimeout(resolveWait, 20));
  }
};

const persistedState = (store: Setup['store']): Record<string, unknown> | undefined =>
  store.partialUpdate.mock.calls
    .map(([doc]) => doc.state)
    .find((state) => state?.ran || state?.cancelled);

describe('WorkerTaskRunner', () => {
  jest.setTimeout(60_000);

  describe.each(['in_process', 'worker_thread'] as const)('%s mode', (mode) => {
    let t: Setup;
    beforeEach(async () => {
      t = await setup(mode);
    });
    afterEach(async () => {
      await t.stop();
    });

    it('runs the task in the host and persists the state it returns', async () => {
      const { run } = t.runnerFor('ok');
      await run();
      const state = persistedState(t.store);
      expect(state).toMatchObject({ ran: true, hadCredentials: false });
      // On main in `in_process` mode, on another thread otherwise.
      expect(state?.isMainThread).toBe(mode === 'in_process');
    });

    it('rebuilds a failure with its source from what the host returned', async () => {
      const { run } = t.runnerFor('user-error');
      const result = await run();
      expect(result.tag).toBe('err');
      const failed = (result as { error: { error: Error } }).error.error;
      expect(failed.message).toBe('the user did a thing');
      expect(getErrorSource(failed)).toBe(TaskErrorSource.USER);
    });

    it('treats an unrecoverable failure as one the task is not retried after', async () => {
      const { run } = t.runnerFor('unrecoverable', { schedule: undefined });
      const result = await run();
      expect(result.tag).toBe('err');
      const failed = (result as { error: { error: Error } }).error.error;
      expect(failed.message).toBe('cannot recover');
      expect(isUnrecoverableError(failed)).toBe(true);
      expect(t.store.partialUpdate).not.toHaveBeenCalledWith(
        expect.objectContaining({ status: 'idle' }),
        expect.anything()
      );
    });

    it('keeps the retry date a failed run asked for', async () => {
      const { run } = t.runnerFor('retry', { schedule: undefined });
      await run();
      const retried = t.store.partialUpdate.mock.calls
        .map(([doc]) => doc)
        .find((doc) => doc.runAt?.toISOString() === '2030-01-01T00:00:00.000Z');
      expect(retried).toBeDefined();
    });

    it('stamps the task fields and the worker fields on the task-run event', async () => {
      const { run } = t.runnerFor('ok');
      await run();
      const [event] = t.taskRunEvents();
      const data = event.kibana.task.data;
      expect(data.fixture).toBe('ran');
      expect(data.worker).toMatchObject({
        mode,
        host_end: 'returned',
        host_origin: mode === 'in_process' ? 'shared' : 'cold',
        runs_on_host: 1,
      });
      if (mode === 'worker_thread') {
        // A thread reports CPU time and heap; they are measured, so they are numbers.
        expect(typeof data.worker.cpu_user_ms).toBe('number');
        expect(data.worker.heap_used_bytes).toBeGreaterThan(0);
      } else {
        // The run shares main, so there is nothing separate to measure.
        expect(data.worker.cpu_user_ms).toBeUndefined();
      }
    });
  });

  describe('in_process mode', () => {
    it('reaches cancelTask on the root and the run ends the way a cancelled run does', async () => {
      const t = await setup('in_process');
      try {
        const { runner, run } = t.runnerFor('wait');
        const running = run();
        await waitFor(() => t.hosts.snapshot().some((host) => host.active === 1));
        await runner.cancel();
        await running;
        expect(persistedState(t.store)).toMatchObject({ cancelled: true });
        // The one host stays up: every run shares it.
        expect(t.hosts.snapshot()).toHaveLength(1);
      } finally {
        await t.stop();
      }
    });
  });

  describe('worker_thread mode', () => {
    it('ends the thread when a run that has the host to itself is cancelled', async () => {
      const t = await setup('worker_thread');
      try {
        const { runner, run } = t.runnerFor('spin');
        const running = run();
        await waitFor(() => t.hosts.snapshot().some((host) => host.active === 1));
        // Let the loop start so the kill has to stop a thread that never yields.
        await new Promise((resolveWait) => setTimeout(resolveWait, 200));
        const cancelled = Date.now();
        await runner.cancel();
        const result = await running;
        expect(Date.now() - cancelled).toBeLessThan(5000);
        expect(result.tag).toBe('err');
        expect(t.hosts.snapshot()).toHaveLength(0);
        const [event] = t.taskRunEvents();
        expect(event.event.reason).toContain('was cancelled');
        expect(event.kibana.task.data.worker.host_end).toBe('killed');
      } finally {
        await t.stop();
      }
    });

    it('keeps how the run ended when a usage sample was still in flight', async () => {
      const t = await setup('worker_thread');
      try {
        const { runner, run } = t.runnerFor('spin');
        const original = t.hosts.acquire.bind(t.hosts);
        // Usage reads that take longer than the run takes to end, as they do on a busy machine.
        jest.spyOn(t.hosts, 'acquire').mockImplementation(async (...args) => {
          const lease = await original(...args);
          const usage = lease.usage.bind(lease);
          return {
            ...lease,
            usage: async () => {
              await new Promise((resolveWait) => setTimeout(resolveWait, 300));
              return usage();
            },
          };
        });
        const running = run();
        await waitFor(() => t.hosts.snapshot().some((host) => host.active === 1));
        await new Promise((resolveWait) => setTimeout(resolveWait, 150));
        await runner.cancel();
        await running;
        await new Promise((resolveWait) => setTimeout(resolveWait, 600));
        const [event] = t.taskRunEvents();
        expect(event.kibana.task.data.worker.host_end).toBe('killed');
      } finally {
        await t.stop();
      }
    });

    it('fails the run with the reason when the host exits mid-run', async () => {
      const t = await setup('worker_thread');
      try {
        const { run } = t.runnerFor('exit', { schedule: undefined });
        const result = await run();
        expect(result.tag).toBe('err');
        const [event] = t.taskRunEvents();
        expect(event.error?.message).toMatch(/The task host ended during the run \(crashed/);
        expect(event.kibana.task.data.worker.host_end).toBe('crashed');
        expect(t.hosts.snapshot()).toHaveLength(0);
      } finally {
        await t.stop();
      }
    });

    it('takes a warm host for a run and starts a replacement', async () => {
      const t = await setup('worker_thread', { warm_hosts: 1 });
      try {
        t.hosts.start(['fixture']);
        await waitFor(() => t.hosts.snapshot().length === 1);
        const [warm] = t.hosts.snapshot();
        const { run } = t.runnerFor('ok');
        await run();
        // The warm host served its one run and ended; the replacement is idle and different.
        await waitFor(
          () => t.hosts.snapshot().length === 1 && t.hosts.snapshot()[0].hostId !== warm.hostId
        );
        expect(t.hosts.snapshot()[0]).toMatchObject({ served: 0, active: 0 });
        expect(t.taskRunEvents()[0].kibana.task.data.worker.host_origin).toBe('warm');
      } finally {
        await t.stop();
      }
    });

    it('runs two tasks on one host when tasks_per_host is 2, and a cancel leaves the other running', async () => {
      const t = await setup('worker_thread', {
        max_runs_per_host: 10,
        tasks_per_host: { [TASK_TYPE]: 2 },
      });
      try {
        const first = t.runnerFor('wait');
        const second = t.runnerFor('wait');
        const firstRun = first.run();
        await waitFor(() => t.hosts.snapshot().some((host) => host.active === 1));
        const secondRun = second.run();
        await waitFor(() => t.hosts.snapshot().some((host) => host.active === 2));
        expect(t.hosts.snapshot()).toHaveLength(1);

        // The host is shared, so the cancel asks the root to stop and does not kill.
        await first.runner.cancel();
        await firstRun;
        expect(t.hosts.snapshot()).toEqual([expect.objectContaining({ active: 1 })]);

        // Alone now, the second run is killed when it is cancelled.
        await second.runner.cancel();
        await secondRun;
        await waitFor(() => t.hosts.snapshot().length === 0);
      } finally {
        await t.stop();
      }
    });

    it('reuses one host for runs one after another until it has served max_runs_per_host', async () => {
      const t = await setup('worker_thread', { max_runs_per_host: 2, warm_hosts: 1 });
      try {
        await t.runnerFor('ok').run();
        const [first] = t.hosts.snapshot();
        expect(first).toMatchObject({ served: 1, active: 0 });
        await t.runnerFor('ok').run();
        // It served its second and last run and ended; the warm set was topped up with a new host.
        await waitFor(
          () => t.hosts.snapshot().length === 1 && t.hosts.snapshot()[0].hostId !== first.hostId
        );
        await t.runnerFor('ok').run();
        const origins = t.taskRunEvents().map((event) => event.kibana.task.data.worker.host_origin);
        expect(origins).toEqual(['cold', 'reused', 'warm']);
      } finally {
        await t.stop();
      }
    });

    it('reuses the warm host, without replacing it, when a host serves more than one run', async () => {
      const t = await setup('worker_thread', { warm_hosts: 1, max_runs_per_host: 100 });
      try {
        t.hosts.start(['fixture']);
        await waitFor(() => t.hosts.snapshot().length === 1);
        const [warm] = t.hosts.snapshot();
        for (let i = 0; i < 3; i++) await t.runnerFor('ok').run();
        // One host served every run. A replacement would have made the used host the spare.
        expect(t.hosts.snapshot()).toEqual([
          expect.objectContaining({ hostId: warm.hostId, served: 3, active: 0 }),
        ]);
        expect(t.taskRunEvents().map((event) => event.kibana.task.data.worker.host_origin)).toEqual(
          ['warm', 'reused', 'reused']
        );
      } finally {
        await t.stop();
      }
    });

    it('settles back to warm_hosts idle hosts once concurrent runs are over', async () => {
      const t = await setup('worker_thread', { warm_hosts: 1 });
      try {
        t.hosts.start(['fixture']);
        await waitFor(() => t.hosts.snapshot().length === 1);
        await Promise.all([1, 2, 3, 4].map(() => t.runnerFor('ok').run()));
        // Hosts that served their one run end; only the warm set remains, and it stays that size.
        await waitFor(() => t.hosts.snapshot().length === 1);
        await new Promise((resolveWait) => setTimeout(resolveWait, 500));
        expect(t.hosts.snapshot()).toEqual([expect.objectContaining({ served: 0, active: 0 })]);
      } finally {
        await t.stop();
      }
    });

    it('starts a second host when the first has no room', async () => {
      const t = await setup('worker_thread');
      try {
        const first = t.runnerFor('wait');
        const second = t.runnerFor('wait');
        const firstRun = first.run();
        await waitFor(() => t.hosts.snapshot().some((host) => host.active === 1));
        const secondRun = second.run();
        await waitFor(() => t.hosts.snapshot().length === 2);
        await Promise.all([first.runner.cancel(), second.runner.cancel()]);
        await Promise.all([firstRun, secondRun]);
        await waitFor(() => t.hosts.snapshot().length === 0);
      } finally {
        await t.stop();
      }
    });
  });
});
