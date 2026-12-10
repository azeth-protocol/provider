import { describe, it, expect, vi } from 'vitest';
import { keccak256, recoverTypedDataAddress, toBytes } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import type { PaymentPayload, PaymentRequirements } from '@x402/core/types';
import {
  CircleFacilitatorClient,
  signCircleSellerProof,
  CIRCLE_FACILITATOR_URL,
  CIRCLE_SELLER_PROOF_HEADER,
  type CircleFacilitatorExchange,
} from '../src/circle-facilitator.js';
import { CAIP2_NETWORKS } from '../src/stack.js';

// Well-known test key (Anvil account 0): holds nothing anywhere.
const seller = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
const network = 'eip155:5042002';

const requirements = {
  scheme: 'exact', network, amount: '10000', asset: '0x3600000000000000000000000000000000000000',
  payTo: seller.address, maxTimeoutSeconds: 300, extra: { name: 'USDC', version: '2' },
} as unknown as PaymentRequirements;
const payload = { x402Version: 2, accepted: requirements, payload: { signature: '0x00' } } as unknown as PaymentPayload;

function decodeProof(header: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(header, 'base64url').toString()) as Record<string, unknown>;
}

describe('Circle Facilitator Service client', () => {
  it('lists Arc testnet among the x402 networks', () => {
    expect(CAIP2_NETWORKS.arcTestnet).toBe('eip155:5042002');
  });

  it('signs a seller proof that recovers to payTo and binds purpose and body', async () => {
    const body = '{"a":1}';
    const env = decodeProof(await signCircleSellerProof(seller, 'settle', body, network, seller.address, 1_800_000_000));
    expect(env).toMatchObject({ version: 1, network, payTo: seller.address, issuedAt: 1_800_000_000, expiresAt: 1_800_000_300 });
    const recovered = await recoverTypedDataAddress({
      domain: { name: 'Circle Facilitator Seller Request', version: '1', chainId: 5042002 },
      types: {
        SellerRequest: [
          { name: 'purpose', type: 'string' }, { name: 'method', type: 'string' }, { name: 'bodyHash', type: 'bytes32' },
          { name: 'network', type: 'string' }, { name: 'payTo', type: 'address' }, { name: 'nonce', type: 'bytes32' },
          { name: 'issuedAt', type: 'uint64' }, { name: 'expiresAt', type: 'uint64' },
        ],
      },
      primaryType: 'SellerRequest',
      message: {
        purpose: 'settle', method: 'POST', bodyHash: keccak256(toBytes(body)), network, payTo: seller.address,
        nonce: env['nonce'] as `0x${string}`, issuedAt: 1_800_000_000n, expiresAt: 1_800_000_300n,
      },
      signature: env['signature'] as `0x${string}`,
    });
    expect(recovered).toBe(seller.address);
  });

  it('refuses a network that is not eip155', async () => {
    await expect(signCircleSellerProof(seller, 'verify', '{}', 'solana:devnet', seller.address)).rejects.toThrow(/eip155/);
  });

  it('posts verify and settle with the proof over the exact body, and reports each answer', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init! });
      const answer = String(url).endsWith('/verify')
        ? { isValid: true, payer: '0xabc' }
        : { success: true, transaction: '0xdead', network, payer: '0xabc' };
      return new Response(JSON.stringify(answer), { status: 200 });
    }) as unknown as typeof fetch;
    const seen: CircleFacilitatorExchange[] = [];
    const client = new CircleFacilitatorClient({ sellerAccount: seller, fetchImpl, onExchange: (e) => seen.push(e) });

    expect((await client.verify(payload, requirements)).isValid).toBe(true);
    expect((await client.settle(payload, requirements)).transaction).toBe('0xdead');

    expect(calls.map((c) => c.url)).toEqual([`${CIRCLE_FACILITATOR_URL}/verify`, `${CIRCLE_FACILITATOR_URL}/settle`]);
    const headers = calls[1]!.init.headers as Record<string, string>;
    expect(headers['Authorization']).toBeUndefined();
    expect(decodeProof(headers[CIRCLE_SELLER_PROOF_HEADER]!)).toMatchObject({ network, payTo: seller.address });
    expect(JSON.parse(calls[1]!.init.body as string)).toEqual({ x402Version: 2, paymentPayload: payload, paymentRequirements: requirements });
    expect(seen.map((e) => [e.purpose, e.status])).toEqual([['verify', 200], ['settle', 200]]);
  });

  it('sends the API key as a Bearer token and throws with Circle\'s answer on an HTTP error', async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect((init!.headers as Record<string, string>)['Authorization']).toBe('Bearer test-key');
      return new Response('{"code":403,"message":"registration_required"}', { status: 403 });
    }) as unknown as typeof fetch;
    const client = new CircleFacilitatorClient({ apiKey: 'test-key', fetchImpl });
    await expect(client.settle(payload, requirements)).rejects.toThrow(/403.*registration_required/);
  });

  it('fills the optional fields of the supported list', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ kinds: [{ x402Version: 2, scheme: 'exact', network }] }), { status: 200 })) as unknown as typeof fetch;
    const supported = await new CircleFacilitatorClient({ fetchImpl }).getSupported();
    expect(supported.kinds).toHaveLength(1);
    expect(supported.extensions).toEqual([]);
    expect(supported.signers).toEqual({});
  });
});
