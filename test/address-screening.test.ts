import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Address } from "viem";
import { ApiError } from "../src/errors.js";
import { fetchAddressScreening } from "../src/internal/api.js";
import { screenAddresses, secureShuffle } from "../src/internal/screening.js";

const address = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Address;
const H = `0x${"11".repeat(32)}` as const;
const onAbortCheck = () => {};

async function drain(params: Parameters<typeof screenAddresses>[0]) {
  const steps = [];
  for await (const step of screenAddresses(params)) steps.push(step);
  return steps;
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it("sends one address without its role", async () => {
  globalThis.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ status: "skipped" }) });
  const status = await fetchAddressScreening("https://api.test", {
    txHash: H, chainId: 1, seed: H, escrowType: "batch", quoteCommitment: H, address: address(1), salt: H,
  });
  expect(status).toBe("skipped");
  const [url, init] = vi.mocked(fetch).mock.calls[0];
  expect(url).toBe("https://api.test/execution/screen");
  expect(JSON.parse(String(init?.body))).toEqual({
    tx_hash: H, chain_id: 1, seed: H, escrow_type: "batch", quote_commitment: H, address: address(1), salt: H,
  });
});

it("rejects an unrecognized screening status", async () => {
  globalThis.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ status: "deferred" }) });
  await expect(fetchAddressScreening("https://api.test", {
    txHash: H, chainId: 1, seed: H, escrowType: "batch", quoteCommitment: H, address: address(1), salt: H,
  })).rejects.toBeInstanceOf(ApiError);
});

describe("secureShuffle", () => {
  it("permutes without modifying the input and reaches every position", () => {
    const input = [1, 2, 3, 4];
    const firsts = new Set<number>();
    for (let i = 0; i < 500; i++) {
      const output = secureShuffle(input);
      expect([...output].sort()).toEqual(input);
      firsts.add(output[0]);
    }
    expect(input).toEqual([1, 2, 3, 4]);
    expect(firsts.size).toBe(4);
  });
});

describe("screenAddresses", () => {
  it("screens each unique address once, the first alone, then with bounded concurrency", async () => {
    const addresses = Array.from({ length: 12 }, (_, i) => address(i + 0xabc0));
    let active = 0;
    const observed: number[] = [];
    const screen = vi.fn(async () => {
      observed.push(++active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      active--;
      return "passed" as const;
    });
    const result = drain({
      addresses: [...addresses, addresses[0].toUpperCase().replace("0X", "0x") as Address],
      screen, onAbortCheck,
    });
    await vi.advanceTimersByTimeAsync(5);
    expect(screen).toHaveBeenCalledTimes(1);
    await vi.runAllTimersAsync();
    expect((await result).at(-1)).toEqual({ status: "screening", completed: 12, total: 12 });
    expect(screen).toHaveBeenCalledTimes(12);
    expect(Math.max(...observed)).toBe(4);
  });

  it("randomizes the order, including which address goes first", async () => {
    const firsts = new Set<Address>();
    for (let i = 0; i < 200; i++) {
      const screen = vi.fn(async (_: Address) => "passed" as const);
      await drain({ addresses: [address(1), address(2), address(3)], screen, onAbortCheck });
      firsts.add(screen.mock.calls[0][0]);
    }
    expect(firsts.size).toBe(3);
  });

  it("stops on rejection without retrying or starting more requests", async () => {
    const screen = vi.fn().mockRejectedValue(new ApiError(403, "rejected"));
    await expect(drain({ addresses: [address(1), address(2)], screen, onAbortCheck }))
      .rejects.toMatchObject({ statusCode: 403 });
    expect(screen).toHaveBeenCalledTimes(1);
  });

  it("retries only the unfinished address when screening is unavailable", async () => {
    const calls = new Map<Address, number>();
    const screen = vi.fn(async (value: Address) => {
      calls.set(value, (calls.get(value) ?? 0) + 1);
      if (value === address(2) && calls.get(value)! < 3) throw new ApiError(503, "unavailable");
      return "passed" as const;
    });
    const result = drain({ addresses: [address(1), address(2), address(3)], screen, onAbortCheck });
    await vi.runAllTimersAsync();
    await result;
    expect(Object.fromEntries(calls)).toEqual({ [address(1)]: 1, [address(2)]: 3, [address(3)]: 1 });
  });

  it("gives up after the retry limit", async () => {
    const screen = vi.fn().mockRejectedValue(new ApiError(503, "unavailable"));
    const result = expect(drain({ addresses: [address(1)], screen, onAbortCheck }))
      .rejects.toMatchObject({ statusCode: 503 });
    await vi.runAllTimersAsync();
    await result;
    expect(screen).toHaveBeenCalledTimes(4);
  });

  it("reports skipped checks once without counting them", async () => {
    const screen = vi.fn(async () => "skipped" as const);
    expect(await drain({ addresses: [address(1), address(2)], screen, onAbortCheck }))
      .toEqual([{ status: "skipped", completed: 0, total: 2 }]);
    expect(screen).toHaveBeenCalledTimes(1);
  });

  it("starts nothing after a rejection that arrives while the consumer is paused", async () => {
    let reject!: (error: unknown) => void;
    const screen = vi.fn(async () => {
      const call = screen.mock.calls.length;
      if (call === 2) await new Promise((_, r) => { reject = r; });
      if (call > 3) await new Promise(() => {});
      return "passed" as const;
    });
    const steps = screenAddresses({ addresses: Array.from({ length: 12 }, (_, i) => address(i + 1)), screen, onAbortCheck });
    await steps.next();
    await steps.next();
    const started = screen.mock.calls.length;
    reject(new ApiError(403, "rejected"));
    await vi.advanceTimersByTimeAsync(0);
    await expect(steps.next()).rejects.toMatchObject({ statusCode: 403 });
    expect(screen).toHaveBeenCalledTimes(started);
  });

  it("reports passes that finish while the consumer is paused", async () => {
    const finish: Array<() => void> = [];
    const screen = vi.fn(async () => {
      if (screen.mock.calls.length > 1) await new Promise<void>((resolve) => finish.push(resolve));
      return "passed" as const;
    });
    const steps = screenAddresses({ addresses: [address(1), address(2), address(3)], screen, onAbortCheck });
    await steps.next();
    const second = steps.next();
    await vi.advanceTimersByTimeAsync(0);
    finish[0]();
    expect((await second).value).toMatchObject({ completed: 2 });
    finish[1]();
    await vi.advanceTimersByTimeAsync(0);
    expect((await steps.next()).value).toEqual({ status: "screening", completed: 3, total: 3 });
    expect((await steps.next()).done).toBe(true);
  });

  it("does not send a request after an abort", async () => {
    const screen = vi.fn();
    await expect(drain({ addresses: [address(1)], screen, onAbortCheck: () => { throw new Error("aborted"); } }))
      .rejects.toThrow("aborted");
    expect(screen).not.toHaveBeenCalled();
  });
});
