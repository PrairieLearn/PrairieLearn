import type { DragEvent } from 'react';

import type { RubricItem } from '../../lib/submission-file-annotations/rubric.js';

export const RUBRIC_REFERENCE_FONT_SIZE = 11; // points
export const RUBRIC_ITEM_MIME_TYPE = 'application/x-prairielearn-rubric-item';

export function rubricItemDragProps(id: string) {
  return {
    draggable: true,
    onDragStart(event: DragEvent) {
      event.dataTransfer.setData(RUBRIC_ITEM_MIME_TYPE, id);
      event.dataTransfer.effectAllowed = 'copy';
    },
  };
}

export function droppedRubricItem(transfer: DataTransfer, rubric?: RubricItem[] | null) {
  const id = transfer.getData(RUBRIC_ITEM_MIME_TYPE);
  return rubric?.find((item) => item.id === id);
}
