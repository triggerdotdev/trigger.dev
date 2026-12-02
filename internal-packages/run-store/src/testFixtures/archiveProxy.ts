import { connect, createServer, type AddressInfo, type Socket } from "node:net";

/**
 * A TCP relay in front of a Postgres URI, so a test can take the archive down and bring it back.
 * While down it ends every relayed connection and holds new ones open without an answer, as an
 * archive that stops responding does. While silent it keeps every connection open and relays no
 * bytes, as an archive that stalls on an established connection does. `accepts` lists when each
 * connection arrived, and whether the archive was up then.
 */
export async function startArchiveProxy(uri: string) {
  const target = new URL(uri);
  const sockets = new Set<Socket>();
  const accepts: { at: number; up: boolean }[] = [];
  let up = true;
  let silent = false;
  const track = (socket: Socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
  };
  const server = createServer((client) => {
    accepts.push({ at: performance.now(), up });
    track(client);
    if (!up) return;
    const upstream = connect(Number(target.port || 5432), target.hostname);
    track(upstream);
    const relay = (from: Socket, to: Socket) =>
      from.on("data", (chunk) => {
        if (!silent) to.write(chunk);
      });
    relay(client, upstream);
    relay(upstream, client);
    client.on("close", () => upstream.destroy());
    upstream.on("close", () => client.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const relayed = new URL(uri);
  relayed.hostname = "127.0.0.1";
  relayed.port = String((server.address() as AddressInfo).port);
  return {
    connectionString: relayed.toString(),
    accepts,
    setUp(state: boolean) {
      up = state;
      if (!up) for (const socket of sockets) socket.destroy();
    },
    setSilent(state: boolean) {
      silent = state;
    },
    close() {
      for (const socket of sockets) socket.destroy();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
