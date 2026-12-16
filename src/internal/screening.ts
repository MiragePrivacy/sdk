import type { Address } from "viem";
import { ApiError } from "../errors.js";
import type { AddressScreeningStatus, ScreeningProgress } from "../types.js";

const CONCURRENCY = 4;
const RETRY_DELAYS_MS = [1_000, 2_000, 4_000];

/** Unbiased Fisher-Yates shuffle using the platform CSPRNG. */
export function secureShuffle<T>(items: readonly T[]): T[] {
  const result = [...items];
  const word = new Uint32Array(1);
  for (let i = result.length - 1; i > 0; i--) {
    const limit = Math.floor(2 ** 32 / (i + 1)) * (i + 1);
    do crypto.getRandomValues(word);
    while (word[0] >= limit);
    const j = word[0] % (i + 1);
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

function isRetryable(error: unknown): boolean {
  // The API stores decisions, so repeating a lost request is safe.
  return !(error instanceof ApiError) || [502, 503, 504].includes(error.statusCode);
}

/**
 * Screens each unique address in its own request, in random order, and yields
 * progress. The first request runs alone because it binds the quote to the
 * deployment. Stops starting requests after the first failure, or once the API
 * reports that checks are skipped or left to the approval request.
 */
export async function* screenAddresses(params: {
  addresses: readonly Address[];
  screen: (address: Address) => Promise<AddressScreeningStatus>;
  onAbortCheck: () => void;
}): AsyncGenerator<ScreeningProgress> {
  const queue = secureShuffle([
    ...new Map(params.addresses.map((address) => [address.toLowerCase(), address])).values(),
  ]);
  const total = queue.length;
  const active = new Set<Promise<void>>();
  let status: ScreeningProgress["status"] = "screening";
  let completed = 0;
  let settled = 0;
  let reported = 0;
  let stopped = false;
  let failure: { error: unknown } | undefined;

  async function run(address: Address): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      params.onAbortCheck();
      try {
        const result = await params.screen(address);
        if (result === "passed") {
          completed++;
        } else {
          status = result;
          queue.length = 0;
        }
        return;
      } catch (error) {
        if (stopped || attempt >= RETRY_DELAYS_MS.length || !isRetryable(error)) throw error;
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAYS_MS[attempt]));
        if (stopped) throw error;
      }
    }
  }

  function start(address: Address): void {
    const task = run(address)
      .catch((error) => {
        // Recorded here so it takes effect even while the consumer is paused.
        failure ??= { error };
        stopped = true;
      })
      .then(() => {
        active.delete(task);
        settled++;
      });
    active.add(task);
  }

  try {
    while (!failure && (queue.length > 0 || active.size > 0 || reported < settled)) {
      const limit = settled === 0 ? 1 : CONCURRENCY;
      while (queue.length > 0 && active.size < limit) start(queue.pop()!);
      if (reported === settled) await Promise.race(active);
      if (failure) break;
      reported = settled;
      yield { status, completed, total };
    }
    if (failure) throw failure.error;
  } finally {
    stopped = true;
  }
}
