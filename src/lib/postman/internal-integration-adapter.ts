import { HttpError, POSTMAN_ENDPOINTS, type AccessTokenGatewayClient } from '@postman-cs/automation-core';
import { createSecretMasker, type SecretMasker } from '../secrets.js';
import { POSTMAN_ENDPOINT_PROFILES } from './base-urls.js';
import { getMemoizedSessionIdentity } from './credential-identity.js';
import { adviseFromHttpError, type ErrorAdviceContext } from './error-advice.js';
import { defaultPostmanAppVersionProvider, type PostmanAppVersionProvider } from './app-version.js';

export interface GovernanceAssociation {
  envUid: string;
  systemEnvId: string;
}

export type WorkspaceForRepoResult =
  | { state: 'free' }
  | { state: 'linked-visible'; workspace: { id: string; name?: string } }
  | { state: 'linked-invisible'; workspaceId: string }
  | { state: 'unknown'; reason: string };

export interface ConnectWorkspaceToRepositoryOptions {
  /**
   * When true, a POST duplicate-link conflict against a different workspace
   * is treated as a preflight race (`REPOSITORY_LINK_CONFLICT_UNRESOLVED`)
   * instead of the reactive visibility-probe messaging.
   */
  preflightWasFree?: boolean;
}

export interface InternalIntegrationAdapterOptions {
  accessToken: string;
  /**
   * Live token accessor. When present, the adapter reads the access token
   * through it on every request instead of capturing `accessToken`, so a
   * mid-run single-flight re-mint (AccessTokenProvider) propagates to the
   * governance / workspace-link / identity Bifrost calls. Defaults to the
   * static `accessToken` when omitted.
   */
  getAccessToken?: () => string;
  apiBaseUrl?: string;
  backend: string;
  bifrostBaseUrl?: string;
  fetchImpl?: typeof fetch;
  orgMode?: boolean;
  secretMasker?: SecretMasker;
  teamId: string;
  webBaseUrl?: string;
  workerBaseUrl?: string;
  /** First-party gateway used by the default api-catalog association route. */
  gateway?: AccessTokenGatewayClient;
  appVersionProvider?: PostmanAppVersionProvider;
}

export interface InternalIntegrationAdapter {
  associateSystemEnvironments(
    workspaceId: string,
    associations: GovernanceAssociation[]
  ): Promise<void>;
  connectWorkspaceToRepository(
    workspaceId: string,
    repoUrl: string,
    options?: ConnectWorkspaceToRepositoryOptions
  ): Promise<void>;
  createApiKey(
    name: string
  ): Promise<string>;
  findWorkspaceForRepo(
    repoUrl: string,
    path?: string
  ): Promise<WorkspaceForRepoResult>;
}

/**
 * Pull the owning workspace id out of a Bifrost duplicate-link error body.
 * The current shape is {error:{name:'invalidParamError',message:'File system
 * with this repo and path already exists',meta:{workspaceId:'...'}}}; legacy
 * 'projectAlreadyConnected' bodies carry no workspace id and yield undefined.
 */
function extractDuplicateWorkspaceId(body: string): string | undefined {
  try {
    const parsed = JSON.parse(body) as {
      error?: { meta?: { workspaceId?: unknown } };
      meta?: { workspaceId?: unknown };
    };
    const candidate =
      parsed?.error?.meta?.workspaceId ?? parsed?.meta?.workspaceId;
    return typeof candidate === 'string' && candidate.trim()
      ? candidate.trim()
      : undefined;
  } catch {
    return undefined;
  }
}

class BifrostInternalIntegrationAdapter implements InternalIntegrationAdapter {
  private readonly accessToken: string;
  private readonly getAccessToken?: () => string;
  private readonly apiBaseUrl: string;
  private readonly bifrostBaseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly orgMode: boolean;
  private readonly secretMasker: SecretMasker;
  private readonly teamId: string;
  private readonly webBaseUrl: string;
  private readonly workerBaseUrl: string;
  private readonly gateway?: AccessTokenGatewayClient;
  private readonly appVersionProvider: PostmanAppVersionProvider;

  constructor(options: InternalIntegrationAdapterOptions) {
    this.accessToken = String(options.accessToken || '').trim();
    this.getAccessToken = options.getAccessToken;
    this.apiBaseUrl = String(
      options.apiBaseUrl || POSTMAN_ENDPOINTS.prod.us.apiBaseUrl
    ).replace(/\/+$/, '');
    this.bifrostBaseUrl = String(
      options.bifrostBaseUrl || POSTMAN_ENDPOINT_PROFILES.prod.bifrostBaseUrl
    ).replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.orgMode = options.orgMode ?? false;
    this.teamId = String(options.teamId || '').trim();
    this.webBaseUrl = String(
      options.webBaseUrl || POSTMAN_ENDPOINTS.prod.us.webBaseUrl
    ).replace(/\/+$/, '');
    this.workerBaseUrl = String(
      options.workerBaseUrl || POSTMAN_ENDPOINT_PROFILES.prod.workerBaseUrl
    ).replace(/\/+$/, '');
    this.gateway = options.gateway;
    this.appVersionProvider = options.appVersionProvider ?? defaultPostmanAppVersionProvider;
    this.secretMasker =
      options.secretMasker ?? createSecretMasker([this.accessToken]);
  }

  /** Live access token: re-minted value when a provider accessor is wired, else the captured one. */
  private currentToken(): string {
    return this.getAccessToken ? String(this.getAccessToken() || '').trim() : this.accessToken;
  }

  /** Build Bifrost proxy headers. Only includes x-entity-team-id for org-mode teams. */
  private async bifrostHeaders(): Promise<Record<string, string>> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'x-access-token': this.currentToken()
    };
    if (this.teamId && this.orgMode) {
      headers['x-entity-team-id'] = this.teamId;
    }
    const appVersion = await this.appVersionProvider.get();
    if (appVersion) headers['x-app-version'] = appVersion;
    return headers;
  }

  /** Reactive error-advice context, enriched with the preflight session memo when present. */
  private adviceContext(operation: string): ErrorAdviceContext {
    const session = getMemoizedSessionIdentity();
    return {
      operation,
      apiBaseUrl: this.apiBaseUrl,
      hasAccessToken: Boolean(this.currentToken()),
      sessionTeamId: session?.teamId,
      sessionRoles: session?.roles,
      sessionConsumerType: session?.consumerType,
      explicitTeamId: this.teamId || undefined,
      mask: this.secretMasker
    };
  }

  /**
   * One-line non-fatal preflight reason: operation + entity (repo/path) + cause +
   * operator action. Secrets are redacted via secretMasker, then CR/LF and other
   * line-breaking whitespace are collapsed to spaces so CI logs stay one line.
   * Display-only: does not alter request repoUrl/path or probe classification.
   */
  private unknownFilesystemLookupReason(
    repoUrl: string,
    fsPath: string,
    cause: string
  ): string {
    return this.secretMasker(
      `filesystem lookup for repository ${repoUrl} path ${fsPath} ${cause}; verify Bifrost connectivity/credentials then rerun`
    ).replace(/[\r\n\v\f\u2028\u2029]+/g, ' ');
  }

  async associateSystemEnvironments(
    workspaceId: string,
    associations: GovernanceAssociation[]
  ): Promise<void> {
    if (associations.length === 0) {
      return;
    }

    const mode = process.env.POSTMAN_SYSTEM_ENV_ASSOCIATION_MODE ?? 'direct';
    if (mode !== 'direct' && mode !== 'worker') {
      throw new Error('POSTMAN_SYSTEM_ENV_ASSOCIATION_MODE must be direct or worker');
    }
    if (mode === 'direct') {
      if (!this.gateway) {
        throw new Error('Direct system-environment association requires the access-token gateway');
      }
      const groups = new Map<string, Set<string>>();
      for (const association of associations) {
        const systemEnvId = String(association.systemEnvId || '').trim();
        const uid = String(association.envUid || '').trim();
        if (!systemEnvId || !uid) continue;
        const key = `${systemEnvId}\u0000${workspaceId}`;
        const uids = groups.get(key) ?? new Set<string>();
        uids.add(uid);
        groups.set(key, uids);
      }
      for (const [key, uids] of [...groups.entries()].sort(([a], [b]) => a.localeCompare(b))) {
        const [systemEnvironmentId, groupedWorkspaceId] = key.split('\u0000');
        const postmanEnvironmentIds = [...uids].sort();
        let response: { success?: unknown; data?: unknown } | null;
        try {
          response = await this.gateway.requestJson<{
            success?: unknown;
            data?: unknown;
          }>({
            service: 'api-catalog',
            method: 'post',
            path: '/api/system-envs/associations',
            body: {
              systemEnvironmentId,
              workspaceEntries: [{ workspaceId: groupedWorkspaceId, postmanEnvironmentIds }]
            },
            fallback: 'none'
          }, { retryTransient: true });
        } catch (error) {
          if (error instanceof HttpError) {
            throw adviseFromHttpError(error, this.adviceContext('system environment association')) ?? error;
          }
          throw error;
        }
        if (!response || response.success !== true) {
          throw new Error('SYSTEM_ENV_ASSOCIATION_INCOMPLETE');
        }
        if (response.data !== undefined) {
          if (!Array.isArray(response.data)) throw new Error('SYSTEM_ENV_ASSOCIATION_INCOMPLETE');
          const seen = new Set(response.data.filter((row): row is Record<string, unknown> => !!row && typeof row === 'object').map((row) => `${row.systemEnvironmentId}\u0000${row.workspaceId}\u0000${row.postmanEnvironmentId}`));
          if (!postmanEnvironmentIds.every((uid) => seen.has(`${systemEnvironmentId}\u0000${groupedWorkspaceId}\u0000${uid}`))) {
            throw new Error('SYSTEM_ENV_ASSOCIATION_INCOMPLETE');
          }
        }
      }
      return;
    }

    const token = this.currentToken();
    const response = await this.fetchImpl(
      `${this.workerBaseUrl}/api/internal/system-envs/associate`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          workspace_id: workspaceId,
          associations: associations.map((entry) => ({
            env_uid: entry.envUid,
            system_env_id: entry.systemEnvId
          }))
        })
      }
    );

    if (!response.ok) {
      const httpErr = await HttpError.fromResponse(response, {
        method: 'POST',
        requestHeaders: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        secretValues: [token],
        url: `${this.workerBaseUrl}/api/internal/system-envs/associate`
      });
      const advised = adviseFromHttpError(
        httpErr,
        this.adviceContext('system environment association')
      );
      throw advised ?? httpErr;
    }
  }

  /**
   * Probe who (if anyone) already owns the global `(repo, path)` filesystem
   * link. Non-fatal: unexpected statuses / network errors yield `unknown` so
   * callers can proceed and rely on reactive POST conflict handling.
   *
   * Bifrost states (FileSystemController.fetchWorkspaceForFileSystem):
   *   - 200 + data null  -> free
   *   - 200 + data       -> linked-visible (workspace payload)
   *   - 403 + error.meta.workspaceId -> linked-invisible
   *   - 200 + error.meta.workspaceId -> linked-invisible (proxy envelope)
   */
  async findWorkspaceForRepo(
    repoUrl: string,
    path = '/'
  ): Promise<WorkspaceForRepoResult> {
    const fsPath = path && path.trim() ? path.trim() : '/';
    const url = `${this.bifrostBaseUrl}/ws/proxy`;
    const payload = {
      service: 'workspaces',
      method: 'GET',
      path: `/workspaces/filesystem?repo=${encodeURIComponent(repoUrl)}&path=${encodeURIComponent(fsPath)}`
    };

    try {
      const response = await this.fetchImpl(url, {
        method: 'POST',
        headers: await this.bifrostHeaders(),
        body: JSON.stringify(payload)
      });

      let parsed: {
        data?: { id?: unknown; name?: unknown } | null;
        error?: { meta?: { workspaceId?: unknown }; name?: unknown };
      } = {};
      try {
        parsed = (await response.json()) as typeof parsed;
      } catch {
        return {
          state: 'unknown',
          reason: this.unknownFilesystemLookupReason(
            repoUrl,
            fsPath,
            `returned non-JSON body (HTTP ${response.status})`
          )
        };
      }

      // Bifrost may surface an invisible owner as a direct 403 or as an outer
      // HTTP 200 proxy envelope. Detect error.meta.workspaceId before free/ok
      // classification so a 200 + null data body is never misread as free.
      const errorMetaWorkspaceId =
        typeof parsed?.error?.meta?.workspaceId === 'string' &&
        parsed.error.meta.workspaceId.trim()
          ? parsed.error.meta.workspaceId.trim()
          : undefined;
      if (errorMetaWorkspaceId) {
        return { state: 'linked-invisible', workspaceId: errorMetaWorkspaceId };
      }

      if (response.ok) {
        if (parsed?.data == null) {
          return { state: 'free' };
        }
        const id =
          typeof parsed.data.id === 'string' ? parsed.data.id.trim() : '';
        if (!id) {
          return {
            state: 'unknown',
            reason: this.unknownFilesystemLookupReason(
              repoUrl,
              fsPath,
              'returned 200 without a workspace id'
            )
          };
        }
        const name =
          typeof parsed.data.name === 'string' && parsed.data.name.trim()
            ? parsed.data.name.trim()
            : undefined;
        return {
          state: 'linked-visible',
          workspace: name ? { id, name } : { id }
        };
      }

      if (response.status === 403) {
        const workspaceId = extractDuplicateWorkspaceId(
          JSON.stringify(parsed)
        );
        if (workspaceId) {
          return { state: 'linked-invisible', workspaceId };
        }
        return {
          state: 'unknown',
          reason: this.unknownFilesystemLookupReason(
            repoUrl,
            fsPath,
            'returned 403 without error.meta.workspaceId'
          )
        };
      }

      return {
        state: 'unknown',
        reason: this.unknownFilesystemLookupReason(
          repoUrl,
          fsPath,
          `returned HTTP ${response.status}`
        )
      };
    } catch (error) {
      const cause = error instanceof Error ? error.message : String(error);
      return {
        state: 'unknown',
        reason: this.unknownFilesystemLookupReason(
          repoUrl,
          fsPath,
          `failed: ${cause}`
        )
      };
    }
  }

  async connectWorkspaceToRepository(
    workspaceId: string,
    repoUrl: string,
    options?: ConnectWorkspaceToRepositoryOptions
  ): Promise<void> {
    const url = `${this.bifrostBaseUrl}/ws/proxy`;
    const payload = {
      service: 'workspaces',
      method: 'POST',
      path: `/workspaces/${workspaceId}/filesystem`,
      body: {
        path: '/',
        repo: repoUrl,
        versionControl: true
      }
    };

    const headers = await this.bifrostHeaders();

    const response = await this.fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload)
    });

    if (!response.ok) {
      // Handle Bifrost duplicate-link errors as idempotent success when the
      // same repo is already connected. Both the legacy ('invalidParamError' +
      // 'already exists') and current ('projectAlreadyConnected') error shapes
      // are treated as expected re-link attempts.
      let consumedBody: string | undefined;
      if (response.status === 400) {
        const body = await response.text();
        consumedBody = body;
        const isDuplicate =
          (body.includes('invalidParamError') && body.includes('already exists')) ||
          body.includes('projectAlreadyConnected');
        if (isDuplicate) {
          // The duplicate error carries the workspace that holds the existing
          // filesystem record (error.meta.workspaceId). Filesystem records are
          // deleted together with their workspace, so a conflicting record
          // means the other workspace still exists. In org-mode teams it is
          // commonly a personal-visibility workspace created by a run that was
          // missing workspace-team-id, which most credentials cannot see.
          // Swallowing that case reports a link that does not exist; fail
          // loudly with whatever identity can be resolved.
          const existingWorkspaceId = extractDuplicateWorkspaceId(body);
          if (existingWorkspaceId && existingWorkspaceId !== workspaceId) {
            if (options?.preflightWasFree) {
              throw new Error(
                `REPOSITORY_LINK_CONFLICT_UNRESOLVED: Preflight found no active owner, but link creation reported workspace ${existingWorkspaceId}. Stop and contact Postman support; do not alter the repository URL.`
              );
            }
            throw new Error(
              await this.describeWorkspaceLinkConflict(existingWorkspaceId, workspaceId, repoUrl)
            );
          }
          return;
        }
      }
      const httpErr = await HttpError.fromResponse(response, {
        method: 'POST',
        requestHeaders: headers,
        secretValues: [this.currentToken()],
        url,
        ...(consumedBody !== undefined ? { responseBody: consumedBody } : {})
      });
      const advised = adviseFromHttpError(
        httpErr,
        this.adviceContext('workspace repository linking')
      );
      throw advised ?? httpErr;
    }
  }

  /**
   * Build the failure message for a duplicate-link conflict. Looks the owning
   * workspace up through the same Bifrost proxy credentials as the connect
   * attempt, so the outcome doubles as a visibility probe: a 403 means the
   * workspace exists for someone else (personal visibility or another
   * sub-team), which is the common org-mode failure shape.
   */
  private async describeWorkspaceLinkConflict(
    existingWorkspaceId: string,
    targetWorkspaceId: string,
    repoUrl: string
  ): Promise<string> {
    const base =
      `Repository ${repoUrl} is already linked to workspace ${existingWorkspaceId}, ` +
      `so Bifrost refused the link to workspace ${targetWorkspaceId}.`;
    let lookupStatus = 0;
    let workspaceName = '';
    try {
      const response = await this.fetchImpl(`${this.bifrostBaseUrl}/ws/proxy`, {
        method: 'POST',
        headers: await this.bifrostHeaders(),
        body: JSON.stringify({
          service: 'workspaces',
          method: 'GET',
          path: `/workspaces/${existingWorkspaceId}`
        })
      });
      lookupStatus = response.status;
      if (response.ok) {
        const parsed = (await response.json()) as {
          data?: { name?: unknown };
          error?: { name?: unknown };
        };
        if (typeof parsed?.data?.name === 'string' && parsed.data.name) {
          workspaceName = parsed.data.name;
        } else if (parsed?.error) {
          // The proxy can wrap upstream errors in a 200 envelope.
          lookupStatus = 403;
        }
      }
    } catch {
      // Network failure during the lookup; fall through to the generic text.
    }

    if (workspaceName) {
      return (
        `${base} That workspace is "${workspaceName}" ` +
        `(${this.webBaseUrl}/workspace/${existingWorkspaceId}). ` +
        `To reuse it, pass workspace-id: ${existingWorkspaceId} or set the ` +
        'POSTMAN_WORKSPACE_ID repository variable to it. To link this workspace ' +
        `instead, disconnect the repository from "${workspaceName}" in Workspace ` +
        'Settings or delete that workspace (deleting a workspace also removes ' +
        'its repository link record), then re-run.'
      );
    }
    if (lookupStatus === 401 || lookupStatus === 403) {
      return (
        `${base} That workspace exists but is invisible to the credentials this ` +
        'action runs with. This usually means an org-mode onboarding run created ' +
        'it without workspace-team-id, leaving it with personal visibility that ' +
        'hides it from teammates, other API keys, and the API Catalog; it may ' +
        'also belong to another sub-team. Ask whoever created it (or a team ' +
        'admin) to disconnect the repository from that workspace or delete it ' +
        '(deleting a workspace also removes its repository link record), then ' +
        're-run.'
      );
    }
    if (lookupStatus === 404) {
      return (
        `${base} That workspace looks recently deleted; its repository link ` +
        'record is removed with it. Re-run, and contact Postman support if the ' +
        'conflict persists.'
      );
    }
    return (
      `${base} Details for that workspace could not be resolved with these ` +
      'credentials. Disconnect the repository from it or delete that workspace ' +
      '(deleting a workspace also removes its repository link record) and ' +
      're-run; if it is invisible to you, ask its creator or a team admin.'
    );
  }

  async createApiKey(name: string): Promise<string> {
    const url = `${this.bifrostBaseUrl}/ws/proxy`;
    const headers = await this.bifrostHeaders();

    const payload = {
      service: 'identity',
      method: 'POST',
      path: '/api/keys',
      body: { apikey: { name, type: 'v2' } }
    };

    const response = await this.fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload)
    });

    if (!response.ok) {
      const httpErr = await HttpError.fromResponse(response, {
        method: 'POST',
        requestHeaders: headers,
        secretValues: [this.currentToken()],
        url
      });
      const advised = adviseFromHttpError(httpErr, this.adviceContext('API key generation'));
      throw advised ?? httpErr;
    }

    const data = await response.json() as { apikey?: { key?: string } };
    if (!data?.apikey?.key) {
      throw new Error(`Failed to extract API key from Bifrost response: ${JSON.stringify(data)}`);
    }

    return data.apikey.key;
  }
}

export function createInternalIntegrationAdapter(
  options: InternalIntegrationAdapterOptions
): InternalIntegrationAdapter {
  if (options.backend !== 'bifrost') {
    const masker =
      options.secretMasker ?? createSecretMasker([options.accessToken]);
    throw new Error(
      masker(`Unsupported integration backend: ${String(options.backend || '')}`)
    );
  }

  return new BifrostInternalIntegrationAdapter(options);
}
