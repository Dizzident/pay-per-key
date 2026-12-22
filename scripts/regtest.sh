#!/usr/bin/env bash
# A private Lightning test network (npm run regtest:up / regtest:down):
#   bitcoind (regtest) - two LND nodes with a channel between them - one
#   Nutshell mint on each node (LndRestWallet).
# Everything listens on 127.0.0.1 only; nothing talks to any outside network
# once the images are pulled. Images are pinned by digest (docs/REGTEST.md).
#
#   mint A  http://127.0.0.1:3350  on lnd-a  (input fee 100 ppk, like :3338)
#   mint B  http://127.0.0.1:3351  on lnd-b  (no input fee, like :3339)
#   lnd-a REST https://127.0.0.1:18081, lnd-b REST https://127.0.0.1:18082
#   (their TLS certs and admin macaroons are copied to out/regtest/)
#
# `up` is idempotent: it creates what is missing, funds the nodes, opens the
# channel if there is none, and tops the nodes' on-chain wallets up.
# `down` removes the containers and the network (all regtest state is lost).
set -euo pipefail

BITCOIN_IMAGE=bitcoin/bitcoin@sha256:4c7b3041e3be2f48ed8422d235067d583f5bc37d157682932a29fa4f437dfec8     # 32.1
LND_IMAGE=lightninglabs/lnd@sha256:f17b2944b1b76396cccbe58feac469b6cefb5f407557ac77f0880f136fb935f9       # v0.21.8-beta
NUTSHELL_IMAGE=cashubtc/nutshell@sha256:05b536e0e3d6beee75417ece319a3f89a687d34cfb3cc12c6b19d253104b450e  # 0.22.1

NET=ppk-regtest
BTC=ppk-regtest-bitcoind
RPC="-rpcuser=ppk -rpcpassword=ppk-regtest-only"
ROOT=$(cd "$(dirname "$0")/.." && pwd)
OUT=${PPK_REGTEST_DIR:-$ROOT/out/regtest}

exists() { docker container inspect "$1" >/dev/null 2>&1; }
running() { [ "$(docker container inspect -f '{{.State.Running}}' "$1" 2>/dev/null)" = true ]; }
start() { # name, docker run args...
  local name=$1; shift
  if running "$name"; then return; fi
  if exists "$name"; then docker start "$name" >/dev/null; else docker run -d --name "$name" --network $NET --label ppk-regtest=1 "$@" >/dev/null; fi
  echo "started $name"
}
cli() { docker exec $BTC bitcoin-cli -regtest $RPC "$@"; }
lncli() { local node=$1; shift; docker exec "ppk-regtest-lnd-$node" lncli --network regtest "$@"; }
wait_for() { # description, command...
  local what=$1; shift
  for _ in $(seq 1 120); do if "$@" >/dev/null 2>&1; then return; fi; sleep 1; done
  echo "timed out waiting for $what" >&2; exit 1
}
mine() { cli generatetoaddress "$1" "$(cli -rpcwallet=miner getnewaddress)" >/dev/null; }

down() {
  for c in ppk-regtest-mint-a ppk-regtest-mint-b ppk-regtest-lnd-a ppk-regtest-lnd-b $BTC; do
    if exists $c; then docker rm -f $c >/dev/null; echo "removed $c"; fi
  done
  if docker network inspect $NET >/dev/null 2>&1; then docker network rm $NET >/dev/null; fi
  rm -rf "$OUT"
}

up() {
  docker network inspect $NET >/dev/null 2>&1 || docker network create --internal=false $NET >/dev/null
  start $BTC $BITCOIN_IMAGE -regtest -server $RPC -rpcbind=0.0.0.0 -rpcallowip=0.0.0.0/0 \
    -zmqpubrawblock=tcp://0.0.0.0:28332 -zmqpubrawtx=tcp://0.0.0.0:28333 -fallbackfee=0.0002 -txindex \
    -listen=0 -dnsseed=0 -fixedseeds=0
  wait_for bitcoind cli getblockchaininfo
  cli -named createwallet wallet_name=miner load_on_startup=true >/dev/null 2>&1 || cli loadwallet miner >/dev/null 2>&1 || true
  if [ "$(cli getblockcount)" -lt 101 ]; then mine 101; fi

  for n in a b; do
    port=$([ $n = a ] && echo 18081 || echo 18082)
    start ppk-regtest-lnd-$n -p 127.0.0.1:$port:8080 $LND_IMAGE \
      --bitcoin.regtest --bitcoin.node=bitcoind --bitcoind.rpchost=$BTC --bitcoind.rpcuser=ppk --bitcoind.rpcpass=ppk-regtest-only \
      --bitcoind.zmqpubrawblock=tcp://$BTC:28332 --bitcoind.zmqpubrawtx=tcp://$BTC:28333 \
      --noseedbackup --alias=ppk-regtest-$n --listen=0.0.0.0:9735 --rpclisten=0.0.0.0:10009 --restlisten=0.0.0.0:8080 \
      --tlsextradomain=ppk-regtest-lnd-$n --tlsextradomain=localhost --tlsextraip=127.0.0.1 \
      --debuglevel=info
  done
  for n in a b; do wait_for "lnd-$n" lncli $n getinfo; done
  mkdir -p "$OUT"
  for n in a b; do
    mkdir -p "$OUT/lnd-$n"
    wait_for "lnd-$n macaroon" docker exec ppk-regtest-lnd-$n test -f /root/.lnd/data/chain/bitcoin/regtest/admin.macaroon
    docker cp -q ppk-regtest-lnd-$n:/root/.lnd/tls.cert "$OUT/lnd-$n/tls.cert"
    docker cp -q ppk-regtest-lnd-$n:/root/.lnd/data/chain/bitcoin/regtest/admin.macaroon "$OUT/lnd-$n/admin.macaroon"
    chmod 0644 "$OUT/lnd-$n/tls.cert" "$OUT/lnd-$n/admin.macaroon"
  done

  # On-chain money for both nodes (each keeps at least 1 BTC).
  for n in a b; do
    bal=$(lncli $n walletbalance | python3 -c 'import json,sys; print(json.load(sys.stdin)["confirmed_balance"])')
    if [ "$bal" -lt 100000000 ]; then cli -rpcwallet=miner sendtoaddress "$(lncli $n newaddress p2wkh | python3 -c 'import json,sys; print(json.load(sys.stdin)["address"])')" 5 >/dev/null; funded=1; fi
  done
  if [ "${funded:-0}" = 1 ]; then mine 6; fi
  for n in a b; do wait_for "lnd-$n synced" sh -c "docker exec ppk-regtest-lnd-$n lncli --network regtest getinfo | grep -q '\"synced_to_chain\": true'"; done

  # One channel a -> b, half pushed to b so both sides can pay.
  b_key=$(lncli b getinfo | python3 -c 'import json,sys; print(json.load(sys.stdin)["identity_pubkey"])')
  if ! lncli a listchannels | grep -q "$b_key"; then
    lncli a connect "$b_key@ppk-regtest-lnd-b:9735" >/dev/null 2>&1 || true
    if ! lncli a pendingchannels | grep -q "$b_key"; then
      wait_for "lnd-a wallet" sh -c "docker exec ppk-regtest-lnd-a lncli --network regtest walletbalance | grep -q '\"confirmed_balance\": \"[1-9]'"
      lncli a openchannel --node_key "$b_key" --local_amt 10000000 --push_amt 5000000 >/dev/null
    fi
    mine 6
    wait_for "channel a-b active" sh -c "docker exec ppk-regtest-lnd-a lncli --network regtest listchannels --active_only | grep -q $b_key"
    echo "channel lnd-a -> lnd-b open (10M sat, 5M pushed to b)"
  fi
  # Both nodes must see the channel in the graph before invoices route.
  sleep 1

  for n in a b; do
    port=$([ $n = a ] && echo 3350 || echo 3351)
    fee=$([ $n = a ] && echo 100 || echo 0)
    start ppk-regtest-mint-$n -p 127.0.0.1:$port:3338 -v "$OUT/lnd-$n:/lnd:ro" \
      -e MINT_BACKEND_BOLT11_SAT=LndRestWallet -e MINT_LND_REST_ENDPOINT=https://ppk-regtest-lnd-$n:8080 \
      -e MINT_LND_REST_CERT=/lnd/tls.cert -e MINT_LND_REST_MACAROON=/lnd/admin.macaroon \
      -e MINT_INPUT_FEE_PPK=$fee -e MINT_LISTEN_HOST=0.0.0.0 -e MINT_LISTEN_PORT=3338 -e MINT_RATE_LIMIT=FALSE \
      -e MINT_PRIVATE_KEY=pay-per-key-regtest-only-$n $NUTSHELL_IMAGE poetry run mint
  done
  for port in 3350 3351; do wait_for "mint :$port" curl -sf "http://127.0.0.1:$port/v1/info"; done
  echo "regtest up: mint A http://127.0.0.1:3350 (lnd-a), mint B http://127.0.0.1:3351 (lnd-b); credentials in $OUT"
}

case "${1:-}" in
  up) up ;;
  down) down ;;
  *) echo "usage: $0 up|down" >&2; exit 1 ;;
esac
