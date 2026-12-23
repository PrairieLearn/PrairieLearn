/** Requests staff can send as they are, for those who are not sure what to ask. */
export const STARTER_PROMPTS = [
  { icon: 'bi-pencil-square', text: 'Help me write a new question' },
  { icon: 'bi-file-earmark-pdf', text: 'Turn a PDF into a PrairieLearn assessment' },
  { icon: 'bi-bar-chart', text: 'Find questions students struggled with on my last exam' },
  { icon: 'bi-calendar-plus', text: 'Set up next semester from my current course instance' },
];

/** For course Viewers. These need neither Editor access nor student data access. */
export const VIEWER_STARTER_PROMPTS = [
  { icon: 'bi-journal-text', text: 'Give me an overview of this course' },
  { icon: 'bi-graph-up', text: 'Compare question scores across semesters' },
  { icon: 'bi-bar-chart', text: 'Find the hardest questions and explain why' },
  { icon: 'bi-calculator', text: 'Explain how to solve the questions on the next homework' },
];
