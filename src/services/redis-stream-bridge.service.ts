import type { ILoggerService, IWebSocketConnection } from '../types.js';
import {
  openDedicatedRedis,
  toRedisCommandable,
  toSocketEmitter,
  type DedicatedRedisConnection,
  type RedisCommandable,
  type RedisSource,
  type SocketEmitter,
  type SocketSource,
} from '../utils/adapters.js';

type RedisStreamEntry = [id: string, fields: string[]];
type RedisStreamResponse = Array<[streamKey: string, entries: RedisStreamEntry[]]>;

interface BridgeLogEntry {
  id: string;
  app?: string;
  [key: string]: unknown;
}

/**
 * Configuration for Redis Stream Bridge
 */
export interface RedisStreamBridgeConfig {
  /**
   * Application name to filter logs for.
   * Used as consumer group name to ensure each app gets all its logs.
   * @example 'trade-alerts', 'market-data', 'user-service'
   */
  appName: string;

  /**
   * Redis stream key to read from
   * @default 'katax:logs'
   */
  streamKey?: string;

  /**
   * Consumer group name override.
   * By default uses `katax-bridge-${appName}`
   */
  group?: string;

  /**
   * Number of messages to read per batch
   * @default 10
   */
  batchSize?: number;

  /**
   * Block timeout in milliseconds for XREADGROUP
   * @default 2000
   */
  blockTimeout?: number;

  /**
   * Max consecutive retries on error before stopping.
   * Set to 0 for unlimited retries.
   * @default 5
   */
  maxRetries?: number;
}

/**
 * Redis Stream Bridge Service
 *
 * Reads logs from a Redis Stream and broadcasts them via WebSocket.
 * Supports:
 * - Real-time log streaming to dashboard
 * - Project-specific subscriptions (rooms)
 * - Historical log retrieval
 *
 * `redis` and `socket` can be native clients (node-redis `createClient()`,
 * socket.io `Server`) or katax-managed connections. XREADGROUP BLOCK runs on
 * a dedicated duplicate of the Redis client opened by start() and closed by
 * stop(), so it never stalls the app's shared connection.
 *
 * @example
 * const bridge = new RedisStreamBridgeService(redisClient, io, {
 *   appName: 'trade-alerts',
 *   streamKey: 'katax:logs'
 * });
 * await bridge.start();
 * katax.register('log-bridge', { close: () => bridge.stop() });
 */
export class RedisStreamBridgeService {
  private running = false;
  private readonly appName: string;
  private readonly streamKey: string;
  private readonly group: string;
  private readonly batchSize: number;
  private readonly blockTimeout: number;
  private readonly consumer: string;
  private readonly maxRetries: number;
  private consecutiveRetries = 0;
  private readonly redis: RedisCommandable;
  private readonly socket: SocketEmitter;
  private blocking: DedicatedRedisConnection | null = null;
  private loopPromise: Promise<void> | null = null;

  constructor(
    private readonly redisSource: RedisSource,
    socket: SocketSource,
    config: RedisStreamBridgeConfig,
    private readonly logger?: ILoggerService
  ) {
    this.redis = toRedisCommandable(redisSource);
    this.socket = toSocketEmitter(socket);
    this.appName = config.appName;
    this.streamKey = config.streamKey ?? 'katax:logs';
    this.group = config.group ?? `katax-bridge-${config.appName}`;
    this.batchSize = config.batchSize ?? 10;
    this.blockTimeout = config.blockTimeout ?? 2000;
    this.consumer = `bridge-${process.pid}-${Date.now()}`;
    this.maxRetries = config.maxRetries ?? 5;
  }

  /**
   * Ensure the consumer group exists
   */
  private async ensureGroup(): Promise<void> {
    try {
      await this.redis.redis('XGROUP', 'CREATE', this.streamKey, this.group, '$', 'MKSTREAM');
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      if (!message.includes('BUSYGROUP')) {
        this.logger?.warn({
          message: 'RedisStreamBridge failed to create consumer group',
          err,
          streamKey: this.streamKey,
          group: this.group,
        });
      }
    }
  }

  /**
   * Parse Redis stream entry into JSON object
   */
  private parseEntry(entry: RedisStreamEntry): BridgeLogEntry {
    const id = entry[0];
    const fields: string[] = entry[1];
    const obj: BridgeLogEntry = { id };

    for (let i = 0; i < fields.length; i += 2) {
      const key = fields[i];
      const value = fields[i + 1];

      if (!key) continue;

      try {
        obj[key] = value ? JSON.parse(value) : value;
      } catch {
        obj[key] = value;
      }
    }

    return obj;
  }

  /**
   * Main loop - reads from Redis Stream and emits via WebSocket
   */
  private async loop(): Promise<void> {
    while (this.running) {
      try {
        const reader = this.blocking?.commands ?? this.redis;
        const result = (await reader.redis(
          'XREADGROUP',
          'GROUP',
          this.group,
          this.consumer,
          'BLOCK',
          String(this.blockTimeout),
          'COUNT',
          String(this.batchSize),
          'STREAMS',
          this.streamKey,
          '>'
        )) as RedisStreamResponse | null;

        this.consecutiveRetries = 0;

        if (!result) continue;

        for (const [, entries] of result) {
          for (const entry of entries) {
            const log = this.parseEntry(entry);

            if (log.app !== this.appName) {
              try {
                await this.redis.redis('XACK', this.streamKey, this.group, log.id);
              } catch {}
              continue;
            }

            try {
              this.socket.emit('log', log);
              this.socket.emitToRoom(this.appName, 'log', log);
            } catch (err: unknown) {
              this.logger?.warn({
                message: 'RedisStreamBridge failed to emit log via WebSocket',
                err,
                appName: this.appName,
              });
            }

            try {
              await this.redis.redis('XACK', this.streamKey, this.group, log.id);
            } catch {}
          }
        }
      } catch (err: unknown) {
        // stop() disconnects the dedicated connection, which rejects the
        // pending XREADGROUP - that's the expected way out, not an error.
        if (!this.running) break;

        const message = err instanceof Error ? err.message : String(err);
        const isNoGroup = message.includes('NOGROUP');

        if (isNoGroup) {
          this.logger?.warn({
            message: 'RedisStreamBridge stream or group missing, attempting to recreate',
            streamKey: this.streamKey,
            group: this.group,
          });
          await this.ensureGroup();
        }

        this.consecutiveRetries++;

        if (this.maxRetries > 0 && this.consecutiveRetries >= this.maxRetries) {
          this.logger?.error({
            message: `RedisStreamBridge exceeded max retries (${this.maxRetries}), stopping`,
            err,
            streamKey: this.streamKey,
            group: this.group,
            retries: this.consecutiveRetries,
          });
          this.running = false;
          break;
        }

        this.logger?.warn({
          message: 'RedisStreamBridge error reading Redis stream',
          err,
          streamKey: this.streamKey,
          group: this.group,
          retry: `${this.consecutiveRetries}/${this.maxRetries}`,
        });
        await this.sleep(500);
      }
    }
  }

  /**
   * Attach WebSocket handlers for subscriptions
   */
  private attachSocketHandlers(): void {
    this.socket.onConnection((socket: IWebSocketConnection) => {
      socket.on('subscribe-project', async (data: unknown) => {
        if (typeof data !== 'string' || data.length === 0) {
          return;
        }

        const appName = data;

        try {
          const range = (await this.redis.redis(
            'XRANGE',
            this.streamKey,
            '-',
            '+',
            'COUNT',
            '100'
          )) as RedisStreamEntry[] | null;

          if (!range) return;

          const recent: BridgeLogEntry[] = [];
          for (const entry of range) {
            const log = this.parseEntry(entry);
            if (log.app === appName) {
              recent.push(log);
            }
          }

          socket.emit('project-history', { app: appName, logs: recent });
          socket.join(appName);
        } catch (err: unknown) {
          this.logger?.warn({
            message: 'RedisStreamBridge subscribe-project handler failed',
            err,
            appName,
          });
        }
      });

      socket.on('unsubscribe-project', (data: unknown) => {
        if (typeof data !== 'string' || data.length === 0) {
          return;
        }

        const appName = data;

        try {
          socket.leave(appName);
        } catch (err: unknown) {
          this.logger?.warn({
            message: 'RedisStreamBridge unsubscribe-project handler failed',
            err,
            appName,
          });
        }
      });
    });
  }

  /**
   * Sleep utility
   */
  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Start the bridge
   */
  public async start(): Promise<void> {
    if (this.running) {
      return;
    }

    this.running = true;
    this.blocking = await openDedicatedRedis(this.redisSource, (err) =>
      this.logger?.warn({ message: 'RedisStreamBridge dedicated connection error', err })
    );
    if (!this.blocking.dedicated) {
      this.logger?.warn({
        message:
          'RedisStreamBridge could not duplicate the Redis client; XREADGROUP BLOCK will share the connection. Pass a node-redis client to avoid stalling other commands.',
      });
    }
    await this.ensureGroup();
    this.attachSocketHandlers();
    this.loopPromise = this.loop();
  }

  /**
   * Stop the bridge: ends the read loop and closes its dedicated connection.
   * Resolves once the loop has exited (callers that don't await still work).
   */
  public async stop(): Promise<void> {
    if (!this.running && !this.loopPromise) return;
    this.running = false;
    const blocking = this.blocking;
    this.blocking = null;
    try {
      await blocking?.close();
    } catch (err) {
      this.logger?.warn({ message: 'RedisStreamBridge failed to close its connection', err });
    }
    await this.loopPromise;
    this.loopPromise = null;
  }

  /**
   * Check if bridge is running
   */
  public isRunning(): boolean {
    return this.running;
  }
}
