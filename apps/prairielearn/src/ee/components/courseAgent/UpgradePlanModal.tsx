import { useMutation, useQuery } from '@tanstack/react-query';
import clsx from 'clsx';
import { useQueryState } from 'nuqs';
import { useEffect, useState } from 'react';
import { Alert, Badge, Button, Modal, Spinner } from 'react-bootstrap';

import { formatDateFriendly } from '@prairielearn/formatter';
import { getAppError } from '@prairielearn/trpc/client';
import { AppErrorAlert } from '@prairielearn/trpc/react';

import { useTRPC as useUserTRPC } from '../../../trpc/user/context.js';
import type { CourseAgentBillingError } from '../../../trpc/user/course-agent-billing.js';
import { formatStripePrice } from '../../lib/billing/stripe.shared.js';

function formatPriceAmount(unitAmountCents: number): string {
  return unitAmountCents % 100 === 0
    ? `$${unitAmountCents / 100}`
    : formatStripePrice(unitAmountCents);
}

function formatShortPrice(unitAmountCents: number, interval: string): string {
  const amount = formatPriceAmount(unitAmountCents);
  return interval === 'month' ? `${amount}/mo` : `${amount}/${interval}`;
}

export function useScoutUpgradeBanner() {
  const [upgraded, setUpgraded] = useQueryState('scout_upgraded');
  const [visible, setVisible] = useState(upgraded === '1');
  // Consume the redirect once while leaving the confirmation visible until dismissed.
  useEffect(() => {
    if (upgraded === '1') void setUpgraded(null);
  }, [upgraded, setUpgraded]);
  return [visible, setVisible] as const;
}

export function getCurrentReturnPath(): string {
  if (typeof window === 'undefined') return '/pl/settings';
  return `${window.location.pathname}${window.location.search}`;
}

export function useScoutBilling({
  enabled,
  details = false,
}: {
  enabled: boolean;
  details?: boolean;
}) {
  const userTrpc = useUserTRPC();
  return useQuery({
    ...(details
      ? userTrpc.courseAgentBilling.details
      : userTrpc.courseAgentBilling.status
    ).queryOptions(),
    enabled,
  });
}

export function useScoutPortalMutation() {
  const userTrpc = useUserTRPC();
  return useMutation({
    ...userTrpc.courseAgentBilling.createPortalSession.mutationOptions(),
    onSuccess: ({ url }) => {
      window.location.assign(url);
    },
  });
}

export function UpgradePlanModal({
  show,
  onHide,
  returnPath,
  timezone,
}: {
  show: boolean;
  onHide: () => void;
  returnPath: string;
  timezone: string;
}) {
  const userTrpc = useUserTRPC();
  const details = useQuery({
    ...userTrpc.courseAgentBilling.catalog.queryOptions(),
    enabled: show,
  });
  const billing = details.data?.billing;
  const detailsError = getAppError<CourseAgentBillingError['Catalog']>(details.error);
  const [pendingPlanId, setPendingPlanId] = useState<string | null>(null);

  const createCheckout = useMutation({
    ...userTrpc.courseAgentBilling.createCheckout.mutationOptions(),
    onSuccess: ({ url }) => {
      window.location.assign(url);
    },
    onError: () => {
      setPendingPlanId(null);
    },
  });

  const createPortalSession = useScoutPortalMutation();

  const checkoutError = getAppError<CourseAgentBillingError['CreateCheckout']>(
    createCheckout.error,
  );
  const portalError = getAppError<CourseAgentBillingError['CreatePortalSession']>(
    createPortalSession.error,
  );
  const busy = createCheckout.isPending || createPortalSession.isPending;
  const subscription = billing?.subscription;
  const current = billing?.currentPlanId ?? 'free';
  const next = billing?.scheduledPlanId ?? current;
  const date = subscription?.currentPeriodEnd
    ? formatDateFriendly(subscription.currentPeriodEnd, timezone, {
        dateOnly: true,
        includeTz: false,
      })
    : null;
  const plans = [
    { id: 'free', name: 'Free', unitAmountCents: 0, interval: 'month' },
    ...(billing?.plans ?? []),
  ];
  // If new sales are disabled, the catalog is empty but cancellation is still available.
  if (subscription && !billing.plans.length && subscription.unitAmountCents != null) {
    plans.push({
      id: current,
      name: subscription.planName,
      unitAmountCents: subscription.unitAmountCents,
      interval: 'month',
    });
  }
  const currentIndex = plans.findIndex((plan) => plan.id === current);

  function choose(planId: string) {
    createCheckout.reset();
    createPortalSession.reset();
    setPendingPlanId(planId);
    if (!subscription) {
      createCheckout.mutate({ planId, returnPath });
    } else {
      createPortalSession.mutate({
        returnPath,
        targetPlanId: planId === current && next === 'free' ? undefined : planId,
      });
    }
  }

  const hasModalAlerts = Boolean(
    (subscription && !billing.canChangePlan) || checkoutError || portalError || detailsError,
  );

  return (
    <Modal show={show} aria-labelledby="scout-upgrade-modal-title" centered onHide={onHide}>
      <Modal.Header className="border-0 align-items-start pb-3" closeButton>
        <div>
          <Modal.Title id="scout-upgrade-modal-title" as="h2" className="h5 mb-0">
            {subscription ? 'Change Scout plan' : 'Upgrade Scout'}
          </Modal.Title>
          {billing && (
            <div className="small text-body-secondary mt-1">
              {billing.scheduledPlanName && date
                ? `${
                    subscription?.cancelAtPeriodEnd
                      ? `Your ${billing.currentPlanName} plan ends on ${date}, then moves to ${billing.scheduledPlanName}.`
                      : `Your plan switches to ${billing.scheduledPlanName} on ${date}. You keep ${billing.currentPlanName} limits until then.`
                  }${billing.canUpgrade ? ' Upgrades apply immediately.' : ''}`
                : subscription
                  ? 'Upgrades apply immediately and reset usage. Downgrades start at renewal.'
                  : 'Upgrading applies immediately and resets your usage.'}
            </div>
          )}
        </div>
      </Modal.Header>
      <Modal.Body className="p-0">
        {hasModalAlerts && (
          <div className="px-3 pb-3">
            {subscription && !billing.canChangePlan && (
              <Alert variant="warning" className="mb-2">
                Review your billing status in Settings.
              </Alert>
            )}
            {checkoutError && (
              <AppErrorAlert
                error={checkoutError}
                render={{ UNKNOWN: ({ message }) => message }}
                onDismiss={() => createCheckout.reset()}
              />
            )}
            {portalError && (
              <AppErrorAlert
                error={portalError}
                render={{ UNKNOWN: ({ message }) => message }}
                onDismiss={() => createPortalSession.reset()}
              />
            )}
            {detailsError && (
              <AppErrorAlert error={detailsError} render={{ UNKNOWN: ({ message }) => message }} />
            )}
          </div>
        )}

        {detailsError ? null : !billing ? (
          <div className="d-flex justify-content-center py-4">
            <Spinner animation="border" size="sm" role="status">
              <span className="visually-hidden">Loading plans</span>
            </Spinner>
          </div>
        ) : (
          <ul className="list-group list-group-flush border-top border-bottom">
            {plans.map((plan, index) => {
              const isCurrent = current === plan.id;
              const isScheduled = next === plan.id || (isCurrent && billing.plans.length === 0);
              const isScheduledTarget = !isCurrent && isScheduled;
              const isCurrentAndActive = isCurrent && isScheduled;
              const isCurrentWithPending = isCurrent && !isScheduled;
              const upgrade = index > currentIndex;
              const amount = isCurrent
                ? (subscription?.unitAmountCents ?? plan.unitAmountCents)
                : plan.unitAmountCents;
              const interval = isCurrent
                ? (subscription?.interval ?? plan.interval)
                : plan.interval;
              const description =
                index === 0
                  ? 'Standard usage limits'
                  : index > 1 && index === plans.length - 1
                    ? 'Highest 5-hour and weekly limits'
                    : 'Higher 5-hour and weekly limits';

              return (
                <li
                  key={plan.id}
                  className={clsx('list-group-item px-3 py-3', isCurrent && 'bg-body-tertiary')}
                >
                  <div className="d-flex flex-column flex-sm-row align-items-start align-items-sm-center justify-content-between gap-2 gap-sm-3">
                    <div className="min-w-0">
                      <div className="d-flex flex-wrap align-items-center gap-2">
                        <span className="fw-semibold">{plan.name}</span>
                        <span
                          className="small text-body-secondary"
                          style={{ fontVariantNumeric: 'tabular-nums' }}
                        >
                          {formatShortPrice(amount, interval)}
                        </span>
                        {isCurrent && (
                          <Badge bg="secondary-subtle" text="secondary-emphasis" pill>
                            Current
                          </Badge>
                        )}
                        {isScheduledTarget && (
                          <Badge bg="warning-subtle" text="warning-emphasis" pill>
                            {date ? `Starts ${date}` : 'Scheduled'}
                          </Badge>
                        )}
                      </div>
                      <div className="small text-body-secondary mt-1">{description}</div>
                    </div>
                    {!isCurrentAndActive && !isScheduledTarget && (
                      <div className="flex-shrink-0">
                        <Button
                          size="sm"
                          variant={
                            upgrade
                              ? 'primary'
                              : isCurrentWithPending
                                ? billing.canUpgrade
                                  ? 'outline-primary'
                                  : 'primary'
                                : 'outline-secondary'
                          }
                          disabled={
                            busy ||
                            !billing.canChangePlan ||
                            details.isFetching ||
                            Boolean(subscription && !date)
                          }
                          onClick={() => choose(plan.id)}
                        >
                          {busy && pendingPlanId === plan.id && (
                            <Spinner size="sm" className="me-2" aria-hidden="true" />
                          )}
                          {isCurrentWithPending
                            ? `Keep ${plan.name}`
                            : (upgrade ? 'Upgrade to ' : 'Switch to ') + plan.name}
                        </Button>
                      </div>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}

        {billing && (
          <div className="px-3 py-3 small text-body-secondary d-flex flex-column gap-1">
            {billing.canManageSubscription && (
              <div>
                <Button
                  variant="link"
                  size="sm"
                  className="p-0 text-decoration-none"
                  disabled={busy}
                  onClick={() => {
                    setPendingPlanId(null);
                    createPortalSession.mutate({ returnPath });
                  }}
                >
                  {createPortalSession.isPending && !pendingPlanId && (
                    <Spinner size="sm" className="me-2" aria-hidden="true" />
                  )}
                  Billing and invoices (Stripe){' '}
                  <i className="bi bi-box-arrow-up-right ms-1" aria-hidden="true" />
                </Button>
              </div>
            )}
            <div>You’ll confirm changes on Stripe before anything is charged.</div>
          </div>
        )}
      </Modal.Body>
    </Modal>
  );
}
