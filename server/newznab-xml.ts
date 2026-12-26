import { isRecord } from '../shared/guards.js'
import { XMLParser, XMLValidator } from 'fast-xml-parser'
import { LOOKUP_MAX_BYTES, decodeText } from './indexer-http.js'

/** Newznab XML rejects declarations; NZBs allow only the public standard DTD. */
const DECLARATION_PATTERN = /<!DOCTYPE|<!ENTITY/i
const STANDARD_NZB_DOCTYPE =
  /<!DOCTYPE\s+nzb\s+PUBLIC\s+(["'])-\/\/newzBin\/\/DTD NZB 1\.1\/\/EN\1\s+(["'])https?:\/\/www\.newzbin\.com\/DTD\/nzb\/nzb-1\.1\.dtd\2\s*>/
const XML_PARSER_OPTIONS = { ignoreAttributes: false, attributeNamePrefix: '@_', parseTagValue: false }
const xmlParser = new XMLParser(XML_PARSER_OPTIONS)

export class NewznabXmlError extends Error {}

export function listOf(value: unknown): unknown[] {
  if (Array.isArray(value)) return value
  return value === undefined || value === null ? [] : [value]
}

export function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

export function safeByteSize(value: unknown): number | undefined {
  const size = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN
  return Number.isSafeInteger(size) && size >= 0 ? size : undefined
}

export function elementText(value: unknown): string | undefined {
  return isRecord(value) ? text(value['#text']) : text(value)
}

export function newznabAttributes(item: Record<string, unknown>): Map<string, string> {
  const attributes = new Map<string, string>()
  for (const raw of listOf(item['newznab:attr'])) {
    if (!isRecord(raw)) continue
    const name = text(raw['@_name'])?.toLowerCase()
    const value = text(raw['@_value'])
    if (name && value !== undefined && !attributes.has(name)) attributes.set(name, value)
  }
  return attributes
}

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

function errorCode(value: unknown): number | null {
  const code = isRecord(value) ? Number(value['@_code']) : Number.NaN
  return Number.isSafeInteger(code) && code > 0 ? code : null
}

/** Newznab sends `<error code description="...">` with HTTP 200; it is never "no match". */
export function findNewznabError(node: unknown, depth = 0): number | null {
  if (depth > 8) return null
  if (Array.isArray(node)) {
    for (const entry of node) {
      const found = findNewznabError(entry, depth + 1)
      if (found) return found
    }
    return null
  }
  if (!isRecord(node)) return null
  const direct = errorCode(node.error)
  if (direct) return direct
  for (const key of Object.keys(node)) {
    if (key === 'error') continue
    const found = findNewznabError(node[key], depth + 1)
    if (found) return found
  }
  return null
}

export function detectXmlError(bytes: Uint8Array): number | null {
  if (bytes.length > LOOKUP_MAX_BYTES || bytes[0] !== 0x3c) return null
  let document: unknown
  try {
    document = parseNewznabXml(decodeText(bytes))
  } catch {
    return null
  }
  return findNewznabError(document)
}

export interface NzbFile {
  name: string
  size: number | null
  bytes: number
}

export type NzbDocument = { kind: 'nzb'; files: NzbFile[] } | { kind: 'error'; code: number }

function decodeCharacterReferences(value: string): string {
  return value.replace(/&#(x[0-9a-f]+|\d+);/gi, (reference, code: string) => {
    const point = code[0].toLowerCase() === 'x' ? parseInt(code.slice(1), 16) : Number(code)
    return Number.isInteger(point) && point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : reference
  })
}

const SUBJECT_TAIL = /\(\d+\/\d+\)(?:\s*(\d+))?\s*$/y
const AFTER_QUOTED_NAME = /\s*(?:yEnc\s*)?$/iy
const FILE_COUNTER = /^\[\d+\/\d+\]\s*-?\s*/

function quotedName(head: string): string | null {
  const close = head.lastIndexOf('"')
  const open = close > 0 ? head.lastIndexOf('"', close - 1) : -1
  if (open < 0 || close - open < 2) return null
  AFTER_QUOTED_NAME.lastIndex = close + 1
  return AFTER_QUOTED_NAME.test(head) ? head.slice(open + 1, close) : null
}

function bareName(head: string): string | null {
  const rest = head.replace(FILE_COUNTER, '')
  const trimmed = rest.trimEnd()
  const marked = /\syEnc$/i.test(trimmed)
  const name = marked ? trimmed.slice(0, -4).trimEnd() : trimmed
  return name && (marked || trimmed !== rest) ? name : null
}

/**
 * Reads `"name" yEnc (1/3) size` and `[1/3] - name yEnc (1/3) size` in one pass over the subject. A single expression
 * for either backtracks quadratically over a long run of whitespace, and a subject is as long as its poster made it.
 */
function subjectFile(subject: string): { name: string; size: string | undefined } | null {
  const tailStart = subject.lastIndexOf('(')
  if (tailStart < 0) return null
  SUBJECT_TAIL.lastIndex = tailStart
  const tail = SUBJECT_TAIL.exec(subject)
  if (!tail) return null
  const head = subject.slice(0, tailStart)
  const name = quotedName(head) ?? bareName(head)
  return name === null ? null : { name, size: tail[1] }
}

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
  const subject = typeof file['@_subject'] === 'string' ? decodeCharacterReferences(file['@_subject']).trim() : ''
  const named = subjectFile(subject)
  const size = named?.size === undefined ? null : (safeByteSize(named.size) ?? null)
  return { name: named ? named.name.trim() : '', size, bytes }
}

const SEGMENTS_OPEN = '<segments>'
const SEGMENTS_CLOSE = '</segments>'
const PLAIN_SEGMENT = /\s*<segment +bytes="(\d+)" +number="(\d+)" *>[^\s<&]+<\/segment>/y

function segmentsTotal(body: string): number | null {
  let bytes = 0
  let offset = 0
  PLAIN_SEGMENT.lastIndex = 0
  for (let match = PLAIN_SEGMENT.exec(body); match; match = PLAIN_SEGMENT.exec(body)) {
    const number = Number(match[2])
    bytes += Number(match[1])
    if (!Number.isSafeInteger(number) || !number || !Number.isSafeInteger(bytes)) return null
    offset = PLAIN_SEGMENT.lastIndex
  }
  return !offset || body.slice(offset).trim() ? null : bytes
}

/**
 * After XML validation, collapses only plain segment lists whose every field passes nzbFile's checks. Anything more
 * complex goes to the ordinary parser unchanged. The lists are found by index and the search ends at the first one left
 * open: an expression reads to the end of the document from every `<segments>` that has no close after it.
 */
function compactSegments(xml: string): string {
  if (xml.includes('<!') || xml.includes('<?', xml.indexOf('<') + 1)) return xml
  const parts: string[] = []
  let at = 0
  for (;;) {
    const open = xml.indexOf(SEGMENTS_OPEN, at)
    const close = open < 0 ? -1 : xml.indexOf(SEGMENTS_CLOSE, open + SEGMENTS_OPEN.length)
    if (close < 0) break
    const end = close + SEGMENTS_CLOSE.length
    const bytes = segmentsTotal(xml.slice(open + SEGMENTS_OPEN.length, close))
    parts.push(
      xml.slice(at, open),
      bytes === null
        ? xml.slice(open, end)
        : `${SEGMENTS_OPEN}<segment bytes="${bytes}" number="1">total</segment>${SEGMENTS_CLOSE}`,
    )
    at = end
  }
  return at ? parts.join('') + xml.slice(at) : xml
}

/**
 * Only the standard public DTD is accepted, and it never reaches the XML parser. A subject that does not parse gives a
 * file with an empty name, so an obfuscated post can still be compared by size.
 */
export function readNzbDocument(bytes: Uint8Array): NzbDocument {
  const value = decodeText(bytes)
  if (!value.trim()) throw new Error('NZB response was empty')
  const xml = value.replace(STANDARD_NZB_DOCTYPE, '')
  if (DECLARATION_PATTERN.test(xml)) throw new Error('NZB response declared an unsupported DTD or entity')
  assertWellFormedXml(xml)
  let document: unknown
  try {
    document = xmlParser.parse(compactSegments(xml))
  } catch {
    throw new Error('NZB response was not valid XML')
  }
  const code = xml.includes('<error') ? findNewznabError(document) : null
  if (code) return { kind: 'error', code }
  const roots = isRecord(document) ? Object.keys(document).filter(key => !key.startsWith('?')) : []
  const nzb = isRecord(document) ? document.nzb : undefined
  if (roots.length !== 1 || roots[0] !== 'nzb' || !isRecord(nzb))
    throw new Error('NZB response had the wrong root element')
  const files = listOf(nzb.file)
  if (!files.length) throw new Error('NZB response contained no segments')
  return { kind: 'nzb', files: files.map(nzbFile) }
}
