import clsx from 'clsx';
import { useEffect, useState } from 'react';
import { Alert, Badge, ProgressBar, Spinner } from 'react-bootstrap';

import { formatDateFriendly } from '@prairielearn/formatter';
import { getAppError } from '@prairielearn/trpc/client';
import { AppErrorAlert } from '@prairielearn/trpc/react';

import type { CourseAgentBillingError } from '../../../trpc/user/course-agent-billing.js';

import {
  UpgradePlanModal,
  useScoutBilling,
  useScoutPortalMutation,
  useScoutUpgradeBanner,
} from './UpgradePlanModal.js';
import { formatResetInterval, summarizeUsageLimits, usageWindowLabel } from './UsageLimits.js';

function SubscriptionStatusBadge({ status }: { status: string }) {
  if (status === 'past_due' || status === 'unpaid') {
    return (
      <Badge bg="warning" text="dark" pill>
        Payment issue
      </Badge>
    );
  }
  if (status === 'paused' || status === 'incomplete') {
    return (
      <Badge bg="light" text="dark" pill>
        {status === 'paused' ? 'Paused' : 'Incomplete'}
      </Badge>
    );
  }
  return null;
}

export function ScoutPlanCard({ timezone }: { timezone: string }) {
  const billingQuery = useScoutBilling({ enabled: true, details: true });
  const portalMutation = useScoutPortalMutation();
  const [showUpgradeModal, setShowUpgradeModal] = useState(false);
  const [showUpgradedBanner, setShowUpgradedBanner] = useScoutUpgradeBanner();
  const [now, setNow] = useState(Date.now);

  // Keep reset countdowns current while the settings page stays open.
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 10_000);
    return () => window.clearInterval(timer);
  }, []);

  const statusError = getAppError<CourseAgentBillingError['Details']>(billingQuery.error);
  const portalError = getAppError<CourseAgentBillingError['CreatePortalSession']>(
    portalMutation.error,
  );
  const billing = billingQuery.data?.billing ?? null;
  const limits = billingQuery.data?.limits ?? [];
  const { windows } = summarizeUsageLimits(limits, now);
  const subscription = billing?.subscription ?? null;
  const date = subscription?.currentPeriodEnd
    ? formatDateFriendly(subscription.currentPeriodEnd, timezone, {
        dateOnly: true,
        includeTz: false,
      })
    : null;
  const paymentIssuePlanName =
    subscription?.status === 'past_due' || subscription?.status === 'unpaid'
      ? subscription.planName
      : null;
  const isPastDue = Boolean(paymentIssuePlanName);
  const pendingChangeNotice =
    date && billing?.scheduledPlanName
      ? subscription?.cancelAtPeriodEnd
        ? `Your ${billing.currentPlanName} plan ends on ${date}, then moves to ${billing.scheduledPlanName}.`
        : `Your plan switches to ${billing.scheduledPlanName} on ${date}. You keep ${billing.currentPlanName} limits until then.`
      : null;
  const topWarningText = billing
    ? paymentIssuePlanName
      ? `Payment issue on your ${paymentIssuePlanName} plan.`
      : pendingChangeNotice
    : null;
  const hasTopAlerts = Boolean((showUpgradedBanner && billing) || statusError || portalError);
  const footerText =
    billing && !topWarningText
      ? date
        ? `Renews ${date}.`
        : !subscription
          ? `Standard usage limits.${billing.canChangePlan ? ' Upgrade for higher 5-hour and weekly limits.' : ''}`
          : null
      : null;

  return (
    <>
      <div id="scout-plan" className="card mb-4">
        <div className="card-header bg-primary text-white d-flex flex-wrap align-items-center gap-2">
          <h2>Scout</h2>
          {billing && (
            <span
              className="badge rounded-pill fw-medium"
              style={{ backgroundColor: 'rgba(255, 255, 255, 0.22)' }}
            >
              {billing.currentPlanName}
            </span>
          )}
          {subscription && <SubscriptionStatusBadge status={subscription.status} />}
          {billing?.canChangePlan ? (
            <button
              type="button"
              className="btn btn-light btn-sm ms-auto flex-shrink-0"
              onClick={() => setShowUpgradeModal(true)}
            >
              {subscription ? 'Change plan' : 'Upgrade plan'}
            </button>
          ) : billing?.canManageSubscription ? (
            <button
              type="button"
              className={clsx(
                'btn btn-sm ms-auto flex-shrink-0',
                isPastDue ? 'btn-warning' : 'btn-light',
              )}
              disabled={portalMutation.isPending}
              onClick={() => portalMutation.mutate({ returnPath: '/pl/settings#scout-plan' })}
            >
              {portalMutation.isPending && (
                <Spinner animation="border" size="sm" className="me-2" aria-hidden="true" />
              )}
              {isPastDue ? 'Update payment' : 'Billing settings'}
            </button>
          ) : null}
        </div>

        {topWarningText && (
          <div
            className="bg-warning-subtle text-warning-emphasis border-bottom px-3 py-2 small"
            role="status"
          >
            {topWarningText}
          </div>
        )}

        {hasTopAlerts && (
          <div className="card-body pb-0">
            {showUpgradedBanner && billing && (
              <Alert variant="success" dismissible onClose={() => setShowUpgradedBanner(false)}>
                You are now on Scout {billing.currentPlanName}.
              </Alert>
            )}
            {statusError && (
              <AppErrorAlert error={statusError} render={{ UNKNOWN: ({ message }) => message }} />
            )}
            {portalError && (
              <AppErrorAlert
                error={portalError}
                render={{ UNKNOWN: ({ message }) => message }}
                onDismiss={() => portalMutation.reset()}
              />
            )}
          </div>
        )}

        {billingQuery.isPending ? (
          <div className="card-body">
            <div className="d-flex align-items-center gap-2 text-body-secondary">
              <Spinner animation="border" size="sm" role="status" />
              <span>Loading Scout plan…</span>
            </div>
          </div>
        ) : billing && windows.length > 0 ? (
          <ul className="list-group list-group-flush">
            {windows.map((entry) => (
              <li key={entry.window} className="list-group-item py-3">
                <div className="row g-2 align-items-center">
                  <div className="col-12 col-sm-6 col-md-7">
                    <div className="fw-medium">{usageWindowLabel[entry.window]}</div>
                    {entry.remainingMs > 0 && entry.effectiveUsed > 0 && (
                      <div className="small text-body-secondary">
                        Resets in {formatResetInterval(entry.remainingMs)}
                      </div>
                    )}
                  </div>
                  <div className="col-12 col-sm-6 col-md-5 d-flex align-items-center gap-3">
                    <ProgressBar
                      now={entry.percent}
                      variant={
                        entry.status === 'reached'
                          ? 'danger'
                          : entry.status === 'warning'
                            ? 'warning'
                            : 'primary'
                      }
                      className="flex-grow-1"
                      style={{ height: '0.4rem' }}
                      aria-label={`${usageWindowLabel[entry.window]}: ${entry.percentText} used`}
                    />
                    <span
                      className={clsx(
                        'small text-end flex-shrink-0',
                        entry.status === 'reached'
                          ? 'text-danger-emphasis fw-semibold'
                          : entry.status === 'warning'
                            ? 'text-warning-emphasis fw-semibold'
                            : 'text-body-secondary',
                      )}
                      style={{ minWidth: '4.5rem', fontVariantNumeric: 'tabular-nums' }}
                    >
                      {entry.percentText} used
                    </span>
                  </div>
                </div>
              </li>
            ))}
          </ul>
        ) : null}

        {footerText && <div className="card-footer small text-body-secondary">{footerText}</div>}
      </div>

      <UpgradePlanModal
        show={showUpgradeModal && Boolean(billing?.canChangePlan)}
        returnPath="/pl/settings#scout-plan"
        timezone={timezone}
        onHide={() => setShowUpgradeModal(false)}
      />
    </>
  );
}
