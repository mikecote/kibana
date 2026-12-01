/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { Logger } from '@kbn/logging';
import type {
  RemoteHostGraphs,
  RemoteHostManager as CoreRemoteHostManager,
  RemoteLeaseParent,
  RemoteSession,
} from '@kbn/core-remote-server';
import { launchRemoteHost } from '@kbn/core-remote-host-server';
import type { LeaseHost } from './remote_lease_pool';
import { RemoteLeasePool } from './remote_lease_pool';
import type { TaskTypeDictionary } from '../task_type_dictionary';

const DEFAULT_REUSE_POLICY = { maxAgeMs: 60 * 60 * 1000, maxRuns: Number.MAX_SAFE_INTEGER };

/**
 * Task Manager's implementation of the core.remote host-ownership seam: for every `graphId` a
 * registered task type declares, this spawns hosts via `launchRemoteHost` and pools their
 * `RemoteSession`s with a {@link RemoteLeasePool}. Core only ever sees `describe`/`attach`.
 */
export class RemoteHostManager implements CoreRemoteHostManager {
  private readonly pools = new Map<string, RemoteLeasePool<RemoteSession<unknown>>>();

  constructor(
    private readonly graphs: RemoteHostGraphs,
    private readonly definitions: TaskTypeDictionary,
    private readonly logger: Logger
  ) {}

  async start(graphIds: readonly string[]): Promise<void> {
    for (const graphId of graphIds) {
      const reuse = this.reusePolicyFor(graphId) ?? DEFAULT_REUSE_POLICY;
      const pool = new RemoteLeasePool<RemoteSession<unknown>>(
        () => this.launch(graphId),
        reuse,
        Date.now,
        graphId
      );
      this.pools.set(graphId, pool);
      // Spawns and validates one host per graph up front, so a boot failure surfaces during
      // Kibana startup rather than on the first claimed task.
      await pool.warm();
    }
  }

  async acquire(
    graphId: string,
    options: {
      settingsKey: string;
      runId: string;
      signal?: AbortSignal;
      parent?: RemoteLeaseParent;
    }
  ) {
    const pool = this.poolFor(graphId);
    return pool.acquire(options.settingsKey, options.signal, {
      runId: options.runId,
      parent: options.parent,
    });
  }

  associateScheduledChild(
    graphId: string,
    childExecutionId: string,
    parent: RemoteLeaseParent
  ): void {
    this.poolFor(graphId).associateScheduledChild(childExecutionId, parent);
  }

  reserveScheduledChild(graphId: string, parent: RemoteLeaseParent): string {
    return this.poolFor(graphId).reserveScheduledChild(parent);
  }

  bindScheduledChild(graphId: string, slot: string, childExecutionId: string): void {
    this.poolFor(graphId).bindScheduledChild(slot, childExecutionId);
  }

  releaseScheduledReservation(graphId: string, slot: string): void {
    this.poolFor(graphId).releaseScheduledReservation(slot);
  }

  async stop(): Promise<void> {
    await Promise.all([...this.pools.values()].map((pool) => pool.stop()));
    this.pools.clear();
  }

  private poolFor(graphId: string): RemoteLeasePool<RemoteSession<unknown>> {
    const pool = this.pools.get(graphId);
    if (!pool) throw new Error(`Remote graph "${graphId}" has no host pool; was it started?`);
    return pool;
  }

  private reusePolicyFor(graphId: string) {
    for (const definition of this.definitions.getAllDefinitions()) {
      if (definition.remote?.graphId === graphId && definition.remote.reuse) {
        return definition.remote.reuse;
      }
    }
    return undefined;
  }

  private async launch(graphId: string): Promise<LeaseHost<RemoteSession<unknown>>> {
    const launch = this.graphs.describe(graphId);
    const connection = await launchRemoteHost(launch, this.logger);
    const session = this.graphs.attach(graphId, connection);
    return {
      value: session,
      close: () => connection.close(),
      alive: () => connection.alive(),
      terminated: connection.terminated,
      rssBytes: connection.rssBytes,
    };
  }
}
