/** Requests staff can send as they are, for those who are not sure what to ask. */
export const STARTER_PROMPTS = [
  { icon: 'bi-pencil-square', text: 'Help me write a new question' },
  { icon: 'bi-file-earmark-pdf', text: 'Turn a PDF into a PrairieLearn assessment' },
  { icon: 'bi-bar-chart', text: 'Find questions students struggled with on my last exam' },
  { icon: 'bi-calendar-plus', text: 'Set up next semester from my current course instance' },
];

/** For course Viewers. These need neither Editor access nor student data access. */
export const VIEWER_STARTER_PROMPTS = [
  { icon: 'bi-bug', text: 'Summarize the open issues in this course' },
  { icon: 'bi-calendar-check', text: 'Explain when students can access each assessment' },
  { icon: 'bi-bar-chart', text: 'Find the questions students struggle with most' },
  { icon: 'bi-lightbulb', text: 'Suggest ways to make a question clearer' },
];
