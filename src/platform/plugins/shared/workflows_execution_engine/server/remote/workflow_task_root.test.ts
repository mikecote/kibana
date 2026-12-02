/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import type { WorkerTaskRunRequest } from '@kbn/task-manager-worker';
import type { WorkflowControlApi, WorkflowExecutorApi } from './tokens';
import { WorkflowTaskRoot } from './workflow_task_root';

const request = (overrides: Partial<WorkerTaskRunRequest> = {}): WorkerTaskRunRequest => ({
  scopeId: 'scope',
  taskType: 'workflow:run',
  executionUuid: 'uuid',
  taskInstance: {} as WorkerTaskRunRequest['taskInstance'],
  credentials: { node: 'http://es', internalHeaders: {}, userHeaders: {} },
  ...overrides,
});

const start = {
  workflowRunId: 'run-1',
  spaceId: 'default',
  dependencyPlan: { definitionHash: 'h', nodes: {}, loops: {} },
};

const setup = () => {
  const calls: string[] = [];
  const executor = {
    run: jest.fn(async () => {
      calls.push('run');
      return { status: 'completed' };
    }),
    cancel: jest.fn(async () => {
      calls.push('cancel');
    }),
  } as unknown as jest.Mocked<WorkflowExecutorApi>;
  const control = {
    openRun: jest.fn(async () => {
      calls.push('openRun');
      return { start };
    }),
    closeRun: jest.fn(async () => {
      calls.push('closeRun');
      return {};
    }),
  } as unknown as jest.Mocked<WorkflowControlApi>;
  return { root: new WorkflowTaskRoot(executor, control), executor, control, calls };
};

it('opens the run, runs the engine loop with the host credentials, then closes the run', async () => {
  const { root, executor, control, calls } = setup();
  await expect(root.runTask(request())).resolves.toEqual({ state: {} });
  expect(calls).toEqual(['openRun', 'run', 'closeRun']);
  expect(executor.run).toHaveBeenCalledWith({
    ...start,
    scopeId: 'scope',
    credentials: { node: 'http://es', internalHeaders: {}, userHeaders: {} },
  });
  expect(control.closeRun).toHaveBeenCalledWith('scope', { outcome: { status: 'completed' } });
});

it('returns what the main side decided when there is no engine loop to run', async () => {
  const { root, executor, control } = setup();
  control.openRun.mockResolvedValue({ done: { shouldDeleteTask: true } });
  await expect(root.runTask(request())).resolves.toEqual({ state: {}, shouldDeleteTask: true });
  expect(executor.run).not.toHaveBeenCalled();
  expect(control.closeRun).not.toHaveBeenCalled();
});

it('returns the retry date a resume asked for', async () => {
  const { root } = setup();
  const { control } = setup();
  const resuming = new WorkflowTaskRoot(setup().executor, control);
  control.closeRun.mockResolvedValue({ runAt: '2030-01-01T00:00:00.000Z' });
  control.openRun.mockResolvedValue({ start });
  await expect(resuming.runTask(request())).resolves.toEqual({
    state: {},
    runAt: '2030-01-01T00:00:00.000Z',
  });
  expect(root).toBeDefined();
});

it('reports an engine failure to the main side so its failure handling runs, then fails the task', async () => {
  const { root, executor, control } = setup();
  executor.run.mockRejectedValue(new Error('engine blew up'));
  control.closeRun.mockRejectedValue(new Error('engine blew up'));
  const result = await root.runTask(request());
  expect(control.closeRun).toHaveBeenCalledWith('scope', {
    error: { message: 'engine blew up', stack: expect.any(String) },
  });
  expect(result).toMatchObject({ error: { message: 'engine blew up', source: 'framework' } });
});

it('fails the task when the main side cannot open the run', async () => {
  const { root, control, executor } = setup();
  control.openRun.mockRejectedValue(new Error('license check failed'));
  await expect(root.runTask(request())).resolves.toMatchObject({
    error: { message: 'license check failed', source: 'framework' },
  });
  expect(executor.run).not.toHaveBeenCalled();
});

it('stops the engine loop of the run it is asked to cancel', async () => {
  const { root, executor } = setup();
  await root.cancelTask('scope');
  expect(executor.cancel).toHaveBeenCalledWith('scope', 'task_manager');
});

it('still reports the end of a run that was cancelled before the engine loop started', async () => {
  const { root, executor, control } = setup();
  control.openRun.mockImplementation(async () => {
    await root.cancelTask('scope');
    return { start };
  });
  await root.runTask(request());
  expect(executor.run).not.toHaveBeenCalled();
  expect(control.closeRun).toHaveBeenCalledWith('scope', {
    error: { message: 'The workflow task was cancelled' },
  });
});
