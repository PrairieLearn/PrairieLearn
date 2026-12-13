import { useEffect, useState } from 'react';
import { Alert, Badge, Button, ProgressBar, Spinner } from 'react-bootstrap';

import { formatDateFriendly } from '@prairielearn/formatter';
import { getAppError } from '@prairielearn/trpc/client';
import { AppErrorAlert } from '@prairielearn/trpc/react';

import type { CourseAgentBillingError } from '../../../trpc/user/course-agent-billing.js';

import {
  UpgradePlanModal,
  clearScoutUpgradedParam,
  formatMultiplier,
  formatRecurringPrice,
  hasScoutUpgradedParam,
  useScoutBilling,
  useScoutPortalMutation,
} from './UpgradePlanModal.js';
import { formatResetInterval, summarizeUsageLimits } from './UsageLimits.js';

const windowLabel = {
  session: '5-hour limit',
  week: 'Weekly limit',
} as const;

function SubscriptionStatusBadge({
  status,
  cancelAtPeriodEnd,
}: {
  status: string;
  cancelAtPeriodEnd: boolean;
}) {
  if (status === 'past_due') {
    return (
      <Badge bg="warning" text="dark">
        Payment issue
      </Badge>
    );
  }
  if (cancelAtPeriodEnd) {
    return <Badge bg="secondary">Cancels at period end</Badge>;
  }
  return <Badge bg="success">Active</Badge>;
}

export function ScoutPlanCard({ timezone }: { timezone: string }) {
  const billingQuery = useScoutBilling({ enabled: true });
  const portalMutation = useScoutPortalMutation();
  const [showUpgradeModal, setShowUpgradeModal] = useState(false);
  const [showUpgradedBanner, setShowUpgradedBanner] = useState(hasScoutUpgradedParam);
  const [now, setNow] = useState(Date.now);

  // Strip the one-time redirect query param so refreshing does not show the banner again.
  useEffect(() => {
    if (showUpgradedBanner) {
      clearScoutUpgradedParam();
    }
  }, [showUpgradedBanner]);

  // Keep reset countdowns current while the settings page stays open.
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 10_000);
    return () => window.clearInterval(timer);
  }, []);

  const statusError = getAppError<CourseAgentBillingError['Status']>(billingQuery.error);
  const portalError = getAppError<CourseAgentBillingError['CreatePortalSession']>(
    portalMutation.error,
  );
  const billing = billingQuery.data?.billing ?? null;
  const limits = billingQuery.data?.limits ?? [];
  const { windows } = summarizeUsageLimits(limits, now);
  const subscription = billing?.subscription ?? null;

  return (
    <>
      <div className="card mb-4">
        <div className="card-header bg-primary text-white d-flex align-items-center">
          <h2>Scout plan</h2>
        </div>
        <div className="card-body">
          {showUpgradedBanner && billing && (
            <Alert variant="success" dismissible onClose={() => setShowUpgradedBanner(false)}>
              You are now on Scout {billing.currentPlanName} (
              {formatMultiplier(billing.currentMultiplier)} limits).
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

          {billingQuery.isPending ? (
            <div className="d-flex align-items-center gap-2 text-body-secondary">
              <Spinner animation="border" size="sm" role="status" />
              <span>Loading Scout plan…</span>
            </div>
          ) : billing ? (
            <>
              <div className="d-flex flex-wrap align-items-center justify-content-between gap-2 mb-3">
                <div>
                  <div className="d-flex align-items-center gap-2">
                    <span className="fw-semibold fs-5">
                      {billing.currentPlanName}
                      {billing.currentMultiplier > 1 &&
                        ` (${formatMultiplier(billing.currentMultiplier)} limits)`}
                    </span>
                    {subscription && (
                      <SubscriptionStatusBadge
                        status={subscription.status}
                        cancelAtPeriodEnd={subscription.cancelAtPeriodEnd}
                      />
                    )}
                  </div>
                  <div className="small text-body-secondary mt-1">
                    {subscription ? (
                      <>
                        {subscription.unitAmountCents != null && subscription.interval && (
                          <>
                            {formatRecurringPrice(
                              subscription.unitAmountCents,
                              subscription.interval,
                            )}
                            {subscription.currentPeriodEnd ? ' · ' : ''}
                          </>
                        )}
                        {subscription.currentPeriodEnd &&
                          (subscription.cancelAtPeriodEnd
                            ? `Ends ${formatDateFriendly(subscription.currentPeriodEnd, timezone, { dateOnly: true, includeTz: false })} · You can choose a different plan after it ends`
                            : `Renews ${formatDateFriendly(subscription.currentPeriodEnd, timezone, { dateOnly: true, includeTz: false })}`)}
                      </>
                    ) : billing.hasOverride ? (
                      `Custom limit active (${formatMultiplier(billing.currentMultiplier)} standard limits)`
                    ) : (
                      'Standard usage limits across all your courses'
                    )}
                  </div>
                  {subscription &&
                    !subscription.cancelAtPeriodEnd &&
                    billing.plans.some((plan) => plan.multiplier < subscription.multiplier) && (
                      <div className="small text-body-secondary mt-1">
                        To switch to a lower plan, cancel your subscription and re-subscribe after
                        your current period ends.
                      </div>
                    )}
                </div>
                <div className="d-flex flex-wrap gap-2">
                  {billing.canUpgrade && (
                    <Button variant="primary" size="sm" onClick={() => setShowUpgradeModal(true)}>
                      Upgrade plan
                    </Button>
                  )}
                  {billing.canManageSubscription && (
                    <Button
                      variant="outline-secondary"
                      size="sm"
                      disabled={portalMutation.isPending}
                      onClick={() => portalMutation.mutate({ returnPath: '/pl/settings' })}
                    >
                      {portalMutation.isPending && (
                        <Spinner animation="border" size="sm" className="me-2" aria-hidden="true" />
                      )}
                      Manage subscription
                    </Button>
                  )}
                </div>
              </div>

              {windows.length > 0 && (
                <div className="border-top pt-3 mt-3">
                  <div className="row g-3">
                    {windows.map((entry) => (
                      <div key={entry.window} className="col-12 col-md-6">
                        <div className="d-flex align-items-baseline justify-content-between gap-2 mb-1 small">
                          <span className="fw-medium">{windowLabel[entry.window]}</span>
                          <span className="text-body-secondary">{entry.percentText} used</span>
                        </div>
                        <ProgressBar
                          now={entry.percent}
                          variant={
                            entry.status === 'reached'
                              ? 'danger'
                              : entry.status === 'warning'
                                ? 'warning'
                                : 'primary'
                          }
                          style={{ height: '0.4rem' }}
                          aria-label={`${windowLabel[entry.window]}: ${entry.percentText} used`}
                        />
                        <div className="small text-body-secondary mt-1">
                          {entry.remainingMs > 0 && entry.effectiveUsed > 0
                            ? `Resets in ${formatResetInterval(entry.remainingMs)}`
                            : 'No usage in this window'}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </>
          ) : null}
        </div>
      </div>

      <UpgradePlanModal
        show={showUpgradeModal}
        billing={billing}
        returnPath="/pl/settings"
        timezone={timezone}
        onHide={() => setShowUpgradeModal(false)}
      />
    </>
  );
}
