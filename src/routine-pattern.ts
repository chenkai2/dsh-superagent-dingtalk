/**
 * What a routine's match pattern may be, shared by the settings schema, the panel and the run path.
 *
 * The pattern is evaluated for every message a Source reads, on the process's own thread, so an expression that backtracks
 * exponentially blocks every Source and every turn instead of failing one match. This module holds no imports but the
 * shared bounds, so the panel can validate in place without loading the run path.
 */
import { LIMITS } from './limits.ts'

/**
 * Why a routine's match pattern is unsafe to run on the message path, or `undefined` when it is acceptable.
 * @param pattern The expression a routine's `when.matches` holds.
 * @returns The reason to show a person, or `undefined` for a pattern this installation accepts.
 */
export function routinePatternProblem(pattern: string): string | undefined {
  if (pattern.length > LIMITS.routinePattern) return `The match may be at most ${LIMITS.routinePattern} characters`
  try { new RegExp(pattern) } catch (failure) { return failure instanceof Error ? failure.message : String(failure) }
  if (riskyRepetition(pattern)) {
    return 'The match may not repeat a group that holds a quantifier or an alternation, such as (a+)+ or (a|a)+: '
      + 'one message could backtrack exponentially'
  }
  const loose = looseQuantifiers(pattern)
  if (loose >= LOOSE_QUANTIFIERS) {
    return `The match has ${loose} quantifiers outside any group (three or more), which can backtrack heavily on one message: `
      + 'group the parts or anchor the text more precisely'
  }
  return undefined
}

/** How many unbounded quantifiers outside any group one expression may hold before it is refused. */
const LOOSE_QUANTIFIERS = 3
/** The characters that repeat the term before them, including the start of a `{n,m}` bound. */
const REPEATS = /[+*?{]/

/**
 * How many quantifiers repeat at the pattern's top level: `a*a*a*a*b` and its like try every split of a failing input
 * without any group or alternation for the other checks to catch. Only unbounded repetitions count — `*`, `+` and `{m,}`
 * repeat without limit — so a counted range such as `\d{2,4}` stays acceptable.
 * @param pattern A pattern the other checks accept.
 * @returns The number of unbounded quantifiers outside every group.
 */
function looseQuantifiers(pattern: string): number {
  let depth = 0, inClass = false, count = 0
  for (let at = 0; at < pattern.length; at += 1) {
    const char = pattern[at]!
    if (char === '\\') { at += 1; continue }
    if (inClass) { if (char === ']') inClass = false; continue }
    if (char === '[') { inClass = true; continue }
    if (char === '(') {
      depth += 1
      // The group's own syntax: `(?:`, `(?=`, `(?!`, `(?<=`, `(?<!`, `(?<name>`.
      if (pattern[at + 1] === '?') at += 1
      continue
    }
    if (char === ')') { if (depth > 0) depth -= 1; continue }
    if (depth > 0) continue
    if (char === '*' || char === '+') { count += 1; continue }
    if (char === '{') {
      const unbounded = /^\{\d+,\}/.exec(pattern.slice(at))
      if (!unbounded) continue
      count += 1
      at += unbounded[0].length - 1
    }
  }
  return count
}

/**
 * Whether `pattern` repeats a group that already repeats or branches: `(a+)+`, `(a*)*`, `(?:x+)+`, `(a|a)+`, `(ab|cd)*`,
 * `((a)|b)+`. Those are the shapes that make a matcher try every split or branch of a failing input. A group made
 * optional with `?` is not a repetition: `(a+)?` and `(a|b)?` stay acceptable.
 * @returns Whether one risky group is quantified.
 */
function riskyRepetition(pattern: string): boolean {
  /** Each open group's own state, restored on its closing parenthesis. */
  const enclosing: { repeated: boolean; alternated: boolean }[] = []
  let repeated = false, alternated = false, inClass = false
  for (let at = 0; at < pattern.length; at += 1) {
    const char = pattern[at]!
    if (char === '\\') { at += 1; continue }
    if (inClass) { if (char === ']') inClass = false; continue }
    if (char === '[') { inClass = true; continue }
    if (char === '(') {
      enclosing.push({ repeated, alternated })
      repeated = false
      alternated = false
      // The group's own syntax: `(?:`, `(?=`, `(?!`, `(?<=`, `(?<!`, `(?<name>`.
      if (pattern[at + 1] === '?') at += 1
      continue
    }
    if (char === '|') { alternated = true; continue }
    if (char === ')') {
      const next = pattern[at + 1] ?? ''
      const quantified = REPEATS.test(next) && next !== '?'
      if (quantified && (repeated || alternated)) return true
      const parent = enclosing.pop() ?? { repeated: false, alternated: false }
      repeated = parent.repeated || REPEATS.test(next)
      alternated = parent.alternated
      continue
    }
    if (REPEATS.test(char)) repeated = true
  }
  return false
}
