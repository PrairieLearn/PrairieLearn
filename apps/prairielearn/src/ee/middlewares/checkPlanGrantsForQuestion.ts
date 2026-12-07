import { HttpStatusError } from '@prairielearn/error';

import { typedAsyncHandler } from '../../lib/res-locals.js';
import { checkPlanGrantsForQuestion } from '../lib/billing/plan-grants.js';

export default typedAsyncHandler<'instance-question'>(async (_req, res, next) => {
  const hasPlanGrants = await checkPlanGrantsForQuestion(res.locals, res.locals.question);

  if (!hasPlanGrants) {
    // TODO: Show a fancier error page explaining what happened and prompting
    // the user to contact their instructor.
    throw new HttpStatusError(403, 'Access denied (plan grants missing)');
  }

  next();
});
