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
import type { RemoteHostConnection, RemoteHostLaunch } from '@kbn/core-remote-server';
import { createManagedWorker } from '@kbn/core-threads-server-internal';

/**
 * Spawns (or, for `in_process`, assembles) whatever Core described for one graph, and returns
 * the connection the caller owns: when it starts, how many exist, and when one is retired or
 * killed is the caller's decision, not this function's.
 */
export async function launchRemoteHost(
  launch: RemoteHostLaunch,
  logger: Logger
): Promise<RemoteHostConnection> {
  if (launch.backend === 'in_process') return launch.start();
  if (launch.backend === 'child_process') return startProcess(launch, logger);
  return startWorker(launch, logger);
}

async function startWorker(
  launch: Extract<RemoteHostLaunch, { backend: 'worker_thread' }>,
  logger: Logger
): Promise<RemoteHostConnection> {
  if (launch.bundled) return startBundledWorker(launch, launch.bundled.signature, logger);
  const { port1, port2 } = new MessageChannel();
  const stub = openPortSession(port1, launch.gateway);
  let alive = true;
  const terminated = watchTransport(port1);
  const worker = createManagedWorker({
    name: `remote:${launch.id}`,
    entry: launch.entry,
    workerData: launch.workerData,
    connectionPort: port2,
    resourceLimits: { maxOldGenerationSizeMb: launch.maxOldGenerationSizeMb },
    logger,
    unref: true,
    // A transferred port cannot be reused. A replacement worker needs a new port; this handle does not restart.
    restart: { maxAttempts: 0 },
    readyTimeoutMs: 120_000,
    onExit: (info) => {
      alive = false;
      logger.warn(
        `Remote graph "${launch.id}" worker exited (${info.reason}); outstanding calls fail and are not replayed`
      );
      port1.close();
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
  const stop = async () => {
    alive = false;
    port1.close();
    await worker.stop();
  };
  return {
    stub,
    terminated,
    alive: () => alive,
    close: stop,
    // `worker.stop()` always terminates the isolate (Node's `Worker.terminate()`), including a
    // worker stuck in a synchronous loop, so a graceful close is already a hard kill here.
    kill: async () => stop(),
  };
}

/** Boots a thread straight from the prebuilt `graph.mjs` bundle, with no source transpiler. */
async function startBundledWorker(
  launch: Extract<RemoteHostLaunch, { backend: 'worker_thread' }>,
  signature: string,
  logger: Logger
): Promise<RemoteHostConnection> {
  const { port1, port2 } = new MessageChannel();
  const stub = openPortSession(port1, launch.gateway);
  let alive = true;
  const terminated = watchTransport(port1);
  const worker = new Worker(launch.entry, {
    workerData: { __kbnRemoteBundlePort: port2, signature },
    transferList: [port2],
    resourceLimits: { maxOldGenerationSizeMb: launch.maxOldGenerationSizeMb },
  });
  const markDead = (reason: string) => {
    if (!alive) return;
    alive = false;
    logger.warn(
      `Remote graph "${launch.id}" worker thread exited (${reason}); outstanding calls fail and are not replayed`
    );
    port1.close();
  };
  worker.once('exit', (code: number) => markDead(`code ${code}`));
  worker.on('error', (error: Error) => markDead(error.message));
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
  const stop = async () => {
    alive = false;
    port1.close();
    await worker.terminate();
  };
  return { stub, terminated, alive: () => alive, close: stop, kill: async () => stop() };
}

async function startProcess(
  launch: Extract<RemoteHostLaunch, { backend: 'child_process' }>,
  logger: Logger
): Promise<RemoteHostConnection> {
  const child = fork(launch.entry, [], {
    execArgv: [
      `--max-old-space-size=${launch.maxOldGenerationSizeMb}`,
      ...(process.env.KBN_REMOTE_LOAD_HOOK ? ['--import', process.env.KBN_REMOTE_LOAD_HOOK] : []),
      ...(process.env.KBN_REMOTE_EXPOSE_GC === 'true' ? ['--expose-gc'] : []),
    ],
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    env: Object.fromEntries(
      [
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
      ].flatMap((key) => (process.env[key] === undefined ? [] : [[key, process.env[key]]]))
    ),
  });
  const session = openIpcSession<{ residentSetSize(): number }>(child, launch.gateway);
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
  const terminated = watchTransport(child, session.signal);
  return {
    stub: session.remote,
    terminated,
    alive: () => child.connected && child.exitCode === null && child.signalCode === null,
    close: () => closeChild(child, session),
    kill: () => closeChild(child, session, { graceful: false }),
    rssBytes: async () => session.remote.residentSetSize(),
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
