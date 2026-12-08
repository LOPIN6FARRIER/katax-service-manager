import { EventEmitter } from 'events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Katax } from './katax.js';
import { DatabaseService } from './services/database.service.js';
import { RedisStreamBridgeService } from './services/redis-stream-bridge.service.js';
import {
  openDedicatedRedis,
  toRedisCommandable,
  toSocketEmitter,
  type NativeRedisClientLike,
} from './utils/adapters.js';
import { resetDeprecationWarnings } from './utils/deprecation.js';
import type { IDatabaseService } from './types.js';

const silentLogger = { level: 'fatal' as const, prettyPrint: false };

function fakeRedis(onCommand?: (args: Array<string | Buffer>) => Promise<unknown>) {
  const calls: Array<Array<string | Buffer>> = [];
  const client: NativeRedisClientLike & { calls: typeof calls; closed: boolean } = {
    calls,
    closed: false,
    sendCommand: async (args) => {
      calls.push(args);
      return onCommand ? onCommand(args) : 'OK';
    },
    connect: async () => undefined,
    disconnect: async () => {
      client.closed = true;
    },
    on: () => client,
  };
  return client;
}

describe('katax.register() lifecycle', () => {
  let katax: Katax;

  beforeEach(async () => {
    katax = new Katax();
    await katax.init({ logger: silentLogger });
  });

  afterEach(async () => {
    await katax.shutdown();
  });

  it('requires init()', () => {
    const fresh = new Katax();
    expect(() => fresh.register('x', {})).toThrow(/not initialized/i);
  });

  it('rejects duplicate names', () => {
    katax.register('postgres', {});
    expect(() => katax.register('postgres', {})).toThrow(/already registered/);
  });

  it('closes resources in reverse registration order', async () => {
    const order: string[] = [];
    katax.register('postgres', { close: () => void order.push('postgres') });
    katax.register('redis', { close: async () => void order.push('redis') });
    katax.register('http', { close: () => void order.push('http') });

    await katax.shutdown();

    expect(order).toEqual(['http', 'redis', 'postgres']);
    expect(katax.resources).toEqual([]);
  });

  it('keeps going when a close() hangs or throws', async () => {
    const order: string[] = [];
    katax.register('postgres', { close: () => void order.push('postgres') });
    katax.register('stuck', { close: () => new Promise(() => undefined), timeoutMs: 20 });
    katax.register('broken', {
      close: () => {
        throw new Error('boom');
      },
    });

    await katax.shutdown();

    expect(order).toEqual(['postgres']);
  });

  it('stops bridges before closing registered resources', async () => {
    const order: string[] = [];
    const redis = fakeRedis();
    const io = { emit: vi.fn(), to: () => ({ emit: vi.fn() }), on: vi.fn() };
    katax.register('redis', { close: () => void order.push('redis') });
    const bridge = katax.bridge({ redis, socket: io, appName: 'app' });
    const stop = bridge.stop.bind(bridge);
    vi.spyOn(bridge, 'stop').mockImplementation(async () => {
      order.push('bridge');
      await stop();
    });

    await katax.shutdown();

    expect(order).toEqual(['bridge', 'redis']);
  });

  it('shares one run between concurrent shutdown() calls', async () => {
    const close = vi.fn();
    katax.register('postgres', { close });

    await Promise.all([katax.shutdown(), katax.shutdown()]);

    expect(close).toHaveBeenCalledTimes(1);
  });

  it('reports registered resources in healthCheck()', async () => {
    katax.register('ok', { health: async () => undefined });
    katax.register('down', { health: () => false });
    katax.register('throws', {
      health: () => {
        throw new Error('no');
      },
    });
    katax.register('hangs', { health: () => new Promise(() => undefined), timeoutMs: 20 });
    katax.register('no-health', {});

    const result = await katax.healthCheck();

    expect(result.services.resources).toEqual({
      ok: true,
      down: false,
      throws: false,
      hangs: false,
    });
    expect(result.status).toBe('degraded');
  });

  it('is unhealthy when every check fails', async () => {
    katax.register('postgres', { health: () => false });
    const result = await katax.healthCheck();
    expect(result.status).toBe('unhealthy');
  });
});

describe('deprecations', () => {
  let katax: Katax;

  beforeEach(async () => {
    resetDeprecationWarnings();
    katax = new Katax();
    await katax.init({ logger: silentLogger });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await katax.shutdown();
  });

  it('warns once per deprecated method with the deadline', async () => {
    const emit = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
    katax.overrideService('db:main', {
      config: { name: 'main', type: 'redis' },
    } as IDatabaseService);

    await katax.database({ name: 'main', type: 'redis', connection: 'redis://x' });
    await katax.database({ name: 'main', type: 'redis', connection: 'redis://x' });
    katax.db('main');

    const codes = emit.mock.calls.map((call) => (call[1] as { code: string }).code);
    expect(codes).toEqual(['KATAX_DEP_DATABASE', 'KATAX_DEP_DB']);
    expect(String(emit.mock.calls[0]![0])).toContain('2027-03-08');
  });

  it('does not warn for the client-based bridge/heartbeat', () => {
    const emit = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
    const redis = fakeRedis();
    const io = { emit: vi.fn(), to: () => ({ emit: vi.fn() }), on: vi.fn() };

    katax.bridge({ redis, socket: io, appName: 'app' });
    const hb = katax.heartbeat({ app: 'app', redis, intervalMs: 60_000 });
    hb.stop();

    expect(emit).not.toHaveBeenCalled();
  });
});

describe('adapters', () => {
  it('wraps a node-redis client and stringifies numbers', async () => {
    const client = fakeRedis();
    await toRedisCommandable(client).redis('SET', 'k', 'v', 'EX', 60);
    expect(client.calls[0]).toEqual(['SET', 'k', 'v', 'EX', '60']);
  });

  it('wraps a socket.io Server', () => {
    const roomEmit = vi.fn();
    const io = { emit: vi.fn(), to: vi.fn(() => ({ emit: roomEmit })), on: vi.fn() };
    const socket = toSocketEmitter(io);

    socket.emit('a', 1);
    socket.emitToRoom('room', 'b', 2);
    socket.emit('c', 3, 'room2');

    expect(io.emit).toHaveBeenCalledWith('a', 1);
    expect(io.to).toHaveBeenCalledWith('room');
    expect(io.to).toHaveBeenCalledWith('room2');
    expect(roomEmit).toHaveBeenCalledWith('b', 2);
  });

  it('opens a dedicated duplicate connection and closes it', async () => {
    const copy = fakeRedis();
    const client = { ...fakeRedis(), duplicate: () => copy };

    const conn = await openDedicatedRedis(client);
    await conn.commands.redis('PING');
    await conn.close();

    expect(conn.dedicated).toBe(true);
    expect(copy.calls[0]).toEqual(['PING']);
    expect(copy.closed).toBe(true);
  });
});

describe('RedisStreamBridgeService with a native client', () => {
  it('runs XREADGROUP on its own connection and closes it on stop()', async () => {
    let release: ((value: unknown) => void) | null = null;
    const copy = fakeRedis((args) =>
      args[0] === 'XREADGROUP'
        ? new Promise((resolve) => {
            release = resolve;
          })
        : Promise.resolve('OK')
    );
    copy.disconnect = async () => {
      copy.closed = true;
      release?.(null);
    };
    const shared = { ...fakeRedis(), duplicate: () => copy };
    const io = { emit: vi.fn(), to: () => ({ emit: vi.fn() }), on: vi.fn() };

    const bridge = new RedisStreamBridgeService(shared, io, { appName: 'app' });
    await bridge.start();
    await new Promise((r) => setTimeout(r, 5));

    expect(copy.calls.some((c) => c[0] === 'XREADGROUP')).toBe(true);
    expect(shared.calls.some((c) => c[0] === 'XREADGROUP')).toBe(false);

    await bridge.stop();

    expect(copy.closed).toBe(true);
    expect(bridge.isRunning()).toBe(false);
  });
});

describe('DatabaseService error listener', () => {
  it('routes pool/client error events to onError instead of crashing', () => {
    const onError = vi.fn();
    const service = new DatabaseService(
      { name: 'cache', type: 'redis', connection: 'redis://x' },
      onError
    );
    const pool = new EventEmitter();
    (service as unknown as { pool: unknown }).pool = pool;
    (service as unknown as { attachErrorListener: () => void }).attachErrorListener();

    const error = new Error('Socket closed unexpectedly');
    pool.emit('error', error);

    expect(onError).toHaveBeenCalledWith(error);
  });
});
