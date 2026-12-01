/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { randomUUID } from 'node:crypto';
import type { Logger } from '@kbn/logging';
import type {
  RemoteHostGraphs,
  RemoteHostManager,
  RemoteLeaseParent,
  RemoteSession,
} from '@kbn/core-remote-server';
import { launchRemoteHost } from '@kbn/core-remote-host-server';

/**
 * A single-host-per-graph pool, trimmed from Task Manager's `RemoteLeasePool`
 * (`x-pack/platform/plugins/shared/task_manager/server/remote_hosts/remote_lease_pool.ts`), kept
 * here as a self-contained fixture so Core's own tests do not depend on an x-pack plugin.
 */
class TestLeasePool<T> {
  private host?: {
    value: T;
    born: number;
    runs: number;
    settingsKey?: string;
    close(): Promise<void>;
    alive(): boolean;
  };
  private readonly activeLeases = new Map<object, { runId: string; depth: number }>();
  private readonly scheduledParents = new Map<string, RemoteLeaseParent>();
  private readonly nestedPools = new Set<TestLeasePool<T>>();
  private busy = false;
  private readonly waiters: Array<{ grant(): void; reject(error: Error): void }> = [];

  constructor(
    private readonly create: () => Promise<{ value: T; close(): Promise<void>; alive(): boolean }>,
    private readonly policy: { maxAgeMs: number; maxRuns: number },
    private readonly now: () => number = Date.now,
    private readonly name: string = 'remote host'
  ) {}

  private creating?: Promise<void>;

  async warm(): Promise<void> {
    if (this.host) return;
    this.creating ??= this.create().then((created) => {
      this.host = { ...created, born: this.now(), runs: 0 };
    });
    try {
      await this.creating;
    } finally {
      this.creating = undefined;
    }
  }

  async acquire(
    settingsKey: string,
    signal?: AbortSignal,
    identity?: { runId: string; parent?: RemoteLeaseParent }
  ): Promise<{ value: T; parentToken: object; release: (discard?: boolean) => Promise<void> }> {
    const reservation = identity ? this.scheduledParents.get(identity.runId) : undefined;
    if (
      reservation &&
      identity &&
      this.activeLeases.has(reservation.token) &&
      !reservation.signal.aborted
    ) {
      const held = this.activeLeases.get(reservation.token)!;
      return this.acquireNested(identity.runId, reservation, held.depth + 1, true);
    }
    const parent = identity?.parent;
    const held = parent?.isActive() ? this.activeLeases.get(parent.token) : undefined;
    if (held && parent && identity)
      return this.acquireNested(identity.runId, parent, held.depth + 1, false);

    await this.takeSlot();
    try {
      const current = this.host;
      if (
        current &&
        (!current.alive() ||
          this.now() - current.born >= this.policy.maxAgeMs ||
          current.runs >= this.policy.maxRuns ||
          (current.settingsKey !== undefined && current.settingsKey !== settingsKey))
      ) {
        await current.close();
        this.host = undefined;
      }
      await this.warm();
      const host = this.host;
      if (!host) throw new Error('Remote host was not initialized');
      host.settingsKey = settingsKey;
      host.runs++;
      const parentToken = {};
      this.activeLeases.set(parentToken, { runId: identity?.runId ?? 'unknown', depth: 0 });
      let released = false;
      const value = host.value;
      return {
        value,
        parentToken,
        release: async (discard = false) => {
          if (released) return;
          released = true;
          this.releaseParent(parentToken);
          if (discard && this.host?.value === value) {
            await this.host.close();
            this.host = undefined;
          }
          this.giveSlot();
        },
      };
    } catch (error) {
      this.giveSlot();
      throw error;
    }
  }

  associateScheduledChild(childExecutionId: string, parent: RemoteLeaseParent): void {
    if (!this.activeLeases.has(parent.token)) return;
    this.scheduledParents.set(childExecutionId, parent);
  }

  reserveScheduledChild(parent: RemoteLeaseParent): string {
    if (!this.activeLeases.has(parent.token)) return '';
    const slot = `\0${randomUUID()}`;
    this.scheduledParents.set(slot, parent);
    return slot;
  }

  bindScheduledChild(slot: string, childExecutionId: string): void {
    const reservation = this.scheduledParents.get(slot);
    if (!reservation) return;
    this.scheduledParents.delete(slot);
    this.scheduledParents.set(childExecutionId, reservation);
  }

  releaseScheduledReservation(slot: string): void {
    this.scheduledParents.delete(slot);
  }

  private releaseParent(token: object): void {
    this.activeLeases.delete(token);
    for (const [childExecutionId, parent] of this.scheduledParents) {
      if (parent.token === token) this.scheduledParents.delete(childExecutionId);
    }
  }

  private async acquireNested(
    runId: string,
    parent: RemoteLeaseParent,
    depth: number,
    consumeReservation: boolean
  ) {
    if (consumeReservation) this.scheduledParents.delete(runId);
    const nested = new TestLeasePool(this.create, this.policy, this.now, this.name);
    this.nestedPools.add(nested);
    const acquired = await nested.acquire('', undefined, { runId });
    const parentToken = {};
    this.activeLeases.set(parentToken, { runId, depth });
    let released = false;
    return {
      value: acquired.value,
      parentToken,
      release: async (discard?: boolean) => {
        if (released) return;
        released = true;
        this.releaseParent(parentToken);
        await acquired.release(discard);
        await nested.stop();
        this.nestedPools.delete(nested);
      },
    };
  }

  private async takeSlot(): Promise<void> {
    if (!this.busy) {
      this.busy = true;
      return;
    }
    await new Promise<void>((grant, reject) => {
      this.waiters.push({ grant, reject });
    });
  }

  private giveSlot(): void {
    const next = this.waiters.shift();
    if (!next) {
      this.busy = false;
      return;
    }
    next.grant();
  }

  async stop(): Promise<void> {
    const closing = (async () => {
      await Promise.all([...this.nestedPools].map((pool) => pool.stop()));
      this.nestedPools.clear();
      await this.creating?.catch(() => undefined);
      await this.host?.close();
      this.host = undefined;
    })();
    let timeout: ReturnType<typeof setTimeout>;
    return Promise.race([
      closing,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(
          () => reject(new Error(`Remote host "${this.name}" did not close within 5000ms`)),
          5000
        );
      }),
    ]).finally(() => clearTimeout(timeout));
  }
}

/**
 * Registers the same pooling the production `RemoteHostManager` does, directly against
 * `launchRemoteHost`, so core tests exercise the real `describe`/`attach`/launcher seam without
 * depending on Task Manager.
 */
export function createTestHostManager(
  logger: Logger,
  reuse: { maxAgeMs: number; maxRuns: number } = {
    maxAgeMs: 60_000,
    maxRuns: Number.MAX_SAFE_INTEGER,
  }
) {
  return (graphs: RemoteHostGraphs): RemoteHostManager => {
    const pools = new Map<string, TestLeasePool<RemoteSession<unknown>>>();
    const poolFor = (graphId: string) => {
      const pool = pools.get(graphId);
      if (!pool) throw new Error(`Remote graph "${graphId}" has no host pool`);
      return pool;
    };
    return {
      async start(graphIds) {
        for (const graphId of graphIds) {
          const pool = new TestLeasePool<RemoteSession<unknown>>(
            async () => {
              const launch = graphs.describe(graphId);
              const connection = await launchRemoteHost(launch, logger);
              const session = graphs.attach(graphId, connection);
              return {
                value: session,
                close: () => connection.close(),
                alive: () => connection.alive(),
              };
            },
            reuse,
            Date.now,
            graphId
          );
          pools.set(graphId, pool);
          await pool.warm();
        }
      },
      acquire: (graphId, options) =>
        poolFor(graphId).acquire(options.settingsKey, options.signal, {
          runId: options.runId,
          parent: options.parent,
        }),
      associateScheduledChild: (graphId, childExecutionId, parent) =>
        poolFor(graphId).associateScheduledChild(childExecutionId, parent),
      reserveScheduledChild: (graphId, parent) => poolFor(graphId).reserveScheduledChild(parent),
      bindScheduledChild: (graphId, slot, childExecutionId) =>
        poolFor(graphId).bindScheduledChild(slot, childExecutionId),
      releaseScheduledReservation: (graphId, slot) =>
        poolFor(graphId).releaseScheduledReservation(slot),
      async stop() {
        await Promise.all([...pools.values()].map((pool) => pool.stop()));
        pools.clear();
      },
    };
  };
}
