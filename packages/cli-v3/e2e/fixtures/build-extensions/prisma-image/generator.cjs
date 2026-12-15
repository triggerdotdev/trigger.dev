// A prisma generator, run by the real prisma CLI's `generate`: it answers prisma's JSON-RPC
// (requests on stdin, one response per stderr write) and writes a client the task file loads at
// import. It fails generate without the --env-file's DATABASE_URL, which reaches it as secret env,
// and never writes the URL anywhere.
const { mkdirSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const { createInterface } = require("node:readline");

const EXTENSION_PLACEHOLDER = "set-by-the-extension";

function respond(id, result) {
  process.stderr.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
}

createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);

  if (request.method === "getManifest") {
    respond(request.id, { manifest: { prettyName: "Fixture client" } });
    return;
  }

  if (request.method === "generate") {
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl || databaseUrl === EXTENSION_PLACEHOLDER) {
      process.stdout.write("The fixture generator needs the --env-file's DATABASE_URL\n");
      process.exit(1);
    }

    // The schema's `output`, resolved by prisma
    const clientDir = request.params.generator.output.value;
    mkdirSync(clientDir, { recursive: true });
    writeFileSync(join(clientDir, "client.cjs"), "module.exports = { generated: true };\n");
    respond(request.id, null);
  }
});
