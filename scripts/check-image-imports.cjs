// Checks that every package the webapp image's server code imports resolves inside the image.
//
// The image installs only the webapp's production dependencies, so a server import of a package
// the webapp doesn't declare fails at startup. This script finds such an import in seconds and
// names it. Run it inside the image, with the NODE_PATH the entrypoint gives the server:
//
//   docker run --rm --network none --entrypoint node \
//     -e NODE_PATH=/triggerdotdev/node_modules/.pnpm/node_modules -e NODE_OPTIONS= \
//     -v "$PWD/scripts/check-image-imports.cjs:/tmp/check-image-imports.cjs:ro" \
//     <image> /tmp/check-image-imports.cjs [root=/triggerdotdev]
//
// It walks the built server, the workspace packages that stay external to it and the migration
// scripts, collects every bare import (require, static import, dynamic import, export from) and
// resolves each as Node will at runtime: require() from the importing file with NODE_PATH, import
// and import() from the importing file without NODE_PATH (ES module resolution ignores it).
//
// Resolution starts from the importing file, so the same import can resolve from the server build
// and be missing from a workspace package. Each import is checked once per directory in `roots`.
//
// Prints one line per (kind, specifier, directory): OK <kind> <specifier> <package>@<version>, or
// MISSING <kind> <specifier> <first importing file>. Exits 1 when an import outside
// KNOWN_UNRESOLVED is missing.
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");

const root = path.resolve(process.argv[2] || "/triggerdotdev");

const roots = [
  "apps/webapp/build",
  "internal-packages/database/dist",
  "internal-packages/run-ops-database/dist",
  "internal-packages/run-ops-database/scripts",
  "internal-packages/run-archive-database/dist",
  "internal-packages/run-archive-database/scripts",
  "internal-packages/dashboard-agent-db",
  "packages/core/dist",
  "packages/trigger-sdk/dist",
  "scripts",
].map((r) => path.join(root, r) + path.sep);

// Matches that never load at runtime, as `<kind> <specifier> <directory>`: text inside code samples
// and messages in the server bundle, optional requires the AWS SDK wraps in a try/catch, and the
// SDK's optional peer dependencies, which only its AI chat, `chat/react` and `oidc/aws` entry points
// import. The server loads none of them (it bundles the `chat/react` hooks it uses).
const KNOWN_UNRESOLVED = new Set([
  "import @ai-sdk/anthropic apps/webapp/build",
  "import @trigger.dev/slack apps/webapp/build",
  "import() selderee apps/webapp/build",
  "require @aws-sdk/signature-v4-crt apps/webapp/build",
  "require @aws-sdk/signature-v4a apps/webapp/build",
  "import ai packages/trigger-sdk/dist",
  "import() ai packages/trigger-sdk/dist",
  "import @aws-sdk/client-sts packages/trigger-sdk/dist",
  "import react packages/trigger-sdk/dist",
]);

// Browser bundles and source maps are served, never loaded by Node.
const skipDir = (p) =>
  /(^|\/)(node_modules|\.vite)(\/|$)/.test(p) ||
  /\/build\/client$/.test(p) ||
  p.endsWith("/public");

const files = [];
(function walk(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (!skipDir(p)) walk(p);
    } else if (/\.(c|m)?js$/.test(e.name) && roots.some((r) => p.startsWith(r))) {
      files.push(p);
    }
  }
})(root);

const builtin = new Set(Module.builtinModules);
const isBare = (s) =>
  !s.startsWith(".") &&
  !s.startsWith("/") &&
  !s.startsWith("node:") &&
  !builtin.has(s) &&
  !builtin.has(s.split("/")[0]) &&
  !s.startsWith("~/") &&
  !s.startsWith("#") &&
  !/^[a-z]+:/.test(s) &&
  /^(@[\w.-]+\/)?[\w.-]+(\/[\w./-]+)?$/.test(s);

const patterns = [
  ["require", /(?<![\w$.])require\(\s*(["'`])([^"'`\n]+)\1\s*\)/g],
  ["import()", /(?<![\w$.])import\(\s*(["'`])([^"'`\n]+)\1\s*\)/g],
  ["import", /(?:^|[;\n}])\s*(?:import|export)\s*(?:[\w*${}\s,]+?\s*from\s*)?(["'])([^"'\n]+)\1/g],
];
const esmSyntax =
  /(?:^|[;\n])\s*(?:import\s*[\w{*"']|export\s*[{*]|export\s+(?:default|const|function|class|async|let|var)\b)/;

function nearestType(file) {
  let dir = path.dirname(file);
  for (;;) {
    const pj = path.join(dir, "package.json");
    if (fs.existsSync(pj)) {
      try {
        return JSON.parse(fs.readFileSync(pj, "utf8")).type || "commonjs";
      } catch {
        return "commonjs";
      }
    }
    const up = path.dirname(dir);
    if (up === dir) return "commonjs";
    dir = up;
  }
}

const seen = new Map(); // `${kind} ${spec} ${directory in roots}` -> first importing file
for (const f of files) {
  const src = fs.readFileSync(f, "utf8");
  const dir = path.relative(
    root,
    roots.find((r) => f.startsWith(r))
  );
  // Node treats a .js file with no "type" above it as an ES module when it has module syntax.
  const esmFile =
    f.endsWith(".mjs") ||
    (!f.endsWith(".cjs") && (nearestType(f) === "module" || esmSyntax.test(src)));
  for (const [kind, re] of patterns) {
    // A static import in a CommonJS file is text, not code.
    if (kind === "import" && !esmFile) continue;
    for (const m of src.matchAll(re)) {
      const spec = m[2];
      if (!isBare(spec)) continue;
      const k = `${kind} ${spec} ${dir}`;
      if (!seen.has(k)) seen.set(k, f);
    }
  }
}

function pkgOf(resolved) {
  let dir = path.dirname(fs.realpathSync(resolved));
  for (;;) {
    const pj = path.join(dir, "package.json");
    if (fs.existsSync(pj)) {
      try {
        const j = JSON.parse(fs.readFileSync(pj, "utf8"));
        if (j.name && j.version) return `${j.name}@${j.version}`;
      } catch {}
    }
    const up = path.dirname(dir);
    if (up === dir) return "?";
    dir = up;
  }
}

function resolve(kind, spec, file) {
  // require() honors NODE_PATH, as it does in the server.
  if (kind === "require") return Module.createRequire(file).resolve(spec);
  // ES module resolution looks only in node_modules directories above the importing file.
  const name = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0];
  for (const p of Module._nodeModulePaths(path.dirname(file))) {
    const pj = path.join(p, name, "package.json");
    if (fs.existsSync(pj)) return pj;
  }
  throw new Error("not found");
}

let missing = 0;
const out = [];
for (const [k, file] of [...seen].sort()) {
  const [kind, spec] = k.split(" ");
  try {
    out.push(`OK ${kind} ${spec} ${pkgOf(resolve(kind, spec, file))}`);
  } catch {
    const known = KNOWN_UNRESOLVED.has(k);
    if (!known) missing++;
    out.push(`MISSING ${kind} ${spec} ${path.relative(root, file)}${known ? " (known)" : ""}`);
  }
}
console.log(out.join("\n"));
console.error(`files walked: ${files.length} | bare imports: ${seen.size} | missing: ${missing}`);
if (files.length === 0) {
  console.error(`no server files found under ${root}`);
  process.exit(1);
}
process.exit(missing ? 1 : 0);
