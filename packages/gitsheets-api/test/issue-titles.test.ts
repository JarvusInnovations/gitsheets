// A record's title is the record's content, and an issue may name a record the
// caller cannot read: specs/api/http.md § Validation issues.

import { ValidationError } from 'gitsheets';
import { expect, it } from 'vitest';

import { toProblem } from '../src/errors.js';

it('leaves the title of the record an issue names out of the response', () => {
  const issue = { path: ['lead'], message: 'dangles', source: 'reference' as const, sheet: 'teams', record: 'blue' };
  const error = new ValidationError('reference_unresolved', 'refused', {
    issues: [{ ...issue, title: 'The blue team' }],
  });
  expect(toProblem(error).body).toMatchObject({ issues: [issue] });
  expect(JSON.stringify(toProblem(error).body)).not.toContain('The blue team');
});
