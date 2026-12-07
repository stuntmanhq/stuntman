// The shared partner contract, run against the Attesta adapter.
import { describe } from 'node:test';
import { partnerContract } from './partner-contract.mjs';

const { partnerById } = await import('../dist/partners/index.js');

describe('attesta partner adapter', () => partnerContract(partnerById('attesta')));
