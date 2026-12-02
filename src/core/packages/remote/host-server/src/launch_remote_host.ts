/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { MessageChannel, Worker } from 'node:worker_threads';
import {
  openPortSession,
  openIpcSession,
  watchTransport,
  type IpcSession,
} from '@kbn/core-remote-common';
import type { Logger } from '@kbn/logging';
import type {
  RemoteHostConnection,
  RemoteHostExit,
  RemoteHostLaunch,
  RemoteHostMode,
  RemoteHostOptions,
  RemoteHostUsage,
  RemoteSession,
  RemoteSetup,
} from '@kbn/core-remote-server';
import { createManagedWorker } from '@kbn/core-threads-server-internal';

/**
 * Describes a graph, launches one host for it and attaches the host to Core's scope registry.
 * This is the whole seam between Core and whoever owns the hosts.
 */
export async function startRemoteHost(
  remote: Pick<RemoteSetup, 'whenStarted' | 'describe' | 'attach'>,
  graphId: string,
  mode: RemoteHostMode,
  options: RemoteHostOptions,
  logger: Logger
): Promise<{ connection: RemoteHostConnection; session: RemoteSession<unknown> }> {
  await remote.whenStarted();
  const connection = await launchRemoteHost(remote.describe(graphId, mode), options, logger);
  return { connection, session: remote.attach(graphId, connection) };
}

/** Environment a child process inherits. Anything else, such as `LD_PRELOAD`, comes from options. */
const INHERITED_ENV = [
  'PATH',
  'HOME',
  'LANG',
  'TZ',
  'NODE_ENV',
  'NODE_EXTRA_CA_CERTS',
  'KBN_REMOTE_SEAM_LOG',
  'KBN_REMOTE_HEAP_LOG',
  'KBN_REMOTE_TIMING_LOG',
  'KBN_REMOTE_MODULE_LOG',
  'KBN_REMOTE_WIRE_LOG',
  'KBN_REMOTE_MESSAGE_DELAY_MS',
  // Enables the test-only `test.bench` step in the host, for measurements.
  'KBN_REMOTE_ENABLE_TEST_STEPS',
];

/**
 * Starts one host, or for `in_process` assembles it, from what Core described. The caller owns
 * the connection: how many exist, when each starts and when one is killed are its decisions, not
 * this function's.
 */
export async function launchRemoteHost(
  launch: RemoteHostLaunch,
  options: RemoteHostOptions,
  logger: Logger
): Promise<RemoteHostConnection> {
  if (launch.mode === 'in_process') return launch.start();
  if (launch.mode === 'child_process') return startProcess(launch, options, logger);
  if (launch.bundled) return startBundledWorker(launch, launch.bundled.signature, options, logger);
  return startWorker(launch, options, logger);
}

/**
 * Reads usage live while the host runs and keeps the last reading, so a host that was killed or
 * crashed still reports what it had used when it was last sampled.
 */
function lastKnownUsage(read: () => Promise<RemoteHostUsage | undefined>) {
  let last: RemoteHostUsage = {};
  return async (): Promise<RemoteHostUsage> => {
    try {
      const reading = await read();
      if (reading) last = reading;
    } catch {
      // The host is gone; the previous reading stands.
    }
    return last;
  };
}

/**
 * Closing a port does not settle calls already in flight, so a run awaiting a killed host would
 * wait forever. Disposing the stub fails them with the session's error instead.
 */
function endSession(stub: unknown, port: { close(): void }): void {
  try {
    (stub as { [Symbol.dispose]?: () => void })[Symbol.dispose]?.();
  } catch {
    // Disposal errors during teardown do not matter; the port is closed next.
  }
  port.close();
}

const TRANSPORT_LOSS_GRACE_MS = 50;

/** Ends a host whose transport died, after giving its own exit report time to arrive. */
function endOnTransportLoss(
  terminated: AbortSignal,
  end: (as: RemoteHostExit) => Promise<void>
): void {
  terminated.addEventListener(
    'abort',
    () => {
      const timer = setTimeout(
        () => void end({ reason: 'crashed', detail: 'transport lost' }),
        TRANSPORT_LOSS_GRACE_MS
      );
      // Not worth keeping Kibana alive for.
      timer.unref?.();
    },
    { once: true }
  );
}

function resourceLimits(options: RemoteHostOptions) {
  return {
    maxOldGenerationSizeMb: options.maxOldGenerationMb,
    ...(options.maxYoungGenerationMb !== undefined
      ? { maxYoungGenerationSizeMb: options.maxYoungGenerationMb }
      : {}),
  };
}

async function startWorker(
  launch: Extract<RemoteHostLaunch, { mode: 'worker_thread' }>,
  options: RemoteHostOptions,
  logger: Logger
): Promise<RemoteHostConnection> {
  const { port1, port2 } = new MessageChannel();
  const stub = openPortSession(port1, launch.gateway);
  let alive = true;
  let exit: RemoteHostExit | undefined;
  const terminated = watchTransport(port1);
  const worker = createManagedWorker({
    name: `remote:${launch.id}`,
    entry: launch.entry,
    workerData: launch.workerData,
    connectionPort: port2,
    resourceLimits: resourceLimits(options),
    logger,
    unref: true,
    // A transferred port cannot be reused. A replacement worker needs a new port; this handle does not restart.
    restart: { maxAttempts: 0 },
    readyTimeoutMs: 120_000,
    onExit: (info) => {
      alive = false;
      exit ??= {
        reason: info.reason === 'oom' ? 'oom' : 'crashed',
        detail: 'exitCode' in info ? `${info.reason}, code ${info.exitCode}` : info.reason,
      };
      logger.warn(
        `Remote graph "${launch.id}" worker exited (${info.reason}); outstanding calls fail and are not replayed`
      );
      endSession(stub, port1);
    },
  });
  worker.start();
  try {
    await worker.ready();
  } catch (error) {
    port1.close();
    await worker.stop();
    throw error;
  }
  logger.info(`Remote graph "${launch.id}" ready on worker thread ${worker.status().threadId}`);
  const stop = async (as: RemoteHostExit = { reason: 'closed' }) => {
    alive = false;
    exit ??= as;
    endSession(stub, port1);
    await worker.stop();
  };
  // A host whose transport died has nobody to talk to; end it rather than leave it running. The
  // thread's own exit report usually arrives a moment after the transport closes, so wait for it
  // before settling for "transport lost".
  endOnTransportLoss(terminated, (as) => stop(as));
  return {
    stub,
    terminated,
    alive: () => alive,
    close: () => stop(),
    // `worker.stop()` always terminates the isolate (Node's `Worker.terminate()`), including a
    // worker stuck in a synchronous loop, so a graceful close is already a hard kill here.
    kill: async () => stop({ reason: 'killed' }),
    exit: () => exit,
    usage: lastKnownUsage(() => worker.usage()),
  };
}

/** Boots a thread straight from the prebuilt `graph.mjs` bundle, with no source transpiler. */
async function startBundledWorker(
  launch: Extract<RemoteHostLaunch, { mode: 'worker_thread' }>,
  signature: string,
  options: RemoteHostOptions,
  logger: Logger
): Promise<RemoteHostConnection> {
  const { port1, port2 } = new MessageChannel();
  const stub = openPortSession(port1, launch.gateway);
  let alive = true;
  let exit: RemoteHostExit | undefined;
  const terminated = watchTransport(port1);
  const worker = new Worker(launch.entry, {
    workerData: { __kbnRemoteBundlePort: port2, signature },
    transferList: [port2],
    resourceLimits: resourceLimits(options),
  });
  const markDead = (reason: string) => {
    if (!alive) return;
    alive = false;
    logger.warn(
      `Remote graph "${launch.id}" worker thread exited (${reason}); outstanding calls fail and are not replayed`
    );
    endSession(stub, port1);
  };
  worker.once('exit', (code: number) => {
    if (alive) exit ??= { reason: 'crashed', detail: `code ${code}` };
    markDead(`code ${code}`);
  });
  worker.on('error', (error: NodeJS.ErrnoException) => {
    if (alive) {
      exit ??= {
        reason: error.code === 'ERR_WORKER_OUT_OF_MEMORY' ? 'oom' : 'crashed',
        detail: error.message,
      };
    }
    markDead(error.message);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(
        () => finish(new Error(`Remote graph "${launch.id}" worker boot timed out`)),
        120_000
      );
      const onBootExit = (code: number) =>
        finish(new Error(`Remote graph "${launch.id}" worker exited before ready: ${code}`));
      const onError = (error: Error) => finish(error);
      const onMessage = (message: { kind?: string; message?: string }) => {
        if (message?.kind === 'ready') finish();
        if (message?.kind === 'boot-error') finish(new Error(message.message));
      };
      const finish = (error?: Error) => {
        clearTimeout(timeout);
        worker.off('message', onMessage);
        worker.off('exit', onBootExit);
        worker.off('error', onError);
        if (error) reject(error);
        else resolve();
      };
      worker.on('message', onMessage);
      worker.once('exit', onBootExit);
      worker.once('error', onError);
    });
  } catch (error) {
    alive = false;
    port1.close();
    await worker.terminate();
    throw error;
  }
  worker.unref();
  logger.info(`Remote graph "${launch.id}" ready on bundled worker thread ${worker.threadId}`);
  const stop = async (as: RemoteHostExit = { reason: 'closed' }) => {
    alive = false;
    exit ??= as;
    endSession(stub, port1);
    await worker.terminate();
  };
  endOnTransportLoss(terminated, (as) => stop(as));
  return {
    stub,
    terminated,
    alive: () => alive,
    close: () => stop(),
    kill: async () => stop({ reason: 'killed' }),
    exit: () => exit,
    usage: lastKnownUsage(async () => {
      if (!alive) return undefined;
      const [cpu, heap] = await Promise.all([worker.cpuUsage(), worker.getHeapStatistics()]);
      return {
        cpuUserUs: cpu.user,
        cpuSystemUs: cpu.system,
        heapUsedBytes: heap.used_heap_size,
        heapSizeLimitBytes: heap.heap_size_limit,
      };
    }),
  };
}

async function startProcess(
  launch: Extract<RemoteHostLaunch, { mode: 'child_process' }>,
  options: RemoteHostOptions,
  logger: Logger
): Promise<RemoteHostConnection> {
  const child = fork(launch.entry, [], {
    execArgv: [
      `--max-old-space-size=${options.maxOldGenerationMb}`,
      ...(options.maxYoungGenerationMb !== undefined
        ? [`--max-semi-space-size=${options.maxYoungGenerationMb}`]
        : []),
      ...(options.execArgv ?? []),
      ...(process.env.KBN_REMOTE_LOAD_HOOK ? ['--import', process.env.KBN_REMOTE_LOAD_HOOK] : []),
      ...(process.env.KBN_REMOTE_EXPOSE_GC === 'true' ? ['--expose-gc'] : []),
    ],
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    env: {
      ...Object.fromEntries(
        INHERITED_ENV.flatMap((key) =>
          process.env[key] === undefined ? [] : [[key, process.env[key]]]
        )
      ),
      ...options.env,
    },
  });
  const session = openIpcSession<{ residentSetSize(): number; usage(): Promise<RemoteHostUsage> }>(
    child,
    launch.gateway
  );
  try {
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(
        () => finish(new Error(`Remote graph "${launch.id}" boot timed out`)),
        120_000
      );
      const onExit = (code: number | null) =>
        finish(new Error(`Remote graph "${launch.id}" exited before ready: ${code}`));
      const onError = (error: Error) => finish(error);
      const onMessage = (message: { kind?: string; message?: string }) => {
        if (message.kind === 'ready') finish();
        if (message.kind === 'boot-error') finish(new Error(message.message));
      };
      const finish = (error?: Error) => {
        clearTimeout(timeout);
        child.off('message', onMessage);
        child.off('exit', onExit);
        child.off('error', onError);
        if (error) reject(error);
        else resolve();
      };
      child.on('message', onMessage);
      child.once('exit', onExit);
      child.once('error', onError);
      child.send({ kind: 'init', signature: launch.signature });
    });
  } catch (error) {
    if (child.pid === undefined) session.close();
    else await closeChild(child, session);
    throw error;
  }
  logger.info(`Remote graph "${launch.id}" ready in process ${child.pid}`);
  let exit: RemoteHostExit | undefined;
  child.once('exit', (code, signal) => {
    // A child that ends without being closed or killed died on its own. V8 aborts with SIGABRT
    // when it hits the heap ceiling.
    exit ??= {
      reason: signal === 'SIGABRT' || code === 134 ? 'oom' : 'crashed',
      detail: signal ? `signal ${signal}` : `code ${code}`,
    };
  });
  const terminated = watchTransport(child, session.signal);
  const isAlive = () => child.connected && child.exitCode === null && child.signalCode === null;
  // A child whose transport died is still running. Close it gracefully, so its executor aborts
  // active work, rather than leave it running with nobody to talk to.
  terminated.addEventListener('abort', () => void closeChild(child, session).catch(() => {}), {
    once: true,
  });
  return {
    stub: session.remote,
    terminated,
    alive: isAlive,
    close: () => {
      exit ??= { reason: 'closed' };
      return closeChild(child, session);
    },
    kill: () => {
      exit ??= { reason: 'killed' };
      return closeChild(child, session, { graceful: false });
    },
    exit: () => exit,
    usage: lastKnownUsage(async () => (isAlive() ? session.remote.usage() : undefined)),
  };
}

async function closeChild(
  child: ChildProcess,
  session: IpcSession<object>,
  options: { graceful: boolean } = { graceful: true }
): Promise<void> {
  session.close();
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  if (!options.graceful) {
    child.kill('SIGKILL');
    await exited;
    return;
  }
  const timeout = setTimeout(() => child.kill('SIGKILL'), 1000);
  try {
    if (child.connected) child.disconnect();
    await exited;
  } finally {
    clearTimeout(timeout);
  }
}
