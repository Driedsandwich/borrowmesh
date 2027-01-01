export type ProjectIntent = 'planter-box' | 'shelf-repair';
export type Intent =
  | { type: 'requirements'; project: ProjectIntent }
  | { type: 'find'; project: ProjectIntent }
  | { type: 'choose'; index: number }
  | { type: 'commit' }
  | { type: 'booking' }
  | { type: 'issue'; target: 'clamps' | 'drill' | 'saw' | 'glasses'; kind: 'broken' | 'late' }
  | { type: 'release' }
  | { type: 'reset' }
  | { type: 'unknown' };

/** An action or report word shortly after a negation: "dont book", "do not want to cancel", "is not broken". */
const NEGATED = /\b(?:dont|do not|not|never|wont|cant|cannot|isnt|arent|wasnt|didnt)\s+(?:\w+\s+){0,3}?(?:reset|restart|cancel|release|choose|select|hold|take|pick|book|commit|confirm|reserve|broken|broke|damaged|late|overdue)\b/;

const RESET = /\b(reset|restart)\b.*\b(demo|scenario)\b/;
const RELEASE = /\b(cancel|release)\b.*\b(booking|reservation|kit|bundle|everything)\b/;
const WEIGHED_CHANGE = /\b(?:cancel|release|reset|restart)\b[^.!?;:\n]*?\??\s*\bor\s+(?:(?:should|can|could) (?:i|we|you) )?(?:keep|leave|wait|postpone|hold|let me hold)\b/i;
const REQUEST_PREFIX = /^(?:ok(?:ay)? )?(?:please )?(?:(?:(?:can|could|would|will) you|i want to|id like to|i would like to) )?(?:please )?(?:just |go ahead and )?/;
/** "Don't do this: book the kit": what follows the colon is the thing not to do, up to a "but". */
const FORBIDDEN_LIST = /\b(?:don['’]?t|do not|never)(?:[^:,;]*\b(?:do|take|perform|run|try|want)\b[^:,;]*\b(?:this|that|these|those|following|actions?|things?))?\s*:[\s\S]*$/i;
const mentionsResetOrRelease = (text: string): boolean => RESET.test(text) || RELEASE.test(text);
const isAffirmative = (clause: string): boolean => !!clause && !NEGATED.test(clause);

function affirmativeClauses(sentence: string) {
  const text = words(sentence);
  if (/\b(if|unless)\b/.test(text) && mentionsResetOrRelease(text)) return { requests: [], remaining: [] };

  const clauses = sentence.replace(/,\s*please\s*,/gi, ' please ').split(/\bbut\b/i)
    .flatMap(part => part.replace(FORBIDDEN_LIST, '').split(/[,;\n]+/));
  const requests = clauses.map(clause => {
    const colon = clause.indexOf(':');
    if (colon !== -1) {
      const lead = words(clause.slice(0, colon)).replace(REQUEST_PREFIX, '');
      // A colon after an explicit negative instruction can introduce a separate request.
      if (/^(?:dont|do not|never)\b/.test(lead) && NEGATED.test(lead)) return words(clause.slice(colon + 1));
    }
    return words(clause);
  }).filter(isAffirmative);
  // A sentence discussing a reset or release must not fall through to another action.
  const remaining = requests.some(mentionsResetOrRelease)
    ? []
    : clauses.flatMap(clause => clause.split(':')).map(words).filter(isAffirmative);
  return { requests, remaining };
}

function words(input: string): string {
  return input.toLowerCase().replace(/[’']/g, '').replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
}

/** A deliberately small, local router. It never sends the conversation to an AI service. */
export function routeIntent(input: string, currentProject: ProjectIntent = 'planter-box'): Intent {
  const sentences = input.split(/(?:[.!]|\?(?!\s*or\b))+/i)
    .filter(sentence => !WEIGHED_CHANGE.test(sentence))
    .flatMap(sentence => sentence.split(/\?+/))
    .map(affirmativeClauses);
  const requests = sentences.flatMap(sentence => sentence.requests).map(clause => clause.replace(REQUEST_PREFIX, ''));
  if (requests.some(request => request.search(RESET) === 0)) return { type: 'reset' };
  if (requests.some(request => request.search(RELEASE) === 0)) return { type: 'release' };

  const text = sentences.flatMap(sentence => sentence.remaining).join(' ');
  if (!text) return { type: 'unknown' };
  if (/\b(broken|broke|damaged|late|overdue)\b/.test(text)) {
    const target = /\bclamps?\b/.test(text) ? 'clamps' : /\bdrill\b/.test(text) ? 'drill' : /\bsaw\b/.test(text) ? 'saw' : /\b(glasses|goggles)\b/.test(text) ? 'glasses' : undefined;
    if (target) return { type: 'issue', target, kind: /\b(late|overdue)\b/.test(text) ? 'late' : 'broken' };
  }
  if (/\b(what|show|view|check)\b.*\b(book|booked|booking|reservation)\b/.test(text) || /^(my booking|my reservation)$/.test(text)) return { type: 'booking' };
  if (/\b(choose|select|hold|take|pick)\b/.test(text)) {
    const match = text.match(/\b(first|second|third|one|two|three|1|2|3)\b/);
    if (match) return { type: 'choose', index: ['first', 'one', '1'].includes(match[1]!) ? 0 : ['second', 'two', '2'].includes(match[1]!) ? 1 : 2 };
    if (/\b(corded|outlet)\b/.test(text)) return { type: 'choose', index: 0 };
  }
  if (/\b(book|commit|confirm|reserve)\b/.test(text) && !/\b(what|show)\b/.test(text)) return { type: 'commit' };
  const project = /\bshelf\b/.test(text) ? 'shelf-repair' : /\bplanter\b/.test(text) ? 'planter-box' : currentProject;
  if (/\b(find|search|compare)\b.*\b(kit|kits|bundle|bundles|tools)\b/.test(text) || /^(find me a kit|show kits|show me the kits)$/.test(text)) return { type: 'find', project };
  if (/\b(need|requirements|build|make)\b/.test(text) && /\b(planter|shelf|requirements|need)\b/.test(text)) return { type: 'requirements', project };
  return { type: 'unknown' };
}
