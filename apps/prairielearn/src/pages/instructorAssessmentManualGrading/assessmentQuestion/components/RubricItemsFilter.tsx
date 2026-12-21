import { useMemo } from 'react';
import { Dropdown } from 'react-bootstrap';

import type { RubricData } from '../../../../lib/manualGrading.types.js';
import type { InstanceQuestionRowWithAIGradingStats } from '../assessmentQuestion.types.js';

interface RubricItemsFilterProps {
  rubricData: RubricData | null;
  instanceQuestionsInfo: InstanceQuestionRowWithAIGradingStats[];
  rubricItemsFilter: string[];
  setRubricItemsFilter: (value: string[] | ((prev: string[]) => string[])) => Promise<unknown>;
}

export function RubricItemsFilter({
  rubricData,
  instanceQuestionsInfo,
  rubricItemsFilter,
  setRubricItemsFilter,
}: RubricItemsFilterProps) {
  // Calculate usage statistics for each rubric item
  const rubricItemUsage = useMemo(() => {
    if (!rubricData) return new Map<string, number>();
    const usage = new Map<string, number>();

    // Count how many students selected each item
    instanceQuestionsInfo.forEach((iq) => {
      iq.rubric_grading_item_ids.forEach((itemId) => {
        usage.set(itemId, (usage.get(itemId) ?? 0) + 1);
      });
    });

    return usage;
  }, [rubricData, instanceQuestionsInfo]);

  // Groups are excluded because grades only record the items inside them, so
  // filtering by a group would never match.
  const sortedRubricItems = useMemo(() => {
    if (!rubricData) return [];

    return rubricData.rubric_items
      .filter((item) => !item.rubric_item.is_group)
      .sort((a, b) => a.rubric_item.number - b.rubric_item.number);
  }, [rubricData]);

  if (!rubricData || rubricData.rubric_items.length === 0) {
    return null;
  }

  return (
    <Dropdown autoClose="outside">
      <Dropdown.Toggle
        // This is a special button variant defined in the `@prairielearn/ui` CSS.
        variant="tanstack-table"
      >
        <i
          className={rubricItemsFilter.length > 0 ? 'bi bi-funnel-fill me-2' : 'bi bi-funnel me-2'}
          aria-hidden="true"
        />
        Filter by rubric items
      </Dropdown.Toggle>
      <Dropdown.Menu align="end" style={{ width: '400px' }}>
        {sortedRubricItems.map((item) => (
          <Dropdown.Item
            key={item.rubric_item.id}
            as="label"
            style={{ cursor: 'pointer', whiteSpace: 'normal' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="d-flex align-items-center gap-2">
              <input
                type="checkbox"
                checked={rubricItemsFilter.includes(item.rubric_item.id)}
                onChange={(e) => {
                  const checked = e.currentTarget.checked;
                  void setRubricItemsFilter((prev) => {
                    if (checked) {
                      return [...prev, item.rubric_item.id];
                    } else {
                      return prev.filter((v) => v !== item.rubric_item.id);
                    }
                  });
                }}
              />
              <div>{item.rubric_item.description}</div>
              <small className="text-muted text-nowrap">
                {item.rubric_item.points > 0
                  ? `+${item.rubric_item.points}`
                  : item.rubric_item.points}{' '}
                pts
              </small>
              <span className="ms-auto badge bg-secondary">
                {rubricItemUsage.get(item.rubric_item.id) ?? 0}
              </span>
            </div>
          </Dropdown.Item>
        ))}
      </Dropdown.Menu>
    </Dropdown>
  );
}
