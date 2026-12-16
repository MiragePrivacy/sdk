import { expect, it } from "vitest";
import { participantCommitment, participantCommitments, participantSalt } from "../src/internal/participants.js";
import vector from "./fixtures/participants.json";

const scalar = vector.blindingScalar as `0x${string}`;
const cases = vector.participants as Array<Record<"address" | "salt" | "commitment", `0x${string}`>>;

it("matches the enclave's participant vectors", () => {
  for (const { address, salt, commitment } of cases) {
    expect(participantSalt(scalar, address)).toBe(salt);
    expect(participantCommitment(address, salt)).toBe(commitment);
  }
});

it("commits to each unique participant in ascending order", () => {
  const addresses = cases.map(({ address }) => address);
  expect(participantCommitments(scalar, [...addresses].reverse().concat(addresses)))
    .toEqual(cases.map(({ commitment }) => commitment).sort());
});
