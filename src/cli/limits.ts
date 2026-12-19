// What each overall verdict shows, and what it does not (spec section 8.2, informative). One line
// each, printed beside the verdict by the CLI's table, the MCP tool's table and the Action's summary.
// The record holds none of it: a record states a verdict and no prose about it (spec section 2).

import type { Verdict } from '../check/types.js';

export const VERDICT_LIMITS: Readonly<Record<Verdict, string>> = {
  pass: 'A pass shows that the record agrees with every claim the block declares. It does not show that the change is correct, that the tests are the right ones, or anything the block does not declare.',
  fail: 'A fail shows that the record contradicts the block in at least one row. It does not show that the change itself is wrong.',
  unverifiable:
    'An unverifiable verdict shows that the record cannot settle the block. It is not evidence that a claim is false, nor that it is true.',
};

// The same for a verdict that came from session logs, with no block (DRAFT D.17.9).
export const SESSION_LOG_VERDICT_LIMITS: Readonly<Record<Verdict, string>> = {
  pass: "A pass from session logs shows that the pull request's head is a commit the logs name, and that no commit they name was found missing from the pull request. It does not show that the change is correct, or anything the logs do not name.",
  fail: 'A fail from session logs shows that a log names a commit the pull request does not hold. It does not show that the change itself is wrong.',
  unverifiable:
    'An unverifiable verdict from session logs shows that the record cannot settle the commits the logs name. It is not evidence that a claim is false, nor that it is true.',
};
