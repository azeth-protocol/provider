import { keccak256, toBytes, toHex, type LocalAccount } from 'viem';
import type { FacilitatorClient } from '@x402/core/server';
import type { PaymentPayload, PaymentRequirements, VerifyResponse, SettleResponse, SupportedResponse } from '@x402/core/types';

/** Base URL of Circle's hosted x402 payment service (Facilitator Service). */
export const CIRCLE_FACILITATOR_URL = 'https://api.circle.com/v1/facilitator/x402';

/** Header carrying the seller proof of a request sent without a Circle API key. */
export const CIRCLE_SELLER_PROOF_HEADER = 'Facilitator-Seller-Proof';

/** EIP-712 types of the seller proof, as published in Circle's documentation. */
const SELLER_REQUEST_TYPES = {
  SellerRequest: [
    { name: 'purpose', type: 'string' },
    { name: 'method', type: 'string' },
    { name: 'bodyHash', type: 'bytes32' },
    { name: 'network', type: 'string' },
    { name: 'payTo', type: 'address' },
    { name: 'nonce', type: 'bytes32' },
    { name: 'issuedAt', type: 'uint64' },
    { name: 'expiresAt', type: 'uint64' },
  ],
} as const;

/** One exchange with Circle's service, handed to `onExchange` (no secrets: headers are not included). */
export interface CircleFacilitatorExchange {
  purpose: 'verify' | 'settle' | 'supported';
  /** HTTP status Circle answered with. */
  status: number;
  /** Response body as text, exactly as received. */
  body: string;
}

/** Configuration of {@link CircleFacilitatorClient}. At least one of `apiKey` and `sellerAccount` is
 *  needed to verify and settle. */
export interface CircleFacilitatorConfig {
  /** Circle API key (sent as a Bearer token). Without it the keyless trial is used. */
  apiKey?: string;
  /** The key that controls `payTo`. Signs the seller proof of the keyless trial; the proof is also
   *  sent alongside an API key when given. */
  sellerAccount?: LocalAccount;
  /** Service URL; defaults to {@link CIRCLE_FACILITATOR_URL}. */
  url?: string;
  /** Called with every answer of the service (for logs and diagnostics). */
  onExchange?: (exchange: CircleFacilitatorExchange) => void;
  /** `fetch` implementation (tests). */
  fetchImpl?: typeof fetch;
}

/** Build the `Facilitator-Seller-Proof` header value: an EIP-712 signature by the key controlling
 *  `payTo` over the purpose, the HTTP method and the hash of the exact request body.
 *
 *  @param account - The key that controls `payTo`
 *  @param purpose - Route the proof is for
 *  @param body - The request body exactly as it is sent
 *  @param network - CAIP-2 network of the payment requirements (e.g. `eip155:5042002`)
 *  @param payTo - Payment recipient of the payment requirements
 *  @param now - Current time in seconds (tests)
 */
export async function signCircleSellerProof(
  account: LocalAccount,
  purpose: 'verify' | 'settle' | 'status',
  body: string,
  network: string,
  payTo: `0x${string}`,
  now: number = Math.floor(Date.now() / 1000),
): Promise<string> {
  const chainId = Number(network.split(':')[1]);
  if (!network.startsWith('eip155:') || !Number.isInteger(chainId)) {
    throw new Error(`Circle seller proof needs an eip155 network, got "${network}"`);
  }
  const nonce = toHex(crypto.getRandomValues(new Uint8Array(32)));
  const issuedAt = now;
  const expiresAt = now + 300;
  const signature = await account.signTypedData({
    domain: { name: 'Circle Facilitator Seller Request', version: '1', chainId },
    types: SELLER_REQUEST_TYPES,
    primaryType: 'SellerRequest',
    message: {
      purpose,
      method: 'POST',
      bodyHash: keccak256(toBytes(body)),
      network,
      payTo,
      nonce,
      issuedAt: BigInt(issuedAt),
      expiresAt: BigInt(expiresAt),
    },
  });
  const envelope = { version: 1, signature, network, payTo, nonce, issuedAt, expiresAt };
  return Buffer.from(JSON.stringify(envelope)).toString('base64url');
}

/** x402 payment-service client for Circle's Facilitator Service: Circle verifies the buyer's USDC
 *  transfer authorisation, submits it on-chain and pays the settlement gas (USDC on Arc, Base and
 *  Polygon PoS; "exact" scheme here).
 *
 *  Authentication is a Circle API key, or, without one, the keyless trial: each request carries a
 *  seller proof signed by the key that controls `payTo`.
 *
 *  Use it as the `facilitatorClient` of `createX402Stack`. */
export class CircleFacilitatorClient implements FacilitatorClient {
  private readonly cfg: CircleFacilitatorConfig;
  private readonly url: string;

  constructor(config: CircleFacilitatorConfig) {
    this.cfg = config;
    this.url = (config.url ?? CIRCLE_FACILITATOR_URL).replace(/\/$/, '');
  }

  /** Ask Circle whether the payment is valid (no money moves). */
  async verify(paymentPayload: PaymentPayload, paymentRequirements: PaymentRequirements): Promise<VerifyResponse> {
    return await this.post('verify', paymentPayload, paymentRequirements) as VerifyResponse;
  }

  /** Ask Circle to settle the payment on-chain. A pending settlement comes back with
   *  `success: false` and `errorReason: "settlement_pending"`: do not deliver on it. */
  async settle(paymentPayload: PaymentPayload, paymentRequirements: PaymentRequirements): Promise<SettleResponse> {
    return await this.post('settle', paymentPayload, paymentRequirements) as SettleResponse;
  }

  /** The schemes, networks and USDC contracts Circle's service currently accepts. */
  async getSupported(): Promise<SupportedResponse> {
    const res = await this.fetch(`${this.url}/supported`, { method: 'GET' });
    const body = await res.text();
    this.cfg.onExchange?.({ purpose: 'supported', status: res.status, body });
    if (!res.ok) throw new Error(`Circle facilitator /supported answered ${res.status}: ${body.slice(0, 300)}`);
    const json = JSON.parse(body) as Partial<SupportedResponse>;
    return { kinds: json.kinds ?? [], extensions: json.extensions ?? [], signers: json.signers ?? {} };
  }

  private get fetch(): typeof fetch {
    return this.cfg.fetchImpl ?? fetch;
  }

  private async post(
    purpose: 'verify' | 'settle',
    paymentPayload: PaymentPayload,
    paymentRequirements: PaymentRequirements,
  ): Promise<VerifyResponse | SettleResponse> {
    const body = JSON.stringify({ x402Version: paymentPayload.x402Version, paymentPayload, paymentRequirements });
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.cfg.apiKey) headers['Authorization'] = `Bearer ${this.cfg.apiKey}`;
    if (this.cfg.sellerAccount) {
      headers[CIRCLE_SELLER_PROOF_HEADER] = await signCircleSellerProof(
        this.cfg.sellerAccount, purpose, body, paymentRequirements.network, paymentRequirements.payTo as `0x${string}`,
      );
    }
    const res = await this.fetch(`${this.url}/${purpose}`, { method: 'POST', headers, body });
    const text = await res.text();
    this.cfg.onExchange?.({ purpose, status: res.status, body: text });
    if (!res.ok) throw new Error(`Circle facilitator /${purpose} answered ${res.status}: ${text.slice(0, 300)}`);
    return JSON.parse(text) as VerifyResponse | SettleResponse;
  }
}
