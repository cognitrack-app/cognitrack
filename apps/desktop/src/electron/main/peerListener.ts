import { randomBytes } from 'node:crypto';
import { createServer, isIPv4, type Socket } from 'node:net';
import type { AccountLease } from './accounts';
import type { ActivityReplay } from './activityReplay';
import { digest, ReplayCipher, type ReplayDevice } from './replayCipher';

const MAX_PACKET = 5 * 1024 * 1024 + 28;
const HEADER = 29; // replay cipher envelope around one JSON digit
const enum Op { Hello, Ready, Snapshot, Receipt, End, Complete }

function privateAddress(host: string) {
  if (!isIPv4(host)) return false;
  const [a, b] = host.split('.').map(Number);
  return host === '127.0.0.1' || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
}

function reader(socket: Socket) {
  const stream = socket[Symbol.asyncIterator]();
  let rest = Buffer.alloc(0);
  return async (size: number) => {
    const bytes = Buffer.alloc(size);
    for (let at = 0; at < size;) {
      if (!rest.length) {
        const chunk = await stream.next();
        if (chunk.done) throw new Error('Peer disconnected');
        rest = chunk.value;
      }
      const used = rest.copy(bytes, at);
      rest = rest.subarray(used);
      at += used;
    }
    return bytes;
  };
}

type Counts = { sent: number; received: number };

/** No discovery, wildcard listeners or automatic retries. Accept at most one
 * private connection, then close even on timeout or failed authentication. */
export class PeerListener {
  private socket?: Socket;
  private stop?: (reason: Error) => void;

  constructor(private readonly replay: ActivityReplay, private readonly owner: AccountLease,
    private readonly local: ReplayDevice, private readonly peer: ReplayDevice) { }

  get active() { return !!this.stop; }

  close() {
    this.stop?.(new Error('Peer session closed'));
  }

  async listen(host: string, port: number) {
    if (this.active || !privateAddress(host) || !Number.isInteger(port) || port < 0 || port > 65535) {
      throw new Error('Expected private IPv4 interface and valid port');
    }
    const server = createServer();
    let fail!: (e: Error) => void;
    let done!: (counts: Counts) => void;
    const completion = new Promise<Counts>((resolve, reject) => { done = resolve; fail = reject; });
    // The listener can expire before its owner awaits the result.
    void completion.catch(() => { });
    const shutdown = () => {
      clearTimeout(timer);
      this.stop = undefined;
      if (server.listening) server.close();
      this.socket?.destroy();
    };
    const timer = setTimeout(() => this.close(), 90_000);
    const portReady = new Promise<number>((resolve, reject) => {
      this.stop = error => { shutdown(); reject(error); fail(error); };
      server.on('error', error => this.stop?.(error));
      server.on('connection', socket => {
        if (!this.active || this.socket || !privateAddress(socket.remoteAddress ?? '')) {
          socket.destroy();
          return;
        }
        this.socket = socket;
        server.close();
        socket.setTimeout(20_000, () => this.close());
        socket.on('error', error => this.stop?.(error));
        void this.exchange(socket).then(result => {
          done(result);
          shutdown();
        }, () => this.stop?.(new Error('Peer exchange failed')));
      });
      server.listen({ host, port, exclusive: true }, () => {
        if (!this.active) { server.close(); return; }
        const address = server.address();
        if (!address || typeof address === 'string') { this.close(); return; }
        resolve(address.port);
      });
    });
    return { port: await portReady, completion, close: () => this.close() };
  }

  private async exchange(socket: Socket): Promise<Counts> {
    const read = reader(socket);
    const cipher = new ReplayCipher(this.owner.uid);
    const peer = this.peer, local = this.local;
    const server = randomBytes(32);
    this.replay.checkpoint();
    socket.write(server);
    const client = await read(32);
    const session = [server.toString('hex'), client.toString('hex')];
    let sequence = 0;

    // Authenticate every command and the digest of its already sealed payload.
    // Implicit sequence numbers advance across both directions.
    function context(body: Uint8Array) { return [...session, sequence++, digest(body)]; }
    const send = (op: Op, body: Uint8Array = Buffer.alloc(0)) => {
      this.owner.requireCurrent();
      if (!this.active) throw new Error('Closed session');
      const header = cipher.seal(peer.key, op, 'link-v1', local, peer, context(body));
      const size = Buffer.alloc(4);
      size.writeUInt32BE(body.length);
      socket.write(Buffer.concat([size, header, body]));
    };
    const receive = async (limit: number, ...allowed: Op[]) => {
      const n = (await read(4)).readUInt32BE();
      if (n > limit) throw new Error('Packet too large');
      const header = await read(HEADER);
      const body = await read(n);
      this.owner.requireCurrent();
      if (!this.active) throw new Error('Closed session');
      const op = cipher.open(peer.key, header, 'link-v1', peer, local, context(body)) as Op;
      if (!allowed.includes(op) || (op === Op.End && n !== 0)) throw new Error('Unexpected command');
      return { op, body };
    };
    await receive(0, Op.Hello);
    this.replay.checkpoint();
    send(Op.Ready);
    let received = 0;
    for (let i = 0; ; i++) {
      const { op, body } = await receive(i < 7 ? MAX_PACKET : 0, Op.Snapshot, Op.End);
      if (op === Op.End) break;
      const receipt = this.replay.receive(peer.deviceId, body);
      if (receipt) received++;
      send(Op.Receipt, receipt ?? undefined);
    }
    const sent = await this.replay.flush(peer.deviceId, async packet => {
      send(Op.Snapshot, packet);
      const { body } = await receive(128, Op.Receipt);
      return body.length ? body : null;
    });
    send(Op.End);
    await receive(0, Op.Complete);
    return { sent, received };
  }
}
