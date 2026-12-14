import { OAUTH_SCOPES, type OauthScope, isLoopbackHostname } from '../../mcp/oauth/config.js';

/**
 * Classifies the redirect target as a local app or external website.
 */
function redirectTarget(redirectUri: string) {
  const url = new URL(redirectUri);
  if (url.protocol === 'http:' && isLoopbackHostname(url.hostname)) {
    return { website: null, local: url.hostname };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { website: null, local: url.host ? `${url.protocol}//${url.host}` : redirectUri };
  }
  return { website: url.host, local: null };
}

const SCOPE_ICONS: Record<OauthScope, string> = {
  'skills:read': 'bi-book',
  'course:sync': 'bi-arrow-repeat',
  'course_data:read': 'bi-table',
  'course_data:write': 'bi-pencil-square',
};

export function ApprovalForm({
  clientName,
  clientHost,
  redirectUri,
  scopes,
  userName,
  userUid,
  csrfToken,
}: {
  clientName: string;
  clientHost: string | null;
  redirectUri: string;
  scopes: OauthScope[];
  userName: string;
  userUid: string;
  csrfToken: string;
}) {
  const { website, local } = redirectTarget(redirectUri);
  return (
    <div className="mx-auto my-4 my-md-5" style={{ maxWidth: '32rem' }}>
      <div className="card shadow-sm rounded-3 overflow-hidden">
        <div className="px-4 pt-4 pb-3 text-center border-bottom bg-body-tertiary">
          <div className="d-inline-flex align-items-center gap-3 mb-3" aria-hidden="true">
            <span
              className="d-inline-flex align-items-center justify-content-center rounded-3 border bg-body shadow-sm text-body"
              style={{ width: '3rem', height: '3rem' }}
            >
              <i className={`bi ${website ? 'bi-globe2' : 'bi-terminal'} fs-4`} />
            </span>
            <i className="bi bi-arrow-left-right text-body-tertiary" />
            <span
              className="d-inline-flex align-items-center justify-content-center rounded-3 bg-primary text-white shadow-sm"
              style={{ width: '3rem', height: '3rem' }}
            >
              <i className="bi bi-mortarboard-fill fs-4" />
            </span>
          </div>
          <h1 className="h4 fw-semibold mb-2">Connect {clientName} to PrairieLearn</h1>
          <div className="d-inline-flex align-items-center gap-1 text-muted small">
            <i className="bi bi-person-circle me-1" aria-hidden="true" />
            <span>
              Signed in as <strong className="text-body fw-medium">{userName}</strong>
              {userName !== userUid ? ` (${userUid})` : ''}
            </span>
          </div>
        </div>

        <div className="card-body p-4 d-flex flex-column gap-3">
          {website && (
            <div className="alert alert-warning d-flex align-items-start gap-2 mb-0" role="alert">
              <i
                className="bi bi-exclamation-triangle-fill mt-1 flex-shrink-0"
                aria-hidden="true"
              />
              <div className="small">
                This agent's access will go to <strong>{website}</strong>.
                {clientHost ? (
                  <>
                    {' '}
                    App details come from <strong>{clientHost}</strong>.
                  </>
                ) : null}{' '}
                Only continue if you started this from an agent on that site.
              </div>
            </div>
          )}

          <div>
            <h2
              className="text-uppercase text-muted fw-semibold mb-2"
              style={{ fontSize: '0.75rem', letterSpacing: '0.04em' }}
            >
              Permissions requested
            </h2>
            <ul className="list-group list-group-flush border rounded-2 mb-0">
              {scopes.map((scope) => (
                <li
                  key={scope}
                  className="list-group-item d-flex align-items-start gap-3 py-2 px-3"
                >
                  <i
                    className={`bi ${SCOPE_ICONS[scope]} text-primary mt-1 flex-shrink-0`}
                    aria-hidden="true"
                  />
                  <span style={{ fontSize: '0.9375rem', lineHeight: 1.45 }}>
                    {OAUTH_SCOPES[scope]}
                  </span>
                </li>
              ))}
            </ul>
          </div>

          {!website && (
            <div className="rounded-2 bg-body-tertiary border px-3 py-2 small text-muted d-flex flex-column gap-1">
              <div className="d-flex align-items-center gap-2">
                <i className="bi bi-laptop flex-shrink-0" aria-hidden="true" />
                <span>
                  Returns to an app on this computer (<strong>{local}</strong>)
                </span>
              </div>
              {clientHost && (
                <div className="d-flex align-items-center gap-2">
                  <i className="bi bi-patch-check flex-shrink-0" aria-hidden="true" />
                  <span>
                    App details from <strong>{clientHost}</strong>
                  </span>
                </div>
              )}
            </div>
          )}

          <form method="POST" className="d-flex gap-2 pt-1">
            <input type="hidden" name="__csrf_token" value={csrfToken} />
            <button
              type="submit"
              name="__action"
              value="deny"
              className="btn btn-outline-secondary w-50"
            >
              Cancel
            </button>
            <button type="submit" name="__action" value="approve" className="btn btn-primary w-50">
              Allow access
            </button>
          </form>
        </div>
      </div>

      <p className="text-center text-muted small mt-3 mb-0">
        You can disconnect this agent anytime in Settings.
      </p>
    </div>
  );
}
