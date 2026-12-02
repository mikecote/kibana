/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import type { MessagePort } from 'node:worker_threads';

export interface WatchedTransport {
  on(event: string, listener: () => void): void;
  off(event: string, listener: () => void): void;
}

/**
 * Builds one termination signal out of a transport's close-ish events (and, for a MessagePort,
 * an explicit `null` peer-close message) plus an optional lower-level transport abort signal.
 * Shared by the host launcher (worker and child-process transports) and Core's in-process host.
 */
export function watchTransport(
  transport: WatchedTransport,
  transportSignal?: AbortSignal
): AbortSignal {
  const controller = new AbortController();
  const onMessage = (message: object | null) => {
    if (message === null) controller.abort(new Error('Remote RPC peer closed'));
  };
  const messagePort =
    'postMessage' in transport ? (transport as unknown as MessagePort) : undefined;
  messagePort?.on('message', onMessage);
  const events = ['close', 'messageerror', 'error', 'disconnect', 'exit'] as const;
  const listeners = events.map((event) => {
    const listener = () => controller.abort(new Error(`Remote transport ${event}`));
    transport.on(event, listener);
    return listener;
  });
  const onTransportAbort = () => controller.abort(transportSignal?.reason);
  transportSignal?.addEventListener('abort', onTransportAbort, { once: true });
  controller.signal.addEventListener(
    'abort',
    () => {
      messagePort?.off('message', onMessage);
      events.forEach((event, index) => transport.off(event, listeners[index]));
      transportSignal?.removeEventListener('abort', onTransportAbort);
    },
    { once: true }
  );
  if (transportSignal?.aborted) onTransportAbort();
  return controller.signal;
}
