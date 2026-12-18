import { useId, useState } from 'react';
import { Button, Form } from 'react-bootstrap';

import {
  type RubricEvidence,
  type RubricItem,
  rubricEvidenceForItem,
} from '../../lib/submission-file-annotations/rubric.js';

export function RubricEvidencePicker({
  items,
  linked,
  onLink,
}: {
  items: RubricItem[];
  linked?: RubricEvidence;
  onLink: (evidence: RubricEvidence | undefined) => void;
}) {
  const id = useId();
  const [chosenId, setChosenId] = useState('');
  const item = items.find((item) => item.id === (chosenId || linked?.rubricItemId)) ?? items[0];
  const alreadyLinked = linked?.rubricItemId === item.id;
  return (
    <div className="my-2" role="group" aria-label="Rubric evidence">
      <Form.Label className="small fw-semibold mb-1" htmlFor={id}>
        Rubric evidence
      </Form.Label>
      {linked && <p className="small mb-1">Linked to {linked.description}</p>}
      <Form.Select
        id={id}
        size="sm"
        value={item.id}
        onChange={(event) => setChosenId(event.currentTarget.value)}
      >
        {items.map((criterion) => (
          <option key={criterion.id} value={criterion.id}>
            {criterion.description} ({criterion.points > 0 ? '+' : ''}
            {criterion.points} pt)
          </option>
        ))}
      </Form.Select>
      <div className="d-flex flex-wrap gap-2 mt-2">
        <Button
          type="button"
          size="sm"
          variant="outline-primary"
          disabled={alreadyLinked}
          aria-label={`Link to ${item.description}`}
          onClick={() => onLink(rubricEvidenceForItem(item))}
        >
          {alreadyLinked ? 'Linked' : 'Link to item'}
        </Button>
        {linked && (
          <Button
            type="button"
            size="sm"
            variant="outline-secondary"
            onClick={() => onLink(undefined)}
          >
            Unlink
          </Button>
        )}
      </div>
    </div>
  );
}
