import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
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

export function formatRecurringPrice(unitAmountCents: number, interval: string): string {
  return `${formatPriceAmount(unitAmountCents)} / ${interval}`;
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

  const createPortalSession = useMutation({
    ...userTrpc.courseAgentBilling.createPortalSession.mutationOptions(),
    onSuccess: ({ url }) => {
      window.location.assign(url);
    },
    onError: () => {
      setPendingPlanId(null);
    },
  });

  const checkoutError = getAppError<CourseAgentBillingError['CreateCheckout']>(
    createCheckout.error,
  );
  const portalError = getAppError<CourseAgentBillingError['CreatePortalSession']>(
    createPortalSession.error,
  );
  const queryClient = useQueryClient();
  const [selection, setSelection] = useState<{
    id: string;
    name: string;
    amount: number;
    version: string;
    date: string;
    current: string;
  } | null>(null);
  const renewal = useMutation({
    ...userTrpc.courseAgentBilling.changeRenewal.mutationOptions(),
    onSuccess: () => {
      setSelection(null);
      onHide();
    },
    onSettled: () => queryClient.invalidateQueries(userTrpc.courseAgentBilling.pathFilter()),
  });
  const renewalError = getAppError<CourseAgentBillingError['ChangeRenewal']>(renewal.error);
  const busy = createCheckout.isPending || createPortalSession.isPending || renewal.isPending;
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

  function choose(plan: (typeof plans)[number], amount: number) {
    createCheckout.reset();
    createPortalSession.reset();
    renewal.reset();
    setPendingPlanId(plan.id);
    if (!subscription) {
      createCheckout.mutate({ planId: plan.id, returnPath });
    } else if (plan.id === 'free' || next !== current) {
      if (date && billing.changeVersion) {
        setSelection({
          id: plan.id,
          name: plan.name,
          amount,
          version: billing.changeVersion,
          date,
          current: subscription.planName,
        });
      }
    } else {
      createPortalSession.mutate({ returnPath, targetPlanId: plan.id });
    }
  }

  if (selection && show) {
    return (
      <Modal
        aria-labelledby="scout-confirm"
        show
        centered
        onHide={() => {
          if (!renewal.isPending) setSelection(null);
        }}
      >
        <Modal.Header closeButton={!renewal.isPending}>
          <Modal.Title id="scout-confirm">Confirm plan change</Modal.Title>
        </Modal.Header>
        <Modal.Body>
          {renewalError && (
            <AppErrorAlert error={renewalError} render={{ UNKNOWN: ({ message }) => message }} />
          )}
          {selection.id === 'free' ? (
            <p>
              Cancel your subscription and switch to Free on {selection.date}. You keep{' '}
              {selection.current} until then and won’t be charged again for this subscription.
            </p>
          ) : selection.id === current ? (
            <p>
              Keep {selection.name} and renew on {selection.date}. This replaces your scheduled
              change.
            </p>
          ) : (
            <p>
              Your {selection.current} plan stays active until {selection.date}, when you’ll switch
              to {selection.name}. This replaces your scheduled change.
            </p>
          )}
          <div className="d-flex justify-content-between border rounded p-3">
            <strong>Scout {selection.name}</strong>
            <span>{formatPriceAmount(selection.amount)} / month</span>
          </div>
        </Modal.Body>
        <Modal.Footer>
          <Button
            variant="outline-secondary"
            disabled={renewal.isPending}
            onClick={() => {
              setSelection(null);
              renewal.reset();
            }}
          >
            Back
          </Button>
          <Button
            disabled={busy || !!renewalError}
            onClick={() =>
              renewal.mutate({
                targetPlanId: selection.id,
                amount: selection.amount,
                version: selection.version,
              })
            }
          >
            {renewal.isPending && <Spinner size="sm" className="me-2" aria-hidden="true" />}
            {selection.id === 'free' ? 'Confirm cancellation' : 'Confirm'}
          </Button>
        </Modal.Footer>
      </Modal>
    );
  }

  return (
    <Modal
      show={show}
      size="lg"
      aria-labelledby="scout-upgrade-modal-title"
      centered
      onHide={onHide}
    >
      <Modal.Header closeButton>
        <Modal.Title id="scout-upgrade-modal-title">
          {subscription ? 'Change Scout plan' : 'Upgrade Scout'}
        </Modal.Title>
      </Modal.Header>
      <Modal.Body>
        {subscription && !billing.canChangePlan && (
          <Alert variant="warning">Manage your subscription to review your billing status.</Alert>
        )}
        {billing?.scheduledPlanName && date && (
          <p>
            Your plan switches to {billing.scheduledPlanName} on {date}.
          </p>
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

        {detailsError ? (
          <AppErrorAlert error={detailsError} render={{ UNKNOWN: ({ message }) => message }} />
        ) : !billing ? (
          <div className="d-flex justify-content-center py-4">
            <Spinner animation="border" size="sm" role="status">
              <span className="visually-hidden">Loading plans</span>
            </Spinner>
          </div>
        ) : (
          <div
            className={clsx(
              'row g-3 row-cols-1',
              plans.length === 2 ? 'row-cols-md-2' : 'row-cols-md-3',
            )}
          >
            {plans.map((plan, index) => {
              const isCurrent = current === plan.id;
              const isScheduled = next === plan.id || (isCurrent && billing.plans.length === 0);
              const upgrade = index > currentIndex;
              const amount = isCurrent
                ? (subscription?.unitAmountCents ?? plan.unitAmountCents)
                : plan.unitAmountCents;
              const blockedUpgrade = upgrade && next !== current;
              return (
                <div key={plan.id} className="col">
                  <div className={clsx('card h-100', isCurrent && 'border-primary')}>
                    <div className="card-body d-flex flex-column">
                      <div className="d-flex align-items-center justify-content-between gap-2 mb-1">
                        <h3 className="h5 mb-0">{plan.name}</h3>
                        {isCurrent && <Badge bg="primary">Current</Badge>}
                      </div>
                      <div className="fs-4 fw-semibold mb-2">
                        {formatPriceAmount(amount)}{' '}
                        <span className="fs-6 fw-normal text-body-secondary">/ month</span>
                      </div>
                      <p className="small text-body-secondary flex-grow-1">
                        {index === 0
                          ? 'Standard usage limits'
                          : index > 1 && index === plans.length - 1
                            ? 'Maximum five-hour and weekly limits'
                            : 'Higher five-hour and weekly limits'}
                      </p>
                      <Button
                        size="sm"
                        variant={
                          isScheduled
                            ? 'outline-secondary'
                            : upgrade
                              ? 'primary'
                              : 'outline-primary'
                        }
                        disabled={
                          isScheduled ||
                          busy ||
                          blockedUpgrade ||
                          !billing.canChangePlan ||
                          details.isFetching ||
                          Boolean(subscription && !date)
                        }
                        onClick={() => choose(plan, amount)}
                      >
                        {busy && pendingPlanId === plan.id && (
                          <Spinner size="sm" className="me-2" aria-hidden="true" />
                        )}
                        {isScheduled
                          ? isCurrent
                            ? 'Current plan'
                            : 'Scheduled'
                          : isCurrent
                            ? 'Keep ' + plan.name
                            : (upgrade ? 'Upgrade to ' : 'Switch to ') + plan.name}
                      </Button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </Modal.Body>
      <Modal.Footer className="d-flex flex-wrap align-items-center justify-content-between gap-2">
        <span className="small text-body-secondary">
          {subscription
            ? next !== current && currentIndex < plans.length - 1
              ? 'Choose Keep ' + subscription.planName + ' before upgrading.'
              : 'Upgrades are prorated and reset usage immediately. Downgrades start at renewal.'
            : 'Upgrading resets your usage immediately.'}
        </span>
        {billing?.canManageSubscription && (
          <Button
            size="sm"
            variant="outline-secondary"
            disabled={busy}
            onClick={() => createPortalSession.mutate({ returnPath })}
          >
            Manage subscription
          </Button>
        )}
      </Modal.Footer>
    </Modal>
  );
}
