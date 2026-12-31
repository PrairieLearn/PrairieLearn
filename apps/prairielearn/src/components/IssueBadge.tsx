import clsx from 'clsx';
import React from 'react';

import { renderHtml } from '@prairielearn/react';

import { getCourseIssuesUrl } from '../lib/client/url.js';

type IssueBadgeProps = {
  count: number;
  className?: string;
} & (
  | {
      suppressLink: true;
      courseId?: undefined;
      courseInstanceId?: undefined;
      issueQid?: undefined;
      issueAssessmentShortName?: undefined;
    }
  | {
      suppressLink?: false;
      courseId: string;
      courseInstanceId?: undefined;
      issueQid?: string | null;
      issueAssessmentShortName?: string | null;
    }
  | {
      suppressLink?: false;
      courseId?: string | undefined;
      courseInstanceId: string;
      issueQid?: string | null;
      issueAssessmentShortName?: string | null;
    }
);

export function IssueBadge({
  count,
  suppressLink,
  issueQid,
  issueAssessmentShortName,
  courseId,
  courseInstanceId,
  className,
  onClick,
}: IssueBadgeProps & {
  onClick?: React.MouseEventHandler<HTMLAnchorElement>;
}) {
  // Convert explicitly to a number because some unvalidated queries still return a string (via bigint)
  if (Number(count) === 0) return '';

  if (suppressLink) {
    return (
      <span className={clsx('badge', 'rounded-pill', 'text-bg-danger', className)}>{count}</span>
    );
  }

  const href =
    courseInstanceId !== undefined
      ? getCourseIssuesUrl({
          courseInstanceId,
          qid: issueQid,
          assessment: issueAssessmentShortName,
        })
      : getCourseIssuesUrl({ courseId, qid: issueQid, assessment: issueAssessmentShortName });

  return (
    <a
      className={clsx('badge', 'rounded-pill', 'text-bg-danger', className)}
      href={href}
      aria-label={`${count} open ${count === 1 ? 'issue' : 'issues'}`}
      onClick={onClick}
    >
      {count}
    </a>
  );
}

export function IssueBadgeHtml(props: IssueBadgeProps) {
  return renderHtml(<IssueBadge {...props} />);
}
