import { Server as SocketIOServer } from 'socket.io';
import type { Server as HttpServer } from 'http';
import type {
  ILoggerService,
  IWebSocketConnection,
  IWebSocketService,
  WebSocketConfig,
} from '../types.js';
import { toPinoStyleLogger, type PinoStyleLogger } from '../utils/adapters.js';

/**
 * WebSocket service implementation using Socket.IO
 * Provides real-time communication capabilities
 */
export class WebSocketService implements IWebSocketService {
  private io: SocketIOServer | null = null;
  private readonly config: WebSocketConfig;
  private initialized = false;

  private readonly log: PinoStyleLogger;

  constructor(config?: WebSocketConfig, logger?: ILoggerService) {
    this.config = config ?? {};
    this.log = toPinoStyleLogger('katax:websocket', logger);
  }

  /**
   * Initialize the WebSocket server
   * Supports two modes:
   * - Standalone: Creates its own server on specified port
   * - Attached: Attaches to existing HTTP server (shares port with Express)
   */
  public async init(): Promise<void> {
    if (this.initialized) {
      return;
    }

    try {
      const isProd = process.env['NODE_ENV']?.toLowerCase() === 'production';
      const corsConfig =
        this.config.cors ??
        (isProd
          ? {
              origin: false,
              credentials: false,
            }
          : {
              origin: '*',
              credentials: false,
            });

      if (this.config.httpServer) {
        this.log.info('Attaching Socket.IO to existing HTTP server');
        this.io = new SocketIOServer(this.config.httpServer as HttpServer, {
          cors: corsConfig,
        });
      } else {
        const port = this.config.port ?? 3001;
        this.log.info({ port }, 'Creating standalone Socket.IO server');
        this.io = new SocketIOServer(port, {
          cors: corsConfig,
        });
      }

      if (this.config.enableAuth) {
        if (!this.config.authToken && !this.config.authValidator) {
          throw new Error(
            'WebSocket authentication is enabled but no authToken or authValidator was provided'
          );
        }

        this.io.use((socket, next) => {
          const token = socket.handshake.auth['token'] as string | undefined;
          Promise.resolve(
            this.config.authValidator
              ? this.config.authValidator(token)
              : token === this.config.authToken
          )
            .then((isAuthorized) => {
              if (isAuthorized) {
                next();
              } else {
                next(new Error('Authentication failed'));
              }
            })
            .catch((error) => {
              next(
                new Error(
                  `Authentication validator error: ${error instanceof Error ? error.message : String(error)}`
                )
              );
            });
        });
      }

      this.io.on('connection', (socket) => {
        this.log.debug({ socketId: socket.id }, 'WebSocket client connected');

        socket.on('join-room', (room: string) => {
          socket.join(room);
          this.log.debug({ socketId: socket.id, room }, 'Client joined room');
          socket.emit('room-joined', { room });
        });

        socket.on('leave-room', (room: string) => {
          socket.leave(room);
          this.log.debug({ socketId: socket.id, room }, 'Client left room');
          socket.emit('room-left', { room });
        });

        socket.on('disconnect', () => {
          this.log.debug({ socketId: socket.id }, 'WebSocket client disconnected');
        });
      });

      this.initialized = true;
    } catch (error) {
      throw new Error(
        `Failed to initialize WebSocket: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  /**
   * Emit an event to all connected clients or to a specific room
   *
   * Note: For logs, use katax.logger with enableBroadcast=true instead.
   * The logger will automatically emit to WebSocket.
   *
   * Use this method for custom events like metrics, notifications, etc.
   *
   * @example
   * // Broadcast to all
   * katax.socket.emit('metric', { cpu: 45, memory: 1024 });
   *
   * // Only to specific room
   * katax.socket.emit('notification', { msg: 'Deploy done' }, 'production');
   */
  public emit(event: string, data: unknown, room?: string): void {
    if (!this.initialized || !this.io) {
      throw new Error('WebSocket not initialized. Call init() first.');
    }

    if (room) {
      this.io.to(room).emit(event, data);
    } else {
      this.io.emit(event, data);
    }
  }

  /**
   * Emit to a specific room only
   * Convenience method for room-specific emissions
   *
   * @example
   * katax.socket.emitToRoom('api-prod', 'log', { level: 'info', msg: 'Request processed' });
   * katax.socket.emitToRoom('api-dev', 'log', { level: 'debug', msg: 'Debug info' });
   */
  public emitToRoom(room: string, event: string, data: unknown): void {
    this.emit(event, data, room);
  }

  /**
   * Register an event listener on the Socket.IO server
   * ⚠️ Use with caution - only for bidirectional communication
   * For log monitoring, you typically only need emit()
   *
   * @example
   * // Server listens to client commands (bidirectional)
   * katax.socket.on('restart-worker', (data) => {
   *   console.log('Received restart command:', data);
   * });
   */
  public on(event: string, handler: (data: unknown) => void): void {
    if (!this.initialized || !this.io) {
      throw new Error('WebSocket not initialized. Call init() first.');
    }

    this.io.on(event, handler);
  }

  /**
   * Register a custom connection handler
   * Use this to add custom logic when clients connect (like custom events)
   *
   * @example
   * katax.socket.onConnection((socket) => {
   *   socket.emit('bienvenida', '¡Hola!');
   *   socket.on('mensaje', (data) => {
   *     katax.socket.emit('mensaje-servidor', `Recibido: ${data}`);
   *   });
   * });
   */
  public onConnection(handler: (socket: IWebSocketConnection) => void): void {
    if (!this.initialized || !this.io) {
      throw new Error('WebSocket not initialized. Call init() first.');
    }
    this.io.on('connection', (socket) => handler(socket));
  }

  /**
   * Check if there are clients connected in a specific room
   *
   * @example
   * if (katax.socket.hasRoomListeners('spotify')) {
   *   katax.socket.emitToRoom('spotify', 'update', data);
   * }
   */
  public hasRoomListeners(room: string): boolean {
    if (!this.initialized || !this.io) {
      return false;
    }
    const roomSet = this.io.sockets.adapter.rooms.get(room);
    return !!(roomSet && roomSet.size > 0);
  }

  /**
   * Get the number of clients connected in a specific room
   *
   * @example
   * const count = katax.socket.getRoomClientsCount('spotify');
   * console.log(`${count} clientes en sala spotify`);
   */
  public getRoomClientsCount(room: string): number {
    if (!this.initialized || !this.io) {
      return 0;
    }
    const roomSet = this.io.sockets.adapter.rooms.get(room);
    return roomSet ? roomSet.size : 0;
  }

  /**
   * Check if there are any connected clients
   *
   * @example
   * if (katax.socket.hasConnectedClients()) {
   *   katax.socket.emit('broadcast', { msg: 'Hola a todos' });
   * }
   */
  public hasConnectedClients(): boolean {
    if (!this.initialized || !this.io) {
      return false;
    }
    return this.io.engine.clientsCount > 0;
  }

  /**
   * Get total number of connected clients
   */
  public getConnectedClientsCount(): number {
    if (!this.initialized || !this.io) {
      return 0;
    }
    return this.io.engine.clientsCount;
  }

  /**
   * Close the WebSocket server
   */
  public async close(): Promise<void> {
    if (!this.initialized || !this.io) {
      return;
    }

    return new Promise((resolve) => {
      if (this.io) {
        this.io.close(() => {
          this.initialized = false;
          this.io = null;
          resolve();
        });
      } else {
        resolve();
      }
    });
  }

  /**
   * Get the underlying Socket.IO server instance
   * Useful for advanced use cases
   */
  public getServer(): SocketIOServer | null {
    return this.io;
  }
}
