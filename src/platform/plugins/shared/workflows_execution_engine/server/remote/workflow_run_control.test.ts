/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import type { ScopeFactsWriter, ScopeLookup } from '@kbn/core-remote-server';
import { loggerMock } from '@kbn/logging-mocks';
import type { PreparedRemoteRun } from './prepare_remote_run';
import { WorkflowRunControl, type WorkflowTaskBody } from './workflow_run_control';

jest.mock('@kbn/task-manager-plugin/server', () => ({
  getTaskRunScope: (state: { record: unknown }) => state.record,
}));

const prepared: PreparedRemoteRun = {
  scopeFacts: { stepTypes: new Map([['a', 'wait']]) },
  start: {
    workflowRunId: 'run-1',
    spaceId: 'default',
    dependencyPlan: { definitionHash: 'h', nodes: {}, loops: {} },
  },
};

const setup = (body: WorkflowTaskBody) => {
  const hostEnded = new AbortController();
  const stamped: Array<Record<string, unknown>> = [];
  const record = {
    taskInstance: {
      taskType: 'workflow:run',
      params: { workflowRunId: 'run-1', spaceId: 'default' },
    },
    fakeRequest: { headers: {} },
    signal: new AbortController().signal,
    setCustomTaskRunEventFields: (fields: Record<string, unknown>) => stamped.push(fields),
  };
  const scopes = {
    get: () => ({ record }),
    getAbortSignal: () => hostEnded.signal,
  } as unknown as ScopeLookup;
  const facts = { setFacts: jest.fn() } as unknown as jest.Mocked<ScopeFactsWriter>;
  const prepare = jest.fn(async () => prepared);
  const control = new WorkflowRunControl({
    scopes,
    facts,
    logger: loggerMock.create(),
    bodies: { 'workflow:run': body },
    prepare,
  });
  return { control, facts, prepare, hostEnded, record, stamped };
};

it('hands the host its start payload, waits for the outcome, then finishes the main-side body', async () => {
  const order: string[] = [];
  const { control, facts, prepare } = setup(async ({ executeRemote }) => {
    order.push('pre');
    const outcome = await executeRemote(
      { headers: {} } as never,
      new AbortController().signal,
      prepared.start.dependencyPlan
    );
    order.push(`post:${outcome.status}`);
    return { shouldDeleteTask: true };
  });
  const opened = await control.openRun('scope');
  expect(opened).toEqual({ start: prepared.start });
  expect(prepare).toHaveBeenCalledWith(
    expect.objectContaining({ workflowRunId: 'run-1', spaceId: 'default' })
  );
  expect(facts.setFacts).toHaveBeenCalledWith('scope', prepared.scopeFacts);
  // The post-run half has not started: it waits for the host.
  expect(order).toEqual(['pre']);
  await expect(control.closeRun('scope', { outcome: { status: 'completed' } })).resolves.toEqual({
    shouldDeleteTask: true,
  });
  expect(order).toEqual(['pre', 'post:completed']);
});

it('tells the host there is nothing to run when the body finishes without dispatching', async () => {
  const { control, facts } = setup(async () => ({
    shouldDeleteTask: true,
    runAt: new Date('2030-01-01T00:00:00.000Z'),
  }));
  await expect(control.openRun('scope')).resolves.toEqual({
    done: { shouldDeleteTask: true, runAt: '2030-01-01T00:00:00.000Z' },
  });
  expect(facts.setFacts).not.toHaveBeenCalled();
  await expect(control.closeRun('scope', { outcome: { status: 'completed' } })).rejects.toThrow(
    'no open run'
  );
});

it('fails openRun when the body fails before it dispatches', async () => {
  const { control } = setup(async () => {
    throw new Error('license check failed');
  });
  await expect(control.openRun('scope')).rejects.toThrow('license check failed');
});

it('gives the body the host-reported error, so its own failure handling runs', async () => {
  const handled = jest.fn();
  const { control } = setup(async ({ executeRemote }) => {
    try {
      await executeRemote({ headers: {} } as never, new AbortController().signal, {
        definitionHash: 'h',
        nodes: {},
        loops: {},
      });
    } catch (error) {
      handled(error.message);
      throw error;
    }
  });
  await control.openRun('scope');
  await expect(
    control.closeRun('scope', { error: { message: 'engine failed', stack: 'at somewhere' } })
  ).rejects.toThrow('engine failed');
  expect(handled).toHaveBeenCalledWith('engine failed');
});

it('fails a run that is waiting on a host that ended, and runs the body failure handling on main', async () => {
  const handled = jest.fn();
  const { control, hostEnded } = setup(async ({ executeRemote }) => {
    try {
      await executeRemote({ headers: {} } as never, new AbortController().signal, {
        definitionHash: 'h',
        nodes: {},
        loops: {},
      });
    } catch (error) {
      handled(error.message);
      throw error;
    }
  });
  await control.openRun('scope');
  hostEnded.abort(new Error('killed'));
  await new Promise((resolve) => setImmediate(resolve));
  expect(handled).toHaveBeenCalledWith('The workflow host ended before it reported an outcome');
  // Nothing is left open for the dead host's scope.
  await expect(control.closeRun('scope', { outcome: { status: 'failed' } })).rejects.toThrow(
    'no open run'
  );
});

it('refuses a second open run on the same scope', async () => {
  const { control } = setup(
    async ({ executeRemote }) =>
      void (await executeRemote({ headers: {} } as never, new AbortController().signal, {
        definitionHash: 'h',
        nodes: {},
        loops: {},
      }))
  );
  await control.openRun('scope');
  await expect(control.openRun('scope')).rejects.toThrow('already has an open run');
  await control.closeRun('scope', { outcome: { status: 'completed' } });
});

it('refuses a task type that has no body', async () => {
  const { control, record } = setup(async () => undefined);
  (record.taskInstance as { taskType: string }).taskType = 'workflow:other';
  await expect(control.openRun('scope')).rejects.toThrow('No workflow task body');
});
