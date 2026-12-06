#!/usr/bin/env bash
# BitPOS LN edition (2026-12-06). See ln/PROVENANCE.md and ln/OCI_DEPLOY_PLAN_TH.md. Adapted from tools/near/deploy-oci.sh.
# Repeatable deploy of the Lightning edition (compose project `bitpos-ln`, infra/ln/compose.yaml) to the OCI host.
#
#   OCI_HOST=user@host OCI_SSH_KEY=/path/to/key tools/ln/deploy-oci.sh            preflight only (default)
#   OCI_HOST=user@host OCI_SSH_KEY=/path/to/key tools/ln/deploy-oci.sh --apply    preflight, then deploy (step 5)
#
# Preflight changes no service on the host. It only stages the packed source under ~/bitpos-ln/preflight and reads
# state: disk, image, ports, the DB/auth containers, migration 600, the bitpos-lnbits network, the private LN files
# (key NAMES, modes and owners only, never values), LNbits/LND container status and module resolution in the image.
# Each check prints ok / FAIL / TODO. TODO marks a later plan step that has not been done yet (steps 2–4); preflight
# still passes with TODOs, but --apply refuses until there are none.
# --apply uploads the source and the prebuilt web (no tests, no node_modules, no secrets), swaps them in, starts/restarts
# ONLY project bitpos-ln, checks health and restores the previous source if unhealthy.
# It never touches lnd-clean, lnbits-clean, wallet-private, Bitterm, bitpos-runtime/-meta/-paypal/-near/-staging;
# never builds images, prunes, `down`s another project, uses --remove-orphans, restarts LNbits or opens ports.
set -euo pipefail
: "${OCI_HOST:?set OCI_HOST=user@host}" "${OCI_SSH_KEY:?set OCI_SSH_KEY=/path/to/private/key}"
APPLY=0; [ "${1:-}" = "--apply" ] && APPLY=1
cd "$(git rev-parse --show-toplevel)"
POS_ORIGIN=https://ln-pos.cashlessthailand.com
SSH=(ssh -i "$OCI_SSH_KEY" -o BatchMode=yes -o ConnectTimeout=20 "$OCI_HOST")
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
step(){ printf '\n== %s\n' "$*"; }

step "local checks"
branch=$(git rev-parse --abbrev-ref HEAD)
[ "$branch" = "lightning/lnbits-2026" ] || { echo "refusing: on $branch, expected lightning/lnbits-2026" >&2; exit 1; }
if [ "$APPLY" = 1 ]; then
  git diff --quiet && git diff --cached --quiet || { echo "refusing --apply with uncommitted changes" >&2; exit 1; }
fi
echo "source $(git rev-parse --short HEAD)$(git diff --quiet || echo '+dirty')"

step "build web for $POS_ORIGIN"
PUBLIC_URL="$POS_ORIGIN" pnpm exec astro build --root apps/web --outDir "$TMP/web" >"$TMP/web-build.log" 2>&1 || { tail -20 "$TMP/web-build.log" >&2; exit 1; }
[ -f "$TMP/web/server/entry.mjs" ] || { echo "web build produced no server/entry.mjs" >&2; exit 1; }

step "pack"
SRC=(apps/api/src apps/worker/src packages/contracts/src packages/domain/src packages/openapi
     tools/ln/oci-preflight.ts tools/ln/shop-oci.mts tsconfig.json package.json)
for p in "${SRC[@]}"; do [ -e "$p" ] || { echo "missing $p" >&2; exit 1; }; done
COPYFILE_DISABLE=1 tar --exclude node_modules --exclude '*.test.ts' --no-xattrs -czf "$TMP/src.tgz" "${SRC[@]}" 2>/dev/null \
  || COPYFILE_DISABLE=1 tar --exclude node_modules --exclude '*.test.ts' -czf "$TMP/src.tgz" "${SRC[@]}"
COPYFILE_DISABLE=1 tar -C "$TMP/web" -czf "$TMP/web.tgz" .
for a in src web; do
  if tar -tzf "$TMP/$a.tgz" | grep -Eiq '(^|/)\.env|\.pem$|\.key$|\.macaroon$|wallets\.json|lnbits\.env'; then echo "refusing: $a archive contains a secret-looking path" >&2; exit 1; fi
done
mkdir "$TMP/scan" && tar -xzf "$TMP/src.tgz" -C "$TMP/scan" && tar -xzf "$TMP/web.tgz" -C "$TMP/scan"
if grep -rEl 'AIza[0-9A-Za-z_-]{30,}|-----BEGIN [A-Z ]*PRIVATE KEY|"private_key"|sk_live_|"invoiceKey"[[:space:]]*:[[:space:]]*"[0-9a-f]{32}"|"adminkey"' "$TMP/scan" >/dev/null; then
  echo "refusing: an archive contains something that looks like a key" >&2; exit 1; fi
if [ -f "$HOME/.bitpos-ln/lnbits.env" ]; then
  # The local LNbits key must never be shipped. Compare without printing it.
  ( set +x; k=$(sed -n 's/^LNBITS_INVOICE_KEY=//p' "$HOME/.bitpos-ln/lnbits.env"); [ -z "$k" ] || ! grep -rqF -- "$k" "$TMP/scan" ) \
    || { echo "refusing: an archive contains the local LNbits key" >&2; exit 1; }
fi
echo "src $(du -h "$TMP/src.tgz" | cut -f1), web $(du -h "$TMP/web.tgz" | cut -f1)"

step "remote preflight (read-only apart from staging under ~/bitpos-ln/preflight)"
"${SSH[@]}" 'mkdir -p ~/bitpos-ln/preflight && rm -rf ~/bitpos-ln/preflight/* && mkdir -p ~/bitpos-ln/preflight/src ~/bitpos-ln/preflight/web'
"${SSH[@]}" 'tar -xzf - -C ~/bitpos-ln/preflight/src 2>/dev/null' <"$TMP/src.tgz"
"${SSH[@]}" 'tar -xzf - -C ~/bitpos-ln/preflight/web 2>/dev/null' <"$TMP/web.tgz"
"${SSH[@]}" 'cat > ~/bitpos-ln/preflight/compose.yaml' <infra/ln/compose.yaml
set +e
"${SSH[@]}" 'bash -s' <<'REMOTE' | tee "$TMP/preflight.log"
set -uo pipefail
fail=0; todo=0
bad(){ echo "FAIL: $*"; fail=1; }; ok(){ echo "ok:   $*"; }; later(){ echo "TODO: $*"; todo=1; }
D(){ if docker ps >/dev/null 2>&1; then docker "$@"; else sudo -n docker "$@"; fi; }
PRIV=~/bitpos-private/ln
avail=$(df -BG --output=avail /home | tail -1 | tr -dc 0-9); [ "${avail:-0}" -ge 3 ] && ok "disk ${avail}G free" || bad "disk ${avail}G free (< 3G)"
if D image inspect bitpos-ln-base:pinned >/dev/null 2>&1; then IMG=bitpos-ln-base:pinned; ok "pinned image exists"
elif D image inspect bitpos-runtime:current >/dev/null 2>&1; then IMG=bitpos-runtime:current; ok "runtime image present (tagged bitpos-ln-base:pinned on --apply, no build)"
else bad "no bitpos-runtime:current image"; IMG=; fi
running_ln=$(D ps --filter label=com.docker.compose.project=bitpos-ln -q | head -1)
for port in 3108 4391; do
  if ! ss -ltn 2>/dev/null | awk -v p=":$port" '$4 ~ p"$"' | grep -q .; then ok "port $port free"
  elif [ -n "$running_ln" ]; then ok "port $port held (bitpos-ln running)"
  else bad "port $port in use by another process"; fi
done
D network inspect bitpos-staging_default >/dev/null 2>&1 && ok "network bitpos-staging_default exists" || bad "network bitpos-staging_default missing"
for c in bitpos-staging-db-1 bitpos-staging-auth-1; do
  nets=$(D inspect -f '{{.State.Status}} {{range $k,$v:=.NetworkSettings.Networks}}{{$k}} {{end}}' "$c" 2>/dev/null || echo missing)
  echo "$nets" | grep -q '^running .*bitpos-staging_default' && ok "$c running on bitpos-staging_default" || bad "$c: $nets"
done
# Step 2: migration 600 (applied separately after a pg_dump backup).
D exec bitpos-staging-db-1 psql -U postgres -Atc "SELECT 1 FROM public.bitpos_migrations WHERE name='600_ln_lightning.sql'" 2>/dev/null | grep -q 1 \
  && ok "migration 600_ln_lightning applied" || later "step 2: migration 600_ln_lightning not applied"
echo "info: ledger has $(D exec bitpos-staging-db-1 psql -U postgres -Atc 'SELECT count(*) FROM public.bitpos_migrations' 2>/dev/null) migrations"
# Step 3: internal network shared only with lnbits-clean.
if D network inspect bitpos-lnbits >/dev/null 2>&1; then
  [ "$(D network inspect -f '{{.Internal}}' bitpos-lnbits)" = true ] && ok "network bitpos-lnbits is internal" || bad "network bitpos-lnbits exists but is NOT internal"
  members=$(D network inspect -f '{{range .Containers}}{{.Name}} {{end}}' bitpos-lnbits)
  echo "$members" | grep -qw lnbits-clean && ok "lnbits-clean attached to bitpos-lnbits" || later "step 3: lnbits-clean not attached to bitpos-lnbits"
  extra=$(for m in $members; do case "$m" in lnbits-clean|bitpos-ln-*) ;; *) echo "$m";; esac; done)
  [ -z "$extra" ] && ok "bitpos-lnbits has no other members" || bad "unexpected members on bitpos-lnbits: $extra"
else later "step 3: network bitpos-lnbits not created"; fi
if sudo -n test -r /srv/lightning-clean-20261109/compose.json 2>/dev/null; then
  sudo -n grep -q bitpos-lnbits /srv/lightning-clean-20261109/compose.json && ok "bitpos-lnbits persisted in lightning-clean compose" || later "step 3: bitpos-lnbits not persisted in /srv/lightning-clean-20261109/compose.json"
else echo "info: cannot read lightning-clean compose.json without sudo (persistence not checked)"; fi
D inspect -f '{{range $k,$v:=.NetworkSettings.Networks}}{{$k}} {{end}}' lnbits-clean | grep -q wallet-private && ok "lnbits-clean still on wallet-private" || bad "lnbits-clean is not on wallet-private"
for c in lnbits-clean lnd-clean; do echo "info: $c $(D inspect -f '{{.State.Status}} since {{.State.StartedAt}}' "$c" 2>/dev/null || echo missing)"; done
# Step 4: private files (names/modes/owners only).
U=$(id -u)
if [ -f "$PRIV/ln.env" ]; then
  [ "$(stat -c %a "$PRIV/ln.env")" = 600 ] && ok "ln.env mode 600" || bad "ln.env mode not 600"
  chk(){ grep -Eq "^$1=$2" "$PRIV/ln.env" && ok "ln.env $1 ${3:-set}" || bad "ln.env $1 must match ${3:-$2}"; }
  chk DATABASE_URL 'postgres(ql)?://[^@]+@bitpos-staging-db-1:5432/' "→ bitpos-staging-db-1:5432"
  chk ADMIN_DATABASE_URL 'postgres(ql)?://[^@]+@bitpos-staging-db-1:5432/' "→ bitpos-staging-db-1:5432"
  chk AUTH_URL 'http://bitpos-staging-auth-1:9999$' "= http://bitpos-staging-auth-1:9999"
  chk LNBITS_URL 'http://lnbits-clean:5000$' "= http://lnbits-clean:5000"
  # LNbits refuses callback origins that its admin settings do not allow, so the webhook is off; the worker and the
  # pay page read invoice status instead. If it is ever set, it must be the internal API name.
  if grep -Eq '^LN_WEBHOOK_BASE_URL=' "$PRIV/ln.env"; then chk LN_WEBHOOK_BASE_URL 'http://bitpos-ln-api:3001$' "= http://bitpos-ln-api:3001"; else ok "ln.env no LN webhook (status polling)"; fi
  chk PUBLIC_URL 'https://ln-pos\.cashlessthailand\.com/?$' "= https://ln-pos.cashlessthailand.com"
  chk BITPOS_CUSTOMER_PUBLIC_URL 'https://ln-pay\.cashlessthailand\.com/?$' "= https://ln-pay.cashlessthailand.com"
  grep -Eqi '^[A-Z_]*(ADMIN_?KEY|MACAROON)=' "$PRIV/ln.env" && bad "ln.env must not hold an admin key or macaroon" || ok "ln.env holds no admin key/macaroon"
else later "step 4: missing $PRIV/ln.env"; fi
if [ -f "$PRIV/wallets.json" ]; then
  [ "$(stat -c %a "$PRIV/wallets.json")" = 600 ] && ok "wallets.json mode 600" || bad "wallets.json mode not 600"
  [ "$(stat -c %u "$PRIV/wallets.json")" = "$U" ] && ok "wallets.json owned by uid $U (container user)" || bad "wallets.json not owned by uid $U"
  python3 - "$PRIV/wallets.json" <<'PY' && ok "wallets.json shape: merchant uuid → {walletId, invoiceKey}" || bad "wallets.json shape invalid (values not shown)"
import json,re,sys
d=json.load(open(sys.argv[1]))
assert isinstance(d,dict) and d
for k,v in d.items():
    assert re.fullmatch(r'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}',k)
    assert set(v)=={'walletId','invoiceKey'} and all(re.fullmatch(r'[0-9a-f]{32}',v[x]) for x in v)
print(len(d),'merchant(s)')
PY
else later "step 4: missing $PRIV/wallets.json"; fi
if [ -f "$PRIV/ln.env" ] && [ -f "$PRIV/wallets.json" ]; then
  (cd ~/bitpos-ln/preflight && LN_UID=$U LN_GID=$(id -g) D compose -p bitpos-ln -f compose.yaml config -q 2>&1) && ok "compose file valid" || bad "compose config invalid"
fi
for c in bitpos-runtime-api-1 bitpos-runtime-worker-1 bitpos-runtime-web-1 bitpos-near-api-1 bitpos-paypal-api-1 bitpos-meta-meta-1 bitterm-payout bitterm-mqtt; do
  echo "info: $c $(D inspect -f '{{.State.Status}}' "$c" 2>/dev/null || echo missing)"; done
if [ -n "$IMG" ]; then
  out=$(D run --rm --network none -u "$U:$(id -g)" -v ~/bitpos-ln/preflight/src:/app/ln-src:ro -v ~/bitpos-ln/preflight/web:/app/ln-web:ro -w /app/ln-src "$IMG" \
    node --import tsx tools/ln/oci-preflight.ts /app/ln-src /app/ln-web 2>&1 | tail -1)
  echo "$out" | grep -q '"missing":\[\]' && ok "modules resolve in image: $out" || bad "modules: $out"
fi
[ "$fail" = 0 ] || exit 1
[ "$todo" = 0 ] || exit 3
exit 0
REMOTE
pre=${PIPESTATUS[0]}
set -e
case "$pre" in
  0) echo; echo "preflight passed with nothing pending.";;
  3) echo; echo "preflight passed; later plan steps are still TODO (see above). Nothing changed.";
     [ "$APPLY" = 1 ] && { echo "refusing --apply until every TODO is done" >&2; exit 1; }; exit 0;;
  *) echo "preflight failed" >&2; exit 1;;
esac
if [ "$APPLY" != 1 ]; then echo "Nothing changed. Re-run with --apply to deploy."; exit 0; fi

step "deploy (bitpos-ln only)"
"${SSH[@]}" 'bash -s' <<'REMOTE'
set -euo pipefail
D(){ if docker ps >/dev/null 2>&1; then docker "$@"; else sudo -n docker "$@"; fi; }
export LN_UID=$(id -u) LN_GID=$(id -g)
cd ~/bitpos-ln
D image inspect bitpos-ln-base:pinned >/dev/null 2>&1 || { D tag bitpos-runtime:current bitpos-ln-base:pinned; echo "pinned $(D image inspect -f '{{.Id}}' bitpos-ln-base:pinned | cut -c1-19)"; }
before=$(D ps --format '{{.Names}} {{.Status}}' | grep -v '^bitpos-ln-' | sort)
rm -rf src.old web.old; [ -d src ] && mv src src.old; [ -d web ] && mv web web.old
[ -f compose.yaml ] && cp compose.yaml compose.yaml.old
mv preflight/src src; mv preflight/web web; mv preflight/compose.yaml compose.yaml
D compose -p bitpos-ln -f compose.yaml up -d >/dev/null
D compose -p bitpos-ln -f compose.yaml restart >/dev/null
health(){ a=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3108/ || true)
          w=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:4391/ || true)
          l=$(D exec bitpos-ln-api-1 node -e "fetch('http://lnbits-clean:5000/api/v1/health').then(r=>console.log(r.status)).catch(()=>console.log(0))" 2>/dev/null || echo 0)
          k=$(D inspect -f '{{.State.Status}}' bitpos-ln-worker-1 2>/dev/null || echo missing); }
for i in $(seq 1 30); do health; [ "$a" = 401 ] && [ "$w" = 200 ] && [ "$l" != 0 ] && [ "$k" = running ] && break; sleep 2; done
echo "health: api / $a (want 401), web / $w (want 200), api→LNbits HTTP $l (want non-zero: reachable), worker $k"
if [ "$a" != 401 ] || [ "$w" != 200 ] || [ "$l" = 0 ] || [ "$k" != running ]; then
  echo "unhealthy: restoring previous source"; D compose -p bitpos-ln -f compose.yaml logs --tail 30 2>&1 | tail -30
  rm -rf src web; [ -d src.old ] && mv src.old src; [ -d web.old ] && mv web.old web; [ -f compose.yaml.old ] && mv compose.yaml.old compose.yaml
  if [ -d src ]; then D compose -p bitpos-ln -f compose.yaml restart >/dev/null; else D compose -p bitpos-ln -f compose.yaml stop >/dev/null; fi
  exit 1
fi
after=$(D ps --format '{{.Names}} {{.Status}}' | grep -v '^bitpos-ln-' | sort)
[ "$(echo "$before" | cut -d' ' -f1)" = "$(echo "$after" | cut -d' ' -f1)" ] && echo "other stacks: unchanged" || { echo "WARNING: other running containers changed:"; diff <(echo "$before") <(echo "$after") || true; }
D compose -p bitpos-ln -f compose.yaml ps --format '{{.Name}} {{.Status}}'
REMOTE
echo; echo "deployed $(git rev-parse --short HEAD). Next (owner): tunnel hostnames ln-pay / ln-pos → http://127.0.0.1:4391 (Cloudflare dashboard)."
