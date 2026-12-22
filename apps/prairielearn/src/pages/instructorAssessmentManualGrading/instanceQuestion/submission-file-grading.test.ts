import { expect, test } from 'vitest';

import { getFileAnnotationUrl } from './instanceQuestion.shared.js';
import { getSubmittedGradingFiles } from './submission-file-grading.js';

test('identifies unambiguous files in _files and preserves grading parameters in annotation links', () => {
  const files = getSubmittedGradingFiles({
    urlPrefix: '/pl/course_instance/1/instructor',
    instanceQuestionId: '2',
    submissionId: '3',
    submittedAnswer: {
      other: { name: 'unrelated.pdf', contents: 'other answer' },
      _files: [
        { name: 'answer #1.PDF', contents: 'paper' },
        { name: 'scan.pdf', contents: 'first scan' },
        { name: 'scan.pdf', contents: 'second scan' },
        { name: 'graph.svg', contents: 'vector drawing' },
        { name: 'index.HTM', source: 'workspace', mimetype: 'text/html', contents: 'source' },
        {
          name: 'essay.response',
          source: 'pl-rich-text-editor',
          mimetype: 'text/html',
          contents: 'essay',
        },
        { name: 'answer.html', mimetype: 'text/html; charset=utf-8', contents: 'rich-text answer' },
      ],
    },
  });
  expect(files.map(({ fileName, kind }) => [fileName, kind])).toEqual([
    ['answer #1.PDF', 'pdf'],
    ['scan.pdf', null],
    ['graph.svg', null],
    ['index.HTM', 'code'],
    ['essay.response', 'html'],
    ['answer.html', 'html'],
  ]);
  const link = new URL(
    getFileAnnotationUrl(
      { gradingUrl: '/grading', submissionId: '3', search: '?conflict_grading_job_id=4' },
      files[0].fileName,
    ),
    'http://localhost',
  );
  expect(link.pathname).toBe('/grading');
  expect(Object.fromEntries(link.searchParams)).toEqual({
    annotation_submission_id: '3',
    annotate: 'answer #1.PDF',
    conflict_grading_job_id: '4',
  });
});
