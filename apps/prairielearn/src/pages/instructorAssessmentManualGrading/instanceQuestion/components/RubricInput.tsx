import clsx from 'clsx';
import { type ReactNode, type RefObject, useSyncExternalStore } from 'react';
import Form from 'react-bootstrap/Form';
import InputGroup from 'react-bootstrap/InputGroup';

import { run } from '@prairielearn/run';

import { setRubricEditorOpen } from '../../../../lib/client/rubric-editor.js';
import {
  type RubricTreeNode as GenericRubricTreeNode,
  buildRubricTree,
  describeSelectionRule,
  leafItems,
} from '../../../../lib/rubric-tree.js';
import {
  getCollapsedGroupsSnapshot,
  parseCollapsedGroupIds,
  subscribeToCollapsedGroups,
  toggleStoredCollapsedGroup,
} from '../utils/collapsedRubricGroups.js';
import { type GradingPanelRubricItem, describeSelectionProblem } from '../utils/rubricTree.js';

import type {
  GradingPanelRubricData,
  ManualGradingContext,
} from './InstanceQuestionGradingPanel.types.js';

export function RubricInput({
  adjustmentInputRef,
  adjustmentPercentage,
  adjustmentPoints,
  aiSelectedRubricItemIds,
  context,
  disabled,
  enableKeyboardShortcuts,
  maxPoints,
  maxRubricPoints,
  onAdjustmentPercentageChange,
  onAdjustmentPointsChange,
  onRubricItemChange,
  onShowAdjustment,
  rubricData,
  selectedRubricItemIds,
  showAdjustment,
  usePercentage,
}: {
  adjustmentInputRef: RefObject<HTMLInputElement | null>;
  adjustmentPercentage: string;
  adjustmentPoints: string;
  aiSelectedRubricItemIds: Set<string> | null;
  context: ManualGradingContext;
  disabled: boolean;
  enableKeyboardShortcuts: boolean;
  maxPoints: number;
  maxRubricPoints: number;
  onAdjustmentPercentageChange: (value: string) => void;
  onAdjustmentPointsChange: (value: string) => void;
  onRubricItemChange: (id: string, selected: boolean) => void;
  onShowAdjustment: () => void;
  rubricData: GradingPanelRubricData;
  selectedRubricItemIds: Set<string>;
  showAdjustment: boolean;
  usePercentage: boolean;
}) {
  return (
    <>
      {aiSelectedRubricItemIds && (
        <div className="d-flex align-items-center gap-2 text-secondary ps-1 mb-1">
          <span title="AI grading">
            <i className="bi bi-stars" aria-hidden="true" />
            <span className="visually-hidden">AI grading</span>
          </span>
          <span title="Human grading">
            <i className="bi bi-person-fill" aria-hidden="true" />
            <span className="visually-hidden">Human grading</span>
          </span>
        </div>
      )}

      <RubricTree
        nodes={buildRubricTree(rubricData.items, {
          id: (item) => item.id,
          parentId: (item) => item.parentId,
          isGroup: (item) => item.isGroup,
        })}
        aiSelectedRubricItemIds={aiSelectedRubricItemIds}
        context={context}
        disabled={disabled}
        enableKeyboardShortcuts={enableKeyboardShortcuts}
        maxRubricPoints={maxRubricPoints}
        selectedRubricItemIds={selectedRubricItemIds}
        usePercentage={usePercentage}
        onRubricItemChange={onRubricItemChange}
      />

      {(!disabled || showAdjustment) && (
        <div className="d-flex justify-content-end">
          {!showAdjustment ? (
            <>
              <button
                type="button"
                className="btn btn-sm btn-outline-secondary"
                data-key-binding={enableKeyboardShortcuts ? 'a' : undefined}
                onClick={onShowAdjustment}
              >
                <i className="bi bi-plus-slash-minus me-1" aria-hidden="true" />
                Apply adjustment
                {enableKeyboardShortcuts && (
                  <kbd aria-hidden="true" className="pl-kbd kbd-semi-transparent ms-2">
                    A
                  </kbd>
                )}
              </button>
              <input
                type="number"
                className="d-none"
                tabIndex={-1}
                name="score_manual_adjust_points"
                value=""
                readOnly
              />
              {maxPoints > 0 && (
                <input
                  type="number"
                  className="d-none"
                  tabIndex={-1}
                  name="score_manual_adjust_percent"
                  value=""
                  readOnly
                />
              )}
            </>
          ) : (
            <Form.Group className="w-25" controlId={`rubric-adjustment-${context}`}>
              <Form.Label className="small">
                Adjustment:
                <span className="visually-hidden"> {usePercentage ? 'percent' : 'points'}</span>
              </Form.Label>
              <InputGroup size="sm">
                <Form.Control
                  key={`adjustment-${usePercentage ? 'percentage' : 'points'}-input`}
                  ref={adjustmentInputRef}
                  type="number"
                  step="any"
                  disabled={disabled}
                  name={
                    usePercentage ? 'score_manual_adjust_percent' : 'score_manual_adjust_points'
                  }
                  value={usePercentage ? adjustmentPercentage : adjustmentPoints}
                  onChange={(event) =>
                    usePercentage
                      ? onAdjustmentPercentageChange(event.target.value)
                      : onAdjustmentPointsChange(event.target.value)
                  }
                />
                {usePercentage && <InputGroup.Text>%</InputGroup.Text>}
              </InputGroup>
              {maxPoints > 0 && (
                <input
                  key={`adjustment-${usePercentage ? 'points' : 'percentage'}-hidden-input`}
                  type="number"
                  className="d-none"
                  tabIndex={-1}
                  disabled={disabled}
                  name={
                    usePercentage ? 'score_manual_adjust_points' : 'score_manual_adjust_percent'
                  }
                  value={usePercentage ? adjustmentPoints : adjustmentPercentage}
                  readOnly
                />
              )}
            </Form.Group>
          )}
        </div>
      )}
    </>
  );
}

interface RubricTreeProps {
  aiSelectedRubricItemIds: Set<string> | null;
  context: ManualGradingContext;
  disabled: boolean;
  enableKeyboardShortcuts: boolean;
  maxRubricPoints: number;
  onRubricItemChange: (id: string, selected: boolean) => void;
  selectedRubricItemIds: Set<string>;
  usePercentage: boolean;
}

type RubricTreeNode = GenericRubricTreeNode<GradingPanelRubricItem>;

/** Opens the rubric editor, which is hidden on this page until a grader asks for it. */
export function openRubricEditor() {
  // TODO: RubricSettings is a separate React island. Keep this DOM bridge until the
  // page is hydrated under a shared React root.
  setRubricEditorOpen(true);
  document.getElementById('rubric-editor')?.scrollIntoView({
    behavior: 'smooth',
    block: 'start',
  });
}

/** "+2" or "-0.5", or a percentage of the rubric's points. */
function formatSignedPoints(points: number, usePercentage: boolean, maxRubricPoints: number) {
  const displayed = usePercentage
    ? Math.round((points * 10000) / maxRubricPoints) / 100
    : Math.round(points * 100) / 100;
  return `${points >= 0 ? '+' : ''}${displayed}${usePercentage ? '%' : ''}`;
}

function formatPoints(points: number, usePercentage: boolean, maxRubricPoints: number) {
  return `[${formatSignedPoints(points, usePercentage, maxRubricPoints)}]`;
}

function RubricTree({ nodes, ...props }: RubricTreeProps & { nodes: RubricTreeNode[] }) {
  // Collapsed groups are remembered in the browser. The server renders every
  // group expanded, and the saved state is applied once the page hydrates.
  const storedCollapsedGroups = useSyncExternalStore(
    subscribeToCollapsedGroups,
    getCollapsedGroupsSnapshot,
    () => '',
  );
  const collapsedGroupIds = new Set(parseCollapsedGroupIds(storedCollapsedGroups));
  const toggleCollapsed = toggleStoredCollapsedGroup;

  const renderNode = (
    node: RubricTreeNode,
    parent: GradingPanelRubricItem | null,
    parentChildren: string[],
  ): ReactNode =>
    node.isGroup ? (
      <RubricGroup
        key={node.item.id}
        node={node}
        isTopLevel={parent == null}
        collapsed={collapsedGroupIds.has(node.item.id)}
        renderNode={renderNode}
        onToggleCollapsed={() => toggleCollapsed(node.item.id)}
        {...props}
      />
    ) : (
      <RubricItemRow
        key={node.item.id}
        item={node.item}
        selectionBlocked={run(() => {
          if (parent?.maxSelections == null || parent.maxSelections === 1) return false;
          if (props.selectedRubricItemIds.has(node.item.id)) return false;
          const selectedSiblings = parentChildren.filter((id) =>
            props.selectedRubricItemIds.has(id),
          );
          return selectedSiblings.length >= parent.maxSelections;
        })}
        {...props}
      />
    );

  return <>{nodes.map((node) => renderNode(node, null, []))}</>;
}

function RubricGroup({
  node,
  isTopLevel,
  collapsed,
  onToggleCollapsed,
  renderNode,
  selectedRubricItemIds,
  usePercentage,
  maxRubricPoints,
  context,
}: RubricTreeProps & {
  node: RubricTreeNode;
  isTopLevel: boolean;
  collapsed: boolean;
  onToggleCollapsed: () => void;
  renderNode: (
    node: RubricTreeNode,
    parent: GradingPanelRubricItem | null,
    parentChildren: string[],
  ) => ReactNode;
}) {
  const { item } = node;
  const rule = describeSelectionRule(item.minSelections, item.maxSelections);
  const childIds = node.children.map((child) => child.item.id);
  const selectedChildCount = childIds.filter((id) => selectedRubricItemIds.has(id)).length;
  const selectedLeaves = leafItems(node).filter((leaf) => selectedRubricItemIds.has(leaf.id));
  const selectedPoints = selectedLeaves.reduce((sum, leaf) => sum + leaf.points, 0);
  const selectionProblem = describeSelectionProblem(item, selectedChildCount);
  const childrenId = `rubric-group-${context}-${item.id}`;

  return (
    // Top-level groups get extra space around them, to set them apart. The
    // margins between neighboring groups collapse into one gap.
    <div className={clsx('pb-1', isTopLevel && 'my-2')} data-testid="rubric-group">
      {/* The shaded header holds the name and, below it, the group's guidance,
          so the tree line starts right under it. */}
      <div className="rounded bg-body-secondary px-1 py-1">
        <button
          type="button"
          // Same text size as item rows, so group and item text line up.
          className="btn w-100 d-flex align-items-start gap-2 text-start p-0 border-0"
          aria-expanded={!collapsed}
          aria-controls={childrenId}
          onClick={onToggleCollapsed}
        >
          {/* One line tall, so the chevron stays on the name's line when the rule wraps below it. */}
          <span className="rubric-item-controls d-flex align-items-center flex-shrink-0">
            <i
              className={clsx('bi', collapsed ? 'bi-chevron-right' : 'bi-chevron-down')}
              aria-hidden="true"
            />
          </span>
          <span className="flex-grow-1 d-flex flex-wrap align-items-center column-gap-2">
            <span
              className="fw-semibold"
              data-testid="rubric-group-description"
              // oxlint-disable-next-line react/no-danger
              dangerouslySetInnerHTML={{ __html: item.descriptionRendered }}
            />
            {rule && (
              <span
                // Bootstrap raises badges inside buttons by 1px; `top-0` keeps
                // this one centered on the group name.
                className={clsx(
                  'badge top-0',
                  selectionProblem ? 'text-bg-warning' : 'text-bg-light border',
                )}
                title={selectionProblem ?? undefined}
                data-testid="rubric-group-rule"
              >
                {selectionProblem && (
                  <i className="bi bi-exclamation-triangle me-1" aria-hidden="true" />
                )}
                {rule}
                {/* Always mounted, so screen readers announce when a selection breaks the rule. */}
                <span className="visually-hidden" role="status">
                  {selectionProblem && `: ${selectionProblem}`}
                </span>
              </span>
            )}
          </span>
          {selectedLeaves.length > 0 && (
            // An outlined pill without brackets, so the group's total isn't
            // mistaken for an item's own points. The "Total" label is left out
            // visually so the rule badge fits beside the name in nested groups.
            <span
              className="badge top-0 rounded-pill bg-body border text-body-secondary fw-normal text-nowrap"
              title="Total of the selected items in this group"
              data-testid="rubric-group-total"
            >
              {collapsed && `${selectedLeaves.length} selected · `}
              <span className="visually-hidden">Total </span>
              <strong className={`text-${selectedPoints >= 0 ? 'success' : 'danger'}`}>
                {formatSignedPoints(selectedPoints, usePercentage, maxRubricPoints)}
              </strong>
            </span>
          )}
        </button>
        {(item.explanationRendered || item.graderNoteRendered) && (
          // Lines up with the group name, after the chevron. Hidden rather than
          // unmounted while collapsed, so math that MathJax typeset on page
          // load is still rendered when the group is expanded.
          <div
            className="rubric-group-guidance small text-body-secondary"
            style={{ paddingLeft: '1.5rem' }}
            hidden={collapsed}
          >
            {item.explanationRendered && (
              <div
                data-testid="rubric-group-explanation"
                // oxlint-disable-next-line react/no-danger
                dangerouslySetInnerHTML={{ __html: item.explanationRendered }}
              />
            )}
            {item.graderNoteRendered && (
              <div className="d-flex gap-1">
                <span className="fw-semibold flex-shrink-0">Grader note:</span>
                <div
                  data-testid="rubric-group-grader-note"
                  // oxlint-disable-next-line react/no-danger
                  dangerouslySetInnerHTML={{ __html: item.graderNoteRendered }}
                />
              </div>
            )}
          </div>
        )}
      </div>
      {/* Collapsed groups stay mounted so their selected checkboxes are still submitted. */}
      <div id={childrenId} className="rubric-tree-children" hidden={collapsed}>
        {node.children.map((child) => renderNode(child, item, childIds))}
      </div>
    </div>
  );
}

function RubricItemRow({
  item,
  selectionBlocked,
  aiSelectedRubricItemIds,
  context,
  disabled,
  enableKeyboardShortcuts,
  maxRubricPoints,
  onRubricItemChange,
  selectedRubricItemIds,
  usePercentage,
}: RubricTreeProps & { item: GradingPanelRubricItem; selectionBlocked: boolean }) {
  const id = item.id;
  const selected = selectedRubricItemIds.has(id);
  const inputId = `rubric-item-${context}-${id}`;
  const aiSelected = aiSelectedRubricItemIds?.has(id);
  const keyBinding = enableKeyboardShortcuts ? item.keyBinding : null;

  return (
    // Padding rather than margin, so the tree's guide line runs through the gap.
    <div className="pb-1">
      <label
        htmlFor={inputId}
        className={clsx(
          'js-selectable-rubric-item-label rubric-tree-item w-100 border rounded px-1 d-flex align-items-start',
          selected && 'bg-primary-subtle border-primary-subtle',
          selectionBlocked && 'opacity-50',
        )}
        style={{ borderColor: selected ? undefined : 'transparent' }}
      >
        {/* One line tall, so the checkboxes and key center on the description's first line. */}
        <span className="rubric-item-controls d-flex align-items-center gap-2 flex-shrink-0 me-2">
          {aiSelectedRubricItemIds && (
            <input
              type="checkbox"
              className="ms-1"
              name="rubric_item_selected_ai"
              value={id}
              checked={aiSelected}
              title={aiSelected ? 'Selected by AI' : 'Not selected by AI'}
              disabled
              readOnly
            />
          )}
          <input
            id={inputId}
            type="checkbox"
            name="rubric_item_selected_manual"
            className="js-selectable-rubric-item"
            value={id}
            checked={selected}
            disabled={disabled || selectionBlocked}
            data-key-binding={keyBinding ?? undefined}
            onChange={(event) => onRubricItemChange(id, event.target.checked)}
          />
          {keyBinding && (
            <kbd aria-hidden="true" className="pl-kbd kbd-semi-transparent rubric-item-key">
              <span>{keyBinding}</span>
            </kbd>
          )}
        </span>
        <div className="flex-grow-1">
          <div
            data-testid="rubric-item-description"
            // The rendered fields come from the server's Markdown renderer.
            // oxlint-disable-next-line react/no-danger
            dangerouslySetInnerHTML={{ __html: item.descriptionRendered }}
          />
          <div
            className="small text-muted"
            data-testid="rubric-item-explanation"
            // oxlint-disable-next-line react/no-danger
            dangerouslySetInnerHTML={{ __html: item.explanationRendered }}
          />
          <div
            className="small text-muted"
            data-testid="rubric-item-grader-note"
            // oxlint-disable-next-line react/no-danger
            dangerouslySetInnerHTML={{ __html: item.graderNoteRendered }}
          />
        </div>
        <span className={`ms-2 text-nowrap text-${item.points >= 0 ? 'success' : 'danger'}`}>
          <strong>
            <span data-testid="rubric-item-points">
              {formatPoints(item.points, usePercentage, maxRubricPoints)}
            </span>
          </strong>
        </span>
      </label>
    </div>
  );
}
