import { createHash, randomBytes } from 'node:crypto';
import { type Server, createServer } from 'node:http';
import type { Socket } from 'node:net';

/**
 * Puente con la extensión "Astra" de Chrome: un WebSocket mínimo en 127.0.0.1 (sin dependencias).
 * Solo acepta conexiones cuyo Origin sea una extensión de Chrome: las páginas web no pueden conectarse.
 */

export const BRIDGE_PORT = Number(process.env.ASTRA_BRIDGE_PORT) || 7870;
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

class WsConnection {
  private buffer = Buffer.alloc(0);
  private fragments: Buffer[] = [];
  onMessage: (text: string) => void = () => {};
  onClose: () => void = () => {};
  private closed = false;

  constructor(private socket: Socket) {
    socket.setNoDelay(true);
    socket.on('data', (chunk) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.parse();
    });
    socket.on('close', () => this.finish());
    socket.on('error', () => this.finish());
  }

  private finish(): void {
    if (this.closed) return;
    this.closed = true;
    this.onClose();
  }

  private parse(): void {
    for (;;) {
      if (this.buffer.length < 2) return;
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let length = b1 & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (this.buffer.length < 4) return;
        length = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (this.buffer.length < 10) return;
        length = Number(this.buffer.readBigUInt64BE(2));
        offset = 10;
      }
      if (length > 32 * 1024 * 1024) return this.close(); // nada razonable pesa tanto
      const maskOffset = offset;
      if (masked) offset += 4;
      if (this.buffer.length < offset + length) return;
      const payload = Buffer.from(this.buffer.subarray(offset, offset + length));
      if (masked) {
        const mask = this.buffer.subarray(maskOffset, maskOffset + 4);
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
      }
      this.buffer = this.buffer.subarray(offset + length);

      if (opcode === 0x8) return this.close();
      if (opcode === 0x9) {
        this.frame(0xa, payload);
        continue;
      }
      if (opcode === 0xa) continue;
      if (opcode === 0x1 || opcode === 0x0) {
        this.fragments.push(payload);
        if (fin) {
          const text = Buffer.concat(this.fragments).toString('utf8');
          this.fragments = [];
          this.onMessage(text);
        }
      }
    }
  }

  send(text: string): void {
    this.frame(0x1, Buffer.from(text, 'utf8'));
  }

  private frame(opcode: number, payload: Buffer): void {
    if (this.closed) return;
    const length = payload.length;
    let header: Buffer;
    if (length < 126) {
      header = Buffer.from([0x80 | opcode, length]);
    } else if (length < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(length, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(length), 2);
    }
    this.socket.write(Buffer.concat([header, payload]));
  }

  close(): void {
    if (!this.closed) {
      try {
        this.socket.end(Buffer.from([0x88, 0]));
      } catch {
        // ya cerrado
      }
    }
    this.finish();
  }
}

/** Conexión con la extensión de Chrome y llamadas tipo "pide y espera respuesta". */
export class ChromeLink {
  private connection: WsConnection | null = null;
  private server: Server | null = null;
  private pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private waiters = new Set<() => void>();
  extensionVersion = '';

  get connected(): boolean {
    return this.connection !== null;
  }

  /** Arranca el puente; si el puerto está ocupado (otra instancia de Astra), simplemente no se usa. */
  start(): void {
    if (this.server) return;
    // GET /astra responde "sí, aquí está Astra": la extensión lo consulta antes de abrir el WebSocket.
    const server = createServer((req, res) => {
      res.writeHead(req.url === '/astra' ? 200 : 404, { 'content-type': 'text/plain' });
      res.end(req.url === '/astra' ? 'astra' : '');
    });
    server.on('upgrade', (req, socket: Socket) => {
      const origin = String(req.headers.origin ?? '');
      const key = req.headers['sec-websocket-key'];
      if (!origin.startsWith('chrome-extension://') || typeof key !== 'string' || req.headers.upgrade?.toLowerCase() !== 'websocket') {
        socket.destroy();
        return;
      }
      const accept = createHash('sha1').update(key + WS_GUID).digest('base64');
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      this.attach(new WsConnection(socket));
    });
    server.on('error', () => {
      this.server = null; // puerto ocupado: se usará la ventana propia de Chrome
    });
    server.listen(BRIDGE_PORT, '127.0.0.1');
    server.unref(); // el puente no debe impedir que Astra se cierre
    this.server = server;
  }

  private attach(connection: WsConnection): void {
    this.connection?.close(); // solo una extensión a la vez: gana la última
    this.connection = connection;
    connection.onMessage = (text) => this.onMessage(text);
    connection.onClose = () => {
      if (this.connection !== connection) return;
      this.connection = null;
      for (const p of this.pending.values()) p.reject(new Error('Se desconectó la extensión de Chrome.'));
      this.pending.clear();
    };
    for (const wake of this.waiters) wake();
  }

  private onMessage(text: string): void {
    let msg: { id?: string; type?: string; result?: unknown; error?: string; version?: string };
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (msg.type === 'hello') {
      this.extensionVersion = String(msg.version ?? '');
      return;
    }
    if (msg.type === 'ping') {
      this.connection?.send(JSON.stringify({ type: 'pong' }));
      return;
    }
    if (!msg.id) return;
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    if (msg.error) p.reject(new Error(msg.error));
    else p.resolve(msg.result);
  }

  /** Espera un poco a que la extensión se conecte (por si Chrome la estaba despertando). */
  waitForConnection(ms: number): Promise<boolean> {
    if (this.connected) return Promise.resolve(true);
    return new Promise((resolve) => {
      const wake = () => done(true);
      const timer = setTimeout(() => done(false), ms);
      const done = (value: boolean) => {
        clearTimeout(timer);
        this.waiters.delete(wake);
        resolve(value);
      };
      this.waiters.add(wake);
    });
  }

  call<T>(method: string, params: object = {}, timeoutMs = 45_000): Promise<T> {
    const connection = this.connection;
    if (!connection) return Promise.reject(new Error('La extensión de Chrome no está conectada.'));
    const id = randomBytes(8).toString('hex');
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Chrome no respondió a "${method}".`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v as T);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      connection.send(JSON.stringify({ id, method, params }));
    });
  }
}

/** Un solo puente por proceso. */
export const chromeLink = new ChromeLink();
