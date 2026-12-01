import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { fetchCamouflage, fetchApiHealth } from "../../src/internal/api.js";
import { API_URL, startMockApi, stopMockApi, isTestnet } from "./setup.js";

describe("API server", () => {
  beforeAll(async () => {
    await startMockApi();
  });

  afterAll(async () => {
    await stopMockApi();
  });

  it("health check returns status", async () => {
    const health = await fetchApiHealth(API_URL);
    expect(health.status).toBeTruthy();
  });

  it("camouflages ERC20 escrow bytecode", async () => {
    const result = await fetchCamouflage(API_URL, "erc20");
    expect(result.camouflagedBytecode).toMatch(/^0x[0-9a-fA-F]+$/);
    expect(result.originalSize).toBeGreaterThan(0);
    expect(result.camouflagedSize).toBeGreaterThanOrEqual(result.originalSize);
  });

  it("camouflages native escrow bytecode", async () => {
    const result = await fetchCamouflage(API_URL, "native");
    expect(result.camouflagedBytecode).toMatch(/^0x[0-9a-fA-F]+$/);
  });

  it("camouflages batch escrow bytecode", async () => {
    const result = await fetchCamouflage(API_URL, "batch");
    expect(result.camouflagedBytecode).toMatch(/^0x[0-9a-fA-F]+$/);
    expect(result.deploymentGasEstimate).toBe(1_234_567n);
  });

  it("returns a fresh seed per request", async () => {
    const a = await fetchCamouflage(API_URL, "erc20");
    const b = await fetchCamouflage(API_URL, "erc20");
    expect(a.seed).toMatch(/^[0-9a-f]{64}$/);
    expect(a.seed).not.toBe(b.seed);
  });

  it.skipIf(isTestnet)("returns no selector mapping for uncamouflaged bytecode", async () => {
    const result = await fetchCamouflage(API_URL, "erc20");
    // Mock returns null since bytecode is not actually camouflaged
    expect(result.selectorMapping).toBeFalsy();
  });
});
