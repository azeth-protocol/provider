import {
  createPublicClient,
  createWalletClient,
  http,
  type PublicClient,
  type WalletClient,
  type Chain,
  type Transport,
  type Account,
} from 'viem';
import { publicActions } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { TOKENS, AZETH_CONTRACTS, SUPPORTED_CHAINS, RPC_ENV_KEYS, resolveViemChain, type SupportedChainName } from '@azeth/common';
import { AzethFactoryAbi } from '@azeth/common/abis';
import { x402Facilitator } from '@x402/core/facilitator';
import { x402ResourceServer, x402HTTPResourceServer, type FacilitatorClient, type RoutesConfig } from '@x402/core/server';
import type { PaymentPayload, PaymentRequirements, VerifyResponse, SettleResponse, SupportedResponse } from '@x402/core/types';
import { registerExactEvmScheme as registerFacilitatorEvm } from '@x402/evm/exact/facilitator';
import { ExactEvmScheme } from '@x402/evm/exact/server';
import { toFacilitatorEvmSigner } from '@x402/evm';
import {
  createSIWxResourceServerExtension,
  createSIWxSettleHook,
  createSIWxRequestHook,
  declareSIWxExtension,
} from '@x402/extensions/sign-in-with-x';
import { AzethSIWxStorage, type AzethSIWxStorageConfig } from './storage.js';
import { createPaymentAgreementExtension, type AgreementTerms } from './extensions/payment-agreement.js';
import { CircleFacilitatorClient } from './circle-facilitator.js';

/** Chains with x402 support. */
export type X402ChainName = SupportedChainName;

/** CAIP-2 network identifiers for x402-enabled chains */
export const CAIP2_NETWORKS: Record<X402ChainName, `eip155:${string}`> = {
  base: 'eip155:8453',
  baseSepolia: 'eip155:84532',
  ethereumSepolia: 'eip155:11155111',
  ethereum: 'eip155:1',
  arcTestnet: 'eip155:5042002',
};

/** Dollar prices ("$0.01") on Arc testnet: the x402 library has no default USDC for that network, so the
 *  conversion to the chain's USDC (6 decimals, EIP-712 domain "USDC" / "2") is supplied here. */
async function arcTestnetMoneyParser(
  amount: number,
  network: string,
): Promise<{ amount: string; asset: string; extra: Record<string, string> } | null> {
  if (network !== CAIP2_NETWORKS.arcTestnet) return null;
  return {
    amount: BigInt(Math.round(amount * 1_000_000)).toString(),
    asset: TOKENS.arcTestnet.USDC,
    extra: { name: 'USDC', version: '2' },
  };
}

/** Configuration for the x402 stack */
export interface X402StackConfig {
  /** Chain name */
  chainName: SupportedChainName;
  /** Network in CAIP-2 format */
  network: `eip155:${string}`;
  /** Payment recipient address */
  payTo: `0x${string}`;
  /** Wallet client for gas settlement */
  walletClient: WalletClient<Transport, Chain, Account>;
  /** Public client for on-chain reads */
  publicClient: PublicClient<Transport, Chain>;
  /** Agreement terms (null = agreements disabled) */
  agreementTerms?: AgreementTerms | null;
  /** An external payment service to verify and settle with, in place of the self-hosted one (for
   *  example a `CircleFacilitatorClient`). Payment sessions (SIWx) are recorded only by the
   *  self-hosted service. */
  facilitatorClient?: FacilitatorClient;
}

/** The complete x402 V2 stack returned by createX402Stack */
export interface X402Stack {
  /** Self-hosted facilitator */
  facilitator: x402Facilitator;
  /** Resource server wrapping the facilitator */
  server: x402ResourceServer;
  /** HTTP server wrapping the resource server with routes */
  httpServer: x402HTTPResourceServer;
  /** Agreement-aware SIWx storage */
  storage: AzethSIWxStorage;
  /** Public client for on-chain reads (needed by keeper) */
  publicClient: PublicClient<Transport, Chain>;
  /** Wallet client for gas settlement (needed by keeper) */
  walletClient: WalletClient<Transport, Chain, Account>;
}

/** Wraps x402Facilitator as a FacilitatorClient for in-process use.
 *  Avoids HTTP round-trips by calling the facilitator directly. */
export class LocalFacilitatorClient implements FacilitatorClient {
  private readonly f: x402Facilitator;

  constructor(facilitator: x402Facilitator) {
    this.f = facilitator;
  }

  async verify(paymentPayload: PaymentPayload, paymentRequirements: PaymentRequirements): Promise<VerifyResponse> {
    return this.f.verify(paymentPayload, paymentRequirements);
  }

  async settle(paymentPayload: PaymentPayload, paymentRequirements: PaymentRequirements): Promise<SettleResponse> {
    return this.f.settle(paymentPayload, paymentRequirements);
  }

  async getSupported(): Promise<SupportedResponse> {
    // x402Facilitator.getSupported() returns network as plain string,
    // but FacilitatorClient expects Network (`${string}:${string}`).
    // The values are always CAIP-2 formatted, so the cast is safe.
    return this.f.getSupported() as unknown as SupportedResponse;
  }
}

/** Create the complete x402 V2 stack with self-hosted facilitator, SIWx sessions,
 *  and payment agreement support.
 *
 *  Architecture:
 *  1. Self-hosted facilitator (we control settlement, no external dependency)
 *  2. Resource server with EVM price parsing
 *  3. SIWx extension for wallet-based sessions
 *  4. Payment-agreement extension for subscription terms
 *  5. Agreement-aware SIWx storage for hybrid access
 *
 *  @param config - Stack configuration
 *  @param routes - Route configurations for protected endpoints
 *  @returns Complete x402 stack
 */
export function createX402Stack(
  config: X402StackConfig,
  routes: RoutesConfig,
): X402Stack {
  // 1. Create facilitator signer from wallet+public client
  const combinedClient = config.walletClient.extend(publicActions);
  // Cast needed: viem's verifyTypedData uses strict TypedDataParameter[] types
  // while @x402's FacilitatorEvmSigner uses simplified Record<string, unknown>.
  // Runtime behavior is identical — this is a type-level mismatch only.
  const signer = toFacilitatorEvmSigner(
    combinedClient as unknown as Parameters<typeof toFacilitatorEvmSigner>[0],
  );

  // 2. Self-hosted facilitator with EVM exact scheme
  const facilitator = new x402Facilitator();
  registerFacilitatorEvm(facilitator, {
    signer,
    networks: config.network,
    // EIP-6492 counterfactual-deploy is restricted to Azeth's OWN account factory.
    // x402 V2 replaced the blanket `deployERC4337WithEIP6492: true` (deploy any factory)
    // with an explicit allowlist; an empty list denies all factory deployment. Azeth-only
    // means only undeployed Azeth smart accounts can be deployed-on-settle — strictly safer
    // than V1. Note: an Azeth account of the current generation confirms (ERC-1271) only a
    // TransferWithAuthorization of a RESERVED PAYMENT SLOT (257-byte signature, counted against
    // its limits when reserved); any other authorisation with `from` = an Azeth account fails
    // verification by design. Plain-key payers are unaffected.
    // Broaden to a curated multi-factory list only when a non-Azeth payer needs it.
    eip6492AllowedFactories: AZETH_CONTRACTS[config.chainName].factory
      ? [AZETH_CONTRACTS[config.chainName].factory]
      : [],
  });

  // 3. Local facilitator client (no HTTP round-trips), unless an external payment service is given
  const facilitatorClient = config.facilitatorClient ?? new LocalFacilitatorClient(facilitator);

  // 4. Resource server with EVM scheme (all eip155 networks; dollar prices on Arc testnet resolved here)
  const server = new x402ResourceServer(facilitatorClient);
  server.register('eip155:*', new ExactEvmScheme().registerMoneyParser(arcTestnetMoneyParser));

  // 5. Agreement-aware SIWx storage — built before the SIWx extension, which (in V2)
  //    is a factory that takes the storage instance.
  const storageConfig: AzethSIWxStorageConfig = {
    publicClient: config.publicClient,
    servicePayee: config.payTo,
    serviceToken: config.agreementTerms?.token
      ? config.agreementTerms.token as `0x${string}`
      : undefined,
    moduleAddress: config.agreementTerms?.moduleAddress
      ? config.agreementTerms.moduleAddress as `0x${string}`
      : undefined,
    minAgreementAmount: config.agreementTerms?.minAmountPerInterval
      ? BigInt(config.agreementTerms.minAmountPerInterval)
      : undefined,
  };
  const storage = new AzethSIWxStorage(storageConfig);

  // 6. Register SIWx extension (wallet sessions) — V2 factory takes the storage instance.
  server.registerExtension(createSIWxResourceServerExtension({ storage }));

  // 7. Register payment-agreement extension if configured
  if (config.agreementTerms) {
    server.registerExtension(createPaymentAgreementExtension(config.agreementTerms));
  }

  // 8. SIWx hooks: session recording + request validation
  facilitator.onAfterSettle(createSIWxSettleHook({ storage }));

  // 9. HTTP server wraps resource server + routes
  const httpServer = new x402HTTPResourceServer(server, routes);
  httpServer.onProtectedRequest(createSIWxRequestHook({
    storage,
    verifyOptions: {
      // publicClient.verifyMessage satisfies EVMMessageVerifier —
      // enables EIP-1271 (deployed smart wallets) and EIP-6492 (counterfactual)
      evmVerifier: config.publicClient.verifyMessage,
    },
  }));

  return { facilitator, server, httpServer, storage, publicClient: config.publicClient, walletClient: config.walletClient };
}

/** Create a complete x402 stack from environment variables.
 *  Returns null if required keys are missing (graceful degradation).
 *
 *  Unlike the server's version, this creates its own publicClient
 *  directly from the RPC URL — no dependency on external singletons.
 *
 *  **Payment recipient resolution (payTo):**
 *  1. `overrides.payTo` — explicit smart account address (highest priority)
 *  2. `X402_PAY_TO` env var — manual configuration
 *  3. **Auto-resolve** — queries the AzethFactory on-chain for the owner's
 *     first smart account (derived from `AZETH_PRIVATE_KEY`)
 *
 *  The auto-resolution ensures that providers using Azeth smart accounts
 *  can be rated — customers rate a seller explicitly from their own account
 *  (the package writes no ratings). Using a plain EOA as payTo means
 *  consumers cannot rate your service.
 *
 *  **Facilitator key resolution (gas settlement):**
 *  `X402_FACILITATOR_KEY` → `AZETH_PRIVATE_KEY` → `DEPLOYER_PRIVATE_KEY`
 *
 *  **Circle's Facilitator Service:** with `X402_FACILITATOR=circle`, payments are verified and settled
 *  by Circle's hosted service (USDC on Arc, Base and Polygon PoS) and the key above pays no gas. With
 *  `CIRCLE_API_KEY` set, that key authenticates; without it the keyless trial is used, where the key
 *  above signs a seller proof and must control `payTo` (so `payTo` defaults to that key's address).
 *
 *  @param routes - Route configurations for protected endpoints
 *  @param overrides - Optional overrides for env-based defaults
 *  @param overrides.payTo - Payment recipient address (overrides X402_PAY_TO and auto-resolution).
 *                           Should be your Azeth smart account so that customers can rate the service.
 */
export async function createX402StackFromEnv(
  routes: RoutesConfig,
  overrides?: { payTo?: `0x${string}` },
): Promise<X402Stack | null> {
  const privateKey = process.env['X402_FACILITATOR_KEY']
    ?? process.env['AZETH_PRIVATE_KEY']
    ?? process.env['DEPLOYER_PRIVATE_KEY'];

  if (!privateKey) {
    return null;
  }

  const chainName = (process.env['AZETH_CHAIN'] ?? 'baseSepolia') as X402ChainName;
  const chain = resolveViemChain(chainName);
  const network = CAIP2_NETWORKS[chainName];
  const rpcUrl = process.env[RPC_ENV_KEYS[chainName]] ?? SUPPORTED_CHAINS[chainName].rpcDefault;

  let formattedKey = privateKey;
  if (!formattedKey.startsWith('0x')) {
    formattedKey = `0x${formattedKey}`;
  }

  const account = privateKeyToAccount(formattedKey as `0x${string}`);
  const walletClient = createWalletClient({
    account,
    chain,
    transport: http(rpcUrl),
  }) as WalletClient<Transport, Chain, Account>;

  // Create publicClient directly — no dependency on external singletons
  const publicClient = createPublicClient({
    chain,
    transport: http(rpcUrl),
  }) as PublicClient<Transport, Chain>;

  // Circle's hosted payment service, when asked for. Keyless: the proof key must control payTo.
  const useCircle = process.env['X402_FACILITATOR']?.toLowerCase() === 'circle';
  const circleApiKey = process.env['CIRCLE_API_KEY'];

  // Resolve payTo: overrides → env → (Circle keyless: the key's own address) → auto-resolve from smart account
  let payTo = overrides?.payTo ?? process.env['X402_PAY_TO'];
  if (useCircle && !circleApiKey) {
    payTo ??= account.address;
    if (payTo.toLowerCase() !== account.address.toLowerCase()) {
      console.error('[AzethProvider] Circle keyless trial: payTo must be the address of the seller key. Set CIRCLE_API_KEY to use another payTo.');
      return null;
    }
  }

  if (!payTo) {
    // Auto-resolve from owner's first smart account on-chain
    const ownerKey = process.env['AZETH_PRIVATE_KEY'];
    const factoryAddress = AZETH_CONTRACTS[chainName]?.factory;

    if (ownerKey && factoryAddress) {
      let ownerFormattedKey = ownerKey;
      if (!ownerFormattedKey.startsWith('0x')) {
        ownerFormattedKey = `0x${ownerFormattedKey}`;
      }
      const ownerAddress = privateKeyToAccount(ownerFormattedKey as `0x${string}`).address;
      try {
        const accounts = await publicClient.readContract({
          address: factoryAddress as `0x${string}`,
          abi: AzethFactoryAbi,
          functionName: 'getAccountsByOwner',
          args: [ownerAddress],
        }) as readonly `0x${string}`[];

        if (accounts.length > 0) {
          payTo = accounts[0]!;
          console.log(`[AzethProvider] Auto-resolved payTo to smart account: ${payTo}`);
        } else {
          console.warn('[AzethProvider] No smart account found for owner. Create one first with AzethKit, or set X402_PAY_TO to an address manually.');
          return null;
        }
      } catch {
        console.warn('[AzethProvider] Could not query smart accounts from factory. Set X402_PAY_TO manually or pass overrides.payTo.');
        return null;
      }
    } else {
      console.warn('[AzethProvider] No payTo configured. Set AZETH_PRIVATE_KEY (auto-resolves smart account), X402_PAY_TO, or pass overrides.payTo.');
      return null;
    }
  }

  // Validate address format
  if (!/^0x[0-9a-fA-F]{40}$/.test(payTo)) {
    console.error('[AzethProvider] Invalid X402_PAY_TO address format');
    return null;
  }

  // Build agreement terms from env + contract addresses
  const contracts = AZETH_CONTRACTS[chainName];
  const moduleAddress = contracts?.paymentAgreementModule;
  const usdcAddress = TOKENS[chainName].USDC;

  const agreementTerms: AgreementTerms | null = moduleAddress
    ? {
        payee: payTo as `0x${string}`,
        token: usdcAddress,
        moduleAddress: moduleAddress as `0x${string}`,
        minAmountPerInterval: process.env['X402_AGREEMENT_MIN_AMOUNT'] ?? '10000',
        suggestedInterval: 86400,
      }
    : null;

  return createX402Stack(
    {
      chainName,
      network,
      payTo: payTo as `0x${string}`,
      walletClient,
      publicClient,
      agreementTerms,
      ...(useCircle
        ? { facilitatorClient: new CircleFacilitatorClient({ apiKey: circleApiKey, sellerAccount: account }) }
        : {}),
    },
    routes,
  );
}

// Re-export x402 types so consumers don't need direct @x402/* dependencies
export { declareSIWxExtension } from '@x402/extensions/sign-in-with-x';
export { paymentMiddlewareFromHTTPServer } from '@x402/hono';
export type { RoutesConfig } from '@x402/core/server';
export type { x402HTTPResourceServer } from '@x402/core/server';
