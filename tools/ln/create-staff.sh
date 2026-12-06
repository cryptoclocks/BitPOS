#!/usr/bin/env bash
# BitPOS LN edition (2026-12-06). See ln/PROVENANCE.md. Adapted from tools/near/create-demo-staff.sh.
# Creates the sign-in accounts of the hosted "BitPOS Lightning" shop (owner, manager, staff @bitpos-lightning.test)
# in the shared auth service and adds their memberships. Runs ON the OCI host after the bitpos-ln api is up and
# `shop-oci.mts shop` has run:
#   ssh -i <key> <host> 'bash -s' < tools/ln/create-staff.sh
# The auth service key is read from the private runtime env and never printed. Random passwords go only to
# ~/bitpos-private/ln/staff-login.json (mode 600). Idempotent: roles already in that file are kept.
set -euo pipefail
DIR=~/bitpos-private/ln; OUT=$DIR/staff-login.json
AUTH=$(grep -E '^AUTH_URL=' ~/bitpos-private/runtime.env | cut -d= -f2-)
KEY=$(grep -E '^AUTH_SERVICE_KEY=' ~/bitpos-private/runtime.env | cut -d= -f2-)
[ -n "$AUTH" ] && [ -n "$KEY" ] || { echo "AUTH_URL / AUTH_SERVICE_KEY missing in runtime.env" >&2; exit 1; }
umask 077; mkdir -p "$DIR"; TMP=$(mktemp); trap 'rm -f "$TMP"' EXIT
if [ -f "$OUT" ]; then cp "$OUT" "$TMP"; else echo '[]' >"$TMP"; fi
for ROLE in owner manager staff; do
  python3 -c 'import json,sys;sys.exit(0 if any(c["role"]==sys.argv[2] for c in json.load(open(sys.argv[1]))) else 1)' "$TMP" "$ROLE" && continue
  EMAIL="$ROLE@bitpos-lightning.test"; PASS=$(openssl rand -base64 24 | tr -d '/+=' | cut -c1-20)
  ID=$(curl -fsS -X POST "$AUTH/admin/users" -H "apikey: $KEY" -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
    -d "{\"email\":\"$EMAIL\",\"password\":\"$PASS\",\"email_confirm\":true,\"user_metadata\":{\"shop\":\"bitpos-lightning\"}}" | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
  python3 - "$TMP" "$EMAIL" "$PASS" "$ROLE" "$ID" <<'PY'
import json,sys
p,email,pw,role,uid=sys.argv[1:];d=json.load(open(p));d.append({'email':email,'password':pw,'role':role,'user_id':uid});json.dump(d,open(p,'w'))
PY
  echo "created $ROLE ($EMAIL)"
done
install -m 600 "$TMP" "$OUT"
PAIRS=$(python3 -c 'import json,sys;print(" ".join(c["user_id"]+":"+c["role"] for c in json.load(open(sys.argv[1]))))' "$OUT")
docker exec bitpos-ln-api-1 node --import tsx tools/ln/shop-oci.mts members $PAIRS
echo "wrote $OUT (passwords not shown)"
