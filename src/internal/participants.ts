import { concatHex, keccak256, pad, toHex, type Address } from "viem";

/** Byte-exact with `nomad-types::pricing`, which recomputes the whole set. */
const COMMITMENT_DOMAIN = "mirage/participant/v1";
const SALT_DOMAIN = "mirage/participant-salt/v1";

/** Opens one participant's commitment. Reveals nothing about the others. */
export function participantSalt(blindingScalar: `0x${string}`, participant: Address): `0x${string}` {
  return keccak256(concatHex([toHex(SALT_DOMAIN), pad(blindingScalar, { size: 32 }), participant]));
}

export function participantCommitment(participant: Address, salt: `0x${string}`): `0x${string}` {
  return keccak256(concatHex([toHex(COMMITMENT_DOMAIN), participant, salt]));
}

/** Ascending commitments to each unique participant, without roles or rows. */
export function participantCommitments(
  blindingScalar: `0x${string}`,
  participants: readonly Address[],
): `0x${string}`[] {
  return [...new Set(participants.map((participant) =>
    participantCommitment(participant, participantSalt(blindingScalar, participant)),
  ))].sort();
}
