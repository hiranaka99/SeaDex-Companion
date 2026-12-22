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

export interface NewznabError {
  code: number
}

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

export function newznabAttributes(item: Record<string, unknown>): Map<string, string> {
  const attributes = new Map<string, string>()
  for (const [name, values] of newznabAttributeValues(item)) attributes.set(name, values[0])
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

function mayBeErrorDocument(bytes: Uint8Array): boolean {
  return bytes.length > 0 && bytes.length <= LOOKUP_MAX_BYTES && bytes[0] === 0x3c
}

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
  name: string
  size: number | null
  bytes: number
}

export type NzbDocument = { kind: 'nzb'; files: NzbFile[] } | { kind: 'error'; error: NewznabError }

const PROLOG_TOKEN = /\s+|<\?xml\s[^?]*\?>/y

/**
 * Whether only whitespace, XML declarations and comments precede the DOCTYPE. Each comment ends at its first `-->`: one
 * expression for the whole prefix tries every way of joining comments when something else follows them.
 */
function isProlog(prefix: string): boolean {
  let at = 0
  while (at < prefix.length) {
    if (prefix.startsWith('<!--', at)) {
      const end = prefix.indexOf('-->', at + 4)
      if (end < 0) return false
      at = end + 3
      continue
    }
    PROLOG_TOKEN.lastIndex = at
    if (!PROLOG_TOKEN.test(prefix)) return false
    at = PROLOG_TOKEN.lastIndex
  }
  return true
}

function decodeCharacterReferences(value: string): string {
  return value.replace(/&#(x[0-9a-f]+|\d+);/gi, (reference, code: string) => {
    const point = code[0].toLowerCase() === 'x' ? parseInt(code.slice(1), 16) : Number(code)
    return Number.isInteger(point) && point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : reference
  })
}

const SUBJECT_TAIL = /\(\d+\/\d+\)(?:\s*(\d+))?\s*$/y
const AFTER_QUOTED_NAME = /\s*(?:yEnc\s*)?$/iy
const FILE_COUNTER = /^\[\d+\/\d+\]/
const WHITESPACE = /\s/
const LINE_END = /[\n\r\u2028\u2029]/

function whitespaceStart(value: string, end: number): number {
  let start = end
  while (start > 0 && WHITESPACE.test(value.charAt(start - 1))) start -= 1
  return start
}

function whitespaceEnd(value: string, start: number): number {
  let end = start
  while (end < value.length && WHITESPACE.test(value.charAt(end))) end += 1
  return end
}

function quotedName(head: string): string | null {
  const close = head.lastIndexOf('"')
  const open = close > 0 ? head.lastIndexOf('"', close - 1) : -1
  if (open < 0 || close - open < 2) return null
  AFTER_QUOTED_NAME.lastIndex = close + 1
  return AFTER_QUOTED_NAME.test(head) ? head.slice(open + 1, close) : null
}

function bareName(head: string): string | null {
  const trailing = whitespaceStart(head, head.length)
  const marker = head.slice(Math.max(0, trailing - 4), trailing).toLowerCase() === 'yenc' ? trailing - 4 : -1
  const beforeMarker = marker < 0 ? -1 : whitespaceStart(head, marker)
  const nameEnd = (start: number): number => {
    if (marker >= 0 && start + 1 < marker && beforeMarker < marker) return Math.max(start + 1, beforeMarker)
    return start + 1 < head.length && trailing < head.length ? Math.max(start + 1, trailing) : -1
  }
  const nameFrom = (start: number, lineEnd: number): string | null => {
    const end = nameEnd(start)
    return end >= 0 && lineEnd >= end ? head.slice(start, end) : null
  }
  const lineEndFrom = (start: number): number => {
    const found = head.slice(start).search(LINE_END)
    return found < 0 ? head.length : start + found
  }
  const counter = FILE_COUNTER.exec(head)
  if (counter) {
    const afterCounter = counter[0].length
    const dash = whitespaceEnd(head, afterCounter)
    const afterDash = head.charAt(dash) === '-' ? whitespaceEnd(head, dash + 1) : dash
    let lineEnd = lineEndFrom(afterDash)
    // A subject with nothing after its file counter takes its name from the counter's separator, then from the counter.
    for (let start = afterDash; start >= afterCounter; start -= 1) {
      if (LINE_END.test(head.charAt(start))) lineEnd = start
      const name = nameFrom(start, lineEnd)
      if (name !== null) return name
    }
  }
  return nameFrom(0, lineEndFrom(0))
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
  const declaration = value.match(STANDARD_NZB_DOCTYPE)
  if (declaration && !isProlog(value.slice(0, declaration.index))) {
    throw new Error('NZB response was not valid XML')
  }
  const xml = declaration ? value.replace(STANDARD_NZB_DOCTYPE, '') : value
  if (DECLARATION_PATTERN.test(xml)) throw new Error('NZB response declared an unsupported DTD or entity')
  assertWellFormedXml(xml)
  let document: unknown
  try {
    document = xmlParser.parse(compactSegments(xml))
  } catch {
    throw new Error('NZB response was not valid XML')
  }
  const error = !declaration && mayBeErrorDocument(bytes) && xml.includes('<error') ? findNewznabError(document) : null
  if (error) return { kind: 'error', error }
  const roots = isRecord(document) ? Object.keys(document).filter(key => !key.startsWith('?')) : []
  const nzb = isRecord(document) ? document.nzb : undefined
  if (roots.length !== 1 || roots[0] !== 'nzb' || !isRecord(nzb))
    throw new Error('NZB response had the wrong root element')
  const files = listOf(nzb.file)
  if (!files.length) throw new Error('NZB response contained no segments')
  return { kind: 'nzb', files: files.map(nzbFile) }
}
