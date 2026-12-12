#!/usr/bin/env bash
# Opt-in local Core Lightning regtest contract test runner for the Worker's clnrest adapter.
# NEVER triggered by npm test, npm run test:all, or npm run deploy.
# Regtest ONLY: aborts immediately unless getinfo.network == "regtest".
# Always tears down the compose stack and volumes on EXIT.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
COMPOSE_FILE="$SCRIPT_DIR/docker-compose.bcw.yml"
PROJECT="bcw-clnrest-regtest"
CLNREST_PORT="${BCW_CLNREST_PORT:-38491}"
MALFORMED_PORT="${BCW_MALFORMED_PORT:-38492}"
CLNREST_URL="http://127.0.0.1:${CLNREST_PORT}"
MALFORMED_URL="http://127.0.0.1:${MALFORMED_PORT}"
MALFORMED_PID=""
START_EPOCH="$(date +%s)"

log() { printf '[bcw-regtest %s] %s\n' "$(date -u +%H:%M:%SZ)" "$*"; }

cleanup() {
  local rc=$?
  if [ -n "$MALFORMED_PID" ]; then
    kill "$MALFORMED_PID" >/dev/null 2>&1 || true
    wait "$MALFORMED_PID" >/dev/null 2>&1 || true
  fi
  log "Tearing down stack ($PROJECT)..."
  docker compose -p "$PROJECT" -f "$COMPOSE_FILE" down -v --remove-orphans >/dev/null 2>&1 || true
  local end_epoch
  end_epoch="$(date +%s)"
  log "Done in $((end_epoch - START_EPOCH))s (exit=$rc)."
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

B() { timeout 30 docker exec bcw-regtest-bitcoind bitcoin-cli -regtest -rpcuser=bcw -rpcpassword=bcwregtest -rpcwallet=bcwfaucet "$@"; }
PAYER() { timeout 60 docker exec bcw-regtest-payer lightning-cli --network=regtest "$@"; }
PAYEE() { timeout 60 docker exec bcw-regtest-payee lightning-cli --network=regtest "$@"; }

poll() {
  local desc="$1" max_s="$2" cmd="$3" i=0
  while ! bash -c "$cmd" >/dev/null 2>&1; do
    sleep 2
    i=$((i + 2))
    if [ "$i" -ge "$max_s" ]; then
      log "TIMEOUT (${max_s}s): $desc"
      return 1
    fi
  done
  log "Ready: $desc (${i}s)"
}

mine() { B generatetoaddress "$1" "$FAUCET_ADDR" >/dev/null; }

get_addr() {
  local container="$1" i=0 addr
  while :; do
    addr="$(timeout 30 docker exec "$container" lightning-cli --network=regtest -k newaddr addresstype=bech32 2>/dev/null | jq -re '.bech32' 2>/dev/null || true)"
    if [ -n "$addr" ] && [ "$addr" != "null" ]; then
      echo "$addr"
      return 0
    fi
    sleep 2
    i=$((i + 2))
    [ "$i" -ge 120 ] && return 1
  done
}

log "Ensuring clean slate for project $PROJECT..."
docker compose -p "$PROJECT" -f "$COMPOSE_FILE" down -v --remove-orphans >/dev/null 2>&1 || true

log "Starting 2-node regtest stack (bitcoind + payer + payee)..."
docker compose -p "$PROJECT" -f "$COMPOSE_FILE" up -d

poll "bitcoind" 60 'docker exec bcw-regtest-bitcoind bitcoin-cli -regtest -rpcuser=bcw -rpcpassword=bcwregtest getblockchaininfo'
docker exec bcw-regtest-bitcoind bitcoin-cli -regtest -rpcuser=bcw -rpcpassword=bcwregtest listwallets | grep -q bcwfaucet \
  || docker exec bcw-regtest-bitcoind bitcoin-cli -regtest -rpcuser=bcw -rpcpassword=bcwregtest createwallet bcwfaucet >/dev/null
FAUCET_ADDR="$(B getnewaddress)"

poll "payer lightningd" 180 'docker exec bcw-regtest-payer lightning-cli --network=regtest getinfo'
poll "payee lightningd" 180 'docker exec bcw-regtest-payee lightning-cli --network=regtest getinfo'

# HARD SAFETY GUARD: verify both nodes report network == "regtest" before touching anything.
PAYER_NET="$(PAYER getinfo | jq -r '.network')"
PAYEE_NET="$(PAYEE getinfo | jq -r '.network')"
if [ "$PAYER_NET" != "regtest" ] || [ "$PAYEE_NET" != "regtest" ]; then
  log "ABORT: expected regtest network, got payer=$PAYER_NET payee=$PAYEE_NET"
  exit 1
fi
log "Safety guard passed: payer=$PAYER_NET payee=$PAYEE_NET"

log "Funding payer and opening channel payer -> payee..."
mine 101
B sendtoaddress "$(get_addr bcw-regtest-payer)" 5 >/dev/null
mine 10
poll "payer confirmed funds" 90 'docker exec bcw-regtest-payer lightning-cli --network=regtest listfunds | jq -e ".outputs[0].status == \"confirmed\""'

PAYEE_ID="$(PAYEE getinfo | jq -r '.id')"
PAYER -k connect id="$PAYEE_ID" host=bcw-regtest-payee port=9735 >/dev/null
PAYER -k fundchannel id="$PAYEE_ID" amount=1000000sat >/dev/null
mine 6
poll "channel CHANNELD_NORMAL" 180 'docker exec bcw-regtest-payer lightning-cli --network=regtest listpeerchannels | jq -e ".channels[0].state == \"CHANNELD_NORMAL\""'

log "Waiting for clnrest HTTP endpoint on $CLNREST_URL..."
poll "clnrest HTTP listener" 60 "curl -sS -o /dev/null '${CLNREST_URL}/v1/getinfo'"

log "Creating restricted runes and regtest invoice..."
PAY_RUNE="$(PAYER -k createrune restrictions='[["method=pay"]]' | jq -r '.rune')"
NO_PAY_RUNE="$(PAYER -k createrune restrictions='[["method=getinfo"]]' | jq -r '.rune')"
INVOICE="$(PAYEE -k invoice amount_msat=10000msat label="bcw-contract-$(date +%s)" description="bcw regtest contract" | jq -r '.bolt11')"

# Direct probe of missing-rune header on real clnrest (cannot be triggered via Worker config because Worker refuses empty rune with 400).
MISSING_RUNE_STATUS="$(curl -sS -o /dev/null -w '%{http_code}' -X POST "${CLNREST_URL}/v1/pay" -H 'Content-Type: application/json' -d "{\"bolt11\":\"${INVOICE}\"}")"
log "Direct clnrest missing-rune probe HTTP status: $MISSING_RUNE_STATUS"

log "Starting loopback malformed-body responder on $MALFORMED_URL..."
node -e 'const http=require("node:http");http.createServer((_q,s)=>{s.writeHead(201,{"Content-Type":"text/plain"});s.end("{{{truncated-non-json-body");}).listen(Number(process.argv[1]),"127.0.0.1");' "$MALFORMED_PORT" &
MALFORMED_PID=$!
poll "malformed-body responder" 15 "curl -sS -o /dev/null '${MALFORMED_URL}/v1/pay'"

log "Running Phase 1 (live CLN REST matrix) against Worker adapter..."
cd "$REPO_ROOT"
CLNREST_REGTEST_URL="$CLNREST_URL" \
CLNREST_REGTEST_PAY_RUNE="$PAY_RUNE" \
CLNREST_REGTEST_NO_PAY_RUNE="$NO_PAY_RUNE" \
CLNREST_REGTEST_INVOICE="$INVOICE" \
CLNREST_REGTEST_MALFORMED_URL="$MALFORMED_URL" \
CLNREST_REGTEST_PHASE="live" \
  npx vitest run --config tests/regtest/vitest.regtest.config.js --reporter=verbose

log "Stopping payer container to exercise stopped REST port case..."
docker compose -p "$PROJECT" -f "$COMPOSE_FILE" stop payer >/dev/null

log "Running Phase 2 (stopped REST port -> 500) against Worker adapter..."
CLNREST_REGTEST_URL="$CLNREST_URL" \
CLNREST_REGTEST_STOPPED_URL="$CLNREST_URL" \
CLNREST_REGTEST_PAY_RUNE="$PAY_RUNE" \
CLNREST_REGTEST_INVOICE="$INVOICE" \
CLNREST_REGTEST_PHASE="stopped" \
  npx vitest run --config tests/regtest/vitest.regtest.config.js --reporter=verbose

log "All regtest contract matrix checks PASSED."
