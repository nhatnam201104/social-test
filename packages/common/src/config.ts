import { z } from 'zod';

import { formatIssuePath } from './errors.js';

export interface ConfigIssue {
  path: string;
  message: string;
}

export class ConfigError extends Error {
  public readonly issues: ConfigIssue[];

  constructor(issues: ConfigIssue[]) {
    const summary = issues.map((item) => `${item.path}: ${item.message}`).join('; ');
    super(`Invalid configuration: ${summary}`);
    this.name = 'ConfigError';
    this.issues = issues;
  }
}

export const baseServiceConfigSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  SERVICE_NAME: z.string().trim().min(1),
  HOST: z.string().trim().min(1).default('0.0.0.0'),
  PORT: z.coerce.number().int().min(1).max(65535),
  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
    .default('info'),
});

export type BaseServiceConfig = z.infer<typeof baseServiceConfigSchema>;

export function loadConfig<TSchema extends z.ZodType>(
  schema: TSchema,
  env: Record<string, string | undefined> = process.env,
): z.infer<TSchema> {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const issues: ConfigIssue[] = parsed.error.issues.map((issue) => ({
      path: issue.path.length > 0 ? formatIssuePath(issue.path) : '<root>',
      message: issue.message,
    }));
    throw new ConfigError(issues);
  }
  return parsed.data;
}
