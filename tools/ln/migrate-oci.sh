#!/usr/bin/env bash
# BitPOS LN edition (2026-12-06). See ln/PROVENANCE.md. Adapted from tools/near/migrate-oci.sh.
# Applies the LN migrations (supabase/migrations/6xx_ln_*.sql) to the one BitPOS database on the OCI host.
#
#   OCI_HOST=… OCI_SSH_KEY=… tools/ln/migrate-oci.sh                                         list what is missing (read-only)
#   OCI_HOST=… OCI_SSH_KEY=… tools/ln/migrate-oci.sh --apply --backup <dump path on the host>  apply the missing ones
#
# --apply needs a pg_dump of schema bitpos made on the host in the last 2 hours (custom format, starts with PGDMP).
# All missing files go in ONE transaction with lock_timeout 5 s, each recorded in public.bitpos_migrations with its
# sha256; any error rolls everything back. Only 6xx LN files are ever sent; other number ranges belong to other streams.
set -euo pipefail
: "${OCI_HOST:?set OCI_HOST=user@host}" "${OCI_SSH_KEY:?set OCI_SSH_KEY=/path/to/private/key}"
APPLY=0;BACKUP=
while [ $# -gt 0 ]; do case "$1" in --apply) APPLY=1;; --backup) BACKUP=${2:-};shift;; *) echo "unknown argument $1" >&2;exit 2;; esac;shift;done
cd "$(git rev-parse --show-toplevel)"
SSH=(ssh -i "$OCI_SSH_KEY" -o BatchMode=yes "$OCI_HOST")
DB=bitpos-staging-db-1
psql_remote(){ "${SSH[@]}" "docker exec -i $DB psql -U postgres -v ON_ERROR_STOP=1 -qAt"; }
sha(){ shasum -a 256 "$1" | cut -d' ' -f1; }

missing=()
for f in supabase/migrations/6[0-9][0-9]_ln_*.sql; do
  n=$(basename "$f")
  row=$(echo "SELECT coalesce(to_jsonb(m)->>'source_sha256','-') FROM public.bitpos_migrations m WHERE name='$n';" | psql_remote)
  if [ -z "$row" ]; then missing+=("$f"); echo "missing  $n"
  elif [ "$row" = "-" ] || [ "$row" = "$(sha "$f")" ]; then echo "applied  $n"
  else echo "CHANGED  $n (applied with a different sha256; write a new migration instead)" >&2; exit 1; fi
done
[ ${#missing[@]} -eq 0 ] && { echo "all LN migrations applied"; exit 0; }
[ "$APPLY" = 1 ] || { echo; echo "read-only listing; nothing changed. Back up, then re-run with --apply --backup <dump on host>."; exit 0; }

[ -n "$BACKUP" ] || { echo "refusing: --backup <dump path on the host> is required" >&2; exit 1; }
"${SSH[@]}" "f=$(printf %q "$BACKUP"); f=\${f/#\\~/\$HOME}; [ -s \"\$f\" ] && [ \"\$(head -c5 \"\$f\")\" = PGDMP ] && [ \$(( \$(date +%s) - \$(stat -c %Y \"\$f\") )) -le 7200 ] && echo \"backup ok: \$(basename \"\$f\") \$(du -h \"\$f\" | cut -f1)\"" \
  || { echo "refusing: backup missing, not a pg_dump archive, or older than 2 hours" >&2; exit 1; }

TMP=$(mktemp); trap 'rm -f "$TMP"' EXIT
{ echo "BEGIN;"; echo "SET LOCAL lock_timeout='5s';"
  echo "ALTER TABLE public.bitpos_migrations ADD COLUMN IF NOT EXISTS source_sha256 text;"
  for f in "${missing[@]}"; do n=$(basename "$f")
    echo "\\echo applying $n"; cat "$f"; echo
    echo "INSERT INTO public.bitpos_migrations(name,source_sha256) VALUES('$n','$(sha "$f")');"; done
  echo "COMMIT;"; } >"$TMP"
psql_remote <"$TMP"
echo "SELECT count(*) FROM information_schema.tables WHERE table_schema='bitpos' AND table_name LIKE 'ln\_%';" | psql_remote | sed 's/^/ln tables: /'
