// Build-time step of the webapp image's runner stage (mounted into the build, not in the image).
// Takes the distrusted roots out of the system trust store, whatever kind the base image has,
// then fails the build if one is still there. The fingerprints are read from
// scripts/distrust-cas.cjs, so there is one list.
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { X509Certificate } = require("node:crypto");

const distrusted = new Set(
  fs.readFileSync("/mnt/distrust-cas.cjs", "utf8").match(/(?:[0-9A-F]{2}:){31}[0-9A-F]{2}/g)
);
if (distrusted.size === 0) {
  throw new Error("ca-bundle-distrust: no fingerprints found in distrust-cas.cjs");
}

// Bundle files, and the directories OpenSSL reads one certificate per file from.
const BUNDLES = [
  "/etc/ssl/certs/ca-certificates.crt",
  "/etc/ssl/cert.pem",
  "/etc/ssl/ca-bundle.pem",
  "/etc/pki/tls/certs/ca-bundle.crt",
  "/etc/pki/tls/cert.pem",
  "/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem",
];
const DIRECTORIES = [
  "/etc/ssl/certs",
  "/etc/pki/tls/certs",
  "/etc/pki/ca-trust/extracted/pem/directory-hash",
];
// Red Hat's store is generated from sources, and has a blocklist for exactly this.
const BLOCKLIST = "/etc/pki/ca-trust/source/blocklist";
const PEM = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----\n?/g;

function isDistrusted(pem) {
  try {
    return distrusted.has(new X509Certificate(pem).fingerprint256);
  } catch {
    return false;
  }
}

// Every file in the store that holds a distrusted root: [{ file, blocks, bad }].
function scan() {
  const files = new Set(BUNDLES.filter((file) => fs.existsSync(file)));
  if (files.size === 0) {
    throw new Error(
      "ca-bundle-distrust: RUNNER_IMAGE has no CA bundle. Add one to the base image."
    );
  }
  for (const directory of DIRECTORIES) {
    if (!fs.existsSync(directory)) continue;
    for (const name of fs.readdirSync(directory)) files.add(path.join(directory, name));
  }
  const found = [];
  for (const file of files) {
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) continue;
    const blocks = fs.readFileSync(file, "latin1").match(PEM) ?? [];
    const bad = blocks.filter(isDistrusted);
    if (bad.length > 0) found.push({ file, blocks, bad });
  }
  return found;
}

const found = scan();
if (found.length > 0 && fs.existsSync(BLOCKLIST)) {
  const roots = [...new Set(found.flatMap((entry) => entry.bad))];
  roots.forEach((pem, index) => fs.writeFileSync(`${BLOCKLIST}/distrusted-root-${index}.pem`, pem));
  execFileSync("update-ca-trust", ["extract"], { stdio: "inherit" });
  console.log(`ca-bundle-distrust: blocklisted ${roots.length} roots`);
} else {
  const rewritten = new Set();
  for (const { file, blocks, bad } of found) {
    if (bad.length === blocks.length) {
      // A file or link holding only that root: take the entry out of the directory.
      fs.unlinkSync(file);
    } else if (!rewritten.has(fs.realpathSync(file))) {
      // A bundle. Comments between certificates, where a bundle has them, go with the rewrite.
      rewritten.add(fs.realpathSync(file));
      fs.writeFileSync(file, blocks.filter((pem) => !bad.includes(pem)).join(""));
    }
    console.log(`ca-bundle-distrust: removed ${bad.length} of ${blocks.length} roots from ${file}`);
  }
}

const left = scan();
if (left.length > 0) {
  for (const { file, bad } of left) {
    console.error(`ca-bundle-distrust: ${bad.length} distrusted roots are still in ${file}`);
  }
  process.exit(1);
}
console.log("ca-bundle-distrust: no distrusted root in the system trust store");
