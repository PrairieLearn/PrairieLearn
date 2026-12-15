import { useMutation, useQuery } from '@tanstack/react-query';
import clsx from 'clsx';
import { useState } from 'react';
import { Alert, Badge, Button, Modal, Spinner } from 'react-bootstrap';

import { formatDateFriendly } from '@prairielearn/formatter';
import { getAppError } from '@prairielearn/trpc/client';
import { AppErrorAlert } from '@prairielearn/trpc/react';

import { useTRPC as useUserTRPC } from '../../../trpc/user/context.js';
import type { CourseAgentBillingError } from '../../../trpc/user/course-agent-billing.js';
import { formatStripePrice } from '../../lib/billing/stripe.shared.js';
import type { CourseAgentBillingStatus } from '../../lib/course-agent/subscriptions.js';

export function formatMultiplier(multiplier: number): string {
  return `${multiplier}×`;
}

function formatPriceAmount(unitAmountCents: number): string {
  return unitAmountCents % 100 === 0
    ? `$${unitAmountCents / 100}`
    : formatStripePrice(unitAmountCents);
}

export function formatRecurringPrice(unitAmountCents: number, interval: string): string {
  return `${formatPriceAmount(unitAmountCents)} / ${interval}`;
}

/** Checks whether `?scout_upgraded=1` is present in the browser URL. */
export function hasScoutUpgradedParam(): boolean {
  if (typeof window === 'undefined') return false;
  return new URLSearchParams(window.location.search).get('scout_upgraded') === '1';
}

/** Removes `?scout_upgraded=1` from the browser URL without reloading. */
export function clearScoutUpgradedParam(): void {
  if (typeof window === 'undefined') return;
  const url = new URL(window.location.href);
  if (!url.searchParams.has('scout_upgraded')) return;
  url.searchParams.delete('scout_upgraded');
  window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
}

export function getCurrentReturnPath(): string {
  if (typeof window === 'undefined') return '/pl/settings';
  return `${window.location.pathname}${window.location.search}`;
}

export function useScoutBilling({ enabled = true }: { enabled?: boolean } = {}) {
  const userTrpc = useUserTRPC();
  return useQuery({
    ...userTrpc.courseAgentBilling.status.queryOptions(),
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
  billing,
  returnPath,
  timezone,
}: {
  show: boolean;
  onHide: () => void;
  billing: CourseAgentBillingStatus | null;
  returnPath: string;
  timezone: string;
}) {
  const userTrpc = useUserTRPC();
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
  const isRedirecting = createCheckout.isPending || createPortalSession.isPending;

  const subscription = billing?.subscription ?? null;
  const activePlanId = subscription?.planId ?? 'free';
  const columnCount = Math.min(3, 1 + (billing?.plans.length ?? 0));

  const startPlanChange = (planId: string) => {
    createCheckout.reset();
    createPortalSession.reset();
    setPendingPlanId(planId);
    if (subscription) {
      createPortalSession.mutate({ returnPath, targetPlanId: planId });
    } else {
      createCheckout.mutate({ planId, returnPath });
    }
  };

  const openPortal = () => {
    createCheckout.reset();
    createPortalSession.reset();
    setPendingPlanId('portal');
    createPortalSession.mutate({ returnPath });
  };

  return (
    <Modal
      show={show}
      size="lg"
      aria-labelledby="scout-upgrade-modal-title"
      centered
      onHide={onHide}
    >
      <Modal.Header closeButton>
        <Modal.Title id="scout-upgrade-modal-title">Upgrade Scout</Modal.Title>
      </Modal.Header>
      <Modal.Body>
        <p className="text-body-secondary mb-3">
          Choose a plan for higher Scout usage limits across all your courses.
        </p>

        {subscription?.status === 'past_due' && (
          <Alert variant="warning" className="d-flex flex-wrap align-items-center gap-2">
            <span className="flex-grow-1">
              Your last payment could not be processed. Update your payment method to keep your{' '}
              {subscription.planName} limits.
            </span>
            <Button size="sm" variant="outline-dark" disabled={isRedirecting} onClick={openPortal}>
              Update payment method
            </Button>
          </Alert>
        )}

        {subscription?.cancelAtPeriodEnd && subscription.currentPeriodEnd && (
          <Alert variant="info" className="d-flex flex-wrap align-items-center gap-2">
            <span className="flex-grow-1">
              Your {subscription.planName} plan ends on{' '}
              {formatDateFriendly(subscription.currentPeriodEnd, timezone, {
                dateOnly: true,
                includeTz: false,
              })}
              . You can renew it anytime before then.
            </span>
            <Button
              size="sm"
              variant="outline-primary"
              disabled={isRedirecting}
              onClick={openPortal}
            >
              Renew plan
            </Button>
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

        {!billing ? (
          <div className="d-flex justify-content-center py-4">
            <Spinner animation="border" size="sm" role="status">
              <span className="visually-hidden">Loading plans</span>
            </Spinner>
          </div>
        ) : (
          <div
            className={clsx(
              'row g-3 row-cols-1',
              columnCount === 2 ? 'row-cols-md-2' : 'row-cols-md-3',
            )}
          >
            <div className="col">
              <div className="card h-100">
                <div className="card-body d-flex flex-column">
                  <div className="d-flex align-items-center justify-content-between gap-2 mb-1">
                    <h3 className="h5 mb-0">Free</h3>
                    {activePlanId === 'free' && <Badge bg="secondary">Current</Badge>}
                  </div>
                  <div className="fs-4 fw-semibold mb-2">
                    $0 <span className="fs-6 fw-normal text-body-secondary">/ month</span>
                  </div>
                  <p className="small text-body-secondary mb-3">Standard usage limits</p>
                  <ul className="list-unstyled small d-flex flex-column gap-2 mb-4 flex-grow-1">
                    <li>
                      <i className="bi bi-check2 text-success me-2" aria-hidden="true" />
                      5-hour and weekly usage windows
                    </li>
                    <li>
                      <i className="bi bi-check2 text-success me-2" aria-hidden="true" />
                      Shared across all your courses
                    </li>
                  </ul>
                  <Button variant="outline-secondary" size="sm" className="w-100" disabled>
                    {activePlanId === 'free' ? 'Current plan' : 'Included with PrairieLearn'}
                  </Button>
                </div>
              </div>
            </div>

            {billing.plans.map((plan) => {
              const isCurrent = activePlanId === plan.id;
              const currentPrice = isCurrent ? subscription : null;
              const isUpgrade = !subscription || plan.multiplier > subscription.multiplier;
              const isPending = isRedirecting && pendingPlanId === plan.id;
              return (
                <div key={plan.id} className="col">
                  <div
                    className={clsx(
                      'card h-100',
                      (isCurrent || (!subscription && plan.highlight)) && 'border-primary',
                    )}
                  >
                    <div className="card-body d-flex flex-column">
                      <div className="d-flex align-items-center justify-content-between gap-2 mb-1">
                        <h3 className="h5 mb-0">{plan.name}</h3>
                        {isCurrent ? (
                          <Badge bg="primary">Current</Badge>
                        ) : (
                          plan.highlight && (
                            <Badge bg="primary-subtle" text="primary-emphasis">
                              Popular
                            </Badge>
                          )
                        )}
                      </div>
                      <div className="fs-4 fw-semibold mb-2">
                        {formatPriceAmount(currentPrice?.unitAmountCents ?? plan.unitAmountCents)}{' '}
                        <span className="fs-6 fw-normal text-body-secondary">
                          / {currentPrice?.interval ?? plan.interval}
                        </span>
                      </div>
                      <p className="small text-body-secondary mb-3">
                        {formatMultiplier(plan.multiplier)} higher usage limits
                      </p>
                      <ul className="list-unstyled small d-flex flex-column gap-2 mb-4 flex-grow-1">
                        <li>
                          <i className="bi bi-check2 text-success me-2" aria-hidden="true" />
                          {formatMultiplier(plan.multiplier)} 5-hour and weekly limits
                        </li>
                        <li>
                          <i className="bi bi-check2 text-success me-2" aria-hidden="true" />
                          Usage resets immediately on upgrade
                        </li>
                        <li>
                          <i className="bi bi-check2 text-success me-2" aria-hidden="true" />
                          Cancel anytime
                        </li>
                      </ul>
                      {isCurrent ? (
                        <Button variant="outline-secondary" size="sm" className="w-100" disabled>
                          Current plan
                        </Button>
                      ) : isUpgrade ? (
                        <Button
                          variant={plan.highlight ? 'primary' : 'outline-primary'}
                          size="sm"
                          disabled={isRedirecting}
                          className="w-100"
                          onClick={() => startPlanChange(plan.id)}
                        >
                          {isPending && (
                            <Spinner
                              animation="border"
                              size="sm"
                              className="me-2"
                              aria-hidden="true"
                            />
                          )}
                          Upgrade to {plan.name}
                        </Button>
                      ) : (
                        <Button variant="outline-secondary" size="sm" className="w-100" disabled>
                          Available after current plan ends
                        </Button>
                      )}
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
          Billed through Stripe. Unused time is prorated when you upgrade.
        </span>
        {billing?.canManageSubscription && (
          <Button
            variant="outline-secondary"
            size="sm"
            disabled={isRedirecting}
            onClick={openPortal}
          >
            {isRedirecting && pendingPlanId === 'portal' && (
              <Spinner animation="border" size="sm" className="me-2" aria-hidden="true" />
            )}
            Manage subscription
          </Button>
        )}
      </Modal.Footer>
    </Modal>
  );
}
