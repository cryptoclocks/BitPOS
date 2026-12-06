// BitPOS LN edition (2026-12-06). See ln/PROVENANCE.md.
// Worker lane: re-read every due pending invoice from LNbits so payments settle even
// when the customer closed the page, the webhook was lost or the API restarted.
import {lnDeps} from '../../../api/src/ln/http';
import {reconcileLnInvoices} from '../../../api/src/ln/service';
export async function tickLightning(){const deps=lnDeps();if(deps)await reconcileLnInvoices(deps);}
