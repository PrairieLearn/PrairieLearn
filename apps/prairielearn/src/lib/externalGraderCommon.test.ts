import fs from 'node:fs/promises';
import path from 'node:path';

import * as tmp from 'tmp-promise';
import { assert, describe, expect, it } from 'vitest';

import { FileAccessError } from '@prairielearn/path-utils';

import type { Course, Question, Submission, Variant } from './db-types.js';
import { buildDirectory, makeGradingResult } from './externalGraderCommon.js';

describe('externalGraderCommon', () => {
  describe('buildDirectory', () => {
    it('rejects grading files and links that resolve outside the course', async () => {
      const base = await tmp.dir({ unsafeCleanup: true });
      try {
        const coursePath = path.join(base.path, 'course');
        const outsidePath = path.join(base.path, 'outside.txt');
        await fs.writeFile(outsidePath, 'outside file');
        await fs.mkdir(path.join(coursePath, 'serverFilesCourse'), { recursive: true });
        await fs.mkdir(path.join(coursePath, 'questions', 'q1', 'tests'), { recursive: true });
        await fs.symlink(outsidePath, path.join(coursePath, 'serverFilesCourse', 'link.txt'));

        const submission = {
          params: {},
          true_answer: {},
          submitted_answer: {},
          format_errors: {},
          partial_scores: {},
          score: 0,
          feedback: {},
          raw_submitted_answer: {},
          gradable: true,
        } as unknown as Submission;
        const variant = { variant_seed: '1', options: {} } as Variant;
        const course = { id: '1', path: coursePath } as Course;

        await expect(
          buildDirectory(
            path.join(base.path, 'job1'),
            submission,
            variant,
            { directory: 'q1', external_grading_files: ['../../outside.txt'] } as Question,
            course,
          ),
        ).rejects.toThrow('Invalid external grading file path');

        await expect(
          buildDirectory(
            path.join(base.path, 'job2'),
            submission,
            variant,
            { directory: 'q1', external_grading_files: ['link.txt'] } as Question,
            course,
          ),
        ).rejects.toBeInstanceOf(FileAccessError);

        await fs.symlink(
          outsidePath,
          path.join(coursePath, 'questions', 'q1', 'tests', 'link.txt'),
        );
        await expect(
          buildDirectory(
            path.join(base.path, 'job3'),
            submission,
            variant,
            { directory: 'q1', external_grading_files: [] } as Question,
            course,
          ),
        ).rejects.toBeInstanceOf(FileAccessError);

        // A dangling link within the course should not prevent other tests from being copied.
        await fs.unlink(path.join(coursePath, 'questions', 'q1', 'tests', 'link.txt'));
        await fs.writeFile(path.join(coursePath, 'questions', 'q1', 'tests', 'test.py'), 'pass\n');
        await fs.symlink(
          '../../../serverFilesCourse/missing.py',
          path.join(coursePath, 'questions', 'q1', 'tests', 'dangling.py'),
        );
        const jobDir4 = path.join(base.path, 'job4');
        await buildDirectory(
          jobDir4,
          submission,
          variant,
          { directory: 'q1', external_grading_files: [] } as Question,
          course,
        );
        assert.equal(await fs.readFile(path.join(jobDir4, 'tests', 'test.py'), 'utf8'), 'pass\n');

        // Copying a relative link into a shallower directory changes where it points.
        const deepDir = path.join(coursePath, 'serverFilesCourse', 'a', 'b', 'c');
        await fs.mkdir(deepDir, { recursive: true });
        await fs.writeFile(path.join(coursePath, 'serverFilesCourse', 'input.txt'), 'sample data');
        await fs.symlink('../../../..', path.join(deepDir, 'up'));
        await fs.symlink('a/b/c', path.join(coursePath, 'serverFilesCourse', 'x'));
        const jobDir5 = path.join(base.path, 'job5');
        await expect(
          buildDirectory(
            jobDir5,
            submission,
            variant,
            { directory: 'q1', external_grading_files: ['x', 'x/up/output.txt'] } as Question,
            course,
          ),
        ).rejects.toBeInstanceOf(FileAccessError);
      } finally {
        await base.cleanup();
      }
    });
  });

  describe('makeGradingResult', () => {
    it('marks as not succeeded if succeeded field is missing', () => {
      const result = makeGradingResult('1', {});

      assert.isFalse(result.grading.feedback.succeeded);
    });

    it('marks as not succeeded if results object is missing', () => {
      const result = makeGradingResult('1', { succeeded: true });

      assert.isFalse(result.grading.feedback.succeeded);
    });

    it('properly handles results with null bytes', () => {
      const result = makeGradingResult('1', {
        succeeded: true,
        results: {
          score: 0.5,
          format_errors: ['\0 test', 'second issue without null byte'],
          tests: [{ name: 'Test \0', points: 0, max_points: 1 }],
        },
      });

      assert.isTrue(result.grading.feedback.succeeded);
      assert('results' in result.grading.feedback);
      assert.equal(result.grading.feedback.results?.tests[0].name, 'Test \ufffd');
      assert.equal(
        result.grading.format_errors,
        '{"_external_grader":["\ufffd test","second issue without null byte"]}',
      );
    });
  });
});
