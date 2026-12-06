/* BitPOS LN edition (2026-12-06). See ln/PROVENANCE.md.
 * Lightning invoice for the bill on screen. The Mini asks the same public pay API the customer's phone uses
 * (POST <pay origin>/api/pay/<opaque token>/ln/invoice); the server quotes the sats and talks to LNbits.
 * The Mini only draws the returned BOLT11. "Paid" still comes only from the server's order event. */
#pragma once
#include <stdbool.h>
#include <stdint.h>

#define LN_BOLT11_MAX 1024
typedef enum { LN_NONE, LN_LOADING, LN_READY, LN_FAILED, LN_UNAVAILABLE } ln_state_t;
typedef struct {
    ln_state_t state;
    char order[96];
    char bolt11[LN_BOLT11_MAX];   /* lower-case, as issued */
    char sats[24];                /* integer sats, digits only */
    uint32_t generation;          /* bumps on every state change */
} ln_view_t;

bool bitpos_ln_start(void);
/* payment_url was already pinned to the configured https pay origin and "/pay/<opaque>" by the order parser. */
void bitpos_ln_request(const char *payment_url,const char *order_id,unsigned attempt);
void bitpos_ln_clear(void);
void bitpos_ln_get(ln_view_t *out);
uint32_t bitpos_ln_generation(void);
