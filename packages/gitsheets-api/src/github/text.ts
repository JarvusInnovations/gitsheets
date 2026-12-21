// The public text of a mirrored submission: its pull request's title and
// body, and a reject's comment. Built only from what git holds, with every
// construct GitHub would act on neutralized. See specs/api/http.md § Pull
// request title and body.

export const TITLE_MAX = 100;
export const BODY_MAX_RECORDS = 50;

/**
 * Neutralize what GitHub renders or acts on in user text: mentions,
 * issue and pull request references (and so closing keywords), links and
 * cross-repository references, HTML.
 */
export function neutralize(text: string): string {
  return text
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ')
    .replace(/@/g, '\uff20')
    .replace(/#/g, '\uff03')
    .replace(/</g, '\u2039')
    .replace(/>/g, '\u203a')
    .replace(/:\/\//g, ':\u2215\u2215')
    .replace(/\b(GH)-(?=\d)/gi, '$1\u2011');
}

function cut(text: string, max: number): string {
  const chars = [...text];
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : text;
}

/** The pull request's title: the submission's subject, neutralized, one line, at most 100 characters. */
export function pullRequestTitle(subject: string, id: string): string {
  const one = neutralize(subject).replace(/\s+/g, ' ').trim();
  return one === '' ? `Submission ${id}` : cut(one, TITLE_MAX);
}

/** A name or path inside a code span, neutralized and without backticks. */
function code(text: string): string {
  return `\`${neutralize(text).replace(/`/g, '\u02cb')}\``;
}

export interface BodyChange {
  sheet: string;
  path: string;
  status: string;
  attachments: number;
}

/** The pull request's body: generated, never the submission's own text. */
export function pullRequestBody(id: string, changes: BodyChange[]): string {
  const lines = [`Suggested change, submission ${code(id)}.`, '', 'Records changed:', ''];
  for (const c of changes.slice(0, BODY_MAX_RECORDS)) {
    const files = c.attachments === 0 ? '' : `, ${c.attachments} attachment${c.attachments === 1 ? '' : 's'} changed`;
    lines.push(`- ${code(c.sheet)} ${code(c.path)}: ${c.status}${files}`);
  }
  if (changes.length > BODY_MAX_RECORDS) lines.push(`- …and ${changes.length - BODY_MAX_RECORDS} more`);
  if (changes.length === 0) lines.push('- (none)');
  lines.push(
    '',
    '---',
    'This pull request was opened by the application on behalf of a suggestion made through it. It can be reviewed in the application or here: merging it here or accepting it there has the same result.',
  );
  return lines.join('\n');
}

/** A reject's reason as the comment on the pull request it closes. */
export function rejectComment(reason: string): string {
  return `Rejected in the application: ${cut(neutralize(reason).trim(), 4000)}`;
}
