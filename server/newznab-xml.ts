// Newznab and NZB XML, read only through the parser: well-formedness, declarations, error documents, NZB
// validation and the field readers each client reads its items with.

import { isRecord } from '../shared/guards.js'
import { XMLParser, XMLValidator } from 'fast-xml-parser'
import { LOOKUP_MAX_BYTES, decodeText } from './indexer-http.js'

/** Newznab XML rejects declarations; NZBs allow only the public standard DTD. */
const DECLARATION_PATTERN = /<!DOCTYPE|<!ENTITY/i
const STANDARD_NZB_DOCTYPE =
  /<!DOCTYPE\s+nzb\s+PUBLIC\s+(["'])-\/\/newzBin\/\/DTD NZB 1\.1\/\/EN\1\s+(["'])https?:\/\/www\.newzbin\.com\/DTD\/nzb\/nzb-1\.1\.dtd\2\s*>/
/** Newznab XML is only ever inspected through the parser, never with regexes. */
const XML_PARSER_OPTIONS = { ignoreAttributes: false, attributeNamePrefix: '@_', parseTagValue: false }
const xmlParser = new XMLParser(XML_PARSER_OPTIONS)

/** Body was not XML an indexer could have meant (malformed, empty, DTD). */
export class NewznabXmlError extends Error {}

export interface NewznabError {
  code: number
}

export function listOf(value: unknown): unknown[] {
  if (Array.isArray(value)) return value
  return value === undefined || value === null ? [] : [value]
}

/** Trimmed non-empty string, or undefined when the field is absent/blank. */
export function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

/** Reported byte count only when it is a safe non-negative integer. */
export function safeByteSize(value: unknown): number | undefined {
  const size = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN
  return Number.isSafeInteger(size) && size >= 0 ? size : undefined
}

/** Element body, also when attributes pushed the value under `#text`. */
export function elementText(value: unknown): string | undefined {
  return isRecord(value) ? text(value['#text']) : text(value)
}

/**
 * Every value of each `newznab:attr` of a feed item, by lower-case name and in document order. An item
 * repeats an attribute to list several values, as it does for `category`.
 */
export function newznabAttributeValues(item: Record<string, unknown>): Map<string, string[]> {
  const attributes = new Map<string, string[]>()
  for (const raw of listOf(item['newznab:attr'])) {
    if (!isRecord(raw)) continue
    const name = text(raw['@_name'])?.toLowerCase()
    const value = text(raw['@_value'])
    if (!name || value === undefined) continue
    const values = attributes.get(name)
    if (values) values.push(value)
    else attributes.set(name, [value])
  }
  return attributes
}

/** The first value of each `newznab:attr` of a feed item, by lower-case name. */
export function newznabAttributes(item: Record<string, unknown>): Map<string, string> {
  const attributes = new Map<string, string>()
  for (const [name, values] of newznabAttributeValues(item)) attributes.set(name, values[0])
  return attributes
}

/**
 * `XMLParser` repairs unclosed and mismatched elements, so malformed markup is
 * checked with the same dependency's validator before it is trusted.
 */
function assertWellFormedXml(value: string): void {
  // oxlint-disable-next-line typescript/no-deprecated -- Moving to the fast-xml-validator package is a dependency change of its own.
  if (XMLValidator.validate(value) !== true) throw new NewznabXmlError('provider response was not valid XML')
}

export function parseNewznabXml(text: string): unknown {
  if (!text.trim()) throw new NewznabXmlError('provider response was empty')
  if (DECLARATION_PATTERN.test(text)) throw new NewznabXmlError('provider response declared a DTD or entity')
  assertWellFormedXml(text)
  try {
    return xmlParser.parse(text)
  } catch {
    throw new NewznabXmlError('provider response was not valid XML')
  }
}

function newznabErrorFrom(value: unknown): NewznabError | null {
  if (!isRecord(value)) return null
  const code = Number(value['@_code'])
  if (!Number.isSafeInteger(code) || code <= 0) return null
  return { code }
}

function scanForError(node: unknown, depth: number): NewznabError | null {
  if (depth > 8) return null
  if (Array.isArray(node)) {
    for (const entry of node) {
      const found = scanForError(entry, depth + 1)
      if (found) return found
    }
    return null
  }
  if (!isRecord(node)) return null
  const direct = newznabErrorFrom(node.error)
  if (direct) return direct
  for (const key of Object.keys(node)) {
    if (key === 'error') continue
    const found = scanForError(node[key], depth + 1)
    if (found) return found
  }
  return null
}

/** Newznab sends `<error code description="...">` with HTTP 200; it is never "no match". */
export function findNewznabError(document: unknown): NewznabError | null {
  return scanForError(document, 0)
}

/** Whether a body is looked at as a Newznab error document at all: a small one that starts with markup. */
function mayBeErrorDocument(bytes: Uint8Array): boolean {
  return bytes.length > 0 && bytes.length <= LOOKUP_MAX_BYTES && bytes[0] === 0x3c
}

/** Cheap guard for NZB bodies that are really a Newznab error document. */
export function detectXmlError(bytes: Uint8Array): NewznabError | null {
  if (!mayBeErrorDocument(bytes)) return null
  let document: unknown
  try {
    document = parseNewznabXml(decodeText(bytes))
  } catch {
    return null
  }
  return findNewznabError(document)
}

export interface NzbFile {
  /** File name from the subject line; empty when the subject does not parse. */
  name: string
  /** Decoded size from the subject line; null when the poster did not include it. */
  size: number | null
  /** Sum of the file's `<segment bytes>`: its encoded size on Usenet, a few percent above the decoded one. */
  bytes: number
}

/** What an NZB body read as: the files of a valid NZB, or the Newznab error document sent in its place. */
export type NzbDocument = { kind: 'nzb'; files: NzbFile[] } | { kind: 'error'; error: NewznabError }

/**
 * Posting tools such as Nyuu and ngPost write subjects like
 * `[3/24] - "Show - 01.mkv" yEnc (1/812) 1234567890`; the trailing number is the decoded file size. Some
 * indexers rebuild NZBs with the marker left out, as `Show - 01.mkv (1/0)`, so `yEnc` is optional.
 */
const QUOTED_SUBJECT = /"([^"]+)"\s*(?:yEnc\s*)?\(\d+\/\d+\)\s*(\d+)?\s*$/i
const BARE_SUBJECT = /^(?:\[\d+\/\d+\]\s*-?\s*)?(.+?)\s+(?:yEnc\s*)?\(\d+\/\d+\)\s*(\d+)?\s*$/i
/** What may come before the standard DTD: the XML declaration, comments and white space. */
const DOCTYPE_PREFIX = /^(?:\s|<\?xml\s[^?]*\?>|<!--[\s\S]*?-->)*$/

/** Numeric character references the XML parser leaves in attribute values, such as `&#039;` in subjects. */
function decodeCharacterReferences(value: string): string {
  return value.replace(/&#(x[0-9a-f]+|\d+);/gi, (reference, code: string) => {
    const point = code[0].toLowerCase() === 'x' ? parseInt(code.slice(1), 16) : Number(code)
    return Number.isInteger(point) && point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : reference
  })
}

/** One `<file>`, validated while it is read: it needs segments, each with a message ID, a byte count and a number. */
function nzbFile(file: unknown): NzbFile {
  const container = isRecord(file) && isRecord(file.segments) ? file.segments : undefined
  const segments = listOf(container?.segment)
  if (!isRecord(file) || !segments.length) throw new Error('NZB response contained no segments')
  let bytes = 0
  for (const segment of segments) {
    const size = isRecord(segment) ? safeByteSize(segment['@_bytes']) : undefined
    const number = isRecord(segment) ? Number(segment['@_number']) : Number.NaN
    if (
      !isRecord(segment) ||
      !text(segment['#text']) ||
      size === undefined ||
      !Number.isSafeInteger(number) ||
      number <= 0
    )
      throw new Error('NZB response contained an invalid segment')
    bytes += size
  }
  const subject = typeof file['@_subject'] === 'string' ? file['@_subject'].trim() : ''
  const match = subject.match(QUOTED_SUBJECT) || subject.match(BARE_SUBJECT)
  const size = match?.[2] === undefined ? null : (safeByteSize(match[2]) ?? null)
  return { name: match ? decodeCharacterReferences(match[1].trim()) : '', size, bytes }
}

/**
 * The one reading of an NZB body: decoded once, validated and parsed once, and its files read in the same
 * walk that validates them. Only the standard public DTD is accepted, and it never reaches the XML parser.
 * The document is first looked at as a Newznab error document, under the conditions `detectXmlError` reads one:
 * a body of at most `LOOKUP_MAX_BYTES` that starts with `<` and declares nothing, with an error element anywhere.
 * Anything else that is not an NZB is thrown as an `Error` whose message says why.
 *
 * Every `<file>` gives the name and decoded size its subject discloses and the sum of its segment bytes. A
 * subject that does not parse gives a file with an empty name instead of being dropped, so an obfuscated post
 * can still be compared by size.
 */
export function readNzbDocument(bytes: Uint8Array): NzbDocument {
  const value = decodeText(bytes)
  if (!value.trim()) throw new Error('NZB response was empty')
  const declaration = value.match(STANDARD_NZB_DOCTYPE)
  if (declaration && !DOCTYPE_PREFIX.test(value.slice(0, declaration.index))) {
    throw new Error('NZB response was not valid XML')
  }
  const xml = declaration ? value.replace(STANDARD_NZB_DOCTYPE, '') : value
  if (DECLARATION_PATTERN.test(xml)) throw new Error('NZB response declared an unsupported DTD or entity')
  assertWellFormedXml(xml)
  let document: unknown
  try {
    document = xmlParser.parse(xml)
  } catch {
    throw new Error('NZB response was not valid XML')
  }
  // An error element is read by its code whatever the root, as `detectXmlError` reads one.
  const error = !declaration && mayBeErrorDocument(bytes) ? findNewznabError(document) : null
  if (error) return { kind: 'error', error }
  const roots = isRecord(document) ? Object.keys(document).filter(key => !key.startsWith('?')) : []
  const nzb = isRecord(document) ? document.nzb : undefined
  if (roots.length !== 1 || roots[0] !== 'nzb' || !isRecord(nzb))
    throw new Error('NZB response had the wrong root element')
  const files = listOf(nzb.file)
  if (!files.length) throw new Error('NZB response contained no segments')
  return { kind: 'nzb', files: files.map(nzbFile) }
}
