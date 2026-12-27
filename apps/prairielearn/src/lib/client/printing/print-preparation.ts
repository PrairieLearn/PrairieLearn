import objectHash from 'object-hash';

import type { PrintSettings } from '../../printing/print-settings.js';

import { printIdentityFields } from './print-cover.js';

export interface PrintPreparationQuestion {
  number: string;
  title: string;
  questionId: string;
  points: number;
  concerns: string[];
}

export function printLayoutSearch(settings: PrintSettings): string {
  const search = new URLSearchParams({
    paper_size: settings.paperSize,
    block_size: settings.blockSize,
    show_question_points: String(settings.showQuestionPoints),
    ...(settings.showQuestionTitles === undefined
      ? {}
      : { show_question_titles: String(settings.showQuestionTitles) }),
  });
  if (settings.includeCoverPage) {
    search.set('include_honor_code', String(settings.includeHonorCode));
    if (settings.useCustomInstructions && settings.customInstructions !== null) {
      // Keep editable text out of preview URLs, while invalidating cached previews after edits.
      search.set('custom_instructions_digest', objectHash(settings.customInstructions));
    }
    if (settings.includeGradingTable) search.set('grading_table', 'true');
    for (const field of printIdentityFields(settings.identityFields)) {
      search.append('identity_field', field);
    }
  } else {
    search.set('include_cover', 'false');
  }
  for (const [number, size] of Object.entries(settings.questionSizes)) {
    if (size) search.append('question_block_size', `${number}:${size}`);
  }
  for (const number of settings.excludedQuestions) {
    search.append('exclude_question', number);
  }
  search.set('show_zone_titles', String(settings.showZoneTitles));
  search.set('page_break_between_zones', String(settings.pageBreakBetweenZones));
  return search.toString();
}
