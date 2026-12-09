import { POSTMAN_ENDPOINTS, type HttpError } from '@postman-cs/automation-core';
import type { SecretMasker } from '../secrets.js';

export interface ErrorAdviceContext {
  operation: string;
  apiBaseUrl?: string;
  hasAccessToken: boolean;
  sessionTeamId?: string;
  sessionRoles?: string[];
  sessionConsumerType?: string;
  workspaceTeamId?: string;
  explicitTeamId?: string;
  mask: SecretMasker;
}

/**
 * Org-mode workspace-creation guidance, kept inside the generic Bifrost
 * mapping. repo-sync has no createWorkspace call site, so the text is not
 * exported here; it stays byte-identical to the bootstrap module.
 */
const WORKSPACE_PERSONAL_ONLY_ADVICE =
  'Workspace creation failed: This may be an Org-mode account that requires a workspace-team-id input. ' +
  'The Postman API does not allow creating team workspaces at the organization level. ' +
  'Use the workspace-team-id input to specify which sub-team should own this workspace.';

function expiryAdvice(
  code: 'UNAUTHENTICATED' | 'authenticationError',
  apiBaseUrl?: string
): string {
  const apiBase = String(apiBaseUrl || POSTMAN_ENDPOINTS.prod.us.apiBaseUrl).replace(/\/+$/, '');
  return (
    `postman: Bifrost rejected the access token (${code}). ` +
    'Service-account access tokens expire after about 1 to 1.5 hours; this run likely outlived its token. ' +
    `Re-mint a fresh token (postman-resolve-service-token-action, or POST ${apiBase}/service-account-tokens) and re-run. ` +
    'If it was just minted, confirm postman-access-token is the token for the same parent org as postman-api-key.'
  );
}

function forbiddenAdvice(ctx: ErrorAdviceContext): string {
  const sessionDetail = ctx.sessionTeamId
    ? ` while the access token is valid (it resolved to team ${ctx.sessionTeamId}` +
      `${ctx.sessionRoles && ctx.sessionRoles.length > 0 ? `, roles [${ctx.sessionRoles.join(', ')}]` : ''}` +
      `${ctx.sessionConsumerType ? `, consumerType ${ctx.sessionConsumerType}` : ''} at preflight)`
    : '';
  const scopedTeamId = ctx.workspaceTeamId || ctx.explicitTeamId;
  const teamClause = scopedTeamId
    ? `, or workspace-team-id ${scopedTeamId} names a sub-team it cannot act in`
    : ', or the workspace-team-id / POSTMAN_TEAM_ID in use names a sub-team it cannot act in';
  return (
    `postman: Bifrost refused ${ctx.operation || 'this operation'} with 403${sessionDetail}. ` +
    `The token's identity lacks permission for this endpoint${teamClause}. ` +
    "Verify the token's role and that workspace-team-id / POSTMAN_TEAM_ID matches a sub-team (squad) of the token's parent org."
  );
}

function buildAdvice(status: number, body: string, ctx: ErrorAdviceContext): string | undefined {
  if (body.includes('UNAUTHENTICATED')) {
    return expiryAdvice('UNAUTHENTICATED', ctx.apiBaseUrl);
  }
  if (body.includes('authenticationError')) {
    return expiryAdvice('authenticationError', ctx.apiBaseUrl);
  }
  if (body.includes('Only personal workspaces')) {
    return WORKSPACE_PERSONAL_ONLY_ADVICE;
  }
  if (body.includes('projectAlreadyConnected')) {
    return (
      `postman: ${ctx.operation || 'this operation'} reports projectAlreadyConnected with no workspace id in the error body. ` +
      'The repository is already linked to a workspace this credential cannot see, usually one created by a different credential pair or sub-team. ' +
      'Delete the stale link or its workspace, then re-run with one credential pair from a single parent org.'
    );
  }
  if (body.includes('invalidParamError') && body.includes('already exists')) {
    return (
      `postman: ${ctx.operation || 'this operation'} hit a duplicate resource error (invalidParamError: already exists). ` +
      'A matching resource already exists, possibly under another credential pair or sub-team where this credential cannot see it. ' +
      'Identify which workspace holds the existing resource and re-run with one credential pair from a single parent org.'
    );
  }
  if (body.includes('Team feature is not available for your organization')) {
    return (
      `postman: ${ctx.operation || 'this operation'} failed because the team feature is not available for this organization. ` +
      'The credential belongs to an account whose plan lacks team features; use credentials from the intended team and confirm the plan supports this operation.'
    );
  }
  if (
    body.includes('You are not authorized to perform this action') ||
    (status === 403 && ctx.hasAccessToken)
  ) {
    return forbiddenAdvice(ctx);
  }
  return undefined;
}

export function adviseFromHttpError(err: HttpError, ctx: ErrorAdviceContext): Error | undefined {
  const body = err.responseBody || err.message || '';
  const advice = buildAdvice(err.status, body, ctx);
  if (!advice) {
    return undefined;
  }
  return new Error(ctx.mask(advice), { cause: err });
}

export function adviseFromBifrostBody(
  status: number,
  body: string,
  ctx: ErrorAdviceContext
): Error | undefined {
  const advice = buildAdvice(status, String(body || ''), ctx);
  if (!advice) {
    return undefined;
  }
  return new Error(ctx.mask(advice), {
    cause: new Error(ctx.mask(`HTTP ${status}: ${String(body || '').slice(0, 800)}`))
  });
}
