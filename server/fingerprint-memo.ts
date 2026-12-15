import { createHash } from 'node:crypto'

export const FINGERPRINT_MEMO_LIMIT = 16

/** Hex SHA-256 by input, least recently asked first. The inputs hold credentials and never leave memory. */
const memo = new Map<string, string>()

export function connectionSha256(identity: string): string {
  let digest = memo.get(identity)
  if (digest === undefined) digest = createHash('sha256').update(identity).digest('hex')
  else memo.delete(identity)
  memo.set(identity, digest)
  if (memo.size > FINGERPRINT_MEMO_LIMIT) memo.delete(memo.keys().next().value!)
  return digest
}
