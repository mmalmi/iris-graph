import type { Hash } from "@hashtree/core";

export type P2PBlockFetcher = (
  hash: Hash,
  signal?: AbortSignal
) => Promise<Uint8Array | null>;

let activeP2PBlockFetcher: P2PBlockFetcher | null = null;

/**
 * Register or clear the active FIPS P2P block fetcher exposed by `LiveNostrActivityStream`.
 * Kept in a zero-dependency module so Hashtree readers do not eagerly pull `@hashtree/fips-transport`.
 */
export function registerActiveP2PBlockFetcher(
  fetcher: P2PBlockFetcher | null,
  expectedCurrent?: P2PBlockFetcher | null
): void {
  if (expectedCurrent !== undefined && activeP2PBlockFetcher !== expectedCurrent) {
    return;
  }
  activeP2PBlockFetcher = fetcher;
}

export async function fetchActiveP2PBlock(
  hash: Hash,
  signal?: AbortSignal
): Promise<Uint8Array | null> {
  const fetcher = activeP2PBlockFetcher;
  if (!fetcher || signal?.aborted) return null;
  try {
    return await fetcher(hash, signal);
  } catch {
    return null;
  }
}
