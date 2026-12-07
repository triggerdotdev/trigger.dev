// Every command each node of a cluster receives, from one MONITOR connection per node.
import { randomUUID } from "node:crypto";
import { createRedisClient, type RedisClient } from "@internal/redis";

export type MonitoredCommand = {
  port: number;
  /** The command name, lower case. */
  name: string;
  /** The arguments after the name. */
  args: string[];
  /** True when a script ran the command. */
  script: boolean;
};

export type CommandMonitor = {
  /** The commands received so far, in the order they arrived; one node's in the order it ran them. */
  commands(): MonitoredCommand[];
  /**
   * Sends a marker to every node and waits until each node's log shows it, so every command a node
   * ran before has been recorded. Returns the number of commands recorded then. The markers are not
   * recorded.
   */
  mark(): Promise<number>;
  stop(): Promise<void>;
};

const MARKER_PREFIX = "monitor-mark:";

export async function monitorCommands(
  nodes: Array<{ host: string; port: number }>
): Promise<CommandMonitor> {
  const recorded: MonitoredCommand[] = [];
  const seenMarkers = new Set<string>();
  const monitors: RedisClient[] = [];
  const senders: RedisClient[] = [];
  for (const { host, port } of nodes) {
    const base = createRedisClient({ host, port, lazyConnect: true });
    const monitor = await base.monitor();
    base.disconnect();
    monitor.on("monitor", (_time: string, args: string[], source: string) => {
      const [name = "", ...rest] = args;
      if (name.toLowerCase() === "echo" && rest[0]?.startsWith(MARKER_PREFIX)) {
        seenMarkers.add(`${port}:${rest[0]}`);
        return;
      }
      recorded.push({ port, name: name.toLowerCase(), args: rest, script: source === "lua" });
    });
    monitors.push(monitor);
    senders.push(createRedisClient({ host, port }));
  }
  return {
    commands: () => [...recorded],
    async mark() {
      const marker = `${MARKER_PREFIX}${randomUUID()}`;
      await Promise.all(senders.map((sender) => sender.echo(marker)));
      const deadline = Date.now() + 10_000;
      while (!nodes.every(({ port }) => seenMarkers.has(`${port}:${marker}`))) {
        if (Date.now() > deadline) throw new Error("a node's monitor never showed the marker");
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      return recorded.length;
    },
    async stop() {
      for (const client of [...monitors, ...senders]) client.disconnect();
    },
  };
}
