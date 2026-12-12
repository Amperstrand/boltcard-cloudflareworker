/**
 * Minimal Node typings for tests/coverage. The repo has no @types/node (see
 * types/node-globals.d.ts); this declares only what the coverage tests use.
 */

declare module "node:module" {
  export interface RequireFn {
    (id: string): unknown;
    resolve(id: string, opts?: { paths?: string[] }): string;
  }
  export function createRequire(filename: string): RequireFn;
}

declare module "node:net" {
  export interface Socket {
    setEncoding(encoding: string): void;
    on(event: "data", listener: (data: string) => void): unknown;
    on(event: string, listener: (err: Error) => void): unknown;
    end(data?: string): void;
    destroy(): void;
  }
  export interface Server {
    listen(port: number, host: string, onListening: () => void): void;
    on(event: string, listener: (err: Error) => void): unknown;
    address(): { port: number } | string | null;
    close(callback?: (err?: Error) => void): void;
  }
  export function createServer(listener: (socket: Socket) => void): Server;
}

declare module "node:dgram" {
  export interface UdpSocket {
    bind(port: number, address: string, callback?: () => void): void;
    on(event: "message", listener: (msg: { toString(enc?: string): string }) => void): unknown;
    on(event: string, listener: (err: Error) => void): unknown;
    address(): { port: number; address: string };
    close(callback?: () => void): void;
  }
  export function createSocket(type: "udp4" | "udp6"): UdpSocket;
}
