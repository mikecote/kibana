/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { RemoteModule } from '@kbn/core-remote-common';
import { TaskRunHostToken } from '@kbn/task-manager-worker';
import { FixtureRootToken } from './tokens';

export { FixtureRootToken } from './tokens';

/** Test-only graph: a root that runs worker tasks and calls back to Task Manager's capability. */
export const remoteModule: RemoteModule = {
  providers: [
    {
      token: FixtureRootToken,
      placement: 'executor',
      role: 'root',
      needs: [TaskRunHostToken],
      modulePath: require.resolve('./root'),
      exportName: 'FixtureRoot',
    },
  ],
  contributions: [],
};
