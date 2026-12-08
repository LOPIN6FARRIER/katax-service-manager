import type {
  HealthCheckResult,
  ICronService,
  IDatabaseService,
  IWebSocketService,
  KataxResource,
} from '../types.js';

export const DEFAULT_RESOURCE_TIMEOUT_MS = 5000;

/** Rejects if `promise` doesn't settle within `ms`. */
export async function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export class HealthService {
  public async check(
    databases: Map<string, IDatabaseService>,
    sockets: Map<string, IWebSocketService>,
    cronService: ICronService | null,
    resources: ReadonlyArray<{ name: string; resource: KataxResource }> = []
  ): Promise<HealthCheckResult> {
    const result: HealthCheckResult = {
      status: 'healthy',
      services: {
        databases: {},
        sockets: {},
        cron: true,
        resources: {},
      },
      timestamp: Date.now(),
    };

    for (const [name, db] of databases) {
      try {
        if (db.config?.type === 'redis') {
          await db.redis?.('PING');
        } else if (db.config?.type === 'mongodb') {
          const client = await db.getClient();
          await (client as { db: () => { command: (cmd: object) => Promise<unknown> } })
            .db()
            .command({ ping: 1 });
        } else if (db.query) {
          await db.query('SELECT 1');
        }
        result.services.databases[name] = true;
      } catch {
        result.services.databases[name] = false;
        result.status = 'degraded';
      }
    }

    for (const [name, socket] of sockets) {
      try {
        const server = (socket as { getServer?: () => unknown }).getServer?.();
        result.services.sockets[name] = server !== null;
      } catch {
        result.services.sockets[name] = false;
        result.status = 'degraded';
      }
    }

    // Cron is only wired up lazily on the first katax.cron() call - an app
    // that never uses it hasn't degraded anything, so leave cron healthy
    // and skip the check rather than instantiating it just to probe it.
    if (cronService) {
      try {
        cronService.getJobs();
        result.services.cron = true;
      } catch {
        result.services.cron = false;
        result.status = 'degraded';
      }
    }

    await Promise.all(
      resources
        .filter(({ resource }) => typeof resource.health === 'function')
        .map(async ({ name, resource }) => {
          let ok: boolean;
          try {
            const value = await withTimeout(
              Promise.resolve(resource.health!()),
              resource.timeoutMs ?? DEFAULT_RESOURCE_TIMEOUT_MS,
              `health('${name}')`
            );
            ok = value !== false;
          } catch {
            ok = false;
          }
          result.services.resources[name] = ok;
        })
    );

    const allDbsHealthy = Object.values(result.services.databases).every((v) => v);
    const allSocketsHealthy = Object.values(result.services.sockets).every((v) => v);

    const allResourcesHealthy = Object.values(result.services.resources).every((v) => v);

    if (!allDbsHealthy || !allSocketsHealthy || !result.services.cron || !allResourcesHealthy) {
      result.status = 'degraded';
    }

    // Unhealthy when there is something to check and every check failed.
    const checks = [
      ...Object.values(result.services.databases),
      ...Object.values(result.services.resources),
    ];
    if (checks.length > 0 && !checks.some((v) => v)) {
      result.status = 'unhealthy';
    }

    return result;
  }
}
