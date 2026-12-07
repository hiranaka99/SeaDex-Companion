import { createHash } from 'node:crypto'

/** How many connection identities are remembered; an installation has a handful of connections at most. */
export const FINGERPRINT_MEMO_LIMIT = 16

/** Hex SHA-256 by input, least recently asked first. The inputs hold credentials and never leave memory. */
const memo = new Map<string, string>()

/**
 * The hex SHA-256 of a connection's identity (its address and key), for its fingerprint. Status reads and
 * availability checks ask for it once per source, so it is computed once and kept while it is among the
 * `FINGERPRINT_MEMO_LIMIT` identities asked for last.
 */
export function connectionSha256(identity: string): string {
  let digest = memo.get(identity)
  if (digest === undefined) digest = createHash('sha256').update(identity).digest('hex')
  else memo.delete(identity)
  memo.set(identity, digest)
  if (memo.size > FINGERPRINT_MEMO_LIMIT) memo.delete(memo.keys().next().value!)
  return digest
}
