import pino, {
  type DestinationStream,
  type LevelWithSilent,
  type Logger,
  type LoggerOptions,
} from 'pino';

export type LogLevel = LevelWithSilent;
export type AppLogger = Logger;

export interface CreateLoggerOptions {
  service: string;
  level?: LogLevel;
  destination?: DestinationStream;
  redactPaths?: string[];
}

export const DEFAULT_REDACT_PATHS: readonly string[] = [
  'req.headers.authorization',
  'req.headers.cookie',
  'headers.authorization',
  'headers.cookie',
  'authorization',
  'cookie',
  'password',
  'passwordHash',
  'password_hash',
  'token',
  'accessToken',
  'refreshToken',
  'secret',
  '*.password',
  '*.passwordHash',
  '*.password_hash',
  '*.token',
  '*.accessToken',
  '*.refreshToken',
  '*.secret',
];

export function createLogger(options: CreateLoggerOptions): AppLogger {
  const redactPaths = options.redactPaths
    ? [...DEFAULT_REDACT_PATHS, ...options.redactPaths]
    : [...DEFAULT_REDACT_PATHS];

  const pinoOptions: LoggerOptions = {
    level: options.level ?? 'info',
    base: { service: options.service },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: {
      paths: redactPaths,
      censor: '[REDACTED]',
    },
  };

  return options.destination ? pino(pinoOptions, options.destination) : pino(pinoOptions);
}
