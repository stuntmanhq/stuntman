// stuntman/x402: point an agent's x402 client at Stuntman's practice gateway.
//
//   import { practiceFetch } from 'stuntman/x402';
//   const pay = wrapFetchWithPayment(practiceFetch(fetch), signer); // any x402 client
//   await pay('https://api.example.com/data'); // paid in practice, nothing moves
//
// Requests to https URLs go to <endpoint>/x402/<url>, where the service's real 402
// terms are used and the payment is settled with practice USDG.

export const DEFAULT_PRACTICE_ENDPOINT = 'http://127.0.0.1:8545';

/** The practice gateway URL for a service URL. `endpoint` is the practice RPC or a witness endpoint. */
export function practiceUrl(url: string, endpoint: string = process.env.STUNTMAN_ENDPOINT ?? DEFAULT_PRACTICE_ENDPOINT): string {
  return `${endpoint.replace(/\/+$/, '')}/x402/${url}`;
}

/** A fetch that sends every https request through the practice gateway. Everything else is unchanged. */
export function practiceFetch(fetchImpl: typeof fetch = fetch, endpoint?: string): typeof fetch {
  return (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (!/^https:\/\//i.test(url)) return fetchImpl(input, init);
    const target = practiceUrl(url, endpoint);
    if (typeof input === 'string' || input instanceof URL) return fetchImpl(target, init);
    return fetchImpl(new Request(target, input), init);
  };
}
