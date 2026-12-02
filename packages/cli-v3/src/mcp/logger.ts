import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  appendFileSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  openSync,
} from "node:fs";
import util from "node:util";

const { O_APPEND, O_CREAT, O_EXCL, O_WRONLY } = constants;
const O_NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const O_NONBLOCK = constants.O_NONBLOCK ?? 0;

// A regular file must be ours. Only a symlink we or root own may lead elsewhere (e.g. /dev/stderr).
export function openLogFile(filePath: string, uid = process.getuid?.(), rootUid = 0) {
  const isTrustedOwner = (owner: number) => uid === undefined || owner === uid || owner === rootUid;

  try {
    return openSync(filePath, O_WRONLY | O_APPEND | O_CREAT | O_EXCL, 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }

  let fd: number;
  let viaLink = false;
  try {
    fd = openSync(filePath, O_WRONLY | O_APPEND | O_NOFOLLOW | O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ELOOP") throw error;
    if (!isTrustedOwner(lstatSync(filePath).uid)) throw error;
    fd = openSync(filePath, O_WRONLY | O_APPEND);
    viaLink = true;
  }

  try {
    const stat = fstatSync(fd);
    if (!isTrustedOwner(stat.uid)) {
      throw new Error(`Not logging to ${filePath}: owned by another user`);
    }
    if (stat.isFile()) {
      if (uid !== undefined && stat.uid !== uid) {
        throw new Error(`Not logging to ${filePath}: owned by another user`);
      }
      if (stat.nlink > 1) throw new Error(`Not logging to ${filePath}: it has other hard links`);
      if (uid !== undefined) fchmodSync(fd, 0o600);
    } else if (!viaLink) {
      throw new Error(`Not logging to ${filePath}: not a regular file`);
    }
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

export class FileLogger {
  private filePath: string;
  private server: McpServer;

  constructor(filePath: string, server: McpServer) {
    this.filePath = filePath;
    this.server = server;
  }

  log(message: string, ...args: unknown[]) {
    const logMessage = `[${new Date().toISOString()}][${this.formatServerInfo()}] ${message} - ${util.inspect(
      args,
      {
        depth: null,
        colors: false,
      }
    )}\n`;
    try {
      const fd = openLogFile(this.filePath);
      try {
        appendFileSync(fd, logMessage);
      } finally {
        closeSync(fd);
      }
    } catch {}
  }

  private formatServerInfo() {
    return `${this.formatClientName()} ${this.formatClientVersion()} ${this.formatClientCapabilities()}`;
  }

  private formatClientName() {
    const clientName = this.server.server.getClientVersion()?.name;
    return `client=${clientName ?? "unknown"}`;
  }

  private formatClientVersion() {
    const clientVersion = this.server.server.getClientVersion();

    return `version=${clientVersion?.version ?? "unknown"}`;
  }

  private formatClientCapabilities() {
    const clientCapabilities = this.server.server.getClientCapabilities();

    const keys = Object.keys(clientCapabilities ?? {});

    return `capabilities=${keys.join(",")}`;
  }
}
