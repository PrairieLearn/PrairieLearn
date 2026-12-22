import { assert, it } from 'vitest';

import type { Course, Question } from '../lib/db-types.js';
import { TEST_COURSE_PATH } from '../lib/paths.js';

import { generate } from './calculation-subprocess.js';

it('reports a missing Calculation server.js as a fatal course issue', async () => {
  const course = { id: '1', path: TEST_COURSE_PATH } as Course;
  const question = { id: '1', type: 'Calculation', directory: 'missing' } as Question;
  const caller = { userId: '1', groupId: null, variantCourse: course };
  const { courseIssues } = await generate(question, course, '1', {}, caller);
  assert.isTrue(courseIssues[0].fatal);
  assert.include(courseIssues[0].message, 'server.js');
});
