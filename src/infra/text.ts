/** Word counting and string formatting utilities for IM message limits and templates. */
import { LIMITS } from '../limits.ts'

const words = new Intl.Segmenter('zh', { granularity: 'word' })
export const IM_WORDS = 100
export const NOTE_WORDS = 30
/** Counts word-like segments across Chinese, English, and mixed text, ignoring punctuation. */
export function wordCount(text: string): number {
  let count = 0
  for (const segment of words.segment(text)) if (segment.isWordLike) count++
  return count
}
/** Validates that an outgoing IM Markdown message does not exceed `IM_WORDS` (link labels and URLs both count toward the limit). */
export function checkedImText(text: string): string {
  const count = wordCount(text)
  if (count > IM_WORDS) throw new Error(`IM message has ${count} words; maximum is ${IM_WORDS}. Rewrite as a short high-level update. Do not split it into multiple messages.`)
  return text
}
export const fill = (template: string, values: Record<string, string>): string => template.replace(/\{(\w+)\}/g, (_, name: string) => values[name] ?? '')
/** Whether text reads as Chinese rather than Japanese: a Han character and no kana, which decides the language of a notice. */
export const isChinese = (text: string): boolean => /\p{Script=Han}/u.test(text) && !/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text)
/** Case-insensitive comparison for GitHub logins and repository names. */
export const sameName = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()
export const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * Why a routine's match pattern is unsafe to run on the message path, or `undefined` when it is acceptable.
 *
 * A pattern is compiled and evaluated for every message a Source reads, on the process's own thread: one that backtracks
 * exponentially would block every Source and every turn, not just fail one match. The bounds therefore live here, beside
 * the panel's own check, instead of in a runtime guard that has already lost the message.
 * @param pattern The expression a routine's `when.matches` holds.
 * @returns The reason to show a person, or `undefined` for a pattern this installation accepts.
 */
export function routinePatternProblem(pattern: string): string | undefined {
  if (pattern.length > LIMITS.routinePattern) return `The match may be at most ${LIMITS.routinePattern} characters`
  try { new RegExp(pattern) } catch (failure) { return failure instanceof Error ? failure.message : String(failure) }
  if (repeatedGroup(pattern)) {
    return 'The match may not repeat an already repeated group, such as (a+)+: one message could backtrack exponentially'
  }
  return undefined
}

/**
 * Whether `pattern` repeats a group that itself repeats: `(a+)+`, `(a*)*`, `(?:x+)+`. Those are the shapes that make a
 * matcher try every split of a failing input. Escaped characters and character classes are read as literals.
 * @returns Whether one repetition is nested inside another.
 */
function repeatedGroup(pattern: string): boolean {
  /** Whether the level being read so far holds a repetition; a stack entry restores the enclosing level. */
  const enclosing: boolean[] = []
  let repeated = false
  let inClass = false
  for (let at = 0; at < pattern.length; at += 1) {
    const char = pattern[at]!
    if (char === '\\') { at += 1; continue }
    if (inClass) { if (char === ']') inClass = false; continue }
    if (char === '[') { inClass = true; continue }
    if (char === '(') {
      enclosing.push(repeated)
      repeated = false
      // The group's own syntax: `(?:`, `(?=`, `(?!`, `(?<=`, `(?<!`, `(?<name>`.
      if (pattern[at + 1] === '?') at += 1
      continue
    }
    if (char === ')') {
      const inner = repeated
      const quantified = REPEATS.test(pattern[at + 1] ?? '')
      // A repeated group that is repeated again is the shape this refuses; `?` alone only makes it optional.
      if (inner && quantified && pattern[at + 1] !== '?') return true
      repeated = (enclosing.pop() ?? false) || quantified
      continue
    }
    if (REPEATS.test(char)) repeated = true
  }
  return false
}

/** The characters that repeat the term before them, including the start of a `{n,m}` bound. */
const REPEATS = /[+*?{]/
