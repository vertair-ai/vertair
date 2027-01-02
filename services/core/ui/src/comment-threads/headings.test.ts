import { describe, it, expect } from 'vitest'
import { EditorState } from '@codemirror/state'
import { markdownLanguage } from '@codemirror/lang-markdown'
import { commentThreadCreationChanges, provisionalCommentMarkerChange } from './editor/codemirror'
import { markerLeadIn, safeMarkerPosition } from './positions'
import { createCommentThread, formatCommentMarker, parseCommentThreads, serializeCommentThread } from './index'
import { outlineOf } from '../components/outline'
import { isCommentableAt, selectionRange } from '../components/newThread'

// Comments on headings (REQ-13): where a comment can stand, where its marker goes, and that the heading stays what it was.

const ID = 'c20260910143022a3f9c1'
const MARKER = formatCommentMarker(ID)

/** The document after a thread is created at `position`, as the editor writes it. */
function comment (doc: string, position: number): string {
  const state = EditorState.create({ doc })
  const block = `${serializeCommentThread({ ...createCommentThread('Ann', 'c', ''), id: ID })}\n`
  return state.update({ changes: commentThreadCreationChanges(state, position, MARKER, block) }).state.sliceDoc()
}

/** The document with only the marker, as the provisional marker of a draft writes it. */
function provisional (doc: string, position: number): string {
  const state = EditorState.create({ doc })
  return state.update({ changes: provisionalCommentMarkerChange(state, position, MARKER) }).state.sliceDoc()
}

/** Each heading's level and text in the outline, without offsets (text after the heading moves). */
const outline = (doc: string): Array<{ level: number, text: string }> => outlineOf(doc).map(({ level, text }) => ({ level, text }))

/** The heading nodes of the Markdown parse, each with the line it starts on. */
function headings (doc: string): string[] {
  const out: string[] = []
  markdownLanguage.parser.parse(doc).iterate({
    enter (n) {
      if (/^(ATX|Setext)Heading\d$/.test(n.name)) out.push(`${n.name}@${doc.slice(0, n.from).split('\n').length}`)
    }
  })
  return out
}

/** `^` in `src` is the position: the document without it, and the offset. */
const caret = (src: string): [string, number] => [src.replace('^', ''), src.indexOf('^')]

describe('13.1: a comment on a heading keeps it a heading of the same level with the same text', () => {
  it.each([
    ['an ATX heading', '## Sc^ope\n\nBody.\n', `## Scope${MARKER}\n\nBody.\n`],
    ['closing hashes', '## Sc^ope ##\n\nBody.\n', `## Scope${MARKER} ##\n\nBody.\n`],
    ['an underlined heading', 'Sc^ope\n=====\n\nBody.\n', `Scope${MARKER}\n=====\n\nBody.\n`],
    ['an underlined H2', 'Sc^ope\n-----\n\nBody.\n', `Scope${MARKER}\n-----\n\nBody.\n`],
    ['an empty heading', '##^\n\nBody.\n', `## ${MARKER}\n\nBody.\n`],
    ['a heading in a quote', '> ## Sc^ope\n\nBody.\n', `> ## Scope${MARKER}\n\nBody.\n`],
    ['a heading in a list', '- ## Sc^ope\n\nBody.\n', `- ## Scope${MARKER}\n\nBody.\n`]
  ])('%s', (_name, src, expected) => {
    const [doc, at] = caret(src)
    expect(isCommentableAt(doc, at)).toBe(true)
    const after = comment(doc, at)
    expect(after.startsWith(expected)).toBe(true)
    expect(provisional(doc, at)).toBe(expected)
    expect(outline(after)).toEqual(outline(doc))
    expect(headings(after)).toEqual(headings(doc))
    const threads = parseCommentThreads(after)
    expect(threads).toHaveLength(1)
    expect(threads[0].markers).toHaveLength(1)
  })
})

describe('13.2: the caret in a heading can take a comment', () => {
  it.each([
    ['at the start of the text', '## ^Scope'],
    ['at the end of the text', '## Scope^'],
    ['on the hashes', '#^# Scope'],
    ['on closing hashes', '## Scope #^#'],
    ['in an empty heading', '##^'],
    ['on an underline', 'Scope\n==^==='],
    ['on the text of an underlined heading', 'Sc^ope\n-----'],
    ['in a quote', '> ## Sc^ope'],
    ['in a list', '- ## Sc^ope']
  ])('%s', (_name, src) => {
    const [doc, at] = caret(src)
    expect(isCommentableAt(doc, at)).toBe(true)
  })

  it('a selection in a heading can take a comment', () => {
    const doc = '## The scope of work\n\nBody.\n'
    expect(selectionRange(doc, doc.indexOf('scope'), doc.indexOf(' of'))).not.toBeNull()
  })

  it.each([
    ['a thematic break', 'Text\n\n---^\n'],
    ['front matter', '---\nti^tle: x\n---\n\nBody.\n'],
    ['fenced code', '```\n## no^t a heading\n```\n'],
    ['a table', '| a | b |\n| - | - |\n| ^c | d |\n'],
    ['an HTML block', '<div>\n## ^x\n</div>\n']
  ])('%s still takes no comment', (_name, src) => {
    const [doc, at] = caret(src)
    expect(isCommentableAt(doc, at)).toBe(false)
  })
})

describe('where the marker goes', () => {
  /** The document with `|` where the marker goes, after its lead-in. */
  const place = (src: string): string => {
    const [doc, at] = caret(src)
    const p = safeMarkerPosition(doc, at)
    return doc.slice(0, p) + markerLeadIn(doc, p) + '|' + doc.slice(p)
  }

  it.each([
    ['a word selected in the middle', '## The sc^ope of work\n', '## The scope of work|\n'],
    ['inside a link', '## See [the do^cs](https://example.com) here\n', '## See [the docs](https://example.com) here|\n'],
    ['inside a link at the end', '## See [the do^cs](https://example.com)\n', '## See [the docs](https://example.com)|\n'],
    ['inside a code span', '## Run `npm ^run` first\n', '## Run `npm run` first|\n'],
    ['inside a code span at the end', '## Run `npm ^run`\n', '## Run `npm run`|\n'],
    ['before closing hashes, with trailing spaces', '## Sc^ope  ##  \n', '## Scope|  ##  \n'],
    ['from the opening hashes', '^## Scope\n', '## Scope|\n'],
    ['the caret on the underline', 'Scope\n===^==\n', 'Scope|\n=====\n'],
    ['the caret on the underline, the text with trailing spaces', 'Scope  \n-^----\n', 'Scope|  \n-----\n'],
    ['the first of two text lines', 'O^ne\nTwo\n---\n', 'One\nTwo|\n---\n'],
    ['the second of two text lines', 'One\nT^wo\n---\n', 'One\nTwo|\n---\n'],
    ['an empty heading', '##^\n', '## |\n'],
    ['an empty heading with a trailing space', '## ^\n', '## | \n'],
    ['a CRLF heading', '## Sc^ope\r\n\r\nBody.\r\n', '## Scope|\r\n\r\nBody.\r\n']
  ])('in a heading: %s', (_name, src, expected) => {
    expect(place(src)).toBe(expected)
  })

  it.each([
    ['a list item above a --- line', '- it^em one\n---\n', '- it|em one\n---\n'],
    ['a paragraph', 'Some te^xt.\n', 'Some te|xt.\n'],
    ['front matter, whose --- is no underline', '---\ntitle: x^\n---\n', '---\ntitle: x|\n---\n'],
    ['a heading inside fenced code', '```\n## no^t\n```\nAfter\n', '```\n## not\n```\n|After\n'],
    ['a heading inside an HTML comment', '<!--\n## no^t\n-->\nAfter\n', '<!--\n## not\n-->\n|After\n']
  ])('stays under the present rule in %s', (_name, src, expected) => {
    expect(place(src)).toBe(expected)
  })

  it('gives a lead-in only right after the hashes of an empty heading', () => {
    expect(markerLeadIn('## Scope', 8)).toBe('')
    expect(markerLeadIn('Text', 4)).toBe('')
    expect(markerLeadIn('#', 1)).toBe(' ')
  })
})

describe('the outline is equal before and after the comment', () => {
  const DOC = [
    '# Title',
    '',
    '## Scope ##',
    '',
    'Setext',
    '------',
    '',
    '### REQ-04 — [Link](#x) and `code`',
    '',
    '##',
    '',
    'Body.',
    ''
  ].join('\n')

  it.each([
    ['the ATX heading with closing hashes', DOC.indexOf('Scope') + 2],
    ['the underlined heading', DOC.indexOf('Setext') + 3],
    ['the heading with a link and a code span', DOC.indexOf('Link') + 2],
    ['the empty heading', DOC.indexOf('##\n') + 2]
  ])('%s', (_name, at) => {
    const after = comment(DOC, at)
    expect(after).not.toBe(DOC)
    expect(outline(after)).toEqual(outline(DOC))
    expect(headings(after)).toEqual(headings(DOC))
  })

  it('reads the same outline from the document before any comment (13.6)', () => {
    expect(outline(DOC)).toEqual([
      { level: 1, text: 'Title' },
      { level: 2, text: 'Scope' },
      { level: 2, text: 'Setext' },
      { level: 3, text: 'REQ-04 — Link and code' }
    ])
  })
})
