#!/bin/sh
# Prepares the operating system of the webapp image's runner stage, on whichever base image
# RUNNER_IMAGE names. Mounted into the build, never copied into the image.
#
# What the runtime needs from the base, and who uses it:
#   Node.js 24             the server, the migration scripts, the entrypoint
#   sh and core utilities  scripts/entrypoint.sh, migrate.sh (which the migration lock starts
#                          with sh), wait-for-it.sh, the pnpm stand-in, and the launcher script
#                          of the Prisma CLI, which migrate.sh runs and which needs sed
#                          (the list is in the check below)
#   nc                     scripts/wait-for-it.sh, only when DATABASE_HOST is set
#   dumb-init              PID 1 in front of the server
#   libc, libssl.so.3      Prisma's query engine and schema engine
#   a CA bundle            Prisma's engines and goose, minus the distrusted roots
#   user node, uid 1000    the image's USER; the compose files and the Helm chart assume uid 1000
#
# Node comes with the base. The rest is installed here with apt (Debian, Ubuntu), apk (Alpine) or
# dnf/microdnf (Red Hat UBI). A base with another package manager has to bring it all itself.
set -eu

command -v node >/dev/null 2>&1 || {
  echo "runner-setup: RUNNER_IMAGE has no node on its PATH. The base image must provide Node.js." >&2
  exit 1
}

if command -v apt-get >/dev/null 2>&1; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get update
  apt-get upgrade -y
  apt-get install -y --no-install-recommends openssl netcat-openbsd ca-certificates dumb-init
  rm -rf /var/lib/apt/lists/*
elif command -v apk >/dev/null 2>&1; then
  apk upgrade --no-cache
  # busybox has the shell tools and an nc that wait-for-it.sh can use.
  apk add --no-cache ca-certificates-bundle dumb-init libssl3
elif command -v microdnf >/dev/null 2>&1 || command -v dnf >/dev/null 2>&1; then
  dnf=$(command -v microdnf || command -v dnf)
  "$dnf" -y update
  # shadow-utils: useradd, for the node user below. There is no dumb-init package (see below).
  "$dnf" -y install openssl-libs ca-certificates nmap-ncat shadow-utils
  "$dnf" clean all
  # The image carries no package manager for Node. On these bases npm is a package.
  rpm -e --nodeps nodejs-npm 2>/dev/null || rpm -e --nodeps npm 2>/dev/null || true
else
  echo "runner-setup: no apt, apk or dnf in RUNNER_IMAGE, so nothing is installed. The checks below say what is missing." >&2
fi

# Where the base has no dumb-init package, use the build stage's binary if it runs here (it is
# linked to glibc, so it does on a glibc base).
if ! command -v dumb-init >/dev/null 2>&1; then
  if /mnt/dumb-init --version >/dev/null 2>&1; then
    cp /mnt/dumb-init /usr/bin/dumb-init
  else
    echo "runner-setup: RUNNER_IMAGE has no dumb-init and no package for it. Add dumb-init to the base image." >&2
    exit 1
  fi
fi

# Nothing in the image needs a setuid or setgid program (the base's su, mount, passwd and the like),
# and the image runs as a user who should not gain privileges through one. Clear the bits.
find / -xdev -type f -perm /6000 -exec chmod a-s {} +

for tool in sh nc timeout sleep seq cat cut grep sed basename dirname; do
  command -v "$tool" >/dev/null 2>&1 || {
    echo "runner-setup: RUNNER_IMAGE has no $tool, which the image's scripts need." >&2
    exit 1
  }
done

# The image runs as node, uid 1000. The official Node images have that user; other bases don't.
if ! grep -q '^node:' /etc/passwd; then
  if command -v useradd >/dev/null 2>&1; then
    groupadd -g 1000 node
    useradd -u 1000 -g node -m -d /home/node -s /sbin/nologin node
  else
    addgroup -g 1000 node
    adduser -u 1000 -G node -D -h /home/node node
  fi
fi
if [ "$(id -u node)" != "1000" ]; then
  echo "runner-setup: the node user in RUNNER_IMAGE has uid $(id -u node). It must be 1000." >&2
  exit 1
fi

# Distrust the roots that chain to the compromised eMudhra intermediates (Oct 2026). The system
# trust store covers Prisma's engines and goose; scripts/distrust-cas.cjs does the same for Node's
# bundled roots. Both can go once the distributions and Node drop these roots. Node 24.22.3 has:
# its bundled list holds none of them, so the preload only matters on a base with an older Node.
# A Debian-style store has the roots switched off in its configuration, so they stay off when it
# is rebuilt. ca-bundle-distrust.cjs handles every other store, and fails the build if a root is
# still trusted.
if [ -f /etc/ca-certificates.conf ] && command -v update-ca-certificates >/dev/null 2>&1; then
  sed -i -E \
    -e 's#^(mozilla/emSign_(ECC_Root_CA_-_G3|Root_CA_-_C1|ECC_Root_CA_-_C3)\.crt)$#!\1#' \
    -e 's#^mozilla/Comodo_AAA_Services_root\.crt$#!&#' \
    /etc/ca-certificates.conf
  update-ca-certificates --fresh
fi
node /mnt/ca-bundle-distrust.cjs
