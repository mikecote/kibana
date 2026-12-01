/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import type { ServiceToken } from '@kbn/core-di';
import type { RemoteWorkerSpec } from '@kbn/core-remote-common';
import type { RemoteLeaseParent } from './lease_parent_context';

/** Backend selected by Core configuration. Callers register a graph, not a placement. */
export type RemoteBackend = 'worker_thread' | 'in_process' | 'child_process';

export interface RemoteRunState {
  readonly workflowRunId: string;
  readonly workflowId: string;
  readonly workflowName: string;
  readonly spaceId: string;
  readonly admittedChildren: ReadonlySet<string>;
}

export interface RemoteRunDefinitionFacts {
  readonly workflowVersion?: number;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly parent?: { readonly workflowId: string; readonly executionId: string };
  /**
   * Coordinator copy of the persisted execution input that selects the
   * attack-discovery index. Absent means ad-hoc. Workers cannot set it.
   */
  readonly attackDiscoveryPersistence?: 'scheduled';
}

export interface ScopeLookup {
  /** Coordinator-only persisted provenance and ancestry, never executor-supplied. */
  getRunDefinitionFacts(scopeId: string): RemoteRunDefinitionFacts;
  /** Coordinator-only metadata installed by the dispatcher, never by the executor. */
  getRunState(scopeId: string): RemoteRunState;
  /** Coordinator-only persisted-definition type; unknown steps fail closed. */
  resolveStepType(scopeId: string, stepId: string): string;
  /** Coordinator-only persisted-step policy; unknown steps fail closed. */
  resolveStepOutputLimit(scopeId: string, stepId: string): number;
  /** Coordinator-only admission after a successful child start. */
  admitChild(scopeId: string, childId: string): void;
  get<T>(scopeId: string): T;
  /** Scope lifetime is a cancellation signal, including transport failure. */
  getAbortSignal(scopeId: string): AbortSignal;
}

export interface RemoteRegistration {
  readonly id: string;
  readonly root: ServiceToken<unknown>;
  readonly contributions: readonly ServiceToken<unknown>[];
  /** Executor providers this graph injects, such as its step catalogue. */
  readonly dependencies?: readonly ServiceToken<unknown>[];
}

export interface RemoteSession<T> {
  readonly stub: T;
  openScope(
    state: unknown,
    runState?: RemoteRunState,
    stepOutputLimits?: ReadonlyMap<string, number>,
    stepTypes?: ReadonlyMap<string, string>,
    definitionFacts?: RemoteRunDefinitionFacts
  ): string;
  closeScope(scopeId: string): void;
  getScope<TState>(scopeId: string): TState;
}

export interface RemoteLease<T> extends RemoteSession<T> {
  /** Release after all scopes are closed; discard a damaged host instead of reusing it. */
  release(discard?: boolean): Promise<void>;
}

/**
 * A live remote host, however it was spawned. The owner (a `RemoteHostManager`) decides when to
 * create, reuse, retire or kill one; this is only the handle to an already-launched host.
 */
export interface RemoteHostConnection {
  /** The executor stub, handed to Core so it can build a `RemoteSession` around it. */
  readonly stub: unknown;
  /** Fires on exit, crash, kill, or transport loss, whichever comes first. */
  readonly terminated: AbortSignal;
  alive(): boolean;
  /** Graceful shutdown: disconnect/terminate, falling back to a forced kill after a short wait. */
  close(): Promise<void>;
  /** Immediate forced termination, for a host that is not responding to `close()`. */
  kill(reason: Error): Promise<void>;
  /** Present only where the backend can sample it out-of-band (a separate OS process). */
  rssBytes?(): Promise<number>;
}

/**
 * What to launch for one graph, as decided by Core from its registration and configured backend.
 * `in_process` has nothing to spawn, so Core supplies the connection itself.
 */
export type RemoteHostLaunch =
  | {
      readonly backend: 'worker_thread';
      readonly id: string;
      readonly entry: string;
      readonly workerData: RemoteWorkerSpec;
      /**
       * Set when `entry` is a prebuilt `graph.mjs` bundle. The thread boots straight from the
       * bundle, so it gets the graph signature instead of the full spec.
       */
      readonly bundled?: { readonly signature: string };
      readonly gateway: object;
      readonly maxOldGenerationSizeMb: number;
    }
  | {
      readonly backend: 'child_process';
      readonly id: string;
      readonly entry: string;
      readonly signature: string;
      readonly gateway: object;
      readonly maxOldGenerationSizeMb: number;
    }
  | {
      readonly backend: 'in_process';
      readonly id: string;
      start(): Promise<RemoteHostConnection>;
    };

/** Core's side of the seam: what to launch for a graph, and how to wire a launched host back in. */
export interface RemoteHostGraphs {
  describe(graphId: string): RemoteHostLaunch;
  /** Registers a launched connection's scopes with Core and returns the session to lease out. */
  attach(graphId: string, connection: RemoteHostConnection): RemoteSession<unknown>;
}

/**
 * Owns host lifecycle policy for every registered graph: when a host starts, how many run, reuse
 * and retirement, and killing one that does not respond to cooperative cancellation. Task Manager
 * implements this and registers it with `RemoteSetup.setHostManager` during its own `setup()`.
 */
export interface RemoteHostManager {
  start(graphIds: readonly string[]): Promise<void>;
  acquire(
    graphId: string,
    options: {
      settingsKey: string;
      runId: string;
      signal?: AbortSignal;
      parent?: RemoteLeaseParent;
    }
  ): Promise<{
    value: RemoteSession<unknown>;
    parentToken: object;
    release(discard?: boolean): Promise<void>;
  }>;
  associateScheduledChild(
    graphId: string,
    childExecutionId: string,
    parent: RemoteLeaseParent
  ): void;
  reserveScheduledChild(graphId: string, parent: RemoteLeaseParent): string;
  bindScheduledChild(graphId: string, slot: string, childExecutionId: string): void;
  releaseScheduledReservation(graphId: string, slot: string): void;
  stop(): Promise<void>;
}

/**
 * Public setup contract. `register` declares a graph. `bind` supplies a coordinator-side
 * implementation. `setHostManager` must be called during `setup()`, before Core starts any graph;
 * Task Manager is the only expected caller.
 *
 * @public
 */
export interface RemoteSetup {
  register(registration: RemoteRegistration): void;
  bind(token: ServiceToken<unknown>, factory: (scopes: ScopeLookup) => object): void;
  /** Uses Core-owned clients instead of direct worker clients for an executor capability. */
  bindInProcess(token: ServiceToken<unknown>, factory: (scopes: ScopeLookup) => object): void;
  /** Registers who spawns and owns hosts. Core's `start()` fails if nothing is registered. */
  setHostManager(create: (graphs: RemoteHostGraphs) => RemoteHostManager): void;
  /** Acquires exclusive use of a warm graph; changed settings retire the previous host. */
  lease<T>(
    id: string,
    options?: { settingsKey?: string; signal?: AbortSignal; runId?: string }
  ): Promise<RemoteLease<T>>;
}
