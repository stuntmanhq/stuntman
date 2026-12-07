// Every partner adapter, registered once. A new partner is one file next to
// this one and one line below.
import { registerPartner } from '../partner.js';
import { attesta } from './attesta.js';
import { memoria } from './memoria.js';
import { robinhood } from './robinhood.js';
import { x402 } from './x402.js';
import { xochi } from './xochi.js';

registerPartner(xochi);
registerPartner(attesta);
registerPartner(robinhood);
registerPartner(memoria);
registerPartner(x402);

export { partners, partnerById, partnerForPath } from '../partner.js';
