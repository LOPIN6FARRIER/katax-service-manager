import pino from 'pino';
import type { ILoggerService, IWebSocketConnection, IWebSocketService } from '../types.js';

/**
 * Adapters that let the Redis/Socket.IO helpers (bridge, heartbeat,
 * registration, RedisTransport, CacheService) receive either a katax-managed
 * connection (deprecated `katax.database()` / `katax.socket()`) or a native
 * client the app created itself (node-redis `createClient()`, socket.io
 * `new Server()`), so the helpers no longer depend on katax owning the
 * connection.
 */

export type RedisArg = string | number | Buffer;

/** Anything with katax's command-style `redis(...args)` method. */
export interface RedisCommandable {
  redis(...args: RedisArg[]): Promise<unknown>;
}

/** Minimal shape of a node-redis client (v4/v5) that the helpers need. */
export interface NativeRedisClientLike {
  sendCommand(args: Array<string | Buffer>): Promise<unknown>;
  duplicate?: () => NativeRedisClientLike;
  connect?: () => Promise<unknown>;
  disconnect?: () => Promise<unknown>;
  quit?: () => Promise<unknown>;
  on?: (event: 'error', listener: (error: unknown) => void) => unknown;
}

/** A Redis connection the helpers accept: katax-managed or native node-redis. */
export type RedisSource = RedisCommandable | NativeRedisClientLike;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function isNativeRedisClient(value: unknown): value is NativeRedisClientLike {
  return isObject(value) && typeof value['sendCommand'] === 'function';
}

function isRedisCommandable(value: unknown): value is RedisCommandable {
  return isObject(value) && typeof value['redis'] === 'function';
}

function nativeToCommandable(client: NativeRedisClientLike): RedisCommandable {
  return {
    redis: (...args: RedisArg[]) =>
      client.sendCommand(args.map((arg) => (typeof arg === 'number' ? String(arg) : arg))),
  };
}

/**
 * Normalizes a Redis source to the command-style interface the helpers use.
 * node-redis clients are wrapped through `sendCommand()`, numbers stringified.
 */
export function toRedisCommandable(source: RedisSource): RedisCommandable {
  if (isRedisCommandable(source)) return source;
  if (isNativeRedisClient(source)) return nativeToCommandable(source);
  throw new TypeError(
    'Expected a Redis connection: a node-redis client (createClient()) or an object with redis(...args)'
  );
}

/**
 * A connection the caller owns exclusively and must close (used for blocking
 * commands like XREADGROUP BLOCK, which would stall every other command on a
 * shared connection).
 */
export interface DedicatedRedisConnection {
  commands: RedisCommandable;
  close(): Promise<void>;
  /** false when the source could not be duplicated and the shared connection is used */
  dedicated: boolean;
}

/**
 * Opens a dedicated connection by duplicating the underlying node-redis client.
 * Accepts a native client or a katax DatabaseService (through `getClient()`).
 * Falls back to the shared connection when duplication is not possible.
 */
export async function openDedicatedRedis(
  source: RedisSource,
  onError?: (error: unknown) => void
): Promise<DedicatedRedisConnection> {
  let native: unknown = source;
  if (
    !isNativeRedisClient(native) &&
    isObject(source) &&
    typeof source['getClient'] === 'function'
  ) {
    native = await (source as unknown as { getClient: () => Promise<unknown> }).getClient();
  }

  if (isNativeRedisClient(native) && typeof native.duplicate === 'function') {
    const copy = native.duplicate();
    if (onError) copy.on?.('error', onError);
    await copy.connect?.();
    return {
      commands: nativeToCommandable(copy),
      dedicated: true,
      close: async () => {
        // disconnect() drops a pending XREADGROUP BLOCK right away; quit()
        // would wait for the block timeout first.
        if (copy.disconnect) await copy.disconnect();
        else await copy.quit?.();
      },
    };
  }

  return { commands: toRedisCommandable(source), dedicated: false, close: async () => undefined };
}

/** Minimal shape of a socket.io `Server` the helpers need. */
export interface SocketIOServerLike {
  emit(event: string, ...args: unknown[]): unknown;
  to(room: string): { emit(event: string, ...args: unknown[]): unknown };
  on(event: 'connection', listener: (socket: never) => void): unknown;
}

/** A Socket.IO server the helpers accept: katax-managed or native socket.io. */
export type SocketSource = IWebSocketService | SocketIOServerLike;

/** The subset of IWebSocketService the helpers call. */
export type SocketEmitter = Pick<IWebSocketService, 'emit' | 'emitToRoom' | 'onConnection'>;

function isKataxSocket(value: unknown): value is IWebSocketService {
  return (
    isObject(value) &&
    typeof value['emitToRoom'] === 'function' &&
    typeof value['onConnection'] === 'function'
  );
}

function isSocketIOServer(value: unknown): value is SocketIOServerLike {
  return (
    isObject(value) &&
    typeof value['to'] === 'function' &&
    typeof value['on'] === 'function' &&
    typeof value['emit'] === 'function'
  );
}

/** Normalizes a socket source (katax WebSocketService or socket.io Server). */
export function toSocketEmitter(source: SocketSource): SocketEmitter {
  if (isKataxSocket(source)) return source;
  if (isSocketIOServer(source)) {
    const io = source;
    return {
      emit: (event, data, room) => {
        if (room) io.to(room).emit(event, data);
        else io.emit(event, data);
      },
      emitToRoom: (room, event, data) => {
        io.to(room).emit(event, data);
      },
      onConnection: (handler) => {
        io.on('connection', ((socket: IWebSocketConnection) => handler(socket)) as never);
      },
    };
  }
  throw new TypeError('Expected a socket server: a socket.io Server or a katax WebSocketService');
}

/** pino-style logger used inside the cron/websocket services. */
export interface PinoStyleLogger {
  debug(obj: object | string, msg?: string): void;
  info(obj: object | string, msg?: string): void;
  warn(obj: object | string, msg?: string): void;
  error(obj: object | string, msg?: string): void;
}

/**
 * Routes a service's pino-style calls to the katax logger (so they go through
 * the app's transports), or to a standalone pino logger when none is given.
 */
export function toPinoStyleLogger(name: string, logger?: ILoggerService): PinoStyleLogger {
  if (!logger) return pino({ name });
  const child = logger.child({ component: name });
  const forward =
    (level: 'debug' | 'info' | 'warn' | 'error') => (obj: object | string, msg?: string) => {
      if (typeof obj === 'string') {
        child[level]({ message: obj });
      } else {
        child[level]({ ...(obj as Record<string, unknown>), message: msg ?? '' });
      }
    };
  return {
    debug: forward('debug'),
    info: forward('info'),
    warn: forward('warn'),
    error: forward('error'),
  };
}
