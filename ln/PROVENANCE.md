# BitPOS LN edition: provenance

## Baseline (inherited, not new work)

- Git base: tag `ln-baseline` = `e9d8afd6`, the h2 Solana runtime that is actually deployed on OCI (`bitpos-runtime-*`). Moved there on 2026-12-06 (step 0 of `ln/OCI_DEPLOY_PLAN_TH.md`).
- Earlier the same day the LN work sat on `a79544fc` plus the main checkout's uncommitted Solana work. That tree is kept as a local stash ("LN worktree before rebase onto h2 e9d8afd6") and is not part of this branch.
- On `e9d8afd6` only the LN files below and four small hooks were added. Nothing else from the main checkout was copied.

Everything above is inherited Solana-edition functionality.

## LN work (new from 2026-12-06)

New LN code lives only in the paths listed in `ln/PLAN_TH.md` §2. Log every pre-existing file the LN work touches here:

| File | Why |
|---|---|
| `apps/api/src/index.ts` | Two hook lines: `lnRequest` before the pay routes and `/api/settings/ln` beside payment-asset settings. |
| `apps/worker/src/index.ts` | Import and one worker lane: `tickLightning`. |
| `apps/web/src/components/Payment.tsx` | Import and mount `LightningPay` under the Solana wallet section. |
| `device/firmware/main/main.c` | Mini: "Lightning" button on the pay-QR screen, BOLT11 QR scene, `bitpos_ln_start()` at boot. |
| `device/firmware/main/bitpos_table_runtime.inc` | Mini: touch intents `T_LN`/`T_LN_BACK`; re-render when the invoice fetch finishes. |
| `device/firmware/main/CMakeLists.txt` | Adds `bitpos_ln.c`. |
| `apps/web/src/lib/api-routes.ts` | Proxy allowlist (h2 moved it here from `pages/api/[...path].ts`): `pay/:token/ln`, `pay/:token/ln/invoice`, `settings/ln`. The LNbits webhook is not proxied. |

New LN files (2026-12-06): `supabase/migrations/600_ln_lightning.sql`, `apps/api/src/ln/{amount,rates,lnbits,config,service,http}.ts`, `apps/worker/src/ln/lightning.ts`, `apps/web/src/components/ln/LightningPay.tsx`, `apps/web/src/lib/ln-invoice.ts`, `apps/web/src/styles/ln.css`, `tests/ln-rail.test.ts`, `tests/ln-settlement.test.ts`, `tools/ln/apply-test-db.mts`, `tools/ln/{mock-lnbits,dev-api,seed-demo}.mts` (local fixtures only).

Deploy (2026-12-06): `tools/ln/{migrate-oci.sh,shop-oci.mts,create-staff.sh}` (adapted from the NEAR edition) and the firmware module `device/firmware/main/bitpos_ln.{c,h}` (new).

Step 1 (2026-12-06): `apps/worker/src/ln/main.ts` (Lightning-only worker entry), `infra/ln/compose.yaml` and `tools/ln/deploy-oci.sh`, adapted from the NEAR edition files of the same names, and `tools/ln/oci-preflight.ts`, copied from `tools/near/oci-preflight.ts`.

No existing table, trigger or SQL function is altered by migration 600.
