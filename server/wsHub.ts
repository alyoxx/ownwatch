import { WebSocketServer, WebSocket } from 'ws';
import type { Server } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { lookupSessionUser, parseCookies, SESSION_COOKIE_NAME } from './auth.ts';

export interface WsEvent {
  type:
    | 'scan:started'
    | 'scan:progress'
    | 'scan:completed'
    | 'download:updated'
    | 'download:completed'
    | 'library:item_added'
    | 'progress:synced'
    | 'session:revoked';
  payload: Record<string, unknown>;
  ts: string;
}

export class OwnWatchHub {
  private wss: WebSocketServer;
  private clients = new Map<WebSocket, { userId: string; sessionId: string; role: string }>();

  constructor(server: Server, db: DatabaseSync) {
    this.wss = new WebSocketServer({ server, path: '/ws' });
    this.wss.on('connection', (socket, req) => {
      const url = new URL(req.url || '/ws', 'http://localhost');
      const queryToken = url.searchParams.get('token');
      const cookies = parseCookies(req.headers.cookie);
      const token = queryToken || cookies[SESSION_COOKIE_NAME] || '';
      const user = token ? lookupSessionUser(db, token) : null;
      if (!user) {
        socket.close(4401, 'Unauthorized');
        return;
      }

      this.clients.set(socket, { userId: user.id, sessionId: user.sessionId, role: user.role });

      socket.on('close', () => {
        this.clients.delete(socket);
      });
      socket.on('error', () => {
        this.clients.delete(socket);
      });
    });
  }

  broadcast(type: WsEvent['type'], payload: Record<string, unknown>, adminOnly = false): void {
    const message = JSON.stringify({ type, payload, ts: new Date().toISOString() });
    for (const [socket, meta] of this.clients.entries()) {
      if (socket.readyState !== WebSocket.OPEN) continue;
      if (adminOnly && meta.role !== 'Admin') continue;
      socket.send(message);
    }
  }

  disconnectSession(sessionId: string): void {
    for (const [socket, meta] of this.clients.entries()) {
      if (meta.sessionId === sessionId) {
        socket.send(JSON.stringify({ type: 'session:revoked', payload: { sessionId }, ts: new Date().toISOString() }));
        socket.close(4401, 'Session revoked');
        this.clients.delete(socket);
      }
    }
  }
}
