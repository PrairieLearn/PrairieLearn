import { expect, test } from 'vitest';

import { getSubmittedGradingFiles } from './submission-file-grading.js';

test('identifies unambiguous files in _files', () => {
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
});
