/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { registerRemoteLeaseParents, getRemoteLeaseParent } from '@kbn/core-remote-server';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { MessageChannel } from 'node:worker_threads';
import {
  openPortSession,
  watchTransport,
  getIpcMessageDelayMs,
  remoteTokenId,
  selectRemoteDeclarations,
  type RemoteModule,
  type RemoteWorkerSpec,
} from '@kbn/core-remote-common';
import type { Logger } from '@kbn/logging';
import type { ServiceToken } from '@kbn/core-di';
import type {
  RemoteBackend,
  RemoteHostConnection,
  RemoteHostGraphs,
  RemoteHostLaunch,
  RemoteHostManager,
  RemoteLease,
  RemoteRegistration,
  RemoteSession,
  RemoteSetup,
  ScopeLookup,
  RemoteRunState,
  RemoteRunDefinitionFacts,
  RemoteLeaseParent,
} from '@kbn/core-remote-server';
import { buildExecutor } from './build_executor';
import { CoordinatorGateway } from './coordinator_gateway';
import { createBridge } from './executor_bridge';
import { graphSignature } from './graph_signature';

const loadModule = createRequire(__filename);
const ENTRY = loadModule.resolve('./remote_worker_entry');

interface Graph {
  readonly spec: RemoteWorkerSpec;
  readonly coordinator: Map<string, object>;
  readonly gateway: CoordinatorGateway;
}

/**
 * Core-owned remote execution surface. Plugins register graphs and bind coordinator
 * capabilities; Task Manager registers the host manager that actually spawns and owns hosts.
 * Core's own job is what makes a host useful: the spec built from plugin declarations, the
 * main-Kibana end of the RPC channel, and the scope registry.
 */
export class RemoteService implements RemoteSetup {
  private readonly modules: RemoteModule[] = [];
  private readonly registrations = new Map<string, RemoteRegistration>();
  private readonly bindings = new Map<string, (scopes: ScopeLookup) => object>();
  private readonly inProcessBindings = new Map<string, (scopes: ScopeLookup) => object>();
  private readonly graphs = new Map<string, Graph>();
  private readonly scopes = new Map<string, unknown>();
  private readonly runStates = new Map<
    string,
    RemoteRunState & { admittedChildren: Set<string> }
  >();
  private readonly definitionFacts = new Map<string, RemoteRunDefinitionFacts>();
  private readonly stepTypes = new Map<string, ReadonlyMap<string, string>>();
  private readonly stepOutputLimits = new Map<string, ReadonlyMap<string, number>>();
  private readonly leaseParentTokens = new Map<
    string,
    {
      token: object;
      associateChild: (childExecutionId: string, parent: RemoteLeaseParent) => void;
      reserveChild: (parent: RemoteLeaseParent) => string;
      bindChild: (slot: string, childExecutionId: string) => void;
      releaseChild: (slot: string) => void;
    }
  >();
  private readonly scopeControllers = new Map<string, AbortController>();
  private hostManagerFactory?: (graphs: RemoteHostGraphs) => RemoteHostManager;
  private hostManager?: RemoteHostManager;
  private backend: RemoteBackend = 'worker_thread';
  private started = false;
  private readonly lookup: ScopeLookup = {
    getRunDefinitionFacts: (scopeId) => {
      const facts = this.definitionFacts.get(scopeId);
      if (!facts) throw new Error('Unknown remote run definition facts');
      return structuredClone(facts);
    },
    resolveStepType: (scopeId, stepId) => {
      const type = this.stepTypes.get(scopeId)?.get(stepId);
      if (type === undefined) throw new Error('Unknown remote step definition');
      return type;
    },
    resolveStepOutputLimit: (scopeId, stepId) => {
      const limit = this.stepOutputLimits.get(scopeId)?.get(stepId);
      if (limit === undefined) throw new Error('Unknown remote step output policy');
      return limit;
    },
    getRunState: (scopeId) => {
      const state = this.runStates.get(scopeId);
      if (!state) throw new Error('Unknown remote run scope');
      return { ...state, admittedChildren: new Set(state.admittedChildren) };
    },
    admitChild: (scopeId, childId) => {
      const state = this.runStates.get(scopeId);
      if (!state) throw new Error('Unknown remote run scope');
      state.admittedChildren.add(childId);
    },
    getAbortSignal: (scopeId) => {
      const controller = this.scopeControllers.get(scopeId);
      if (!controller) throw new Error(`Unknown remote invocation scope "${scopeId}"`);
      return controller.signal;
    },
    get: <T>(scopeId: string): T => {
      if (!this.scopes.has(scopeId)) {
        throw new Error(`Unknown remote invocation scope "${scopeId}"`);
      }
      return this.scopes.get(scopeId) as T;
    },
  };

  constructor(
    private readonly logger: Logger,
    private readonly limits: { maxOldGenerationSizeMb: number; bundleDirectory?: string } = {
      maxOldGenerationSizeMb: 1024,
    }
  ) {
    registerRemoteLeaseParents(this.lookup, (scopeId) => {
      const token = this.leaseParentTokens.get(scopeId);
      const controller = this.scopeControllers.get(scopeId);
      return token && controller
        ? {
            token: token.token,
            signal: controller.signal,
            associateChild: token.associateChild,
            reserveChild: token.reserveChild,
            bindChild: token.bindChild,
            releaseChild: token.releaseChild,
          }
        : undefined;
    });
  }

  public discover(pluginPaths: readonly string[]): void {
    for (const pluginPath of pluginPaths) {
      const tsEntry = join(pluginPath, 'server', 'remote', 'index.ts');
      const jsEntry = join(pluginPath, 'server', 'remote', 'index.js');
      const entry = existsSync(tsEntry) ? tsEntry : existsSync(jsEntry) ? jsEntry : undefined;
      if (!entry) continue;
      // Discovery loads the declaration entry only. Implementation modules stay behind their declared paths.
      const loaded = loadModule(entry) as { remoteModule?: RemoteModule };
      if (!loaded.remoteModule) {
        throw new Error(`${entry} must export remoteModule`);
      }
      this.modules.push(loaded.remoteModule);
      this.logger.info(`Discovered remote module ${entry}`);
    }
  }

  public register(registration: RemoteRegistration): void {
    if (this.registrations.has(registration.id)) {
      throw new Error(`Remote graph "${registration.id}" is already registered`);
    }
    this.registrations.set(registration.id, registration);
  }

  public bind(token: ServiceToken<unknown>, factory: (scopes: ScopeLookup) => object): void {
    this.bindings.set(remoteTokenId(token), factory);
  }

  public bindInProcess(
    token: ServiceToken<unknown>,
    factory: (scopes: ScopeLookup) => object
  ): void {
    this.inProcessBindings.set(remoteTokenId(token), factory);
  }

  public setHostManager(create: (graphs: RemoteHostGraphs) => RemoteHostManager): void {
    if (this.started) {
      throw new Error('setHostManager must be called before Core starts remote execution');
    }
    if (this.hostManagerFactory) {
      throw new Error('A remote host manager is already registered');
    }
    this.hostManagerFactory = create;
  }

  public async lease<T>(
    id: string,
    options: { settingsKey?: string; signal?: AbortSignal; runId?: string } = {}
  ): Promise<RemoteLease<T>> {
    if (!this.hostManager) {
      throw new Error(
        `Remote graph "${id}" has no host manager; Task Manager must call setHostManager during setup`
      );
    }
    const manager = this.hostManager;
    const acquired = await manager.acquire(id, {
      settingsKey: options.settingsKey ?? '',
      runId: options.runId ?? 'unknown',
      signal: options.signal,
      parent: getRemoteLeaseParent(),
    });
    const session = acquired.value as RemoteSession<T>;
    const scopeIds = new Set<string>();
    let released = false;
    const assertActive = () => {
      if (released) throw new Error('Remote lease is released');
    };
    const stub = new Proxy(session.stub as object, {
      get(target, property) {
        assertActive();
        if (property === 'then' || property === 'catch' || property === 'finally') return;
        const member = Reflect.get(target, property);
        return typeof member === 'function'
          ? (...args: unknown[]) => {
              assertActive();
              return Reflect.apply(member, target, args);
            }
          : member;
      },
    }) as T;
    return {
      stub,
      openScope: (state, runState, stepOutputLimits, stepTypes, definitionFacts) => {
        assertActive();
        const scopeId = session.openScope(
          state,
          runState,
          stepOutputLimits,
          stepTypes,
          definitionFacts
        );
        scopeIds.add(scopeId);
        this.leaseParentTokens.set(scopeId, {
          token: acquired.parentToken,
          associateChild: (childExecutionId, parent) =>
            manager.associateScheduledChild(id, childExecutionId, parent),
          reserveChild: (parent) => manager.reserveScheduledChild(id, parent),
          bindChild: (slot, childExecutionId) =>
            manager.bindScheduledChild(id, slot, childExecutionId),
          releaseChild: (slot) => manager.releaseScheduledReservation(id, slot),
        });
        return scopeId;
      },
      closeScope: (scopeId) => {
        if (scopeIds.delete(scopeId)) session.closeScope(scopeId);
      },
      getScope: <TState>(scopeId: string) => {
        assertActive();
        if (!scopeIds.has(scopeId)) throw new Error('Scope does not belong to this lease');
        return session.getScope<TState>(scopeId);
      },
      release: async (discard) => {
        if (released) return;
        released = true;
        for (const scopeId of scopeIds) session.closeScope(scopeId);
        scopeIds.clear();
        await acquired.release(discard);
      },
    };
  }

  public async start(backend: RemoteBackend): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.backend = backend;
    if (this.registrations.size === 0) {
      this.logger.info('No remote graphs registered; skipping remote startup');
      return;
    }
    if (!this.hostManagerFactory) {
      throw new Error(
        'No remote host manager registered for core.remote; Task Manager must call setHostManager during setup'
      );
    }
    this.logger.info('Starting remote execution with backend ' + backend);
    for (const registration of this.registrations.values()) {
      const spec = this.buildSpec(registration);
      const coordinator = this.materializeCoordinator(spec);
      this.graphs.set(registration.id, {
        spec,
        coordinator,
        gateway: new CoordinatorGateway(coordinator),
      });
    }
    this.hostManager = this.hostManagerFactory({
      describe: (id) => this.describe(id),
      attach: (id, connection) => this.attach(id, connection),
    });
    await this.hostManager.start([...this.registrations.keys()]);
  }

  public async stop(): Promise<void> {
    try {
      await this.hostManager?.stop();
    } catch (error) {
      this.logger.error(error);
      throw error;
    } finally {
      this.scopes.clear();
    }
  }

  private describe(id: string): RemoteHostLaunch {
    const graph = this.graphs.get(id);
    if (!graph) throw new Error(`Remote graph "${id}" is not registered`);
    if (this.backend === 'in_process') {
      return { backend: 'in_process', id, start: () => this.startInProcess(id, graph) };
    }
    if (this.backend === 'child_process') {
      const entry = join(this.bundleDirectory(), id, 'graph.mjs');
      if (!existsSync(entry)) throw new Error(`Remote bundle missing: ${entry}`);
      // Reject invalid measurement settings before the caller allocates a child.
      getIpcMessageDelayMs();
      return {
        backend: 'child_process',
        id,
        entry,
        signature: graphSignature(graph.spec),
        gateway: graph.gateway,
        maxOldGenerationSizeMb: this.getMaxOldGenerationSizeMb(),
      };
    }
    const bundledEntry = join(this.bundleDirectory(), id, 'graph.mjs');
    return {
      backend: 'worker_thread',
      id,
      entry: existsSync(bundledEntry) ? bundledEntry : ENTRY,
      workerData: graph.spec,
      ...(existsSync(bundledEntry) ? { bundled: { signature: graphSignature(graph.spec) } } : {}),
      gateway: graph.gateway,
      maxOldGenerationSizeMb: this.getMaxOldGenerationSizeMb(),
    };
  }

  private bundleDirectory(): string {
    return (
      this.limits.bundleDirectory ?? process.env.KBN_REMOTE_BUNDLE_DIR ?? 'target/remote_bundles'
    );
  }

  private getMaxOldGenerationSizeMb(): number {
    const envVal = process.env.KBN_REMOTE_MAX_OLD_SPACE_MB;
    if (envVal) {
      const parsed = Number.parseInt(envVal, 10);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
    return this.limits.maxOldGenerationSizeMb;
  }

  /** Registers a launched host's scopes with Core and returns the session the caller leases out. */
  private attach(id: string, connection: RemoteHostConnection): RemoteSession<unknown> {
    const scopeIds = new Set<string>();
    let closed = false;
    const endScope = (scopeId: string, reason: Error) => {
      if (!scopeIds.delete(scopeId)) return;
      const controller = this.scopeControllers.get(scopeId);
      this.scopeControllers.delete(scopeId);
      this.leaseParentTokens.delete(scopeId);
      this.scopes.delete(scopeId);
      this.runStates.delete(scopeId);
      this.stepOutputLimits.delete(scopeId);
      this.stepTypes.delete(scopeId);
      this.definitionFacts.delete(scopeId);
      controller?.abort(reason);
    };
    const endScopes = (reason: Error) => {
      closed = true;
      for (const scopeId of scopeIds) endScope(scopeId, reason);
    };
    connection.terminated.addEventListener(
      'abort',
      () => endScopes(toError(connection.terminated.reason) ?? new Error('Remote host terminated')),
      { once: true }
    );
    if (connection.terminated.aborted) {
      endScopes(toError(connection.terminated.reason) ?? new Error('Remote host terminated'));
    }
    const session: RemoteSession<unknown> = {
      stub: connection.stub,
      openScope: (state, runState, stepOutputLimits, stepTypes, definitionFacts) => {
        if (closed) throw new Error('Remote host is closed');
        const scopeId = randomUUID();
        const factsSnapshot = definitionFacts ? structuredClone(definitionFacts) : undefined;
        this.scopes.set(scopeId, state);
        if (factsSnapshot) this.definitionFacts.set(scopeId, factsSnapshot);
        if (runState)
          this.runStates.set(scopeId, {
            ...runState,
            admittedChildren: new Set(runState.admittedChildren),
          });
        if (stepOutputLimits) this.stepOutputLimits.set(scopeId, new Map(stepOutputLimits));
        if (stepTypes) this.stepTypes.set(scopeId, new Map(stepTypes));
        this.scopeControllers.set(scopeId, new AbortController());
        scopeIds.add(scopeId);
        return scopeId;
      },
      closeScope: (scopeId) => {
        endScope(scopeId, new Error('Remote scope closed or lease released'));
      },
      getScope: <TState>(scopeId: string) => {
        if (!scopeIds.has(scopeId)) throw new Error('Scope does not belong to this remote host');
        return this.lookup.get<TState>(scopeId);
      },
    };
    return session;
  }

  private buildSpec(registration: RemoteRegistration): RemoteWorkerSpec {
    const kindIds = new Set(registration.contributions.map((kind) => remoteTokenId(kind)));
    const rootId = remoteTokenId(registration.root);
    const dependencyIds = new Set(
      (registration.dependencies ?? []).map((token) => remoteTokenId(token))
    );
    let root: RemoteWorkerSpec['root'] | undefined;
    let catalog: RemoteWorkerSpec['catalog'];
    const executorProviders: RemoteWorkerSpec['executorProviders'][number][] = [];
    const contributions: RemoteWorkerSpec['contributions'][number][] = [];
    const coordinatorTokenIds: string[] = [];

    const selected = selectRemoteDeclarations(
      this.modules.map((module) => ({
        providers: (module.providers ?? []).map((provider) => ({
          ...provider,
          token: remoteTokenId(provider.token),
          needs: provider.needs?.map(remoteTokenId),
        })),
        contributions: (module.contributions ?? []).map((contribution) => ({
          ...contribution,
          kind: remoteTokenId(contribution.kind),
          needs: contribution.needs?.map(remoteTokenId),
        })),
      })),
      {
        id: registration.id,
        root: rootId,
        dependencies: [...dependencyIds],
        contributions: [...kindIds],
      }
    );
    for (const provider of selected.providers) {
      const id = provider.token;
      if (provider.role === 'root') {
        if (id !== rootId) continue;
        if (root) {
          throw new Error(`Remote graph "${registration.id}" has more than one root provider`);
        }
        root = { tokenId: id, modulePath: provider.modulePath, exportName: provider.exportName };
        continue;
      }
      if (provider.placement === 'coordinator') {
        if (!coordinatorTokenIds.includes(id)) coordinatorTokenIds.push(id);
        continue;
      }
      if (provider.role === 'catalog') {
        if (catalog) {
          throw new Error(`Remote graph "${registration.id}" has more than one catalogue provider`);
        }
        catalog = {
          tokenId: id,
          modulePath: provider.modulePath,
          exportName: provider.exportName,
        };
        continue;
      }
      executorProviders.push({
        tokenId: id,
        modulePath: provider.modulePath,
        exportName: provider.exportName,
      });
    }
    for (const contribution of selected.contributions) {
      if (!kindIds.has(contribution.kind)) continue;
      contributions.push({
        kindId: contribution.kind,
        stepType: contribution.stepType,
        modulePath: contribution.modulePath,
        exportName: contribution.exportName,
      });
    }
    for (const id of dependencyIds) {
      const provided =
        catalog?.tokenId === id ||
        coordinatorTokenIds.includes(id) ||
        executorProviders.some((provider) => provider.tokenId === id);
      if (!provided) {
        throw new Error(`Remote graph "${registration.id}" is missing dependency "${id}"`);
      }
    }

    if (!root) {
      throw new Error(`Remote graph "${registration.id}" has no executor provider for its root`);
    }
    return {
      id: registration.id,
      root,
      catalog,
      executorProviders,
      contributions,
      coordinatorTokenIds,
    };
  }

  private materializeCoordinator(spec: RemoteWorkerSpec): Map<string, object> {
    const coordinator = new Map<string, object>();
    for (const id of spec.coordinatorTokenIds) {
      const factory = this.bindings.get(id);
      if (!factory) {
        throw new Error(`Coordinator capability "${id}" was declared but not bound`);
      }
      coordinator.set(id, factory(this.lookup));
    }
    return coordinator;
  }

  /** `in_process` never leaves this process, so Core builds the connection itself. */
  private async startInProcess(id: string, graph: Graph): Promise<RemoteHostConnection> {
    const { port1, port2 } = new MessageChannel();
    const bridge = createBridge();
    const stub = openPortSession(port1, graph.gateway);
    const remoteGateway = openPortSession<{ getCapability(tokenId: string): object }>(
      port2,
      bridge.rpc
    );
    const values = new Map(
      graph.spec.coordinatorTokenIds.map((tokenId) => [
        tokenId,
        remoteGateway.getCapability(tokenId),
      ])
    );
    const loaded: string[] = [];
    const overrides = new Map<string, object>();
    let executor: object;
    try {
      for (const { tokenId } of graph.spec.executorProviders) {
        const factory = this.inProcessBindings.get(tokenId);
        if (factory) overrides.set(tokenId, factory(this.lookup));
      }
      executor = await buildExecutor(graph.spec, values, loaded, undefined, overrides);
    } catch (error) {
      port1.close();
      port2.close();
      throw error;
    }
    bridge.attach(executor, loaded);
    this.logger.info(`Remote graph "${id}" ready in-process`);
    // A separate controller (rather than exposing the transport signal directly) lets a
    // pool-initiated `close()`/`kill()` abort synchronously, instead of waiting for the
    // transport's own 'close' event to round-trip before scopes see termination.
    const transportTerminated = watchTransport(port1);
    const terminated = new AbortController();
    const propagate = () => {
      if (!terminated.signal.aborted) terminated.abort(transportTerminated.reason);
    };
    transportTerminated.addEventListener('abort', propagate, { once: true });
    if (transportTerminated.aborted) propagate();
    let alive = true;
    let disposing = false;
    let disposed: Promise<void> | undefined;
    const dispose = (): Promise<void> => {
      if (disposing) return disposed ?? Promise.resolve();
      // Set before `abort()`: its listeners (including this function, via `propagate`) run
      // synchronously and would otherwise re-enter before `disposed` is assigned.
      disposing = true;
      alive = false;
      if (!terminated.signal.aborted) terminated.abort(new Error('Remote host stopped'));
      disposed = (async () => {
        try {
          if (Symbol.asyncDispose in executor) {
            await (executor as AsyncDisposable)[Symbol.asyncDispose]();
          }
        } finally {
          port1.close();
          port2.close();
        }
      })();
      return disposed;
    };
    terminated.signal.addEventListener('abort', () => void dispose(), { once: true });
    return {
      stub,
      terminated: terminated.signal,
      alive: () => alive,
      close: dispose,
      kill: () => dispose(),
    };
  }
}

function toError(reason: unknown): Error | undefined {
  if (reason === undefined) return undefined;
  return reason instanceof Error ? reason : new Error(String(reason));
}
