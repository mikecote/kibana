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

/** Backend selected by Core configuration. Callers register a graph, not a placement. */
/** How a host runs: on main over a loopback session, in a worker thread, or in a child process. */
export type RemoteHostMode = 'worker_thread' | 'in_process' | 'child_process';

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

export interface RemoteScopeFacts {
  readonly runState?: RemoteRunState;
  readonly stepOutputLimits?: ReadonlyMap<string, number>;
  readonly stepTypes?: ReadonlyMap<string, string>;
  readonly definitionFacts?: RemoteRunDefinitionFacts;
}

/**
 * Handed to a coordinator binding next to `ScopeLookup`, so a capability can store trusted facts on
 * an open scope after the fact. For example a task's `openRun` supplies what a dispatcher used to
 * pass to `openScope`. Facts a scope already holds are replaced.
 */
export interface ScopeFactsWriter {
  setFacts(scopeId: string, facts: RemoteScopeFacts): void;
}

/** Builds a coordinator capability. Most only need `scopes`; `facts` is for those that write. */
export type ScopeBindingFactory = (scopes: ScopeLookup, facts: ScopeFactsWriter) => object;

export interface RemoteRegistration {
  readonly id: string;
  readonly root: ServiceToken<unknown>;
  readonly contributions: readonly ServiceToken<unknown>[];
  /** Executor providers this graph injects, such as its step catalogue. */
  readonly dependencies?: readonly ServiceToken<unknown>[];
}

export interface RemoteSession<T> {
  readonly stub: T;
  /** Opens the main-side record for one run. `state` stays on main and is never serialized. */
  openScope(state: unknown, facts?: RemoteScopeFacts): string;
  closeScope(scopeId: string): void;
  getScope<TState>(scopeId: string): TState;
}

/** What one host has used so far. Each field is present only where the mode can measure it. */
export interface RemoteHostUsage {
  /** CPU time of the host, in microseconds. */
  readonly cpuUserUs?: number;
  readonly cpuSystemUs?: number;
  /** Peak resident set size, in bytes. Process hosts only. */
  readonly maxRssBytes?: number;
  readonly rssBytes?: number;
  readonly heapUsedBytes?: number;
  readonly heapSizeLimitBytes?: number;
}

/** How a host ended: asked to close, killed by its owner, out of memory, or died on its own. */
export interface RemoteHostExit {
  readonly reason: 'closed' | 'killed' | 'oom' | 'crashed';
  readonly detail?: string;
}

/**
 * A live remote host, however it was launched. Whoever launched it owns it: when it starts, how
 * many runs it serves and when it is killed are the owner's decisions.
 */
export interface RemoteHostConnection {
  /** The executor stub, handed to Core so it can build a `RemoteSession` around it. */
  readonly stub: unknown;
  /** Fires on exit, crash, kill, or transport loss, whichever comes first. */
  readonly terminated: AbortSignal;
  alive(): boolean;
  /** Graceful shutdown: disconnect/terminate, falling back to a forced kill after a short wait. */
  close(): Promise<void>;
  /** Immediate forced termination: terminates the thread or sends `SIGKILL` to the process. */
  kill(reason: Error): Promise<void>;
  /** Why the host ended. `undefined` while it is still running. */
  exit(): RemoteHostExit | undefined;
  /** Reads what the host has used. Resolves with what it could read once the host is gone. */
  usage(): Promise<RemoteHostUsage>;
}

/** Resource and process settings the launcher applies to one host. */
export interface RemoteHostOptions {
  /** V8 old-space ceiling in MiB. */
  readonly maxOldGenerationMb: number;
  /** V8 young-generation size in MiB: `resourceLimits` for a thread, a semi-space flag for a process. */
  readonly maxYoungGenerationMb?: number;
  /** Extra Node flags for a child process, such as `--optimize-for-size`. Ignored for threads. */
  readonly execArgv?: readonly string[];
  /** Extra environment for a child process, such as `LD_PRELOAD` and `MALLOC_CONF`. Ignored for threads. */
  readonly env?: Readonly<Record<string, string>>;
}

/**
 * What to launch for one graph in one mode. `in_process` has nothing to spawn, so Core supplies
 * the connection itself.
 */
export type RemoteHostLaunch =
  | {
      readonly mode: 'worker_thread';
      readonly id: string;
      readonly entry: string;
      readonly workerData: RemoteWorkerSpec;
      /**
       * Set when `entry` is a prebuilt `graph.mjs` bundle. The thread boots straight from the
       * bundle, so it gets the graph signature instead of the full spec.
       */
      readonly bundled?: { readonly signature: string };
      readonly gateway: object;
    }
  | {
      readonly mode: 'child_process';
      readonly id: string;
      readonly entry: string;
      readonly signature: string;
      readonly gateway: object;
    }
  | {
      readonly mode: 'in_process';
      readonly id: string;
      start(): Promise<RemoteHostConnection>;
    };

/**
 * Public setup contract. Plugins `register` a graph and `bind` the capabilities it calls back
 * to. Task Manager is the only expected caller of `describe` and `attach`: it decides the mode,
 * starts hosts, keeps them warm and kills them.
 *
 * @public
 */
export interface RemoteSetup {
  register(registration: RemoteRegistration): void;
  bind(token: ServiceToken<unknown>, factory: ScopeBindingFactory): void;
  /** Uses Core-owned clients instead of direct worker clients for an executor capability. */
  bindInProcess(token: ServiceToken<unknown>, factory: ScopeBindingFactory): void;
  /**
   * Resolves once Core has built every registered graph, which happens after plugins have
   * started. `describe` and `attach` are only valid after that.
   */
  whenStarted(): Promise<void>;
  /** What to launch for a registered graph in the given mode. Available once Core has started. */
  describe(graphId: string, mode: RemoteHostMode): RemoteHostLaunch;
  /** Wires a launched host to the scope registry and returns the session for its runs. */
  attach(graphId: string, connection: RemoteHostConnection): RemoteSession<unknown>;
}
