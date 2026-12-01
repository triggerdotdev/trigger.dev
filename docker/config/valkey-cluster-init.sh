#!/bin/sh
# Brings up a six-node Valkey cluster (3 primaries, 3 replicas) inside ONE container, for the
# webhook engine's Redis in cluster mode.
#
# It is one container for the same reasons as redis-cluster-init.sh: the nodes must agree on the
# address they advertise, and a client on the host follows MOVED redirects to that address. Each
# node listens on its published host port, so 127.0.0.1:<port> means the same node inside the
# container and on the host, and every port is offset per stack like the other *_HOST_PORT values.
#
# The cluster bus listens on port + 10000 (port - 10000 when that would pass 65535). It never leaves
# the container, so it is not published.
#
# VALKEY_CLUSTER_REPLICAS (default 1) and VALKEY_CLUSTER_NODE_TIMEOUT (ms, default 5000) let the
# test fixture (internal-packages/testcontainers/src/localRedisCluster.ts) reuse this script.
#
# Pause a node to simulate a hang, or kill it to simulate a crash:
#   docker exec <container> valkey-cli -p <port> DEBUG SLEEP 30
#   docker exec <container> sh -c 'kill -9 $(cat /data/<port>/valkey.pid)'
# and bring a killed node back (it rejoins as a replica of whichever node took over):
#   docker exec <container> sh /init.sh start <port>
set -e

PORTS="$VALKEY_CLUSTER_PORTS"
REPLICAS="${VALKEY_CLUSTER_REPLICAS:-1}"
NODE_TIMEOUT="${VALKEY_CLUSTER_NODE_TIMEOUT:-5000}"

start_node() {
  PORT=$1
  BUS_PORT=$((PORT + 10000))
  if [ "$BUS_PORT" -gt 65535 ]; then BUS_PORT=$((PORT - 10000)); fi
  mkdir -p "/data/$PORT"
  valkey-server \
    --port "$PORT" \
    --cluster-enabled yes \
    --cluster-port "$BUS_PORT" \
    --cluster-node-timeout "$NODE_TIMEOUT" \
    --cluster-announce-ip 127.0.0.1 \
    --cluster-announce-port "$PORT" \
    --cluster-announce-bus-port "$BUS_PORT" \
    --cluster-config-file "nodes-$PORT.conf" \
    --dir "/data/$PORT" \
    --protected-mode no \
    --maxmemory-policy noeviction \
    --repl-diskless-sync-delay 0 \
    --appendonly no \
    --save '' \
    --pidfile "/data/$PORT/valkey.pid" \
    --logfile "/data/$PORT/valkey.log" \
    --daemonize yes
}

if [ "$1" = "start" ]; then
  start_node "$2"
  exit 0
fi

for PORT in $PORTS; do
  start_node "$PORT"
done

# Daemonised servers report failures only to their own log, so check before forming the cluster.
for PORT in $PORTS; do
  TRIES=0
  until valkey-cli -p "$PORT" ping >/dev/null 2>&1 || [ "$TRIES" -ge 50 ]; do
    TRIES=$((TRIES + 1))
    sleep 0.1
  done
  if ! valkey-cli -p "$PORT" ping >/dev/null 2>&1; then
    echo "node $PORT failed to start:"
    tail -20 "/data/$PORT/valkey.log"
    exit 1
  fi
done

FIRST=$(echo $PORTS | cut -d' ' -f1)
# Decide by membership, not state: after a container restart the nodes reload their nodes.conf and
# answer PING while still reporting cluster_state:fail for a couple of seconds.
if valkey-cli -p "$FIRST" cluster info | tr -d '\r' | grep -qx "cluster_known_nodes:1"; then
  # shellcheck disable=SC2046
  valkey-cli --cluster create $(for PORT in $PORTS; do printf '127.0.0.1:%s ' "$PORT"; done) \
    --cluster-replicas "$REPLICAS" --cluster-yes
else
  echo "cluster already formed"
  TRIES=0
  until valkey-cli -p "$FIRST" cluster info | grep -q "cluster_state:ok"; do
    TRIES=$((TRIES + 1))
    if [ "$TRIES" -ge 300 ]; then
      echo "cluster did not reach cluster_state:ok within 30s"
      exit 1
    fi
    sleep 0.1
  done
fi

valkey-cli -p "$FIRST" cluster info | grep -E "cluster_state|cluster_size"
exec tail -f /dev/null
