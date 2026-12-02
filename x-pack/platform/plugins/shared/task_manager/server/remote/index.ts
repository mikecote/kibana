/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { RemoteModule } from '@kbn/core-remote-common';
import { TaskRunHostToken } from '@kbn/task-manager-worker';

export { TaskRunHostToken } from '@kbn/task-manager-worker';

/**
 * Task Manager's capability for every worker task. It runs on main: a host calls it over RPC and
 * it resolves the run from the scope Task Manager opened.
 */
export const remoteModule: RemoteModule = {
  providers: [
    {
      token: TaskRunHostToken,
      placement: 'coordinator',
      modulePath: require.resolve('./task_run_host'),
      exportName: 'TaskRunHost',
    },
  ],
  contributions: [],
};
