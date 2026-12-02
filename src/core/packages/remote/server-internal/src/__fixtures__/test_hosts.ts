/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import type { Logger } from '@kbn/logging';
import type {
  RemoteHostConnection,
  RemoteHostMode,
  RemoteHostOptions,
  RemoteSession,
} from '@kbn/core-remote-server';
import { startRemoteHost } from '@kbn/core-remote-host-server';
import type { RemoteService } from '../remote_service';

export const TEST_HOST_OPTIONS: RemoteHostOptions = { maxOldGenerationMb: 256 };

export interface TestHost<T> extends RemoteSession<T> {
  readonly connection: RemoteHostConnection;
  /** Closes the host's scopes and ends it. `discard` kills it instead of closing it gracefully. */
  release(discard?: boolean): Promise<void>;
}

/**
 * Launches one fresh host through the real `describe`, launcher and `attach` seam, the way Task
 * Manager does, so Core's tests do not depend on an x-pack plugin. Each call starts its own host.
 */
export const hostLease =
  (
    service: RemoteService,
    logger: Logger,
    mode: RemoteHostMode,
    options: RemoteHostOptions = TEST_HOST_OPTIONS
  ) =>
  async <T>(id: string): Promise<TestHost<T>> => {
    const started = await startRemoteHost(service, id, mode, options, logger);
    const { connection } = started;
    const session = started.session as RemoteSession<T>;
    const scopeIds = new Set<string>();
    return {
      stub: session.stub,
      connection,
      openScope: (state, facts) => {
        const scopeId = session.openScope(state, facts);
        scopeIds.add(scopeId);
        return scopeId;
      },
      closeScope: (scopeId) => {
        scopeIds.delete(scopeId);
        session.closeScope(scopeId);
      },
      getScope: session.getScope,
      release: async (discard) => {
        for (const scopeId of scopeIds) session.closeScope(scopeId);
        scopeIds.clear();
        if (discard) await connection.kill(new Error('Test host discarded'));
        else await connection.close();
      },
    };
  };
