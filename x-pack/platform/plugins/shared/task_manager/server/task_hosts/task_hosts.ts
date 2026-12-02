/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { Logger } from '@kbn/logging';
import { startRemoteHost } from '@kbn/core-remote-host-server';
import type {
  RemoteHostConnection,
  RemoteHostExit,
  RemoteHostMode,
  RemoteHostOptions,
  RemoteHostUsage,
  RemoteSession,
  RemoteSetup,
} from '@kbn/core-remote-server';
import type { TaskExecutionConfig } from '../config';

/** What Task Manager needs from Core to run hosts. */
export type TaskHostsRemote = Pick<RemoteSetup, 'whenStarted' | 'describe' | 'attach'>;

/** Where a run's host came from. */
export type HostOrigin =
  /** Started for this run, because no host had room and none was warm. */
  | 'cold'
  /** A fresh idle host that was kept ready. */
  | 'warm'
  /** An idle host that already served earlier runs. */
  | 'reused'
  /** A host that was already running other tasks. */
  | 'shared';

export interface HostLease {
  readonly hostId: number;
  readonly mode: RemoteHostMode;
  readonly origin: HostOrigin;
  /** How long the host took to start, in milliseconds. */
  readonly spawnMs: number;
  /** The executor stub of the host's graph root. */
  readonly root: unknown;
  /** Aborts when the host ends, however it ends. */
  readonly terminated: AbortSignal;
  openScope(state: unknown): string;
  usage(): Promise<RemoteHostUsage>;
  exit(): RemoteHostExit | undefined;
  /** How many runs are on the host right now, this one included. */
  occupants(): number;
  /** Ends the host at once, taking every run on it down. */
  kill(reason: Error): Promise<void>;
  /** Closes the run's scopes and hands the host back. Safe to call twice. */
  release(): Promise<void>;
}

interface Host {
  readonly id: number;
  readonly graphId: string;
  readonly connection: RemoteHostConnection;
  readonly session: RemoteSession<unknown>;
  readonly spawnMs: number;
  /** Leases taken over the host's life. */
  served: number;
  /** Runs on the host right now: lease id to task type. */
  readonly active: Map<number, string>;
  ending?: Promise<void>;
}

const YOUNG_GENERATION_MB = 4;

/**
 * The launcher options for one host: the memory profile the task isolation measurements used.
 * `LD_PRELOAD` and `MALLOC_CONF` pass through to a child process when the Kibana process has
 * them, which is how jemalloc reaches it. A thread shares the Kibana process, so its allocator
 * and `--optimize-for-size` come from how Kibana itself was started.
 */
export const hostOptions = (
  config: Pick<TaskExecutionConfig, 'max_heap_mb'>,
  env: NodeJS.ProcessEnv = process.env
): RemoteHostOptions => {
  const passthrough: Record<string, string> = {};
  if (env.LD_PRELOAD) {
    passthrough.LD_PRELOAD = env.LD_PRELOAD;
    passthrough.MALLOC_CONF = env.MALLOC_CONF ?? 'narenas:2,dirty_decay_ms:0,muzzy_decay_ms:0';
  } else if (env.MALLOC_CONF) {
    passthrough.MALLOC_CONF = env.MALLOC_CONF;
  }
  return {
    maxOldGenerationMb: config.max_heap_mb,
    maxYoungGenerationMb: YOUNG_GENERATION_MB,
    execArgv: ['--optimize-for-size'],
    env: passthrough,
  };
};

/**
 * Starts, places runs on, keeps warm and ends the hosts that worker tasks run in.
 *
 * - A run goes to a live host of its graph that runs fewer tasks of its type than `tasks_per_host`
 *   allows, busy hosts first. When none has room it takes an idle host, then starts one.
 * - Task Manager keeps `warm_hosts` idle hosts per graph, started ahead of time.
 * - A host accepts runs until it has served `max_runs_per_host`, then ends when its last run
 *   returns.
 * - In `in_process` mode there is one host per graph, built once on main, and every run uses it.
 */
export class TaskHosts {
  private readonly hosts = new Map<string, Host[]>();
  private readonly starting = new Map<string, number>();
  private readonly inProcessHosts = new Map<string, Promise<Host>>();
  private nextHostId = 1;
  private nextLeaseId = 1;
  private stopped = false;

  constructor(
    private readonly remote: TaskHostsRemote,
    private readonly config: TaskExecutionConfig,
    private readonly logger: Logger,
    private readonly now: () => number = Date.now
  ) {}

  public get mode(): RemoteHostMode {
    return this.config.mode;
  }

  /** Starts the warm hosts once Core has built the graphs. Does not block Task Manager's start. */
  public start(graphIds: readonly string[]): void {
    void this.remote
      .whenStarted()
      .then(() => Promise.all(graphIds.map((graphId) => this.ensureWarm(graphId))))
      .catch((error) => this.logger.error(`Failed to start warm task hosts: ${error.message}`));
  }

  public async acquire(
    graphId: string,
    taskType: string,
    definitionTasksPerHost?: number
  ): Promise<HostLease> {
    if (this.stopped) throw new Error('Task Manager is stopping');
    if (this.config.mode === 'in_process') {
      const host = await this.inProcessHost(graphId);
      return this.take(host, taskType, 'shared');
    }
    const limit = this.config.tasks_per_host[taskType] ?? definitionTasksPerHost ?? 1;
    const found = this.findRoom(graphId, taskType, limit);
    if (found) {
      const lease = this.take(found.host, taskType, found.origin);
      // Replace a warm host only once this run holds it, or it still counts as idle. A host that
      // serves more than one run returns to the warm set when the run ends, so only a host that
      // ends after its run needs a replacement now.
      if (found.origin === 'warm' && this.config.max_runs_per_host <= 1) {
        void this.ensureWarm(graphId);
      }
      return lease;
    }
    return this.startHost(graphId, taskType);
  }

  /** Kills every live host. Runs on them fail as a host exit. */
  public async stop(): Promise<void> {
    this.stopped = true;
    const all = [...this.hosts.values()].flat();
    this.hosts.clear();
    this.inProcessHosts.clear();
    await Promise.all(
      all.map((host) =>
        host.connection.kill(new Error('Task Manager is stopping')).catch((error) => {
          this.logger.warn(`Failed to kill task host ${host.id}: ${error.message}`);
        })
      )
    );
  }

  /** Test and diagnostics view: live hosts per graph. */
  public snapshot(): Array<{ graphId: string; hostId: number; served: number; active: number }> {
    return [...this.hosts.values()].flat().map((host) => ({
      graphId: host.graphId,
      hostId: host.id,
      served: host.served,
      active: host.active.size,
    }));
  }

  private liveHosts(graphId: string): Host[] {
    return (this.hosts.get(graphId) ?? []).filter(
      (host) => !host.ending && host.connection.alive()
    );
  }

  private isIdle(host: Host): boolean {
    return host.active.size === 0 && host.served < this.config.max_runs_per_host;
  }

  private findRoom(
    graphId: string,
    taskType: string,
    limit: number
  ): { host: Host; origin: HostOrigin } | undefined {
    const room = this.liveHosts(graphId).filter((host) => {
      if (host.served >= this.config.max_runs_per_host) return false;
      let ofType = 0;
      for (const type of host.active.values()) if (type === taskType) ofType++;
      return ofType < limit;
    });
    const busy = room.find((host) => host.active.size > 0);
    if (busy) return { host: busy, origin: 'shared' };
    const reused = room.find((host) => host.served > 0);
    if (reused) return { host: reused, origin: 'reused' };
    const warm = room[0];
    return warm ? { host: warm, origin: 'warm' } : undefined;
  }

  /** Reserves a place on the host. Synchronous, so two runs never claim the same room. */
  private take(host: Host, taskType: string, origin: HostOrigin): HostLease {
    const leaseId = this.nextLeaseId++;
    host.served++;
    host.active.set(leaseId, taskType);
    const scopeIds = new Set<string>();
    let released = false;
    return {
      hostId: host.id,
      mode: this.config.mode,
      origin,
      spawnMs: host.spawnMs,
      root: host.session.stub,
      terminated: host.connection.terminated,
      openScope: (state) => {
        const scopeId = host.session.openScope(state);
        scopeIds.add(scopeId);
        return scopeId;
      },
      usage: () => host.connection.usage(),
      exit: () => host.connection.exit(),
      occupants: () => host.active.size,
      kill: (reason) => host.connection.kill(reason),
      release: async () => {
        if (released) return;
        released = true;
        for (const scopeId of scopeIds) {
          try {
            host.session.closeScope(scopeId);
          } catch (error) {
            this.logger.debug(`Closing scope ${scopeId} failed: ${error.message}`);
          }
        }
        host.active.delete(leaseId);
        await this.settle(host);
      },
    };
  }

  /** Decides what happens to a host once a run has left it. */
  private async settle(host: Host): Promise<void> {
    if (this.config.mode === 'in_process') return;
    if (!host.connection.alive()) {
      this.remove(host);
      return;
    }
    if (host.active.size > 0) return;
    const exhausted = host.served >= this.config.max_runs_per_host;
    const idle = this.liveHosts(host.graphId).filter((candidate) => this.isIdle(candidate));
    if (exhausted || idle.length > this.config.warm_hosts) await this.end(host);
  }

  private end(host: Host): Promise<void> {
    host.ending ??= (async () => {
      this.remove(host);
      try {
        await host.connection.close();
      } catch (error) {
        this.logger.warn(`Failed to close task host ${host.id}: ${error.message}`);
      }
    })();
    return host.ending;
  }

  private remove(host: Host): void {
    const list = this.hosts.get(host.graphId);
    if (!list) return;
    const index = list.indexOf(host);
    if (index >= 0) list.splice(index, 1);
  }

  private async ensureWarm(graphId: string): Promise<void> {
    if (this.config.mode === 'in_process') {
      await this.inProcessHost(graphId);
      return;
    }
    const idle = this.liveHosts(graphId).filter((host) => this.isIdle(host)).length;
    const deficit = this.config.warm_hosts - idle - (this.starting.get(graphId) ?? 0);
    const starts: Array<Promise<unknown>> = [];
    for (let i = 0; i < deficit && !this.stopped; i++) {
      starts.push(
        this.launch(graphId).catch((error) => {
          this.logger.error(`Failed to start a warm task host for "${graphId}": ${error.message}`);
        })
      );
    }
    await Promise.all(starts);
  }

  private inProcessHost(graphId: string): Promise<Host> {
    let host = this.inProcessHosts.get(graphId);
    if (!host) {
      host = this.launch(graphId).then(({ host: started }) => started);
      this.inProcessHosts.set(graphId, host);
      // A failed start must not stick: the next run tries again.
      host.catch(() => this.inProcessHosts.delete(graphId));
    }
    return host;
  }

  /** Starts a host for one run. The run is reserved on it before any other run can see it. */
  private async startHost(graphId: string, taskType: string): Promise<HostLease> {
    const { lease } = await this.launch(graphId, taskType);
    if (!lease) throw new Error('Task host started without a reservation');
    return lease;
  }

  private async launch(
    graphId: string,
    reserveFor?: string
  ): Promise<{ host: Host; lease?: HostLease }> {
    this.starting.set(graphId, (this.starting.get(graphId) ?? 0) + 1);
    const startedAt = this.now();
    try {
      const { connection, session } = await startRemoteHost(
        this.remote,
        graphId,
        this.config.mode,
        hostOptions(this.config),
        this.logger
      );
      const host: Host = {
        id: this.nextHostId++,
        graphId,
        connection,
        session,
        spawnMs: this.now() - startedAt,
        served: 0,
        active: new Map(),
      };
      if (this.stopped) {
        await connection.kill(new Error('Task Manager is stopping'));
        throw new Error('Task Manager is stopping');
      }
      // Reserve and register in the same synchronous step.
      const lease = reserveFor === undefined ? undefined : this.take(host, reserveFor, 'cold');
      const list = this.hosts.get(graphId) ?? [];
      list.push(host);
      this.hosts.set(graphId, list);
      connection.terminated.addEventListener(
        'abort',
        () => {
          this.remove(host);
          // However a host ended, keep the warm set at its size.
          if (!this.stopped) void this.ensureWarm(graphId);
        },
        { once: true }
      );
      return { host, lease };
    } finally {
      this.starting.set(graphId, (this.starting.get(graphId) ?? 1) - 1);
    }
  }
}
