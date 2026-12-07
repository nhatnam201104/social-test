import { Writable } from 'node:stream';

import { createServer, type CreateServerOptions, type ServiceServer } from '../src/index.js';

export interface CapturedLogs {
  lines: string[];
  /** Parsed JSON log entries. */
  entries: () => Record<string, unknown>[];
  raw: () => string;
  reset: () => void;
}

export function createLogSink(): { destination: Writable; logs: CapturedLogs } {
  const lines: string[] = [];
  const destination = new Writable({
    write(chunk, _encoding, callback) {
      lines.push(chunk.toString('utf8'));
      callback();
    },
  });

  return {
    destination,
    logs: {
      lines,
      entries: () =>
        lines
          .join('')
          .split('\n')
          .filter((line) => line.trim().length > 0)
          .map((line) => JSON.parse(line) as Record<string, unknown>),
      raw: () => lines.join(''),
      reset: () => {
        lines.length = 0;
      },
    },
  };
}

export interface TestServer extends ServiceServer {
  logs: CapturedLogs;
  /** Close the app and never leak handles between tests. */
  dispose: () => Promise<void>;
}

/** Build a server wired to an in-memory log sink (no real port is opened). */
export function buildTestServer(options: Partial<CreateServerOptions> = {}): TestServer {
  const { destination, logs } = createLogSink();

  const server = createServer({
    serviceName: 'test-service',
    port: 0,
    logLevel: 'info',
    loggerDestination: destination,
    ...options,
  });

  return {
    ...server,
    logs,
    dispose: async () => {
      await server.close();
    },
  };
}
