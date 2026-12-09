import * as core from '@actions/core';
import * as exec from '@actions/exec';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import * as path from 'node:path';
import { dump as dumpYaml, load as loadYaml } from 'js-yaml';
import sodium from 'libsodium-wrappers';
// @ts-expect-error postman-collection does not declare this internal registry.
import dynamicVariables from 'postman-collection/lib/superstring/dynamic-variables';

import {
  appendArtifactDigestFileStreaming,
  ArtifactDigestStreamError,
  convertAndSplitAnyCollection,
  convertV2CollectionToV3Collection
} from './postman-v3/converter.js';
import { getCiWorkflowTemplate, renderCiWorkflowTemplate, renderGcWorkflowTemplate } from './lib/ci-workflow-template.js';
import { RepoMutationService, resolveCurrentRef } from './lib/github/repo-mutation.js';
import { detectRepoContext, type GitProvider } from './lib/repo/context.js';
import {
  actionSink,
  createLogger,
  createTelemetryContext,
  parseSecretsResolverProvider,
  resolvePostmanEndpoints,
  secretsResolverEnvironmentKeys,
  type Logger,
  type SecretsResolverProvider
} from '@postman-cs/automation-core';
import { resolveActionVersion } from './action-version.js';
import {
  createInternalIntegrationAdapter,
  type InternalIntegrationAdapter
} from './lib/postman/internal-integration-adapter.js';
import {
  parsePostmanRegion,
  parsePostmanStack,
  resolvePostmanEndpointProfile,
  type PostmanRegion,
  type PostmanStack
} from './lib/postman/base-urls.js';
import {
  getMemoizedSessionIdentity,
  resolveSessionIdentity,
  runCredentialPreflight,
  type PreflightMode
} from './lib/postman/credential-identity.js';
import {
  assertUniqueEnvironmentFileNames,
  environmentFileName,
  environmentManifestRef,
  legacyEnvironmentManifestRef,
  serializeEnvironmentYaml
} from './lib/postman/environment-yaml.js';
import { AccessTokenGatewayClient, HttpError, retry } from '@postman-cs/automation-core';
import { postmanRepoSyncActionContract } from './contracts.js';
import { PostmanAssetsClient } from './lib/postman/postman-assets-client.js';
import {
  MockContractError,
  PostmanGatewayAssetsClient,
  requireMockVisibility,
  type MockRecord,
  type RequestedMockVisibility,
  PRIVATE_MOCK_AUTH_VARIABLE
} from './lib/postman/postman-gateway-assets-client.js';
import {
  applyPrivateMockArtifactNodeCleanup,
  applyPrivateMockExportCleanup,
  isPrivateMockLegacyExportCleanupEnabled,
  verifyPrivateMockRootHook
} from './lib/postman/private-mock-export-cleanup.js';
import {
  isManagedPrivateMockAuthRootHook,
  PRIVATE_MOCK_AUTH_ROOT_SCRIPT,
  PRIVATE_MOCK_AUTH_ROOT_TYPE
} from './lib/postman/private-mock-auth-script.js';
import { AccessTokenProvider, mintAccessTokenIfNeeded } from './lib/postman/token-provider.js';
import { defaultPostmanAppVersionProvider } from './lib/postman/app-version.js';
import {
  createMutableSecretMasker,
  createSecretMasker,
  type SecretMasker
} from './lib/secrets.js';
import { validateCertMaterial } from './lib/ssl-validation.js';
import {
  BRANCH_DECISION_ENV,
  channelAssetName,
  parseChannelRules,
  previewAssetName,
  parseAssetMarker,
  resolveBranchIdentity,
  buildBranchSlug,
  resolveEffectiveBranchDecision,
  serializeBranchDecision,
  type AssetMarker,
  type BranchDecision,
  type BranchStrategy
} from './lib/repo/branch-decision.js';
import { activateWorkingDirectory } from './lib/working-directory.js';

type EnvironmentValues = {
  key: string;
  value: string;
  type: 'default' | 'secret';
  enabled?: boolean;
}[];

type Status = 'success' | 'skipped' | 'failed';
export type CiRunnerOs = 'linux' | 'windows';

export interface ResolvedInputs {
  workingDirectory?: string;
  projectName: string;
  workspaceId: string;
  baselineCollectionId: string;
  smokeCollectionId: string;
  contractCollectionId: string;
  onboardingScope: 'full' | 'spec-only';
  /** Optional digest-bound prebuilt collection manifest JSON from bootstrap. */
  prebuiltCollectionsJson?: string;
  collectionSyncMode: 'refresh' | 'version';
  specSyncMode: 'update' | 'version';
  releaseLabel?: string;
  environments: string[];
  /** Complete desired values for rich entries in environments-json, keyed by slug. */
  environmentDefinitions?: Record<string, EnvironmentValues>;
  repoUrl: string;
  integrationBackend: string;
  workspaceLinkEnabled: boolean;
  environmentSyncEnabled: boolean;
  systemEnvMap: Record<string, string>;
  environmentUids: Record<string, string>;
  envRuntimeUrls: Record<string, string>;
  artifactDir: string;
  repoWriteMode: 'none' | 'commit-only' | 'commit-and-push';
  currentRef: string;
  githubHeadRef: string;
  githubRefName: string;
  committerName: string;
  committerEmail: string;
  postmanApiKey: string;
  postmanAccessToken: string;
  credentialPreflight: PreflightMode;
  branchStrategy: BranchStrategy;
  canonicalBranch?: string;
  channels?: string;
  /** Sliding preview TTL in days (plan §6.5 rule 3). Default 30. */
  previewTtlDays: number;
  adoToken: string;
  githubToken: string;
  ghFallbackToken: string;
  provider: GitProvider;
  ciWorkflowBase64: string;
  generateCiWorkflow: boolean;
  generateCiWorkflowDefaulted?: boolean;
  ciRunnerOs?: CiRunnerOs;
  monitorType: string;
  ciWorkflowPath: string;
  orgMode: boolean;
  monitorId: string;
  mockUrl: string;
  mockVisibility: RequestedMockVisibility;
  mockEnvironmentEnabled: boolean;
  monitorCron: string;
  sslClientCert: string;
  sslClientKey: string;
  sslClientPassphrase: string;
  sslExtraCaCerts: string;
  specId: string;
  specContentChanged?: boolean;
  specPath: string;
  teamId: string;
  repository: string;
  postmanRegion: PostmanRegion;
  postmanStack: PostmanStack;
  postmanApiBase: string;
  postmanBifrostBase: string;
  postmanFallbackBase: string;
  postmanWorkerBase?: string;
  postmanCliInstallUrl: string;
  postmanCliWindowsInstallUrl?: string;
  postmanIapubBase: string;
  postmanWebBase?: string;
  /** Cloud secret store the generated environments seed credential slots for. */
  secretsResolverProvider: SecretsResolverProvider;
}

interface RepoSyncOutputs {
  'integration-backend': string;
  'resolved-current-ref': string;
  'workspace-link-status': Status;
  'environment-sync-status': Status;
  'environment-uids-json': string;
  'mock-url': string;
  'mock-visibility': string;
  'mock-auth-required': string;
  'mock-environment-uid': string;
  'mock-environment-status': Status;
  'monitor-id': string;
  'repo-sync-summary-json': string;
  'commit-sha': string;
  'sync-status': string;
  'branch-decision': string;
  'spec-version-tag': string;
  'spec-version-url': string;
}

interface CoreLike {
  getInput(name: string, options?: { required?: boolean }): string;
  info(message: string): void;
  /** Optional: GitHub Actions surfaces this in the job summary. Test doubles and the CLI reporter may omit it. */
  notice?(message: string): void;
  setFailed(message: string): void;
  setOutput(name: string, value: string): void;
  setSecret(secret: string): void;
  warning(message: string): void;
}

export interface ExecLike {
  getExecOutput(
    commandLine: string,
    args?: string[],
    options?: Parameters<typeof exec.getExecOutput>[2]
  ): ReturnType<typeof exec.getExecOutput>;
}

export interface RepoSyncDependencies {
  teamId?: string;
  core: Pick<CoreLike, 'info' | 'setOutput' | 'warning' | 'notice'>;
  /**
   * Structured diagnostics. Injected by tests; otherwise built over `core` when
   * the run starts. Each long-running stage runs inside a phase on this logger,
   * so a failed run names the operation that was in flight.
   */
  logger?: Logger;
  postman: Pick<
    PostmanGatewayAssetsClient,
    | 'createEnvironment'
    | 'createMock'
    | 'createMonitor'
    | 'getCollection'
    | 'getEnvironment'
    | 'updateEnvironment'
    | 'listMonitors'
    | 'listMocks'
    | 'monitorExists'
    | 'mockExists'
    | 'findEnvironmentByName'
    | 'findMonitorByCollection'
    | 'findMockByCollection'
    | 'runMonitor'
    | 'listEnvironments'
    | 'deleteEnvironment'
    | 'deleteMock'
    | 'deleteMonitor'
  > & Partial<Pick<PostmanGatewayAssetsClient, 'rebindMonitorByName' | 'configurePrivateMockRuntimeAuth' | 'deleteCollection' | 'listCollections' | 'listSpecifications' | 'getSpecContent' | 'listSpecCollections' | 'deleteSpec' | 'tagSpecVersion' | 'listSpecVersionTags'>>;
  github?: {
    getRepositoryVariable(name: string): Promise<string>;
    setRepositoryVariable(name: string, value: string): Promise<void>;
  };
  internalIntegration?: Pick<
    InternalIntegrationAdapter,
    | 'associateSystemEnvironments'
    | 'connectWorkspaceToRepository'
    | 'findWorkspaceForRepo'
  >;
  repoMutation?: RepoMutationService;
  /** Optional secret masker; production wiring supplies the mutable masker from createRepoSyncDependencies. Direct tests may omit it. */
  secretMasker?: SecretMasker;
}

/**
 * Optional immutable context resolved by an entrypoint before execution. Direct
 * callers may omit it and retain local branch-decision resolution.
 */
export interface RepoSyncExecutionContext {
  branchDecision?: Readonly<BranchDecision>;
}

const identitySecretMasker: SecretMasker = (input) => input;

function resolveRepoSyncMasker(dependencies: RepoSyncDependencies): SecretMasker {
  return dependencies.secretMasker ?? identitySecretMasker;
}

/**
 * The run's logger: the injected one when a caller supplied it, otherwise one
 * built over the core facade this run already holds. Building it in one place
 * keeps a single scrubbing scope for the whole run.
 */
function resolveRepoSyncLogger(dependencies: RepoSyncDependencies): Logger {
  return (
    dependencies.logger ??
    createLogger({
      sink: actionSink(dependencies.core),
      fields: {
        action: 'postman-repo-sync-action',
        action_version: resolveActionVersion()
      }
    })
  );
}

function causeText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function normalizeMockUrl(value: string, source: string): string {
  let url: URL;
  try {
    url = new URL(String(value || '').trim());
  } catch {
    throw new MockContractError(
      `EXPLICIT_MOCK_URL_INVALID: ${source} is not a valid absolute URL`
    );
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new MockContractError(
      `EXPLICIT_MOCK_URL_INVALID: ${source} must be an HTTPS URL without credentials, query parameters, or a fragment`
    );
  }
  url.pathname = url.pathname.replace(/\/+$/g, '') || '/';
  return url.toString();
}

function resolveExplicitMock(
  mocks: MockRecord[],
  explicitUrl: string,
  collectionUid: string,
  environmentUid: string,
  requestedVisibility: RequestedMockVisibility
): MockRecord {
  const normalized = normalizeMockUrl(explicitUrl, 'mock-url');
  const matches = mocks.filter(
    (mock) => normalizeMockUrl(mock.mockUrl, `mock ${mock.uid} URL`) === normalized
  );
  if (matches.length === 0) {
    throw new MockContractError(
      `EXPLICIT_MOCK_URL_NOT_FOUND: mock-url was not found in the resolved workspace mock inventory`
    );
  }
  if (matches.length > 1) {
    throw new MockContractError(
      `EXPLICIT_MOCK_URL_AMBIGUOUS: mock-url matched multiple workspace mocks (${matches.map((mock) => mock.uid).join(', ')})`
    );
  }
  const match = matches[0];
  if (match.collection !== collectionUid) {
    throw new MockContractError(
      `EXPLICIT_MOCK_IDENTITY_MISMATCH: Mock ${match.uid} references collection ${match.collection || '(none)'}, expected ${collectionUid}`
    );
  }
  if (match.environment !== environmentUid) {
    throw new MockContractError(
      `EXPLICIT_MOCK_IDENTITY_MISMATCH: Mock ${match.uid} references environment ${match.environment || '(none)'}, expected ${environmentUid}`
    );
  }
  return requireMockVisibility(match, requestedVisibility);
}

function shouldRetryMockCreate(error: unknown): boolean {
  if (error instanceof MockContractError) return false;
  if (error instanceof HttpError) {
    return error.status === 408 || error.status === 429 || error.status >= 500;
  }
  if (error instanceof Error && error.message.startsWith('Multiple mocks match ')) {
    return false;
  }
  return true;
}

/**
 * Collapse CR/LF and other line-breaking sequences for CI log safety.
 * Display-only: callers must not feed this into API/control-flow values.
 */
function toOneLineDisplay(value: string): string {
  return String(value ?? '')
    .replace(/[\r\n\u0085\u2028\u2029\v\f]+/g, ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

/**
 * One-line orchestration diagnostic: operation + concrete entity + masked cause + remediation.
 * Masks first, then normalizes line breaks in every interpolated field.
 */
function formatOrchestrationIssue(params: {
  operation: string;
  entity: string;
  cause: unknown;
  remediation: string;
  mask: SecretMasker;
  detail?: string;
}): string {
  const operation = toOneLineDisplay(params.mask(params.operation));
  const entity = toOneLineDisplay(params.mask(params.entity));
  const maskedCause = toOneLineDisplay(params.mask(causeText(params.cause)));
  const detail = toOneLineDisplay(params.mask(params.detail ?? ''));
  const remediation = toOneLineDisplay(params.mask(params.remediation));

  const body = `${operation} failed for ${entity}: ${maskedCause}${detail}`.replace(/[.]+$/u, '');
  return toOneLineDisplay(`${body}. ${remediation}`);
}

export interface RepoSyncDependencyFactories {
  core: Pick<CoreLike, 'info' | 'setOutput' | 'warning' | 'setSecret'>;
  exec: ExecLike;
}

function parseBooleanInput(value: string, defaultValue: boolean): boolean {
  const normalized = String(value || '').trim().toLowerCase();
  if (!normalized) return defaultValue;
  if (['true', '1', 'yes', 'on'].includes(normalized)) return true;
  if (['false', '0', 'no', 'off'].includes(normalized)) return false;
  return defaultValue;
}

function parseOnboardingScope(value: string): 'full' | 'spec-only' {
  const normalized = String(value || '').trim().toLowerCase();
  if (!normalized) return 'full';
  if (normalized === 'full' || normalized === 'spec-only') return normalized;
  throw new Error(`onboarding-scope must be either full or spec-only; received "${value}"`);
}

function normalizeInputValue(value: string | undefined): string {
  return String(value ?? '').trim();
}

export function getInput(
  name: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  const normalizedName = `INPUT_${name.replace(/-/g, '_').toUpperCase()}`;
  const runnerName = `INPUT_${name.replace(/ /g, '_').toUpperCase()}`;
  const normalizedRaw = env[normalizedName];
  const runnerRaw = runnerName === normalizedName ? undefined : env[runnerName];
  const hasNormalized = normalizedRaw !== undefined;
  const hasRunner = runnerRaw !== undefined;
  const normalizedValue = normalizeInputValue(normalizedRaw);
  const runnerValue = normalizeInputValue(runnerRaw);

  if (hasNormalized && hasRunner) {
    if (normalizedValue && runnerValue && normalizedValue !== runnerValue) {
      throw new Error(
        `Conflicting values for ${name}: ${normalizedName}=${JSON.stringify(normalizedValue)} vs ${runnerName}=${JSON.stringify(runnerValue)}`
      );
    }
  }

  return normalizedValue || runnerValue;
}

export function hasInput(name: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const normalizedName = `INPUT_${name.replace(/-/g, '_').toUpperCase()}`;
  const runnerName = `INPUT_${name.replace(/ /g, '_').toUpperCase()}`;
  return (
    env[normalizedName] !== undefined ||
    (runnerName !== normalizedName && env[runnerName] !== undefined)
  );
}

function parseJsonMap(raw: string): Record<string, string> {
  if (!raw.trim()) return {};
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Expected JSON object');
  }
  return Object.fromEntries(
    Object.entries(parsed as Record<string, unknown>).map(([key, value]) => [
      String(key),
      String(value ?? '')
    ])
  );
}

function parseEnvironmentInputs(raw: string): {
  environments: string[];
  definitions: Record<string, EnvironmentValues>;
} {
  if (!raw.trim()) return { environments: [], definitions: Object.create(null) };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new Error('environments-json must contain valid JSON');
  }
  if (!Array.isArray(parsed)) {
    throw new Error('environments-json must be a JSON array');
  }

  const environments: string[] = [];
  const definitions: Record<string, EnvironmentValues> = Object.create(null);
  const seen = new Map<string, boolean>();

  parsed.forEach((entry, environmentIndex) => {
    const label = `environments-json[${environmentIndex}]`;
    let slug: string;
    let rich = false;

    if (typeof entry === 'string') {
      slug = entry;
    } else {
      if (!isPlainObject(entry)) {
        throw new Error(`${label} must be a slug string or an environment definition`);
      }
      const unknownFields = Object.keys(entry).filter((key) => key !== 'slug' && key !== 'values');
      if (unknownFields.length > 0) {
        throw new Error(`${label} contains unsupported field "${unknownFields[0]}"`);
      }
      if (typeof entry.slug !== 'string' || !Array.isArray(entry.values)) {
        throw new Error(`${label} must contain a string slug and a values array`);
      }

      slug = entry.slug;
      rich = true;
      const keys = new Set<string>();
      definitions[slug] = entry.values.map((value, valueIndex) => {
        const valueLabel = `${label}.values[${valueIndex}]`;
        if (!isPlainObject(value)) {
          throw new Error(`${valueLabel} must be an object`);
        }
        const unknownValueFields = Object.keys(value).filter(
          (key) => !['key', 'value', 'type', 'enabled'].includes(key)
        );
        if (unknownValueFields.length > 0) {
          throw new Error(`${valueLabel} contains unsupported field "${unknownValueFields[0]}"`);
        }
        if (typeof value.key !== 'string' || !value.key.trim() || value.key !== value.key.trim()) {
          throw new Error(`${valueLabel}.key must be a non-empty string without surrounding whitespace`);
        }
        if (value.key === 'x-pm-onboarding') {
          throw new Error(`${valueLabel}.key is reserved by repo-sync`);
        }
        if (keys.has(value.key)) {
          throw new Error(`${label} contains duplicate variable key "${value.key}"`);
        }
        keys.add(value.key);
        if (value.value !== undefined && typeof value.value !== 'string') {
          throw new Error(`${valueLabel}.value must be a string when provided`);
        }
        if (value.type !== undefined && value.type !== 'default' && value.type !== 'secret') {
          throw new Error(`${valueLabel}.type must be "default" or "secret"`);
        }
        if (value.enabled !== undefined && typeof value.enabled !== 'boolean') {
          throw new Error(`${valueLabel}.enabled must be a boolean when provided`);
        }
        const type = value.type ?? 'default';
        const normalizedValue = value.value ?? '';
        if (type === 'secret' && normalizedValue) {
          throw new Error(`${valueLabel} cannot contain a populated secret value; inject it at runtime`);
        }
        return { key: value.key, value: normalizedValue, type, enabled: value.enabled ?? true };
      });
    }

    if (rich && !/^[A-Za-z0-9]+(?:[._-][A-Za-z0-9]+)*$/.test(slug)) {
      throw new Error(`${label} rich slug must use only letters, numbers, dots, hyphens, or underscores`);
    }
    if (rich && Object.prototype.hasOwnProperty.call(Object.prototype, slug)) {
      throw new Error(`${label} rich slug conflicts with a reserved object property`);
    }
    if (rich && /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(slug)) {
      throw new Error(`${label} rich slug conflicts with a Windows device name`);
    }
    if (!rich && !slug.trim()) {
      throw new Error(`${label} slug must be a non-empty string`);
    }
    const priorWasRich = seen.get(slug);
    if (priorWasRich !== undefined && (rich || priorWasRich)) {
      throw new Error(`environments-json contains duplicate slug "${slug}"`);
    }
    if (priorWasRich === undefined) seen.set(slug, rich);
    environments.push(slug);
  });

  return { environments, definitions };
}

function normalizeProgrammaticEnvironmentDefinitions(inputs: ResolvedInputs): ResolvedInputs {
  const definitions = inputs.environmentDefinitions;
  if (!definitions) return inputs;
  const prototype = Object.getPrototypeOf(definitions);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new Error('environmentDefinitions must be a plain object');
  }

  const entries = inputs.environments.map((slug) =>
    Object.prototype.hasOwnProperty.call(definitions, slug)
      ? { slug, values: definitions[slug] }
      : slug
  );
  let raw: string;
  try {
    raw = JSON.stringify(entries);
  } catch {
    throw new Error('environmentDefinitions must contain JSON-serializable values');
  }
  const parsed = parseEnvironmentInputs(raw);
  return { ...inputs, environments: parsed.environments, environmentDefinitions: parsed.definitions };
}

function readInput(
  actionCore: Pick<CoreLike, 'getInput'>,
  name: string,
  required = false
): string {
  return actionCore.getInput(name, { required }).trim();
}

function normalizeRepoWriteMode(value: string): 'none' | 'commit-only' | 'commit-and-push' {
  if (value === 'none' || value === 'commit-only' || value === 'commit-and-push') {
    return value;
  }
  throw new Error(
    `Unsupported repo-write-mode "${value}". Allowed values: none, commit-only, commit-and-push`
  );
}

function normalizeCollectionSyncMode(value: string): 'refresh' | 'version' {
  if (value === 'refresh' || value === 'version') {
    return value;
  }
  return 'refresh';
}

function normalizeSpecSyncMode(value: string): 'update' | 'version' {
  if (value === 'update' || value === 'version') {
    return value;
  }
  return 'update';
}

function parseCredentialPreflight(value: string | undefined): PreflightMode {
  const definition = postmanRepoSyncActionContract.inputs['credential-preflight'];
  const allowed = definition.allowedValues ?? [];
  const normalized = String(value || '').trim() || (definition.default ?? 'warn');
  if (allowed.includes(normalized)) {
    return normalized as PreflightMode;
  }
  throw new Error(
    `Unsupported credential-preflight "${normalized}". Supported values: ${allowed.join(', ')}`
  );
}

function parseMockVisibility(value: string | undefined): RequestedMockVisibility {
  const definition = postmanRepoSyncActionContract.inputs['mock-visibility'];
  const allowed = definition.allowedValues ?? [];
  const normalized = String(value || '').trim() || (definition.default ?? 'private');
  if (allowed.includes(normalized)) return normalized as RequestedMockVisibility;
  throw new Error(
    `Unsupported mock-visibility "${normalized}". Supported values: ${allowed.join(', ')}`
  );
}

function parseBranchStrategy(value: string | undefined): BranchStrategy {
  const definition = postmanRepoSyncActionContract.inputs['branch-strategy'];
  const allowed = definition.allowedValues ?? [];
  const normalized = String(value || '').trim() || (definition.default ?? 'legacy');
  if (allowed.includes(normalized)) {
    return normalized as BranchStrategy;
  }
  throw new Error(
    `Unsupported branch-strategy "${normalized}". Supported values: ${allowed.join(', ')}`
  );
}

function parseCiRunnerOs(value: string | undefined): CiRunnerOs {
  const definition = postmanRepoSyncActionContract.inputs['ci-runner-os'];
  const allowed = definition.allowedValues ?? [];
  const normalized = String(value || '').trim() || (definition.default ?? 'linux');
  if (allowed.includes(normalized)) {
    return normalized as CiRunnerOs;
  }
  throw new Error(
    `Unsupported ci-runner-os "${normalized}". Supported values: ${allowed.join(', ')}`
  );
}

function normalizeReleaseLabel(value: string): string {
  const cleaned = normalizeInputValue(value)
    .replace(/^refs\/heads\//, '')
    .replace(/^refs\/tags\//, '')
    .replace(/\s+/g, '-')
    .replace(/[^A-Za-z0-9._-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[._-]+|[._-]+$/g, '');
  return cleaned;
}

function deriveReleaseLabel(
  inputs: Pick<
    ResolvedInputs,
    'currentRef' | 'githubHeadRef' | 'githubRefName' | 'releaseLabel'
  >
): string {
  const explicit = normalizeReleaseLabel(inputs.releaseLabel || '');
  if (explicit) {
    return explicit;
  }
  return normalizeReleaseLabel(resolveCurrentRef({
    currentRef: inputs.currentRef,
    githubHeadRef: inputs.githubHeadRef,
    githubRefName: inputs.githubRefName,
    repoWriteMode: 'commit-and-push'
  }));
}

function createAssetProjectName(
  inputs: Pick<ResolvedInputs, 'projectName' | 'collectionSyncMode' | 'specSyncMode'>,
  releaseLabel: string
): string {
  if ((inputs.collectionSyncMode === 'version' || inputs.specSyncMode === 'version') && releaseLabel) {
    return `${inputs.projectName} ${releaseLabel}`;
  }
  return inputs.projectName;
}

export function resolveInputs(env: NodeJS.ProcessEnv = process.env): ResolvedInputs {
  const repoContext = detectRepoContext(
    {
      repoUrl: getInput('repo-url', env),
      gitProvider: getInput('git-provider', env)
    },
    env
  );

  const parsedEnvironments = parseEnvironmentInputs(getInput('environments-json', env) || '["prod"]');
  const secretsResolverProvider = parseSecretsResolverProvider(getInput('secrets-resolver', env));
  const systemEnvMap = parseJsonMap(getInput('system-env-map-json', env) || '{}');
  const environmentUids = parseJsonMap(getInput('environment-uids-json', env) || '{}');
  const envRuntimeUrls = parseJsonMap(getInput('env-runtime-urls-json', env) || '{}');
  const postmanRegion = parsePostmanRegion(getInput('postman-region', env));
  const postmanStack = parsePostmanStack(getInput('postman-stack', env));
  const endpointProfile = resolvePostmanEndpointProfile(postmanStack, postmanRegion, env);
  const workingDirectory = getInput('working-directory', env);
  const generateCiWorkflowInput = getInput('generate-ci-workflow', env);
  let generateCiWorkflow = parseBooleanInput(generateCiWorkflowInput, true);
  let generateCiWorkflowDefaulted = false;
  if (workingDirectory) {
    if (!generateCiWorkflowInput) {
      generateCiWorkflow = false;
      generateCiWorkflowDefaulted = true;
    } else if (generateCiWorkflow) {
      throw new Error(
        'generate-ci-workflow=true is not supported with working-directory because GitHub ignores nested workflow files. Set generate-ci-workflow=false and use the monorepo dispatcher guide.'
      );
    }
  }

  return {
    workingDirectory,
    projectName: getInput('project-name', env),
    workspaceId: getInput('workspace-id', env),
    baselineCollectionId: getInput('baseline-collection-id', env),
    smokeCollectionId: getInput('smoke-collection-id', env),
    contractCollectionId: getInput('contract-collection-id', env),
    onboardingScope: parseOnboardingScope(getInput('onboarding-scope', env)),
    prebuiltCollectionsJson: getInput('prebuilt-collections-json', env),
    specId: getInput('spec-id', env),
    specContentChanged: parseBooleanInput(getInput('spec-content-changed', env), true),
    specPath: getInput('spec-path', env),
    collectionSyncMode: normalizeCollectionSyncMode(getInput('collection-sync-mode', env) || 'refresh'),
    secretsResolverProvider,
    specSyncMode: normalizeSpecSyncMode(getInput('spec-sync-mode', env) || 'update'),
    releaseLabel: normalizeReleaseLabel(getInput('release-label', env)) || undefined,
    environments: parsedEnvironments.environments.length > 0 ? parsedEnvironments.environments : ['prod'],
    environmentDefinitions: parsedEnvironments.definitions,
    repoUrl: repoContext.repoUrl || '',
    integrationBackend: getInput('integration-backend', env) || 'bifrost',
    workspaceLinkEnabled: parseBooleanInput(getInput('workspace-link-enabled', env), true),
    environmentSyncEnabled: parseBooleanInput(getInput('environment-sync-enabled', env), true),
    systemEnvMap,
    environmentUids,
    envRuntimeUrls,
    artifactDir: getInput('artifact-dir', env) || 'postman',
    repoWriteMode: hasInput('repo-write-mode', env)
      ? normalizeRepoWriteMode(getInput('repo-write-mode', env))
      : 'commit-and-push',
    currentRef:
      getInput('current-ref', env) ||
      normalizeInputValue(env.GITHUB_REF) ||
      normalizeInputValue(env.BUILD_SOURCEBRANCH),
    githubHeadRef:
      getInput('github-head-ref', env) ||
      normalizeInputValue(env.GITHUB_HEAD_REF) ||
      normalizeInputValue(env.SYSTEM_PULLREQUEST_SOURCEBRANCH),
    githubRefName:
      getInput('github-ref-name', env) ||
      normalizeInputValue(env.GITHUB_REF_NAME) ||
      normalizeInputValue(repoContext.ref),
    committerName: getInput('committer-name', env) || 'Postman',
    committerEmail: getInput('committer-email', env) || 'support@postman.com',
    postmanApiKey: getInput('postman-api-key', env) || normalizeInputValue(env.POSTMAN_API_KEY),
    postmanAccessToken:
      getInput('postman-access-token', env) || normalizeInputValue(env.POSTMAN_ACCESS_TOKEN),
    credentialPreflight: parseCredentialPreflight(getInput('credential-preflight', env)),
    branchStrategy: parseBranchStrategy(getInput('branch-strategy', env)),
    canonicalBranch: getInput('canonical-branch', env) || undefined,
    channels: getInput('channels', env) || undefined,
    previewTtlDays: Math.max(1, Number.parseInt(getInput('preview-ttl', env) || '30', 10) || 30),
    adoToken: getInput('ado-token', env) || normalizeInputValue(env.SYSTEM_ACCESSTOKEN),
    githubToken: getInput('github-token', env),
    ghFallbackToken: getInput('gh-fallback-token', env),
    provider: repoContext.provider,
    ciWorkflowBase64: getInput('ci-workflow-base64', env),
    generateCiWorkflow,
    generateCiWorkflowDefaulted,
    ciRunnerOs: parseCiRunnerOs(getInput('ci-runner-os', env)),
    monitorType: getInput('monitor-type', env) || 'cloud',
    ciWorkflowPath:
      getInput('ci-workflow-path', env) ||
      (repoContext.provider === 'azure-devops' ? 'azure-pipelines.yml' : '.github/workflows/ci.yml'),
    orgMode: parseBooleanInput(getInput('org-mode', env), false),
    monitorId: getInput('monitor-id', env),
    mockUrl: getInput('mock-url', env),
    mockVisibility: parseMockVisibility(getInput('mock-visibility', env)),
    mockEnvironmentEnabled: parseBooleanInput(getInput('mock-environment-enabled', env), false),
    monitorCron: getInput('monitor-cron', env),
    sslClientCert: getInput('ssl-client-cert', env),
    sslClientKey: getInput('ssl-client-key', env),
    sslClientPassphrase: getInput('ssl-client-passphrase', env),
    sslExtraCaCerts: getInput('ssl-extra-ca-certs', env),
    teamId: getInput('team-id', env) || normalizeInputValue(env.POSTMAN_TEAM_ID),
    repository:
      getInput('repository', env) ||
      normalizeInputValue(env.GITHUB_REPOSITORY) ||
      normalizeInputValue(repoContext.repoSlug),
    postmanRegion,
    postmanStack,
    postmanApiBase: endpointProfile.apiBaseUrl,
    postmanBifrostBase: endpointProfile.bifrostBaseUrl,
    postmanFallbackBase: endpointProfile.fallbackBaseUrl,
    postmanWorkerBase: endpointProfile.workerBaseUrl,
    postmanCliInstallUrl: endpointProfile.cliInstallUrl,
    postmanCliWindowsInstallUrl: endpointProfile.cliWindowsInstallUrl,
    postmanIapubBase: endpointProfile.iapubBaseUrl,
    postmanWebBase: resolvePostmanEndpoints(postmanStack, postmanRegion).webBaseUrl
  };
}

function resolveWebBaseUrl(
  inputs: Pick<ResolvedInputs, 'postmanWebBase' | 'postmanStack' | 'postmanRegion'>
): string {
  const configured = String(inputs.postmanWebBase || '').trim();
  const base =
    configured ||
    resolvePostmanEndpoints(inputs.postmanStack ?? 'prod', inputs.postmanRegion ?? 'us').webBaseUrl;
  return base.replace(/\/+$/, '');
}

/**
 * Machine-identity marker for preview/channel asset sets (plan §6.2 dual-channel;
 * fields feed the §6.5 retention machine). Stored as an environment value with
 * key `x-pm-onboarding` — the discovery channel the GC sweep reads. Sliding
 * TTL: lastSyncedAt/expiresAt refresh on every successful upsert.
 */
export function buildBranchAssetMarker(
  decision: BranchDecision,
  inputs: Pick<ResolvedInputs, 'repoUrl' | 'repository' | 'previewTtlDays'>,
  now: Date = new Date()
): AssetMarker | undefined {
  if (decision.tier !== 'preview' && decision.tier !== 'channel') {
    return undefined;
  }
  const rawBranch = decision.identity.headBranch;
  const repo = inputs.repoUrl || inputs.repository;
  if (!rawBranch || !repo) {
    return undefined;
  }
  const ttlMs = inputs.previewTtlDays * 24 * 60 * 60 * 1000;
  return {
    repo,
    rawBranch,
    sanitizedBranch: buildBranchSlug(rawBranch).suffix,
    role: decision.tier,
    ...(decision.tier === 'channel' && decision.channel ? { channelCode: decision.channel.code } : {}),
    headSha: decision.identity.headSha,
    createdAt: now.toISOString(),
    lastSyncedAt: now.toISOString(),
    ...(decision.tier === 'preview' ? { expiresAt: new Date(now.getTime() + ttlMs).toISOString() } : {})
  };
}

/** Reject canonical collection IDs on standalone preview/channel runs. */
export function assertBranchAssetIds(
  inputs: Pick<ResolvedInputs, 'baselineCollectionId' | 'smokeCollectionId' | 'contractCollectionId'>,
  decision: BranchDecision,
  branchOwnedIds = process.env.POSTMAN_BRANCH_ASSET_IDS === 'owned'
): void {
  if (decision.tier === 'legacy' || decision.tier === 'canonical' || branchOwnedIds) return;
  const provided = [
    ['baseline-collection-id', inputs.baselineCollectionId],
    ['smoke-collection-id', inputs.smokeCollectionId],
    ['contract-collection-id', inputs.contractCollectionId]
  ].filter(([, value]) => Boolean(value));
  if (provided.length > 0) {
    throw new Error(
      `CONTRACT_BRANCH_CANONICAL_WRITE: a ${decision.tier} repo-sync run cannot accept explicit collection IDs (${provided.map(([name]) => name).join(', ')}). ` +
      'Run bootstrap in the same branch-aware pipeline so it can produce branch-owned IDs.'
    );
  }
}

/**
 * Credential-slot keys every supported provider can seed. Used to decide which
 * pre-existing environment values are worth carrying across a refresh; anything
 * else (baseUrl, CI, markers) is rebuilt from scratch each run.
 */
const CREDENTIAL_SLOT_PREFIXES = ['AWS_', 'AZURE_', 'GCP_'] as const;

function isCredentialSlotKey(key: unknown): boolean {
  return typeof key === 'string' && CREDENTIAL_SLOT_PREFIXES.some((prefix) => key.startsWith(prefix));
}

function buildEnvironmentValues(
  envName: string,
  baseUrl: string,
  options: {
    privateMockAuth?: boolean;
    secretsResolverProvider?: SecretsResolverProvider;
    /**
     * Credential slots the environment already carried. A collection onboarded
     * before provider scoping can still reference {{AWS_REGION}} and friends,
     * and updateEnvironment REPLACES the whole value array — so dropping them
     * here breaks that collection at runtime. Refresh passes the prior values;
     * fresh creates omit this and stay clean.
     */
    preservedCredentialValues?: EnvironmentValues;
  } = {}
): EnvironmentValues {
  const seeded = secretsResolverEnvironmentKeys(options.secretsResolverProvider ?? 'none').map((entry) => ({
    key: entry.key,
    value:
      entry.key.endsWith('_SECRET_NAME') && !entry.secret
        ? `api-credentials-${envName}`
        : (entry.defaultValue ?? ''),
    type: (entry.secret ? 'secret' : 'default') as 'secret' | 'default'
  }));
  // The selected provider always wins; preserved slots only fill gaps it left.
  const seededKeys = new Set(seeded.map((entry) => entry.key));
  const preserved = (options.preservedCredentialValues ?? []).filter(
    (entry) => isCredentialSlotKey(entry.key) && !seededKeys.has(entry.key)
  );

  return [
    { key: 'baseUrl', value: baseUrl, type: 'default' },
    // A private mock refuses anonymous calls, so the manual-validation environment
    // carries a named, empty, secret-typed slot for the caller's own key. Repo-sync
    // never writes a value here; the developer pastes one in the Postman app.
    ...(options.privateMockAuth
      ? [{ key: PRIVATE_MOCK_AUTH_VARIABLE, value: '', type: 'secret' as const }]
      : []),
    { key: 'CI', value: 'false', type: 'default' },
    { key: 'RESPONSE_TIME_THRESHOLD', value: '2000', type: 'default' },
    // Provider-scoped credential slots. `none` (the default) seeds nothing, so a
    // consumer that does not use a cloud secret store gets a clean environment
    // instead of four dead AWS variables.
    ...seeded,
    ...preserved
  ];
}

type CloudResourceMap = Record<string, string>;

const LEGACY_BASELINE_COLLECTION_PREFIX = '[Baseline]';

type PostmanResourcesState = {
  /** State schema version. Absent = v1 (legacy). v2 is canonical-only. */
  version?: number;
  workspace?: {
    id?: string;
  };
  localResources?: Record<string, string[]>;
  cloudResources?: {
    collections?: CloudResourceMap;
    environments?: CloudResourceMap;
    specs?: CloudResourceMap;
  };
  canonical?: {
    collections?: CloudResourceMap;
    environments?: CloudResourceMap;
    specs?: CloudResourceMap;
  };
} & Record<string, unknown>;

const RESOURCES_STATE_VERSION = 2;
const SUPPORTED_STATE_VERSIONS = new Set([1, RESOURCES_STATE_VERSION]);

/** Contract violation raised when tracked state exists but cannot be trusted. */
export class StateUnreadableError extends Error {
  readonly code = 'CONTRACT_STATE_UNREADABLE';
  constructor(message: string) {
    super(`CONTRACT_STATE_UNREADABLE: ${message}`);
    this.name = 'StateUnreadableError';
  }
}

type SpecReference = {
  repoRelativePath: string;
  configRelativePath: string;
};

function readResourcesState(): PostmanResourcesState | null {
  let raw: string;
  try {
    raw = readFileSync('.postman/resources.yaml', 'utf8');
  } catch {
    // Missing state is a first run: fall through to discover/create.
    return null;
  }
  // Malformed is NOT missing: an unreadable tracked-state file must fail loud
  // instead of silently reopening the duplicate-creation path.
  let parsed: unknown;
  try {
    parsed = loadYaml(raw);
  } catch (error) {
    throw new StateUnreadableError(
      `.postman/resources.yaml exists but is not parseable YAML (${error instanceof Error ? error.message : String(error)}). Fix or delete the file; refusing to treat tracked state as absent.`
    );
  }
  if (parsed === null || parsed === undefined) {
    return null;
  }
  if (typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new StateUnreadableError(
      '.postman/resources.yaml exists but does not contain a YAML mapping. Fix or delete the file; refusing to treat tracked state as absent.'
    );
  }
  const state = parsed as PostmanResourcesState;
  if (state.version !== undefined && !SUPPORTED_STATE_VERSIONS.has(Number(state.version))) {
    throw new StateUnreadableError(
      `.postman/resources.yaml declares unsupported state version ${String(state.version)} (supported: 1, ${RESOURCES_STATE_VERSION}). Upgrade the action or fix the file.`
    );
  }
  // State v2 is canonical-only on disk. Existing materialization code reads
  // cloudResources, so present a transient alias and strip it in the writer.
  if (state.canonical && !state.cloudResources) {
    state.cloudResources = { ...state.canonical };
  }
  return state;
}

function findCloudResourceId(
  map: CloudResourceMap | undefined,
  matcher: (filePath: string) => boolean
): string | undefined {
  if (!map) {
    return undefined;
  }

  const match = Object.entries(map).find(([filePath]) => matcher(filePath));
  return match?.[1];
}

function matchesCollectionDirectory(filePath: string, directoryName: string): boolean {
  return normalizeToPosix(filePath).replace(/\/+$/g, '').endsWith(`/collections/${directoryName}`);
}

function matchesBaselineCollectionResource(filePath: string, assetProjectName: string): boolean {
  return (
    matchesCollectionDirectory(filePath, assetProjectName) ||
    matchesCollectionDirectory(filePath, `${LEGACY_BASELINE_COLLECTION_PREFIX} ${assetProjectName}`)
  );
}

type EnvironmentManifestOwnership = {
  currentRef: string;
  legacyRef: string;
  currentUid?: string;
  legacyUid?: string;
};

function getEnvironmentOwnershipFromResources(
  resourcesState: PostmanResourcesState | null,
  artifactDir: string,
  projectName: string,
  environmentNames: Iterable<string>
): Record<string, EnvironmentManifestOwnership> {
  const result: Record<string, EnvironmentManifestOwnership> = {};
  for (const environmentName of environmentNames) {
    result[environmentName] = {
      currentRef: canonicalizeRelativePath(environmentManifestRef(artifactDir, projectName, environmentName)),
      legacyRef: canonicalizeRelativePath(legacyEnvironmentManifestRef(artifactDir, environmentName))
    };
  }

  const cloudEnvironments = resourcesState?.cloudResources?.environments;
  if (!cloudEnvironments) {
    return result;
  }

  const normalizedEntries = Object.entries(cloudEnvironments).map(([filePath, uid]) => [
    canonicalizeRelativePath(filePath),
    uid
  ] as const);
  for (const environmentName of environmentNames) {
    const ownership = result[environmentName];
    const currentUids = new Set(
      normalizedEntries
        .filter(([filePath]) => filePath === ownership.currentRef)
        .map(([, uid]) => uid)
    );
    const legacyUids = new Set(
      normalizedEntries
        .filter(([filePath]) => filePath === ownership.legacyRef)
        .map(([, uid]) => uid)
    );
    if (currentUids.size > 1 || legacyUids.size > 1) {
      throw new StateUnreadableError(
        `.postman/resources.yaml maps environment "${environmentName}" artifact to multiple UIDs. Reconcile the entries before rerunning.`
      );
    }
    ownership.currentUid = [...currentUids][0];
    ownership.legacyUid = [...legacyUids][0];
    const uids = new Set([ownership.currentUid, ownership.legacyUid].filter(Boolean));
    if (uids.size > 1) {
      throw new StateUnreadableError(
        `.postman/resources.yaml maps canonical and legacy artifacts for environment "${environmentName}" to different UIDs. Reconcile the entries before rerunning.`
      );
    }
  }
  return result;
}

function getEnvironmentUidsFromOwnership(
  ownership: Record<string, EnvironmentManifestOwnership>
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [environmentName, entry] of Object.entries(ownership)) {
    const uid = entry.currentUid || entry.legacyUid;
    if (uid) result[environmentName] = uid;
  }
  return result;
}

function assertEnvironmentTargetAvailable(options: {
  filePath: string;
  currentUid?: string;
}): void {
  assertPathWithinCwd(options.filePath, 'environment target');
  let stats: ReturnType<typeof lstatSync>;
  try {
    stats = lstatSync(options.filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new StateUnreadableError(
      `${options.filePath} exists but is not a regular owned environment file. Remove it before rerunning; no cloud environment was changed.`
    );
  }
  if (options.currentUid) return;
  throw new StateUnreadableError(
    `${options.filePath} exists but is not owned by .postman/resources.yaml. Adopt its UID into the manifest or remove the file before rerunning; no cloud environment was changed.`
  );
}

function normalizeToPosix(filePath: string): string {
  return filePath.split(path.sep).join('/').replace(/\\/g, '/');
}

/** Platform/to-posix path compare form: strip leading `./`, collapse separators, drop trailing `/`. */
function canonicalizeRelativePath(value: string): string {
  return normalizeToPosix(String(value ?? '').trim())
    .replace(/^\.\/+/, '')
    .replace(/\/{2,}/g, '/')
    .replace(/\/+$/g, '');
}

// Candidate file, depth, and byte budgets align with
// postman-azure-spec-discovery-action/src/lib/repo/scan.ts (DEFAULT_MAX_FILES,
// DEFAULT_MAX_DEPTH, DEFAULT_MAX_FILE_BYTES). Traversal-entry cap is an
// additional liveness bound for very large trees, not the sibling file cap.
const LOCAL_SPEC_DISCOVERY_MAX_DEPTH = 6;
const LOCAL_SPEC_DISCOVERY_MAX_TRAVERSAL_ENTRIES = 10_000;
const LOCAL_SPEC_DISCOVERY_MAX_CANDIDATE_FILES = 200;
const LOCAL_SPEC_DISCOVERY_MAX_CANDIDATE_FILE_BYTES = 512 * 1024;

const LOCAL_SPEC_DISCOVERY_IGNORED_DIRS = new Set([
  '.git',
  '.nyc_output',
  '.omc',
  '.omx',
  '.llm-plans',
  '.pulumi',
  '.terraform',
  '.venv',
  '__pycache__',
  'bin',
  'build',
  'coverage',
  'discovered-specs',
  'node_modules',
  'dist',
  'obj',
  'out',
  'target',
  'vendor',
  'venv'
]);

export class LocalSpecDiscoveryLimitError extends Error {
  readonly code = 'CONTRACT_LOCAL_SPEC_DISCOVERY_LIMIT';
  constructor(message: string) {
    super(`CONTRACT_LOCAL_SPEC_DISCOVERY_LIMIT: ${message}`);
    this.name = 'LocalSpecDiscoveryLimitError';
  }
}

function failLocalSpecDiscoveryLimit(detail: string): never {
  throw new LocalSpecDiscoveryLimitError(
    `${detail} Set spec-path to the OpenAPI file explicitly and keep generated trees (for example dist/, node_modules/) out of the repository layout.`
  );
}

function isSpecCandidateExtension(filePath: string): boolean {
  return (
    filePath.endsWith('.json') ||
    filePath.endsWith('.yaml') ||
    filePath.endsWith('.yml')
  );
}

function readOpenApiSpecFile(fullPath: string): boolean {
  try {
    const raw = readFileSync(fullPath, 'utf8');
    const parsed = fullPath.endsWith('.json')
      ? JSON.parse(raw)
      : loadYaml(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return false;
    }

    const doc = parsed as Record<string, unknown>;
    if (doc.swagger === '2.0' && doc.paths && typeof doc.paths === 'object') {
      return true;
    }
    if (
      typeof doc.openapi === 'string' &&
      doc.paths &&
      typeof doc.paths === 'object'
    ) {
      return true;
    }
  } catch {
    return false;
  }

  return false;
}

type LocalSpecDiscoveryOptions = {
  ignoredPrefixes?: string[];
};

function shouldIgnoreSpecDiscoveryEntry(
  entryName: string,
  currentDir: string,
  baseDir: string,
  ignoredPrefixes: string[]
): boolean {
  if (LOCAL_SPEC_DISCOVERY_IGNORED_DIRS.has(entryName)) {
    return true;
  }
  const relative = normalizeToPosix(path.relative(baseDir, path.join(currentDir, entryName)));
  return ignoredPrefixes.some(
    (prefix) => relative === prefix || relative.startsWith(`${prefix}/`)
  );
}

function scanLocalSpecReferences(
  baseDir = '.',
  options: LocalSpecDiscoveryOptions = {}
): SpecReference[] {
  const ignoredPrefixes = (options.ignoredPrefixes ?? [])
    .map((value) => canonicalizeRelativePath(value))
    .filter(Boolean);
  const found = new Set<string>();
  const refs: SpecReference[] = [];
  let traversalEntries = 0;
  let candidateFiles = 0;
  const pendingDirs: Array<{ dir: string; depth: number }> = [{ dir: baseDir, depth: 0 }];

  while (pendingDirs.length > 0) {
    const { dir: currentDir, depth: currentDepth } = pendingDirs.shift()!;
    let entries;
    try {
      entries = readdirSync(currentDir, { withFileTypes: true }).sort((left, right) =>
        left.name.localeCompare(right.name)
      );
    } catch {
      continue;
    }

    for (const entry of entries) {
      traversalEntries += 1;
      if (traversalEntries > LOCAL_SPEC_DISCOVERY_MAX_TRAVERSAL_ENTRIES) {
        failLocalSpecDiscoveryLimit(
          `local spec discovery exceeded the ${LOCAL_SPEC_DISCOVERY_MAX_TRAVERSAL_ENTRIES} traversal-entry liveness budget.`
        );
      }

      if (shouldIgnoreSpecDiscoveryEntry(entry.name, currentDir, baseDir, ignoredPrefixes)) {
        continue;
      }

      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        const nextDepth = currentDepth + 1;
        if (nextDepth > LOCAL_SPEC_DISCOVERY_MAX_DEPTH) {
          failLocalSpecDiscoveryLimit(
            `local spec discovery exceeded the ${LOCAL_SPEC_DISCOVERY_MAX_DEPTH} directory-depth budget.`
          );
        }
        pendingDirs.push({ dir: fullPath, depth: nextDepth });
        continue;
      }
      if (!entry.isFile() || !isSpecCandidateExtension(fullPath)) {
        continue;
      }

      candidateFiles += 1;
      if (candidateFiles > LOCAL_SPEC_DISCOVERY_MAX_CANDIDATE_FILES) {
        failLocalSpecDiscoveryLimit(
          `local spec discovery exceeded the ${LOCAL_SPEC_DISCOVERY_MAX_CANDIDATE_FILES} candidate-file budget.`
        );
      }

      let sizeBytes: number;
      try {
        sizeBytes = statSync(fullPath).size;
      } catch {
        continue;
      }
      if (sizeBytes > LOCAL_SPEC_DISCOVERY_MAX_CANDIDATE_FILE_BYTES) {
        const repoRelativePath = normalizeToPosix(path.relative(baseDir, fullPath));
        failLocalSpecDiscoveryLimit(
          `local spec discovery candidate ${repoRelativePath} exceeds ${LOCAL_SPEC_DISCOVERY_MAX_CANDIDATE_FILE_BYTES} bytes.`
        );
      }

      if (!readOpenApiSpecFile(fullPath)) {
        continue;
      }

      const repoRelativePath = normalizeToPosix(path.relative(baseDir, fullPath));
      if (found.has(repoRelativePath)) {
        continue;
      }
      found.add(repoRelativePath);
      refs.push({
        repoRelativePath,
        configRelativePath: normalizeToPosix(path.join('..', repoRelativePath))
      });
    }
  }

  return refs.sort((left, right) => left.repoRelativePath.localeCompare(right.repoRelativePath));
}

function tryResolveExplicitSpecReference(explicitSpecPath: string): SpecReference | undefined {
  const normalizedExplicitPath = normalizeToPosix(explicitSpecPath.trim());
  if (!normalizedExplicitPath) {
    return undefined;
  }
  const explicitFullPath = path.resolve(normalizedExplicitPath);
  if (existsSync(explicitFullPath) && statSync(explicitFullPath).isFile()) {
    return {
      repoRelativePath: normalizedExplicitPath,
      configRelativePath: normalizeToPosix(path.join('..', normalizedExplicitPath))
    };
  }
  return undefined;
}

function resolveLocalSpecReferences(
  explicitSpecPath: string,
  baseDir = '.',
  options: LocalSpecDiscoveryOptions = {}
): { discoveredSpecs: SpecReference[]; mappedSpec: SpecReference | undefined } {
  const explicit = tryResolveExplicitSpecReference(explicitSpecPath);
  if (explicit) {
    return { discoveredSpecs: [], mappedSpec: explicit };
  }
  const discoveredSpecs = scanLocalSpecReferences(baseDir, options);
  const mappedSpec = resolveMappedSpecReference(explicitSpecPath, discoveredSpecs);
  return { discoveredSpecs, mappedSpec };
}

function resolveMappedSpecReference(
  explicitSpecPath: string,
  discoveredSpecs: SpecReference[]
): SpecReference | undefined {
  const explicit = tryResolveExplicitSpecReference(explicitSpecPath);
  if (explicit) {
    return explicit;
  }

  if (discoveredSpecs.length === 1) {
    return discoveredSpecs[0];
  }

  return undefined;
}

function createOutputs(inputs: ResolvedInputs): RepoSyncOutputs {
  return {
    'integration-backend': inputs.integrationBackend,
    'resolved-current-ref': resolveCurrentRef({
      currentRef: inputs.currentRef,
      githubHeadRef: inputs.githubHeadRef,
      githubRefName: inputs.githubRefName,
      repoWriteMode: inputs.repoWriteMode
    }),
    'workspace-link-status': 'skipped',
    'environment-sync-status': 'skipped',
    'environment-uids-json': JSON.stringify(inputs.environmentUids),
    'mock-url': '',
    'mock-visibility': '',
    'mock-auth-required': 'false',
    'mock-environment-uid': '',
    'mock-environment-status': 'skipped',
    'monitor-id': '',
    'repo-sync-summary-json': '{}',
    'commit-sha': '',
    'sync-status': '',
    'branch-decision': '',
    'spec-version-tag': '',
    'spec-version-url': ''
  };
}

export function readActionInputs(actionCore: Pick<CoreLike, 'getInput' | 'setSecret'>): ResolvedInputs {
  const projectName = readInput(actionCore, 'project-name', true);
  const postmanApiKey = readInput(actionCore, 'postman-api-key');
  const postmanAccessToken = readInput(actionCore, 'postman-access-token');
  const adoToken = readInput(actionCore, 'ado-token');
  const githubToken = readInput(actionCore, 'github-token');
  const ghFallbackToken = readInput(actionCore, 'gh-fallback-token');
  const sslClientCert = readInput(actionCore, 'ssl-client-cert');
  const sslClientKey = readInput(actionCore, 'ssl-client-key');
  const sslClientPassphrase = readInput(actionCore, 'ssl-client-passphrase');
  const sslExtraCaCerts = readInput(actionCore, 'ssl-extra-ca-certs');

  const inputs = resolveInputs({
    ...process.env,
    INPUT_WORKING_DIRECTORY: readInput(actionCore, 'working-directory'),
    INPUT_PROJECT_NAME: projectName,
    INPUT_WORKSPACE_ID: readInput(actionCore, 'workspace-id'),
    INPUT_BASELINE_COLLECTION_ID: readInput(actionCore, 'baseline-collection-id'),
    INPUT_SMOKE_COLLECTION_ID: readInput(actionCore, 'smoke-collection-id'),
    INPUT_CONTRACT_COLLECTION_ID: readInput(actionCore, 'contract-collection-id'),
    INPUT_ONBOARDING_SCOPE: readInput(actionCore, 'onboarding-scope'),
    INPUT_PREBUILT_COLLECTIONS_JSON: readInput(actionCore, 'prebuilt-collections-json'),
    INPUT_SPEC_ID: readInput(actionCore, 'spec-id'),
    INPUT_SPEC_PATH: readInput(actionCore, 'spec-path'),
    INPUT_COLLECTION_SYNC_MODE: readInput(actionCore, 'collection-sync-mode') || 'refresh',
    INPUT_SPEC_SYNC_MODE: readInput(actionCore, 'spec-sync-mode') || 'update',
    INPUT_RELEASE_LABEL: readInput(actionCore, 'release-label'),
    INPUT_ENVIRONMENTS_JSON: readInput(actionCore, 'environments-json') || '["prod"]',
    INPUT_GIT_PROVIDER: readInput(actionCore, 'git-provider'),
    INPUT_REPO_URL: readInput(actionCore, 'repo-url'),
    INPUT_INTEGRATION_BACKEND: readInput(actionCore, 'integration-backend') || 'bifrost',
    INPUT_WORKSPACE_LINK_ENABLED: readInput(actionCore, 'workspace-link-enabled'),
    INPUT_ENVIRONMENT_SYNC_ENABLED: readInput(actionCore, 'environment-sync-enabled'),
    INPUT_SYSTEM_ENV_MAP_JSON: readInput(actionCore, 'system-env-map-json') || '{}',
    INPUT_ENVIRONMENT_UIDS_JSON: readInput(actionCore, 'environment-uids-json') || '{}',
    INPUT_ENV_RUNTIME_URLS_JSON: readInput(actionCore, 'env-runtime-urls-json') || '{}',
    INPUT_ARTIFACT_DIR: readInput(actionCore, 'artifact-dir') || 'postman',
    INPUT_REPO_WRITE_MODE: readInput(actionCore, 'repo-write-mode') || 'commit-and-push',
    INPUT_CURRENT_REF: readInput(actionCore, 'current-ref'),
    INPUT_GITHUB_HEAD_REF: readInput(actionCore, 'github-head-ref'),
    INPUT_GITHUB_REF_NAME: readInput(actionCore, 'github-ref-name'),
    INPUT_COMMITTER_NAME: readInput(actionCore, 'committer-name') || 'Postman',
    INPUT_COMMITTER_EMAIL: readInput(actionCore, 'committer-email') || 'support@postman.com',
    INPUT_POSTMAN_API_KEY: postmanApiKey,
    INPUT_POSTMAN_ACCESS_TOKEN: postmanAccessToken,
    INPUT_CREDENTIAL_PREFLIGHT: readInput(actionCore, 'credential-preflight') || 'warn',
    INPUT_BRANCH_STRATEGY: readInput(actionCore, 'branch-strategy'),
    INPUT_CANONICAL_BRANCH: readInput(actionCore, 'canonical-branch'),
    INPUT_CHANNELS: readInput(actionCore, 'channels'),
    INPUT_PREVIEW_TTL: readInput(actionCore, 'preview-ttl'),
    INPUT_ADO_TOKEN: adoToken,
    INPUT_GITHUB_TOKEN: githubToken,
    INPUT_GH_FALLBACK_TOKEN: ghFallbackToken,
    INPUT_CI_WORKFLOW_BASE64: readInput(actionCore, 'ci-workflow-base64'),
    INPUT_GENERATE_CI_WORKFLOW: readInput(actionCore, 'generate-ci-workflow'),
    INPUT_CI_RUNNER_OS: readInput(actionCore, 'ci-runner-os'),
    INPUT_MONITOR_TYPE: readInput(actionCore, 'monitor-type') || 'cloud',
    INPUT_CI_WORKFLOW_PATH: readInput(actionCore, 'ci-workflow-path'),
    INPUT_ORG_MODE: readInput(actionCore, 'org-mode'),
    INPUT_MONITOR_ID: readInput(actionCore, 'monitor-id'),
    INPUT_MOCK_URL: readInput(actionCore, 'mock-url'),
    INPUT_MOCK_VISIBILITY: readInput(actionCore, 'mock-visibility'),
    INPUT_MOCK_ENVIRONMENT_ENABLED: readInput(actionCore, 'mock-environment-enabled'),
    INPUT_MONITOR_CRON: readInput(actionCore, 'monitor-cron'),
    INPUT_SSL_CLIENT_CERT: sslClientCert,
    INPUT_SSL_CLIENT_KEY: sslClientKey,
    INPUT_SSL_CLIENT_PASSPHRASE: sslClientPassphrase,
    INPUT_SSL_EXTRA_CA_CERTS: sslExtraCaCerts,
    INPUT_TEAM_ID: readInput(actionCore, 'team-id') || process.env.POSTMAN_TEAM_ID,
    INPUT_REPOSITORY: readInput(actionCore, 'repository') || process.env.GITHUB_REPOSITORY,
    INPUT_POSTMAN_REGION: readInput(actionCore, 'postman-region') || 'us',
    INPUT_POSTMAN_STACK: readInput(actionCore, 'postman-stack') || 'prod',
    GITHUB_HEAD_REF: process.env.GITHUB_HEAD_REF,
    GITHUB_REF_NAME: process.env.GITHUB_REF_NAME
  });

  if (inputs.postmanApiKey) actionCore.setSecret(inputs.postmanApiKey);
  if (inputs.postmanAccessToken) actionCore.setSecret(inputs.postmanAccessToken);
  if (inputs.adoToken) actionCore.setSecret(inputs.adoToken);
  if (inputs.githubToken) actionCore.setSecret(inputs.githubToken);
  if (inputs.ghFallbackToken) actionCore.setSecret(inputs.ghFallbackToken);
  if (inputs.sslClientCert) actionCore.setSecret(inputs.sslClientCert);
  if (inputs.sslClientKey) actionCore.setSecret(inputs.sslClientKey);
  if (inputs.sslClientPassphrase) actionCore.setSecret(inputs.sslClientPassphrase);
  if (inputs.sslExtraCaCerts) actionCore.setSecret(inputs.sslExtraCaCerts);

  if (inputs.onboardingScope === 'full' && inputs.sslClientCert) {
    if (!inputs.sslClientKey) {
      throw new Error('ssl-client-key is required when ssl-client-cert is provided');
    }
    validateCertMaterial(
      inputs.sslClientCert,
      inputs.sslClientKey,
      inputs.sslClientPassphrase || undefined
    );
  }

  return inputs;
}

const GITHUB_API_VERSION = '2022-11-28';
const GITHUB_REPOSITORY = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9._-]+$/;
const GITHUB_SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

type Fetcher = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

function githubApiBaseUrl(env: NodeJS.ProcessEnv): string {
  return (normalizeInputValue(env.GITHUB_API_URL) || 'https://api.github.com').replace(/\/+$/, '');
}

function githubHeaders(token: string, contentType = false): Record<string, string> {
  return {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    ...(contentType ? { 'Content-Type': 'application/json' } : {}),
    'X-GitHub-Api-Version': GITHUB_API_VERSION
  };
}

async function githubResponseBody(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch (error) {
    throw new Error(`GitHub API response body was unreadable: ${causeText(error)}`, { cause: error });
  }
}

function throwGitHubResponseError(response: Response, body: string): never {
  throw new Error(`GitHub API request failed (HTTP ${response.status})${body ? `: ${body}` : ''}`);
}

export async function writeGitHubRepositorySecrets(
  repository: string,
  token: string,
  secrets: ReadonlyArray<readonly [name: string, value: string]>,
  env: NodeJS.ProcessEnv = process.env,
  fetcher: Fetcher = fetch
): Promise<void> {
  if (!GITHUB_REPOSITORY.test(repository)) {
    throw new Error('repository must be exactly owner/repository for GitHub secret persistence');
  }
  for (const [name] of secrets) {
    if (!GITHUB_SECRET_NAME.test(name) || /^GITHUB_/i.test(name)) {
      throw new Error(`invalid GitHub Actions secret name ${name}`);
    }
  }

  const separator = repository.indexOf('/');
  const owner = repository.slice(0, separator);
  const repositoryName = repository.slice(separator + 1);
  const baseUrl = githubApiBaseUrl(env);
  const publicKeyResponse = await fetcher(
    `${baseUrl}/repos/${owner}/${repositoryName}/actions/secrets/public-key`,
    { method: 'GET', headers: githubHeaders(token) }
  );
  const publicKeyBody = await githubResponseBody(publicKeyResponse);
  if (!publicKeyResponse.ok) throwGitHubResponseError(publicKeyResponse, publicKeyBody);

  let publicKey: unknown;
  try {
    publicKey = publicKeyBody ? JSON.parse(publicKeyBody) : {};
  } catch (error) {
    throw new Error(`GitHub public-key response returned malformed JSON: ${causeText(error)}`, { cause: error });
  }
  if (
    !publicKey ||
    typeof publicKey !== 'object' ||
    typeof (publicKey as { key_id?: unknown }).key_id !== 'string' ||
    typeof (publicKey as { key?: unknown }).key !== 'string'
  ) {
    throw new Error('GitHub public-key response did not include key_id and key strings');
  }
  const keyId = (publicKey as { key_id: string }).key_id;
  const key = (publicKey as { key: string }).key;

  await sodium.ready;
  const keyBytes = sodium.from_base64(key, sodium.base64_variants.ORIGINAL);
  for (const [name, value] of secrets) {
    const encrypted = sodium.crypto_box_seal(sodium.from_string(value), keyBytes);
    const encryptedValue = sodium.to_base64(encrypted, sodium.base64_variants.ORIGINAL);
    const response = await fetcher(
      `${baseUrl}/repos/${owner}/${repositoryName}/actions/secrets/${name}`,
      {
        method: 'PUT',
        headers: githubHeaders(token, true),
        body: JSON.stringify({ encrypted_value: encryptedValue, key_id: keyId })
      }
    );
    const body = await githubResponseBody(response);
    if (!response.ok) throwGitHubResponseError(response, body);
  }
}

export async function persistSslSecrets(
  inputs: ResolvedInputs,
  actionCore: Pick<CoreLike, 'info' | 'warning'>,
  _actionExec: ExecLike,
  repository: string,
  env: NodeJS.ProcessEnv = process.env,
  fetcher: Fetcher = fetch
): Promise<void> {
  if (inputs.onboardingScope === 'spec-only') {
    return;
  }
  if (!inputs.sslClientCert) {
    return;
  }

  if (inputs.provider === 'azure-devops') {
    actionCore.warning(
      'SSL inputs were provided but automatic secret persistence is not supported for Azure DevOps. Set these pipeline secret variables manually: POSTMAN_SSL_CLIENT_CERT_B64, POSTMAN_SSL_CLIENT_KEY_B64, POSTMAN_SSL_CLIENT_PASSPHRASE (optional), POSTMAN_SSL_EXTRA_CA_CERTS_B64 (optional).'
    );
    return;
  }

  const token = inputs.ghFallbackToken || inputs.githubToken;
  if (!token || !repository) {
    actionCore.warning(
      'SSL inputs were provided but no GitHub token/repository context is available for secret persistence. Set these repository secrets manually: POSTMAN_SSL_CLIENT_CERT_B64, POSTMAN_SSL_CLIENT_KEY_B64, POSTMAN_SSL_CLIENT_PASSPHRASE (optional), POSTMAN_SSL_EXTRA_CA_CERTS_B64 (optional).'
    );
    return;
  }

  const secretsToPersist: Array<[name: string, value: string]> = [
    ['POSTMAN_SSL_CLIENT_CERT_B64', inputs.sslClientCert],
    ['POSTMAN_SSL_CLIENT_KEY_B64', inputs.sslClientKey]
  ];
  if (inputs.sslClientPassphrase) {
    secretsToPersist.push(['POSTMAN_SSL_CLIENT_PASSPHRASE', inputs.sslClientPassphrase]);
  }
  if (inputs.sslExtraCaCerts) {
    secretsToPersist.push(['POSTMAN_SSL_EXTRA_CA_CERTS_B64', inputs.sslExtraCaCerts]);
  }

  try {
    await writeGitHubRepositorySecrets(repository, token, secretsToPersist, env, fetcher);
    actionCore.info('SSL certificate inputs persisted to repository secrets');
  } catch (error) {
    const mask = createSecretMasker([token, ...secretsToPersist.map(([, value]) => value)]);
    actionCore.warning(
      formatOrchestrationIssue({
        operation: 'GitHub Actions SSL secret persistence',
        entity: `repository ${repository}`,
        cause: error,
        remediation: 'grant Actions secrets write permission or set POSTMAN_SSL_CLIENT_CERT_B64 and POSTMAN_SSL_CLIENT_KEY_B64 manually',
        mask
      })
    );
  }
}

/**
 * Manifest ownership is derived here and handed to the export path rather than
 * recomputed there: both read the same `resourcesState`, and every key in
 * `envUids` is drawn from the same `environmentNames` the ownership map covers.
 */
type EnvironmentSyncResult = {
  envUids: Record<string, string>;
  ownership: Record<string, EnvironmentManifestOwnership>;
};

async function upsertEnvironments(
  inputs: ResolvedInputs,
  dependencies: RepoSyncDependencies,
  resourcesState: PostmanResourcesState | null,
  assetMarker?: AssetMarker
): Promise<EnvironmentSyncResult> {
  const environmentNames = new Set([
    ...inputs.environments,
    ...Object.keys(inputs.environmentUids)
  ]);
  assertUniqueEnvironmentFileNames(inputs.projectName, environmentNames);
  const trackedOwnership = getEnvironmentOwnershipFromResources(
    resourcesState,
    inputs.artifactDir,
    inputs.projectName,
    environmentNames
  );
  const trackedUids = getEnvironmentUidsFromOwnership(trackedOwnership);
  for (const environmentName of environmentNames) {
    assertEnvironmentTargetAvailable({
      filePath: path.join(
        inputs.artifactDir,
        'environments',
        environmentFileName(inputs.projectName, environmentName)
      ),
      currentUid: trackedOwnership[environmentName].currentUid
    });
  }
  const envUids = {
    ...trackedUids,
    ...inputs.environmentUids
  };
  if (!inputs.workspaceId) {
    return { envUids, ownership: trackedOwnership };
  }

  const mask = resolveRepoSyncMasker(dependencies);
  const envRemediation = 'verify access-token/team/workspace permissions then rerun';

  for (const envName of inputs.environments) {
    const runtimeUrl = String(inputs.envRuntimeUrls[envName] || '').trim();
    const displayName = `${inputs.projectName} - ${envName}`;
    let existingUid = String(envUids[envName] || '').trim();

    // Explicit input / .postman/resources.yaml UIDs win. Otherwise discover by
    // exact workspace display name so a fresh checkout without tracked UIDs
    // still updates instead of creating a duplicate.
    if (!existingUid) {
      try {
        const discovered = await dependencies.postman.findEnvironmentByName(
          inputs.workspaceId,
          displayName
        );
        if (discovered?.uid) {
          existingUid = discovered.uid;
          dependencies.core.info(
            `Discovered existing environment for ${displayName}: ${existingUid}`
          );
        }
      } catch (error) {
        throw new Error(
          formatOrchestrationIssue({
            operation: 'Environment discovery',
            entity: `workspace ${inputs.workspaceId} environment "${displayName}"`,
            cause: error,
            remediation: envRemediation,
            mask
          }),
          { cause: error }
        );
      }
    }

    if (existingUid) {
      let marker = assetMarker;
      // Read the live environment once: the marker's createdAt and any
      // credential slots a pre-provider collection still depends on both come
      // from here. This must run regardless of marker/tier — a legacy-tier
      // consumer has no marker but can still reference {{AWS_REGION}}.
      let priorValues: EnvironmentValues = [];
      try {
        const existing = await dependencies.postman.getEnvironment(existingUid) as { data?: { values?: Array<{ key?: string; value?: string; type?: string }> }; values?: Array<{ key?: string; value?: string; type?: string }> };
        const values = existing?.data?.values ?? existing?.values ?? [];
        priorValues = values
          .filter((value): value is { key: string; value?: string; type?: string } => typeof value?.key === 'string')
          .map((value) => ({
            key: value.key,
            value: typeof value.value === 'string' ? value.value : '',
            type: value.type === 'secret' ? 'secret' : 'default'
          }));
        if (marker) {
          const prior = priorValues.find((value) => value.key === 'x-pm-onboarding')?.value;
          const priorMarker = parseAssetMarker(prior ? `x-pm-onboarding: ${prior}` : undefined);
          // `createdAt` identifies a branch generation. Preserve it across
          // successful refreshes; only lastSyncedAt/expiresAt slide forward.
          if (priorMarker?.repo === marker.repo && priorMarker.rawBranch === marker.rawBranch) {
            marker = { ...marker, createdAt: priorMarker.createdAt };
          }
        }
      } catch {
        // Marker reads are optimization/safety metadata. Continue with a
        // fresh marker when the environment cannot be read for refresh.
      }
      const definedValues = inputs.environmentDefinitions?.[envName];
      const values = definedValues
        ? definedValues.map((value) => ({ ...value }))
        : buildEnvironmentValues(envName, runtimeUrl, {
            secretsResolverProvider: inputs.secretsResolverProvider,
            preservedCredentialValues: priorValues
          });
      if (marker) values.push({ key: 'x-pm-onboarding', value: JSON.stringify(marker), type: 'default' });
      try {
        await dependencies.postman.updateEnvironment(existingUid, displayName, values);
      } catch (error) {
        throw new Error(
          formatOrchestrationIssue({
            operation: 'Environment update',
            entity: `workspace ${inputs.workspaceId} environment "${displayName}" (uid ${existingUid})`,
            cause: error,
            remediation: envRemediation,
            mask
          }),
          { cause: error }
        );
      }
      envUids[envName] = existingUid;
      dependencies.core.setOutput('environment-uids-json', JSON.stringify(envUids));
      continue;
    }

    const definedValues = inputs.environmentDefinitions?.[envName];
    const values = definedValues
      ? definedValues.map((value) => ({ ...value }))
      : buildEnvironmentValues(envName, runtimeUrl, {
          secretsResolverProvider: inputs.secretsResolverProvider
        });
    if (assetMarker) values.push({ key: 'x-pm-onboarding', value: JSON.stringify(assetMarker), type: 'default' });
    try {
      envUids[envName] = await dependencies.postman.createEnvironment(
        inputs.workspaceId,
        displayName,
        values
      );
      dependencies.core.setOutput('environment-uids-json', JSON.stringify(envUids));
    } catch (error) {
      throw new Error(
        formatOrchestrationIssue({
          operation: 'Environment create',
          entity: `workspace ${inputs.workspaceId} environment "${displayName}"`,
          cause: error,
          remediation: envRemediation,
          mask
        }),
        { cause: error }
      );
    }
  }

  return { envUids, ownership: trackedOwnership };
}

async function upsertMockEnvironment(
  inputs: ResolvedInputs,
  dependencies: RepoSyncDependencies,
  assetProjectName: string,
  mockUrl: string,
  privateMockAuth: boolean
): Promise<string> {
  if (!inputs.mockEnvironmentEnabled || !inputs.workspaceId || !mockUrl) {
    return '';
  }
  const displayName = `${assetProjectName} - Mock`;
  let values = buildEnvironmentValues('mock', mockUrl, {
    privateMockAuth,
    secretsResolverProvider: inputs.secretsResolverProvider
  });
  const mask = resolveRepoSyncMasker(dependencies);
  try {
    const discovered = await dependencies.postman.findEnvironmentByName(
      inputs.workspaceId,
      displayName
    );
    if (discovered?.uid) {
      try {
        const existing = await dependencies.postman.getEnvironment(discovered.uid) as {
          data?: { values?: Array<{ key?: string; value?: string; type?: string; enabled?: boolean }> };
          values?: Array<{ key?: string; value?: string; type?: string; enabled?: boolean }>;
        };
        const currentValues = existing.data?.values ?? existing.values ?? [];
        const preservedCredentialValues: EnvironmentValues = currentValues
          .filter((value): value is { key: string; value?: string; type?: string; enabled?: boolean } =>
            typeof value?.key === 'string'
          )
          .map((value) => ({
            key: value.key,
            value: value.type === 'secret' ? '' : typeof value.value === 'string' ? value.value : '',
            type: value.type === 'secret' ? 'secret' : 'default',
            ...(typeof value.enabled === 'boolean' ? { enabled: value.enabled } : {})
          }));
        values = buildEnvironmentValues('mock', mockUrl, {
          privateMockAuth,
          secretsResolverProvider: inputs.secretsResolverProvider,
          preservedCredentialValues
        });
        const baseUrlMatches = currentValues.some(
          (value) => value.key === 'baseUrl' && value.value === mockUrl
        );
        const privateMockAuthSlot = currentValues.find(
          (value) =>
            value.key === PRIVATE_MOCK_AUTH_VARIABLE &&
            value.type === 'secret' &&
            value.enabled !== false
        );
        const privateMockAuthSlotExistsAndEmpty =
          typeof privateMockAuthSlot?.value === 'string' ? privateMockAuthSlot.value === '' : false;
        if (baseUrlMatches && (!privateMockAuth || privateMockAuthSlotExistsAndEmpty)) {
          dependencies.core.info(`Mock environment already points to ${mockUrl}: ${discovered.uid}`);
          return discovered.uid;
        }
      } catch {
        // A failed comparison does not imply absence; converge through the verified update path.
      }
      await dependencies.postman.updateEnvironment(discovered.uid, displayName, values);
      dependencies.core.info(`Updated mock environment ${displayName}: ${discovered.uid}`);
      return discovered.uid;
    }
    const uid = await dependencies.postman.createEnvironment(
      inputs.workspaceId,
      displayName,
      values
    );
    dependencies.core.info(`Created mock environment ${displayName}: ${uid}`);
    return uid;
  } catch (error) {
    dependencies.core.warning(
      formatOrchestrationIssue({
        operation: 'Mock environment upsert',
        entity: `workspace ${inputs.workspaceId} environment "${displayName}"`,
        cause: error,
        remediation: 'verify environment access or disable mock-environment-enabled then rerun',
        mask
      })
    );
    return '';
  }
}

function ensureDir(path: string): void {
  mkdirSync(path, { recursive: true });
}

function getCollectionDirectoryName(kind: 'Baseline' | 'Smoke' | 'Contract', projectName: string): string {
  if (kind === 'Baseline') {
    return projectName;
  }
  return `[${kind}] ${projectName}`;
}

/**
 * Keys that Postman regenerates on every export even when the underlying
 * content has not changed. Stripping them prevents cosmetic no-op commits.
 */
const VOLATILE_KEYS = new Set([
  'createdAt',
  'updatedAt',
  'lastUpdatedBy',
  'lastRevision'
]);

/**
 * Item-level `id` fields are regenerated on every Postman API export.
 * We strip them from request/folder entries but preserve `_postman_id`
 * and `uid` which are the stable collection/environment identifiers.
 */
function stripVolatileFields(obj: unknown): unknown {
  if (Array.isArray(obj)) {
    return obj.map(stripVolatileFields);
  }
  if (obj !== null && typeof obj === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
      if (VOLATILE_KEYS.has(key)) {
        continue;
      }
      // Strip item-level `id` and `uid` but preserve top-level `_postman_id`
      if (key === 'id' && typeof value === 'string' && /^[0-9a-f-]{36}$/.test(value)) {
        continue;
      }
      if (key === 'uid' && typeof value === 'string' && /^\d+-[0-9a-f-]{36}$/.test(value)) {
        continue;
      }
      result[key] = stripVolatileFields(value);
    }
    return result;
  }
  return obj;
}

function writeJsonFile(path: string, content: unknown, normalize = false): void {
  const data = normalize ? stripVolatileFields(content) : content;
  writeFileSync(path, JSON.stringify(data, null, 2));
}

function sanitizeMockEnvironmentArtifact(content: unknown): unknown {
  if (Array.isArray(content)) {
    return content.map((entry) => sanitizeMockEnvironmentArtifact(entry));
  }
  if (!content || typeof content !== 'object') {
    return content;
  }
  const record = content as Record<string, unknown>;
  const sanitized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (key === 'values' && Array.isArray(value)) {
      sanitized[key] = value.map((entry) => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
          return entry;
        }
        const variable = entry as Record<string, unknown>;
        if (variable.type === 'secret' || variable.key === PRIVATE_MOCK_AUTH_VARIABLE) {
          return { ...variable, value: '' };
        }
        return variable;
      });
      continue;
    }
    sanitized[key] = sanitizeMockEnvironmentArtifact(value);
  }
  return sanitized;
}

function buildMappedSpecCloudKey(
  mappedSource: string,
  specSyncMode: ResolvedInputs['specSyncMode'],
  releaseLabel?: string
): string | undefined {
  if (specSyncMode !== 'version') {
    return mappedSource;
  }
  const normalized = normalizeReleaseLabel(releaseLabel || '');
  if (!normalized) {
    return undefined;
  }
  return `${mappedSource}#release=${normalized}`;
}

/**
 * Decide which workspace id (if any) may be written into resources.yaml.
 * Persist when linking succeeds, linking is explicitly disabled, or the same
 * prior durable id is already present. A new id with linking enabled that
 * fails/skips must not be written.
 */
function resolveDurableWorkspaceId(options: {
  candidateId: string;
  priorId?: string;
  workspaceLinkEnabled: boolean;
  workspaceLinkStatus: Status;
}): string | undefined {
  const { candidateId, priorId, workspaceLinkEnabled, workspaceLinkStatus } = options;
  const candidate = candidateId.trim();
  const prior = priorId?.trim() || undefined;

  if (!workspaceLinkEnabled) {
    return candidate || prior;
  }

  if (workspaceLinkStatus === 'success') {
    return candidate || undefined;
  }

  // A different prior id would make the manifest's workspace disagree with
  // the candidate workspace that produced its resource mappings.
  return prior === candidate ? prior : undefined;
}

type ResourcesManifestOptions = {
  workspaceId: string | undefined;
  collectionMap: Record<string, string>;
  envMap: Record<string, string>;
  artifactDir: string;
  projectName: string;
  localSpecRefs: string[];
  mappedSpecRef?: string;
  specId?: string;
  existingSpecs?: CloudResourceMap;
  priorState?: PostmanResourcesState | null;
  /** Merge prior collections instead of replacing them. */
  preserveGeneratedAssets?: boolean;
  /** Merge prior environments. Defaults to `preserveGeneratedAssets`. */
  preservePriorEnvironmentAssets?: boolean;
};

function buildResourcesManifest(options: ResourcesManifestOptions): string {
  const {
    workspaceId,
    collectionMap,
    envMap,
    artifactDir,
    projectName,
    localSpecRefs,
    mappedSpecRef,
    specId,
    existingSpecs,
    priorState,
    preserveGeneratedAssets = false,
    preservePriorEnvironmentAssets = preserveGeneratedAssets
  } = options;
  // Merge-preserving writer (state v2): round-trip every unknown field from
  // the prior tracked state instead of rebuilding the document from scratch,
  // so fields written by other actions (or newer versions) survive a sync.
  const manifest: Record<string, unknown> = { ...(priorState ?? {}) };
  delete manifest.version;
  delete manifest.workspace;
  delete manifest.localResources;
  delete manifest.cloudResources;
  delete manifest.canonical;
  manifest.version = RESOURCES_STATE_VERSION;
  if (workspaceId) {
    manifest.workspace = { id: workspaceId };
  }

  const cloudResources: Record<string, Record<string, string>> = {};

  // Collections
  const effectiveCollectionMap = preserveGeneratedAssets
    ? { ...(priorState?.cloudResources?.collections ?? {}), ...collectionMap }
    : collectionMap;
  const collectionKeys = Object.keys(effectiveCollectionMap);
  if (collectionKeys.length > 0) {
    cloudResources.collections = effectiveCollectionMap;
  }

  // Environments
  const priorEnvironmentMap = preservePriorEnvironmentAssets
    ? { ...(priorState?.cloudResources?.environments ?? {}) }
    : {};
  const envEntries = Object.entries(envMap);
  for (const [envName] of envEntries) {
    const replacedRefs = new Set([
      canonicalizeRelativePath(environmentManifestRef(artifactDir, projectName, envName)),
      canonicalizeRelativePath(legacyEnvironmentManifestRef(artifactDir, envName))
    ]);
    for (const filePath of Object.keys(priorEnvironmentMap)) {
      if (replacedRefs.has(canonicalizeRelativePath(filePath))) {
        delete priorEnvironmentMap[filePath];
      }
    }
  }
  if (Object.keys(priorEnvironmentMap).length > 0 || envEntries.length > 0) {
    cloudResources.environments = priorEnvironmentMap;
  }
  if (envEntries.length > 0) {
    cloudResources.environments ??= {};
    for (const [envName, envUid] of envEntries) {
      cloudResources.environments[environmentManifestRef(artifactDir, projectName, envName)] = envUid;
    }
  }

  void localSpecRefs;

  // Preserve existing cloudResources.specs and merge any newly mapped entry.
  const specs: CloudResourceMap = { ...(existingSpecs || {}) };
  if (mappedSpecRef && specId) {
    specs[mappedSpecRef] = specId;
  }
  if (Object.keys(specs).length > 0) {
    cloudResources.specs = specs;
  }

  if (Object.keys(cloudResources).length > 0) {
    manifest.canonical = cloudResources;
  }

  return dumpYaml(manifest, {
    lineWidth: -1,
    noRefs: true,
    sortKeys: false
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Merge-preserving upsert for `.postman/workflows.yaml`: keep unknown top-level
 * keys, unknown workflow kinds, unrelated syncSpecToCollection pairs, and any
 * generation/sync options. Reconcile the current spec by exact (spec,
 * collection) identity; never introduce IDs or reverse links.
 */
function buildSpecCollectionWorkflowManifest(
  specRef: string,
  collectionRefs: string[],
  existingRaw?: string
): string {
  const pairs = collectionRefs.map((collectionRef) => ({
    spec: specRef,
    collection: collectionRef
  }));

  let root: Record<string, unknown> = {};
  if (typeof existingRaw === 'string' && existingRaw.trim()) {
    let parsed: unknown;
    try {
      parsed = loadYaml(existingRaw);
    } catch (error) {
      throw new Error(
        `CONTRACT_WORKFLOWS_UNREADABLE: .postman/workflows.yaml exists but is not parseable YAML (${error instanceof Error ? error.message : String(error)}). Fix or delete the file; refusing to overwrite unrelated workflow data.`,
        { cause: error }
      );
    }
    if (parsed === null || parsed === undefined) {
      root = {};
    } else if (!isPlainObject(parsed)) {
      throw new Error(
        'CONTRACT_WORKFLOWS_UNREADABLE: .postman/workflows.yaml exists but does not contain a YAML mapping. Fix or delete the file; refusing to overwrite unrelated workflow data.'
      );
    } else {
      root = { ...parsed };
    }
  }

  const workflows = isPlainObject(root.workflows) ? { ...root.workflows } : {};
  const desiredCollections = new Set(collectionRefs);
  const currentPairs = (Array.isArray(workflows.syncSpecToCollection)
    ? workflows.syncSpecToCollection
    : []
  )
    .map((entry) => (isPlainObject(entry) ? { ...entry } : null))
    .filter((entry): entry is Record<string, unknown> => Boolean(entry))
    .filter(
      (entry) =>
        String(entry.spec ?? '') !== specRef ||
        desiredCollections.has(String(entry.collection ?? ''))
    );

  for (const pair of pairs) {
    const index = currentPairs.findIndex(
      (entry) =>
        String(entry.spec ?? '') === pair.spec &&
        String(entry.collection ?? '') === pair.collection
    );
    if (index >= 0) {
      const previous = currentPairs[index]!;
      currentPairs[index] = { ...previous, spec: pair.spec, collection: pair.collection };
    } else {
      currentPairs.push({ spec: pair.spec, collection: pair.collection });
    }
  }

  workflows.syncSpecToCollection = currentPairs;
  root.workflows = workflows;

  return dumpYaml(root, {
    lineWidth: -1,
    noRefs: true,
    sortKeys: false
  });
}

type PrebuiltCollectionRole = 'baseline' | 'smoke' | 'contract';

type PrebuiltCollectionEntry = {
  role: PrebuiltCollectionRole;
  collectionPath: string;
  cloudId: string;
  payloadDigest?: string;
  artifactDigest: string;
};

type PreparedPrebuiltCollectionEntry = {
  entry: PrebuiltCollectionEntry;
  confinedPath: string;
  artifactDigest?: string;
  /** Set only after every cloud root patch succeeds and controlled local edits are applied. */
  privateMockArtifactReady?: boolean;
};

type PrebuiltTreeFileMeta = {
  absolute: string;
  relative: string;
  dev: number;
  ino: number | bigint;
  size: number;
};

type PrivateMockArtifactFileUpdate = {
  absolute: string;
  relative: string;
  original: Buffer;
  next: Buffer;
};

type PrivateMockPrebuiltPlan = {
  prepared: PreparedPrebuiltCollectionEntry;
  rootScripts: Record<string, unknown>[];
  updates: PrivateMockArtifactFileUpdate[];
};

const PREBUILT_COLLECTION_ROLES = new Set<PrebuiltCollectionRole>([
  'baseline',
  'smoke',
  'contract'
]);

const SHA256_HEX = /^[a-f0-9]{64}$/;
/** Nonempty Postman collection id: safe characters, no arbitrary length cap. */
const PREBUILT_CLOUD_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const PREBUILT_COLLECTION_MAX_DEPTH = 128;
const PREBUILT_COLLECTION_MAX_TRAVERSAL_ENTRIES = LOCAL_SPEC_DISCOVERY_MAX_TRAVERSAL_ENTRIES;
const PREBUILT_COLLECTION_MAX_FILE_BYTES = 32 * 1024 * 1024;
const PREBUILT_COLLECTION_MAX_TOTAL_BYTES = 100 * 1024 * 1024;

function failPrebuiltCollections(detail: string): never {
  throw new Error(`CONTRACT_PREBUILT_COLLECTIONS_INVALID: ${detail}`);
}

function parsePrebuiltCollectionsJson(raw: string): PrebuiltCollectionEntry[] {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) {
    return [];
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed) as unknown;
  } catch (error) {
    throw new Error(
      `CONTRACT_PREBUILT_COLLECTIONS_INVALID: malformed JSON (${error instanceof Error ? error.message : String(error)})`,
      { cause: error }
    );
  }

  let entriesRaw: unknown[];
  if (Array.isArray(parsed)) {
    entriesRaw = parsed;
  } else if (isPlainObject(parsed)) {
    if (parsed.schemaVersion !== 1) {
      failPrebuiltCollections('schemaVersion must be 1');
    }
    if (!Array.isArray(parsed.collections)) {
      failPrebuiltCollections('collections must be an array when schemaVersion is set');
    }
    entriesRaw = parsed.collections;
  } else {
    failPrebuiltCollections('expected a JSON array or {schemaVersion:1,collections:[]}');
  }

  const seenRoles = new Set<PrebuiltCollectionRole>();
  const entries: PrebuiltCollectionEntry[] = [];

  for (const [index, value] of entriesRaw.entries()) {
    if (!isPlainObject(value)) {
      failPrebuiltCollections(`collections[${index}] must be an object`);
    }
    const roleRaw = String(value.role ?? '').trim();
    if (!PREBUILT_COLLECTION_ROLES.has(roleRaw as PrebuiltCollectionRole)) {
      failPrebuiltCollections(
        `collections[${index}].role must be one of baseline|smoke|contract`
      );
    }
    const role = roleRaw as PrebuiltCollectionRole;
    if (seenRoles.has(role)) {
      failPrebuiltCollections(`duplicate role ${role}`);
    }
    seenRoles.add(role);

    const collectionPath = String(
      value.collectionPath ?? value.path ?? ''
    ).trim();
    if (!collectionPath || hasControlCharacter(collectionPath)) {
      failPrebuiltCollections(
        `collections[${index}].collectionPath must be a non-empty confined relative path`
      );
    }

    const cloudId = String(value.cloudId ?? '').trim();
    if (!cloudId || !PREBUILT_CLOUD_ID.test(cloudId)) {
      failPrebuiltCollections(
        `collections[${index}].cloudId must be a non-empty Postman collection id`
      );
    }

    let payloadDigest: string | undefined;
    if (Object.prototype.hasOwnProperty.call(value, 'payloadDigest')) {
      const payloadDigestRaw = value.payloadDigest;
      if (payloadDigestRaw !== undefined && payloadDigestRaw !== null) {
        payloadDigest = String(payloadDigestRaw).trim();
        if (!SHA256_HEX.test(payloadDigest)) {
          failPrebuiltCollections(
            `collections[${index}].payloadDigest must be lowercase 64-hex`
          );
        }
      }
    }

    const artifactDigest = String(value.artifactDigest ?? '').trim();
    if (!SHA256_HEX.test(artifactDigest)) {
      failPrebuiltCollections(
        `collections[${index}].artifactDigest must be lowercase 64-hex`
      );
    }

    entries.push({
      role,
      collectionPath,
      cloudId,
      ...(payloadDigest !== undefined ? { payloadDigest } : {}),
      artifactDigest
    });
  }

  return entries;
}

function assertPathWithinArtifactRoot(
  targetPath: string,
  artifactDir: string,
  fieldName: string
): string {
  assertPathWithinCwd(targetPath, fieldName);
  assertPathWithinCwd(artifactDir, 'artifact-dir');

  const cwd = realpathSync(process.cwd());
  const artifactRoot = path.resolve(cwd, artifactDir.trim());
  const resolved = path.resolve(cwd, targetPath.trim());
  const relativeToArtifact = path.relative(artifactRoot, resolved);
  if (
    !relativeToArtifact ||
    relativeToArtifact.startsWith('..') ||
    path.isAbsolute(relativeToArtifact)
  ) {
    failPrebuiltCollections(
      `${fieldName} must stay under artifact-dir (${artifactDir}); received ${targetPath}`
    );
  }

  let existingPath = resolved;
  while (!existsSync(existingPath)) {
    const parent = path.dirname(existingPath);
    if (parent === existingPath) {
      break;
    }
    existingPath = parent;
  }
  const realExisting = realpathSync(existingPath);
  const realArtifactRoot = existsSync(artifactRoot) ? realpathSync(artifactRoot) : undefined;
  const realRelative = realArtifactRoot ? path.relative(realArtifactRoot, realExisting) : '';
  if (realArtifactRoot && (realRelative.startsWith('..') || path.isAbsolute(realRelative))) {
    failPrebuiltCollections(
      `${fieldName} resolves outside artifact-dir via symlink; received ${targetPath}`
    );
  }

  return normalizeToPosix(path.relative(cwd, resolved));
}

export type PrebuiltDirectoryTraversalIdentityOptions = {
  /** Injectable canonical path resolver; production uses realpathSync.native. */
  resolveCanonicalPath?: (absolutePath: string) => string;
  /** Injectable platform; production uses process.platform. */
  platform?: NodeJS.Platform;
};

/**
 * Directory identity for prebuilt tree cycle detection.
 * Win32: always lowercased canonical realpath (directory inode pairs may be
 * nonzero yet non-unique).
 * Non-Windows nonzero inode: stable `${dev}:${ino}`.
 * Non-Windows zero inode: canonical path via realpathSync.native.
 */
export function prebuiltDirectoryTraversalIdentity(
  absolutePath: string,
  stats: { dev: number; ino: number | bigint },
  options: PrebuiltDirectoryTraversalIdentityOptions = {}
): string {
  const platform = options.platform ?? process.platform;
  const inodeIsZero = stats.ino === 0 || stats.ino === 0n;
  if (platform !== 'win32' && !inodeIsZero) {
    return `${stats.dev}:${stats.ino}`;
  }

  const resolveCanonicalPath =
    options.resolveCanonicalPath ?? ((candidate) => realpathSync.native(candidate));
  const canonical = resolveCanonicalPath(absolutePath);
  return platform === 'win32' ? canonical.toLowerCase() : canonical;
}

function listPrebuiltCollectionTreeFiles(
  collectionPath: string,
  artifactDir: string
): PrebuiltTreeFileMeta[] {
  const confined = assertPathWithinArtifactRoot(
    collectionPath,
    artifactDir,
    'prebuilt collection path'
  );
  const absRoot = path.resolve(process.cwd(), confined);
  if (!existsSync(absRoot)) {
    return [];
  }

  let rootStat;
  try {
    rootStat = lstatSync(absRoot);
  } catch {
    return [];
  }
  if (rootStat.isSymbolicLink()) {
    failPrebuiltCollections(
      `prebuilt collection path must not be a symlink; received ${collectionPath}`
    );
  }
  if (!rootStat.isDirectory()) {
    return [];
  }

  const files: PrebuiltTreeFileMeta[] = [];
  const pendingDirectories: Array<{ absolute: string; depth: number }> = [{ absolute: absRoot, depth: 0 }];
  const seenDirectories = new Set<string>();
  let traversalEntries = 1;
  let totalBytes = 0;

  while (pendingDirectories.length > 0) {
    const current = pendingDirectories.pop();
    if (!current) {
      break;
    }
    const { absolute: currentAbsolute, depth: currentDepth } = current;
    const currentStat = lstatSync(currentAbsolute);
    if (currentStat.isSymbolicLink() || !currentStat.isDirectory()) {
      failPrebuiltCollections(
        `prebuilt collection tree directory changed or became unsupported at ${normalizeToPosix(path.relative(absRoot, currentAbsolute)) || '.'}`
      );
    }
    const currentKey = prebuiltDirectoryTraversalIdentity(currentAbsolute, currentStat);
    if (seenDirectories.has(currentKey)) {
      failPrebuiltCollections(
        `prebuilt collection tree directory cycle detected at ${normalizeToPosix(path.relative(absRoot, currentAbsolute)) || '.'}`
      );
    }
    seenDirectories.add(currentKey);

    const entries = readdirSync(currentAbsolute, { withFileTypes: true }).sort((left, right) =>
      left.name.localeCompare(right.name)
    );
    for (const entry of entries) {
      traversalEntries += 1;
      if (traversalEntries > PREBUILT_COLLECTION_MAX_TRAVERSAL_ENTRIES) {
        failPrebuiltCollections(
          `prebuilt collection tree exceeded the ${PREBUILT_COLLECTION_MAX_TRAVERSAL_ENTRIES} traversal-entry budget`
        );
      }
      const abs = path.join(currentAbsolute, entry.name);
      if (entry.isSymbolicLink()) {
        failPrebuiltCollections(
          `prebuilt collection tree must not contain symlinks; received ${normalizeToPosix(path.relative(absRoot, abs))}`
        );
      }
      if (entry.isDirectory()) {
        const nextDepth = currentDepth + 1;
        if (nextDepth > PREBUILT_COLLECTION_MAX_DEPTH) {
          failPrebuiltCollections(
            `prebuilt collection tree exceeded the ${PREBUILT_COLLECTION_MAX_DEPTH} directory-depth budget`
          );
        }
        pendingDirectories.push({ absolute: abs, depth: nextDepth });
        continue;
      }
      if (!entry.isFile()) {
        failPrebuiltCollections(
          `prebuilt collection tree contains unsupported entry type at ${normalizeToPosix(path.relative(absRoot, abs))}`
        );
      }
      const fileLstat = lstatSync(abs);
      if (fileLstat.isSymbolicLink() || !fileLstat.isFile()) {
        failPrebuiltCollections(
          `prebuilt collection tree file changed or became unsupported at ${normalizeToPosix(path.relative(absRoot, abs))}`
        );
      }
      if (fileLstat.size > PREBUILT_COLLECTION_MAX_FILE_BYTES) {
        failPrebuiltCollections(
          `prebuilt collection tree file ${normalizeToPosix(path.relative(absRoot, abs))} exceeds the ${PREBUILT_COLLECTION_MAX_FILE_BYTES / (1024 * 1024)} MiB individual-file budget`
        );
      }
      totalBytes += fileLstat.size;
      if (totalBytes > PREBUILT_COLLECTION_MAX_TOTAL_BYTES) {
        failPrebuiltCollections(
          `prebuilt collection tree exceeded the ${PREBUILT_COLLECTION_MAX_TOTAL_BYTES / (1024 * 1024)} MiB total-byte budget`
        );
      }
      files.push({
        absolute: abs,
        relative: normalizeToPosix(path.relative(absRoot, abs)),
        dev: fileLstat.dev,
        ino: fileLstat.ino,
        size: fileLstat.size
      });
    }
  }

  files.sort((a, b) => a.relative.localeCompare(b.relative));
  return files;
}

function validateCanonicalV3CollectionFile(relative: string, bytes: Buffer): void {
  let expectedKind: 'collection' | 'request' | 'example' | 'message';
  if (/(^|\/)\.resources\/definition\.yaml$/.test(relative)) {
    expectedKind = 'collection';
  } else if (relative.endsWith('.request.yaml')) {
    expectedKind = 'request';
  } else if (relative.endsWith('.example.yaml')) {
    expectedKind = 'example';
  } else if (relative.endsWith('.message.yaml')) {
    expectedKind = 'message';
  } else {
    failPrebuiltCollections(`prebuilt collection tree contains unexpected file ${relative}`);
  }

  let parsed: unknown;
  try {
    parsed = loadYaml(bytes.toString('utf8'));
  } catch (error) {
    failPrebuiltCollections(
      `prebuilt collection tree contains malformed YAML at ${relative} (${error instanceof Error ? error.message : String(error)})`
    );
  }
  if (!isPlainObject(parsed)) {
    failPrebuiltCollections(`prebuilt collection tree file ${relative} must contain a YAML mapping`);
  }
  const kind = typeof parsed.$kind === 'string' ? parsed.$kind.trim() : '';
  if (!kind) {
    failPrebuiltCollections(`prebuilt collection tree file ${relative} must contain a nonempty $kind`);
  }
  const agrees = expectedKind === 'collection'
    ? kind === 'collection'
    : kind.endsWith(`-${expectedKind}`);
  if (!agrees) {
    failPrebuiltCollections(
      `prebuilt collection tree file ${relative} has $kind ${kind} inconsistent with its filename`
    );
  }
}

async function digestAndValidatePrebuiltCollectionTree(
  files: PrebuiltTreeFileMeta[],
  onFile?: (file: PrebuiltTreeFileMeta, bytes: Buffer) => void
): Promise<string> {
  if (!files.some((file) => file.relative === '.resources/definition.yaml')) {
    failPrebuiltCollections('prebuilt collection tree is missing .resources/definition.yaml');
  }

  const hash = createHash('sha256');
  for (const file of files) {
    let bytes: Buffer;
    try {
      bytes = await appendArtifactDigestFileStreaming(hash, file.relative, file.absolute, {
        dev: file.dev,
        ino: file.ino,
        size: file.size
      });
    } catch (error) {
      if (error instanceof ArtifactDigestStreamError) {
        failPrebuiltCollections(error.message);
      }
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'ELOOP' || code === 'EPERM') {
        failPrebuiltCollections(
          `prebuilt collection tree file became a symlink or unsupported node at ${file.relative}`
        );
      }
      failPrebuiltCollections(
        `prebuilt collection tree file changed or became unsupported at ${file.relative}`
      );
    }

    validateCanonicalV3CollectionFile(file.relative, bytes);
    onFile?.(file, bytes);
  }

  return hash.digest('hex');
}

async function preparePrebuiltCollections(
  inputs: ResolvedInputs
): Promise<Map<PrebuiltCollectionRole, PreparedPrebuiltCollectionEntry>> {
  const prepared = new Map<PrebuiltCollectionRole, PreparedPrebuiltCollectionEntry>();
  for (const entry of parsePrebuiltCollectionsJson(inputs.prebuiltCollectionsJson ?? '')) {
    const confinedPath = assertPathWithinArtifactRoot(
      entry.collectionPath,
      inputs.artifactDir,
      `prebuilt ${entry.role} collection path`
    );
    const absolute = path.resolve(process.cwd(), confinedPath);
    if (!existsSync(absolute)) {
      prepared.set(entry.role, { entry, confinedPath });
      continue;
    }
    const files = listPrebuiltCollectionTreeFiles(confinedPath, inputs.artifactDir);
    const artifactDigest = await digestAndValidatePrebuiltCollectionTree(files);
    prepared.set(entry.role, {
      entry,
      confinedPath,
      artifactDigest
    });
  }
  return prepared;
}

/**
 * Attempt digest-bound reuse of a bootstrap-materialized Collection v3 tree.
 * Returns true when the entry exactly matches path, cloud ID, canonical tree,
 * and artifactDigest. Ordinary mismatches return false (caller cloud-exports).
 * Hostile/malformed trees fail closed via thrown CONTRACT_* errors.
 */
function tryReusePrebuiltCollection(options: {
  prepared: PreparedPrebuiltCollectionEntry;
  expectedPath: string;
  expectedCloudId: string;
}): boolean {
  const { prepared, expectedPath, expectedCloudId } = options;
  const { entry } = prepared;
  if (!expectedCloudId || entry.cloudId !== expectedCloudId) {
    return false;
  }

  const expectedNormalized = canonicalizeRelativePath(expectedPath);
  const entryNormalized = canonicalizeRelativePath(entry.collectionPath);
  if (entryNormalized !== expectedNormalized) {
    return false;
  }

  // Path confinement / symlink escape fail closed before ordinary mismatch.
  // Confinement (realpath-relative) remains authoritative after path form normalization.
  const confined = canonicalizeRelativePath(prepared.confinedPath);
  if (confined !== expectedNormalized) {
    return false;
  }

  const expectedName = path.posix.basename(expectedNormalized);
  if (path.posix.basename(confined) !== expectedName) {
    return false;
  }

  return prepared.artifactDigest === entry.artifactDigest;
}

function normalizeTrustedPrivateMockRootScripts(
  value: unknown,
  role: PrebuiltCollectionRole
): Record<string, unknown>[] {
  if (value === undefined || value === null) {
    return [];
  }
  if (!Array.isArray(value) || value.some((entry) => !isPlainObject(entry))) {
    failPrebuiltCollections(
      `prebuilt ${role} collection root scripts must be an array of mappings`
    );
  }
  return value.map((entry) => ({ ...(entry as Record<string, unknown>) }));
}

function serializePrivateMockArtifactNode(node: Record<string, unknown>): Buffer {
  return Buffer.from(dumpYaml(node, {
    lineWidth: -1,
    noRefs: true,
    sortKeys: false
  }));
}

async function planPrivateMockPrebuiltArtifact(options: {
  role: PrebuiltCollectionRole;
  collectionId: string;
  expectedPath: string;
  artifactDir: string;
  prepared?: PreparedPrebuiltCollectionEntry;
}): Promise<PrivateMockPrebuiltPlan | undefined> {
  const { role, collectionId, expectedPath, artifactDir, prepared } = options;
  if (!prepared || !tryReusePrebuiltCollection({
    prepared,
    expectedPath,
    expectedCloudId: collectionId
  })) {
    return undefined;
  }

  const files = listPrebuiltCollectionTreeFiles(prepared.confinedPath, artifactDir);
  const updates: PrivateMockArtifactFileUpdate[] = [];
  let rootScripts: Record<string, unknown>[] | undefined;
  const stripManagedBlocks = isPrivateMockLegacyExportCleanupEnabled();
  const currentDigest = await digestAndValidatePrebuiltCollectionTree(files, (file, original) => {
    let parsed: unknown;
    try {
      parsed = loadYaml(original.toString('utf8'));
    } catch (error) {
      failPrebuiltCollections(
        `prebuilt ${role} collection changed to malformed YAML at ${file.relative} (${error instanceof Error ? error.message : String(error)})`
      );
    }
    if (!isPlainObject(parsed)) {
      failPrebuiltCollections(
        `prebuilt ${role} collection file ${file.relative} must contain a YAML mapping`
      );
    }

    let nextNode: Record<string, unknown> | undefined;
    if (file.relative === '.resources/definition.yaml') {
      rootScripts = normalizeTrustedPrivateMockRootScripts(parsed.scripts, role);
      if (!rootScripts.some((script) => isManagedPrivateMockAuthRootHook(script))) {
        nextNode = {
          ...parsed,
          scripts: [
            ...rootScripts,
            {
              type: PRIVATE_MOCK_AUTH_ROOT_TYPE,
              code: PRIVATE_MOCK_AUTH_ROOT_SCRIPT,
              language: 'text/javascript'
            }
          ]
        };
      }
    } else {
      const cleaned = applyPrivateMockArtifactNodeCleanup(parsed, { stripManagedBlocks });
      if (cleaned.strippedBlocks > 0) {
        nextNode = cleaned.node;
      }
    }

    if (nextNode) {
      const next = serializePrivateMockArtifactNode(nextNode);
      if (!next.equals(original)) {
        updates.push({
          absolute: file.absolute,
          relative: file.relative,
          original: Buffer.from(original),
          next
        });
      }
    }
  });

  if (currentDigest !== prepared.entry.artifactDigest) {
    failPrebuiltCollections(
      `prebuilt ${role} collection changed after initial validation; expected artifactDigest ${prepared.entry.artifactDigest}, observed ${currentDigest}`
    );
  }
  if (!rootScripts) {
    failPrebuiltCollections(`prebuilt ${role} collection root definition disappeared`);
  }
  return { prepared, rootScripts, updates };
}

function applyPrivateMockPrebuiltPlans(plans: PrivateMockPrebuiltPlan[]): void {
  const updates = plans.flatMap((plan) => plan.updates);
  const seen = new Set<string>();
  for (const update of updates) {
    if (seen.has(update.absolute)) {
      failPrebuiltCollections(
        `private-mock artifact plan addressed ${update.relative} more than once`
      );
    }
    seen.add(update.absolute);
    let current: Buffer;
    try {
      const stat = lstatSync(update.absolute);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        failPrebuiltCollections(
          `prebuilt collection tree file changed or became unsupported at ${update.relative}`
        );
      }
      current = readFileSync(update.absolute);
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('CONTRACT_PREBUILT_COLLECTIONS_INVALID:')) {
        throw error;
      }
      failPrebuiltCollections(
        `prebuilt collection tree file changed or became unreadable at ${update.relative}`
      );
    }
    if (!current.equals(update.original)) {
      failPrebuiltCollections(
        `prebuilt collection tree file changed before private-mock reconciliation at ${update.relative}`
      );
    }
  }

  const written: PrivateMockArtifactFileUpdate[] = [];
  try {
    for (const update of updates) {
      writeFileSync(update.absolute, update.next);
      written.push(update);
    }
  } catch (error) {
    for (const update of written.reverse()) {
      try {
        writeFileSync(update.absolute, update.original);
      } catch {
        // Preserve the original write error; the next run revalidates every byte.
      }
    }
    throw error;
  }

  for (const plan of plans) {
    plan.prepared.privateMockArtifactReady = true;
  }
}

async function preparePrivateMockCloudCollection(
  role: PrebuiltCollectionRole,
  collectionId: string,
  postman: RepoSyncDependencies['postman']
): Promise<Record<string, unknown>> {
  const snapshot = await postman.getCollection(collectionId) as Record<string, unknown>;
  const v3Collection = convertV2CollectionToV3Collection(snapshot);
  const { collection } = applyPrivateMockExportCleanup(v3Collection, {
    stripManagedBlocks: isPrivateMockLegacyExportCleanupEnabled()
  });
  if (!verifyPrivateMockRootHook(collection)) {
    throw new Error(
      `PRIVATE_MOCK_AUTH_ROOT_UNVERIFIED: Managed root hook missing from populated ${role} collection snapshot ${collectionId}`
    );
  }
  return collection;
}

const ARTIFACT_ACQUISITION_WIDTH = 2;

async function runBoundedInOrder<T, R>(
  items: readonly T[],
  width: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const failures = new Map<number, unknown>();
  const runWorker = async (): Promise<void> => {
    while (failures.size === 0 && nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      try {
        results[index] = await worker(items[index], index);
      } catch (error) {
        failures.set(index, error);
        return;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, () => runWorker()));
  const failedIndex = Math.min(...failures.keys());
  if (Number.isFinite(failedIndex)) {
    throw failures.get(failedIndex);
  }
  return results;
}

type CollectionArtifactAcquisition = {
  reusePrebuilt: boolean;
  cloudCollection?: Record<string, unknown>;
};

async function acquireCollectionArtifact(options: {
  role: PrebuiltCollectionRole;
  collectionId: string;
  dirName: string;
  collectionsDir: string;
  prebuiltByRole: Map<PrebuiltCollectionRole, PreparedPrebuiltCollectionEntry>;
  postman: RepoSyncDependencies['postman'];
  core: RepoSyncDependencies['core'];
  privateMockAuth?: boolean;
}): Promise<CollectionArtifactAcquisition> {
  const { role, collectionId, dirName, collectionsDir, prebuiltByRole, postman, core, privateMockAuth = false } = options;
  const expectedPath = `${collectionsDir}/${dirName}`;
  const entry = prebuiltByRole.get(role);
  const exactPrebuilt = Boolean(entry && tryReusePrebuiltCollection({
    prepared: entry,
    expectedPath,
    expectedCloudId: collectionId
  }));
  const reusePrebuilt = exactPrebuilt && (!privateMockAuth || entry?.privateMockArtifactReady === true);
  if (reusePrebuilt) {
    core.info(
      privateMockAuth
        ? `Reusing locally reconciled private-mock ${role} collection tree at ${expectedPath} (source artifactDigest match)`
        : `Reusing prebuilt ${role} collection tree at ${expectedPath} (artifactDigest match)`
    );
    return { reusePrebuilt: true };
  }
  if (entry) {
    core.info(privateMockAuth
      ? `Private mock has no locally reconciled exact prebuilt ${role} collection; reading populated cloud snapshot`
      : `Prebuilt ${role} collection entry present but did not exactly match; reading populated cloud snapshot`);
  }
  const cloud = privateMockAuth
    ? await preparePrivateMockCloudCollection(role, collectionId, postman)
    : await postman.getCollection(collectionId) as Record<string, unknown>;
  return { reusePrebuilt: false, cloudCollection: cloud };
}

async function exportCollectionArtifact(options: {
  role: PrebuiltCollectionRole;
  collectionId: string;
  dirName: string;
  collectionsDir: string;
  artifactDir: string;
  acquisition: CollectionArtifactAcquisition;
}): Promise<string | undefined> {
  const {
    collectionId,
    dirName,
    collectionsDir,
    artifactDir,
    acquisition
  } = options;
  if (!collectionId) {
    return undefined;
  }

  const expectedPath = `${collectionsDir}/${dirName}`;
  if (acquisition.reusePrebuilt) {
    return `../${expectedPath}`;
  }
  assertPathWithinArtifactRoot(expectedPath, artifactDir, 'collection target');
  await convertAndSplitAnyCollection(
    acquisition.cloudCollection as Parameters<typeof convertAndSplitAnyCollection>[0],
    expectedPath
  );
  return `../${expectedPath}`;
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 31 || code === 127) {
      return true;
    }
  }
  return false;
}


export function assertPathWithinCwd(targetPath: string, fieldName: string): void {
  const originalPath = String(targetPath || '');
  const rawPath = originalPath.trim();
  const segments = rawPath.split(/[\\/]+/).filter(Boolean);
  if (
    !rawPath ||
    hasControlCharacter(originalPath) ||
    path.isAbsolute(rawPath) ||
    path.win32.isAbsolute(rawPath) ||
    segments.includes('..') ||
    rawPath.startsWith(':') ||
    hasControlCharacter(rawPath)
  ) {
    throw new Error(`${fieldName} must stay within the repository root; received ${targetPath}`);
  }

  const base = realpathSync(process.cwd());
  const resolved = path.resolve(base, rawPath);
  const relative = path.relative(base, resolved);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`${fieldName} must stay within the repository root; received ${targetPath}`);
  }

  let existingPath = resolved;
  while (!existsSync(existingPath)) {
    const parent = path.dirname(existingPath);
    if (parent === existingPath) {
      break;
    }
    existingPath = parent;
  }

  const realExistingPath = realpathSync(existingPath);
  const realRelative = path.relative(base, realExistingPath);
  if (realRelative.startsWith('..') || path.isAbsolute(realRelative)) {
    throw new Error(`${fieldName} must stay within the repository root; received ${targetPath}`);
  }
}

async function exportArtifacts(
  inputs: ResolvedInputs,
  dependencies: RepoSyncDependencies,
  envUids: Record<string, string>,
  assetProjectName: string,
  options: {
    isCanonicalWriter: boolean;
    workspaceLinkStatus: Status;
    priorWorkspaceId?: string;
    existingSpecs?: CloudResourceMap;
    mockEnvironmentUid?: string;
    releaseLabel?: string;
    priorState?: PostmanResourcesState | null;
    /** Manifest ownership from the environment sync, keyed by environment name. */
    environmentOwnership: Record<string, EnvironmentManifestOwnership>;
    preparedPrebuiltCollections: Map<PrebuiltCollectionRole, PreparedPrebuiltCollectionEntry>;
    privateMockAuth?: boolean;
  }
): Promise<void> {
  if (!inputs.workspaceId) {
    return;
  }

  if (inputs.onboardingScope === 'full') {
    assertPathWithinCwd(inputs.artifactDir, 'artifact-dir');
  }
  if (inputs.onboardingScope === 'full' && inputs.generateCiWorkflow) {
    assertPathWithinCwd(inputs.ciWorkflowPath, 'ci-workflow-path');
  }

  const collectionsDir = `${inputs.artifactDir}/collections`;
  const environmentsDir = `${inputs.artifactDir}/environments`;
  const flowsDir = `${inputs.artifactDir}/flows`;
  const globalsDir = `${inputs.artifactDir}/globals`;
  const mocksDir = `${inputs.artifactDir}/mocks`;
  const specsDir = `${inputs.artifactDir}/specs`;

  const manifestCollections: Record<string, string> = {};
  const artifactDirPrefix = canonicalizeRelativePath(inputs.artifactDir);
  const { discoveredSpecs, mappedSpec } =
    inputs.onboardingScope === 'spec-only' && !inputs.specId
      ? { discoveredSpecs: [], mappedSpec: undefined }
      : resolveLocalSpecReferences(inputs.specPath, '.', {
          ignoredPrefixes: artifactDirPrefix ? [artifactDirPrefix, '.postman'] : ['.postman']
        });
  const mappedSpecCloudKey =
    mappedSpec && inputs.specId
      ? buildMappedSpecCloudKey(
          mappedSpec.configRelativePath,
          inputs.specSyncMode,
          options.releaseLabel
        )
      : undefined;

  const durableWorkspaceId = resolveDurableWorkspaceId({
    candidateId: inputs.workspaceId,
    priorId: options.priorWorkspaceId,
    workspaceLinkEnabled: inputs.workspaceLinkEnabled,
    workspaceLinkStatus: options.workspaceLinkStatus
  });
  const priorWorkspaceId = options.priorWorkspaceId?.trim();
  const preservePriorWorkspaceResources = Boolean(
    durableWorkspaceId &&
    priorWorkspaceId &&
    durableWorkspaceId === priorWorkspaceId
  );

  if (inputs.onboardingScope === 'spec-only') {
    if (!options.isCanonicalWriter) {
      dependencies.core.info(
        'onboarding-scope=spec-only; skipping .postman/resources.yaml write on non-canonical run.'
      );
      return;
    }
    ensureDir('.postman');
    assertPathWithinCwd('.postman/resources.yaml', 'resources state target');
    writeFileSync('.postman/resources.yaml', buildResourcesManifest({
      workspaceId: durableWorkspaceId,
      collectionMap: {},
      envMap: {},
      artifactDir: inputs.artifactDir,
      projectName: inputs.projectName,
      localSpecRefs: discoveredSpecs.map((spec) => spec.configRelativePath),
      mappedSpecRef: mappedSpecCloudKey,
      specId: inputs.specId || undefined,
      existingSpecs: preservePriorWorkspaceResources ? options.existingSpecs : undefined,
      priorState: options.priorState,
      preserveGeneratedAssets: preservePriorWorkspaceResources
    }));
    dependencies.core.info(
      'onboarding-scope=spec-only; updated only workspace/spec state in .postman/resources.yaml.'
    );
    return;
  }

  const prebuiltByRole = options.preparedPrebuiltCollections;
  const privateMockAuth = options.privateMockAuth === true;

  const collectionSpecs = [
    { role: 'baseline' as const, collectionId: inputs.baselineCollectionId, dirName: getCollectionDirectoryName('Baseline', assetProjectName) },
    { role: 'smoke' as const, collectionId: inputs.smokeCollectionId, dirName: getCollectionDirectoryName('Smoke', assetProjectName) },
    { role: 'contract' as const, collectionId: inputs.contractCollectionId, dirName: getCollectionDirectoryName('Contract', assetProjectName) }
  ].filter((spec) => Boolean(spec.collectionId));
  const collectionStartedAt = Date.now();
  let collectionStatus = 'success';
  let acquisitions: CollectionArtifactAcquisition[];
  try {
    acquisitions = await runBoundedInOrder(collectionSpecs, ARTIFACT_ACQUISITION_WIDTH, (spec) =>
      acquireCollectionArtifact({
        ...spec,
        collectionsDir,
        prebuiltByRole,
        postman: dependencies.postman,
        core: dependencies.core,
        privateMockAuth
      })
    );
  } catch (error) {
    collectionStatus = 'failed';
    throw error;
  } finally {
    dependencies.core.info(
      `collection-acquisition count=${collectionSpecs.length} width=${ARTIFACT_ACQUISITION_WIDTH} ms=${Date.now() - collectionStartedAt} status=${collectionStatus}`
    );
  }
  for (const [index, spec] of collectionSpecs.entries()) {
    const ref = await exportCollectionArtifact({
      ...spec,
      collectionsDir,
      artifactDir: inputs.artifactDir,
      acquisition: acquisitions[index]
    });
    if (ref) {
      manifestCollections[ref] = spec.collectionId;
    }
  }

  ensureDir(collectionsDir);
  ensureDir(environmentsDir);
  ensureDir(flowsDir);
  ensureDir(globalsDir);
  ensureDir(mocksDir);
  ensureDir(specsDir);
  ensureDir('.postman');
  const globalsFilePath = `${globalsDir}/workspace.globals.yaml`;
  if (!existsSync(globalsFilePath)) {
    writeFileSync(globalsFilePath, 'name: Globals\nvalues: []\n');
  }
  if (inputs.generateCiWorkflow) {
    const ciDir = inputs.ciWorkflowPath.split('/').slice(0, -1).join('/');
    if (ciDir) {
      ensureDir(ciDir);
    }
  }

  const environmentSpecs = [
    ...Object.entries(envUids).map(([envName, envUid]) => {
      const ownership = options.environmentOwnership[envName];
      if (!ownership) {
        // Treating a gap as unowned would trip the unowned-target preflight and
        // abort a healthy run, so fail with the real cause instead.
        throw new Error(
          `environment "${envName}" has a UID but no manifest ownership entry; environment sync and artifact export disagree`
        );
      }
      return {
        kind: 'environment' as const,
        envName,
        envUid,
        filePath: `${environmentsDir}/${environmentFileName(inputs.projectName, envName)}`,
        currentUid: ownership.currentUid,
        legacyUid: ownership.legacyUid,
        legacyFilePath: ownership.legacyUid === envUid
          ? `${environmentsDir}/${envName}.postman_environment.json`
          : undefined
      };
    }),
    ...(options.mockEnvironmentUid ? [{
      kind: 'mock' as const,
      envName: 'manual-validation',
      envUid: options.mockEnvironmentUid,
      filePath: `${mocksDir}/manual-validation.postman_environment.json`,
      currentUid: undefined,
      legacyUid: undefined,
      legacyFilePath: undefined
    }] : [])
  ];
  const environmentStartedAt = Date.now();
  let environmentStatus = 'success';
  let environmentPayloads: unknown[];
  try {
    environmentPayloads = await runBoundedInOrder(
      environmentSpecs,
      ARTIFACT_ACQUISITION_WIDTH,
      (spec) => dependencies.postman.getEnvironment(spec.envUid)
    );
  } catch (error) {
    environmentStatus = 'failed';
    throw error;
  } finally {
    dependencies.core.info(
      `environment-artifact-acquisition count=${environmentSpecs.length} width=${ARTIFACT_ACQUISITION_WIDTH} ms=${Date.now() - environmentStartedAt} status=${environmentStatus}`
    );
  }
  const legacyEnvironmentCleanupPaths: string[] = [];
  for (const [index, spec] of environmentSpecs.entries()) {
    if (spec.kind === 'mock') {
      assertPathWithinCwd(spec.filePath, 'environment target');
      writeJsonFile(spec.filePath, sanitizeMockEnvironmentArtifact(environmentPayloads[index]), true);
      continue;
    }
    assertEnvironmentTargetAvailable({
      filePath: spec.filePath,
      currentUid: spec.currentUid
    });
    writeFileSync(
      spec.filePath,
      serializeEnvironmentYaml(environmentPayloads[index], `${inputs.projectName} - ${spec.envName}`)
    );
    if (spec.legacyFilePath) {
      legacyEnvironmentCleanupPaths.push(spec.legacyFilePath);
    }
  }

  assertPathWithinCwd('.postman/resources.yaml', 'resources state target');
  writeFileSync('.postman/resources.yaml', buildResourcesManifest({
    workspaceId: durableWorkspaceId,
    collectionMap: manifestCollections,
    envMap: envUids,
    artifactDir: inputs.artifactDir,
    projectName: inputs.projectName,
    localSpecRefs: discoveredSpecs.map((spec) => spec.configRelativePath),
    mappedSpecRef: mappedSpecCloudKey,
    specId: inputs.specId || undefined,
    existingSpecs: options.existingSpecs,
    priorState: options.priorState,
    // The export path always rewrites collections from this run, but keeps prior
    // environments so an environment tracked by an earlier run is not dropped.
    preserveGeneratedAssets: false,
    preservePriorEnvironmentAssets: preservePriorWorkspaceResources
  }));
  for (const legacyFilePath of legacyEnvironmentCleanupPaths) {
    assertPathWithinCwd(legacyFilePath, 'legacy environment target');
    try {
      unlinkSync(legacyFilePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  // Only reconcile when a mapped spec exists and at least one collection was
  // actually exported. Env-only / zero-collection runs must leave prior bytes alone.
  if (mappedSpec && Object.keys(manifestCollections).length > 0) {
    let existingWorkflows: string | undefined;
    try {
      existingWorkflows = readFileSync('.postman/workflows.yaml', 'utf8');
    } catch {
      existingWorkflows = undefined;
    }
    assertPathWithinCwd('.postman/workflows.yaml', 'workflows state target');
    writeFileSync(
      '.postman/workflows.yaml',
      buildSpecCollectionWorkflowManifest(
        mappedSpec.configRelativePath,
        Object.keys(manifestCollections),
        existingWorkflows
      )
    );
  }
}

function renderCiWorkflow(inputs: ResolvedInputs, privateMockAuth: boolean): string {
  if (inputs.ciWorkflowBase64) {
    return Buffer.from(inputs.ciWorkflowBase64, 'base64').toString('utf8');
  }
  if (inputs.provider === 'azure-devops') {
    return getCiWorkflowTemplate(inputs.provider, {
      projectName: inputs.projectName,
      postmanCliInstallUrl: inputs.postmanCliInstallUrl,
      postmanCliWindowsInstallUrl: inputs.postmanCliWindowsInstallUrl,
      runnerOs: inputs.ciRunnerOs,
      postmanRegion: inputs.postmanRegion,
      privateMockAuth
    });
  }
  return renderCiWorkflowTemplate({
    projectName: inputs.projectName,
    postmanCliInstallUrl: inputs.postmanCliInstallUrl,
    postmanCliWindowsInstallUrl: inputs.postmanCliWindowsInstallUrl,
    runnerOs: inputs.ciRunnerOs,
    postmanRegion: inputs.postmanRegion,
    privateMockAuth
  });
}

function createRepoSummary(
  outputs: RepoSyncOutputs,
  envUids: Record<string, string>,
  pushed: boolean
): string {
  return JSON.stringify({
    commitSha: outputs['commit-sha'],
    environmentCount: Object.keys(envUids).length,
    environmentSyncStatus: outputs['environment-sync-status'],
    mockEnvironmentStatus: outputs['mock-environment-status'],
    mockEnvironmentUid: outputs['mock-environment-uid'],
    mockAuthRequired: outputs['mock-auth-required'] === 'true',
    mockUrl: outputs['mock-url'],
    mockVisibility: outputs['mock-visibility'],
    monitorId: outputs['monitor-id'],
    pushed,
    resolvedCurrentRef: outputs['resolved-current-ref'],
    workspaceLinkStatus: outputs['workspace-link-status']
  });
}

async function commitAndPushGeneratedFiles(
  inputs: ResolvedInputs,
  dependencies: RepoSyncDependencies,
  privateMockAuth: boolean
): Promise<{ commitSha: string; resolvedCurrentRef: string; pushed: boolean }> {
  // File generation is independent of git mutation: mode=none still writes the
  // requested CI workflow, but never stages/commits/pushes.
  if (inputs.onboardingScope === 'full' && inputs.generateCiWorkflow) {
    const ciWorkflow = renderCiWorkflow(inputs, privateMockAuth);
    assertPathWithinCwd(inputs.ciWorkflowPath, 'ci-workflow-path');

    // Extract dir from ciWorkflowPath
    const parts = inputs.ciWorkflowPath.split('/');
    if (parts.length > 1) {
      const dir = parts.slice(0, -1).join('/');
      ensureDir(dir);
    }

    writeFileSync(inputs.ciWorkflowPath, ciWorkflow);

    // GC workflow: dedicated generated workflow for preview retention (R18a).
    // Emitted alongside the CI workflow when generate-ci-workflow is enabled;
    // never rides the smoke/contract CI template.
    if (inputs.provider === 'github' || inputs.provider === 'unknown') {
      const gcPath = '.github/workflows/postman-preview-gc.yml';
      if (inputs.ciWorkflowPath.endsWith('.github/workflows/ci.yml') || inputs.ciWorkflowPath === '.github/workflows/ci.yml') {
        assertPathWithinCwd(gcPath, 'preview GC workflow path');
        ensureDir('.github/workflows');
        writeFileSync(gcPath, renderGcWorkflowTemplate({ postmanRegion: inputs.postmanRegion, postmanStack: inputs.postmanStack }));
      }
    }
  }

  if (!dependencies.repoMutation || inputs.repoWriteMode === 'none') {
    return { commitSha: '', resolvedCurrentRef: '', pushed: false };
  }

  const provisionPath = '.github/workflows/provision.yml';
  const provisionExists = inputs.provider === 'github' && existsSync(provisionPath);
  const gcWorkflowPath = '.github/workflows/postman-preview-gc.yml';
  const gcExists = inputs.generateCiWorkflow && existsSync(gcWorkflowPath);

  const stagePaths = (inputs.onboardingScope === 'spec-only'
    ? ['.postman/resources.yaml']
    : [
        inputs.artifactDir,
        '.postman',
        inputs.generateCiWorkflow ? inputs.ciWorkflowPath : null,
        gcExists ? gcWorkflowPath : null,
        provisionExists ? provisionPath : null
      ]
  ).filter((entry) => typeof entry === 'string' && (existsSync(entry) || entry === provisionPath)) as string[];

  if (stagePaths.length === 0) {
    dependencies.core.info('No generated repository paths were found; skipping repo mutation.');
    return {
      commitSha: '',
      pushed: false,
      resolvedCurrentRef: resolveCurrentRef({
        currentRef: inputs.currentRef,
        githubHeadRef: inputs.githubHeadRef,
        githubRefName: inputs.githubRefName,
        repoWriteMode: inputs.repoWriteMode
      })
    };
  }

  const result = await dependencies.repoMutation.commitAndPush({
    repoWriteMode: inputs.repoWriteMode,
    currentRef: inputs.currentRef,
    githubHeadRef: inputs.githubHeadRef,
    githubRefName: inputs.githubRefName,
    committerName: inputs.committerName,
    committerEmail: inputs.committerEmail,
    adoToken: inputs.provider === 'azure-devops' ? inputs.adoToken : undefined,
    githubToken: inputs.provider === 'azure-devops' ? undefined : inputs.githubToken,
    fallbackToken: inputs.provider === 'azure-devops' ? undefined : inputs.ghFallbackToken,
    removePaths: inputs.onboardingScope === 'spec-only' || !provisionExists ? [] : [provisionPath],
    stagePaths
  });

  return {
    commitSha: result.commitSha,
    pushed: result.pushed,
    resolvedCurrentRef: result.resolvedCurrentRef
  };
}

export async function runRepoSync(
  inputs: ResolvedInputs,
  dependencies: RepoSyncDependencies,
  executionContext?: RepoSyncExecutionContext
): Promise<RepoSyncOutputs> {
  inputs = normalizeProgrammaticEnvironmentDefinitions(inputs);
  const telemetry = createTelemetryContext({ action: 'postman-repo-sync-action', actionVersion: resolveActionVersion(), logger: dependencies.core });
  telemetry.setTeamId(dependencies.teamId);
  const logger = resolveRepoSyncLogger(dependencies);
  // Register before the first stage can run: a credential that reaches the
  // logger after the first line is a credential that already leaked once.
  for (const secret of [
    inputs.postmanApiKey,
    inputs.postmanAccessToken,
    inputs.adoToken,
    inputs.githubToken,
    inputs.ghFallbackToken,
    inputs.sslClientCert,
    inputs.sslClientKey,
    inputs.sslClientPassphrase,
    inputs.sslExtraCaCerts
  ]) {
    logger.addSecret(secret);
  }
  logger.debug('resolved inputs', {
    project: inputs.projectName,
    collection_sync_mode: inputs.collectionSyncMode,
    spec_sync_mode: inputs.specSyncMode,
    team_id: dependencies.teamId || undefined
  });
  try {
    const result = await runRepoSyncInner(inputs, { ...dependencies, logger }, executionContext);
    telemetry.setAccountType(getMemoizedSessionIdentity()?.consumerType);
    telemetry.emitCompletion('success');
    return result;
  } catch (error) {
    telemetry.setAccountType(getMemoizedSessionIdentity()?.consumerType);
    telemetry.emitCompletion('failure');
    // The rethrow reaches setFailed, which names that the run died but not
    // where. The phase line already named the stage; this carries the cause chain.
    logger.failure('repo sync failed', error);
    throw error;
  }
}

async function runRepoSyncInner(
  inputs: ResolvedInputs,
  dependencies: RepoSyncDependencies,
  executionContext?: RepoSyncExecutionContext
): Promise<RepoSyncOutputs> {
  inputs = { ...inputs, onboardingScope: inputs.onboardingScope ?? 'full' };
  const mask = resolveRepoSyncMasker(dependencies);
  // Normally the instance runRepoSync built and registered secrets on; the
  // fallback only matters for tests that call this path directly.
  const logger = resolveRepoSyncLogger(dependencies);

  // Branch-aware sync: the effective BranchDecision (inherited from bootstrap
  // via POSTMAN_BRANCH_DECISION, or resolved locally; legacy under default
  // inputs). Gated runs never reach here (runAction short-circuits), so the
  // non-canonical tiers seen here are preview and channel.
  const branchDecision = executionContext?.branchDecision ?? decideBranchTier(inputs);
  const onboardingScope = inputs.onboardingScope;
  if (onboardingScope === 'full') {
    assertBranchAssetIds(inputs, branchDecision);
  }
  const isCanonicalWriter = branchDecision.tier === 'legacy' || branchDecision.tier === 'canonical';
  if (!isCanonicalWriter) {
    // Preview/channel runs: branch-scoped asset names; no repo-link mutation;
    // no canonical state write-back; no git push of generated state.
    if (branchDecision.tier === 'preview' && branchDecision.identity.headBranch) {
      inputs = {
        ...inputs,
        projectName: previewAssetName(inputs.projectName, branchDecision.identity.headBranch),
        workspaceLinkEnabled: false,
        environmentSyncEnabled: false,
        repoWriteMode: 'none'
      };
    } else if (branchDecision.tier === 'channel' && branchDecision.channel) {
      inputs = {
        ...inputs,
        projectName: channelAssetName(inputs.projectName, branchDecision.channel.code),
        workspaceLinkEnabled: false,
        environmentSyncEnabled: false,
        repoWriteMode: 'none'
      };
    }
    dependencies.core.info(
      `branch-aware sync: ${branchDecision.tier} run — branch-scoped asset set "${inputs.projectName}", no workspace repo-link mutation, no state write-back`
    );
  }

  const outputs = createOutputs(inputs);
  const versionRequested =
    inputs.specSyncMode === 'version' ||
    (onboardingScope === 'full' && inputs.collectionSyncMode === 'version');
  const releaseLabel = deriveReleaseLabel(inputs);
  if (versionRequested && !releaseLabel) {
    throw new Error('release-label is required when collection-sync-mode or spec-sync-mode is version');
  }
  const assetProjectName = createAssetProjectName(inputs, releaseLabel);
  const trackedState = readResourcesState();
  // State v2 (canonical-only): asset ids in tracked state belong to the
  // canonical set; non-canonical runs may reuse the workspace id (shared
  // infrastructure) but never canonical asset ids (ref-aware v1 migration).
  const resourcesState = isCanonicalWriter
    ? trackedState
    : trackedState?.workspace
      ? { workspace: trackedState.workspace }
      : null;

  // .postman/ file fallback (works for all CI providers, not just GitHub)
  if (resourcesState) {
    if (!inputs.workspaceId && resourcesState.workspace?.id) {
      inputs.workspaceId = resourcesState.workspace.id;
      dependencies.core.info('Resolved workspace-id from .postman/resources.yaml');
    }

    const cloudCollections = resourcesState.cloudResources?.collections;
    if (onboardingScope === 'full' && !inputs.baselineCollectionId) {
      inputs.baselineCollectionId =
        findCloudResourceId(cloudCollections, (filePath) => matchesBaselineCollectionResource(filePath, assetProjectName)) || '';
      if (inputs.baselineCollectionId) {
        dependencies.core.info('Resolved baseline-collection-id from .postman/resources.yaml');
      }
    }
    if (onboardingScope === 'full' && !inputs.smokeCollectionId) {
      inputs.smokeCollectionId =
        findCloudResourceId(cloudCollections, (filePath) => filePath.includes('[Smoke]')) || '';
      if (inputs.smokeCollectionId) {
        dependencies.core.info('Resolved smoke-collection-id from .postman/resources.yaml');
      }
    }
    if (onboardingScope === 'full' && !inputs.contractCollectionId) {
      inputs.contractCollectionId =
        findCloudResourceId(cloudCollections, (filePath) => filePath.includes('[Contract]')) || '';
      if (inputs.contractCollectionId) {
        dependencies.core.info('Resolved contract-collection-id from .postman/resources.yaml');
      }
    }
  }

  if (onboardingScope === 'spec-only') {
    inputs = {
      ...inputs,
      baselineCollectionId: '',
      smokeCollectionId: '',
      contractCollectionId: '',
      prebuiltCollectionsJson: undefined,
      environments: [],
      environmentUids: {},
      envRuntimeUrls: {},
      environmentSyncEnabled: false,
      systemEnvMap: {},
      generateCiWorkflow: false,
      monitorId: '',
      monitorCron: '',
      monitorType: 'cli',
      mockUrl: '',
      mockEnvironmentEnabled: false
    };
    dependencies.core.info(
      'onboarding-scope=spec-only; skipping collections, environments, mocks, monitors, exports, and generated CI.'
    );
  }

  const preparedPrebuiltCollections = onboardingScope === 'full'
    ? await logger.phase('prepare-collections', async () => preparePrebuiltCollections(inputs))
    : new Map<PrebuiltCollectionRole, PreparedPrebuiltCollectionEntry>();

  // Repo-link admission guard: Bifrost enforces global uniqueness of
  // (repository URL, path) -> workspace. Probe before any asset writes so a
  // conflict fails cleanly instead of after env/mock/monitor creation.
  let skipRepositoryLinkPost = false;
  let repositoryLinkPreflightWasFree = false;
  if (
    inputs.workspaceLinkEnabled &&
    inputs.workspaceId &&
    inputs.repoUrl &&
    dependencies.internalIntegration?.findWorkspaceForRepo
  ) {
    const probe = await dependencies.internalIntegration.findWorkspaceForRepo(
      inputs.repoUrl,
      '/'
    );
    if (probe.state === 'linked-visible') {
      if (probe.workspace.id === inputs.workspaceId) {
        skipRepositoryLinkPost = true;
        dependencies.core.info(
          `REPOSITORY_LINK_ALREADY_TARGET: Repository ${inputs.repoUrl} at path / is already linked to target workspace ${inputs.workspaceId}; continuing.`
        );
      } else {
        const ownerName = probe.workspace.name?.trim() || 'unknown';
        throw new Error(
          `REPOSITORY_LINK_CONFLICT_VISIBLE: Repository ${inputs.repoUrl} at path / is already linked to workspace ${probe.workspace.id} ("${ownerName}"). No Postman assets were changed. Reuse that workspace or disconnect it in Workspace Settings, then rerun.`
        );
      }
    } else if (probe.state === 'linked-invisible') {
      let message =
        `REPOSITORY_LINK_CONFLICT_INVISIBLE: Repository ${inputs.repoUrl} at path / is linked to workspace ${probe.workspaceId}, but these credentials cannot view it. No Postman assets were changed. Ask its owner or a team admin to disconnect it.`;
      if (inputs.orgMode) {
        message +=
          ' Verify workspace-team-id; if the owner is in another sub-team, ask that sub-team\'s admin to disconnect it.';
      }
      throw new Error(message);
    } else if (probe.state === 'free') {
      repositoryLinkPreflightWasFree = true;
    } else {
      dependencies.core.warning(
        `REPOSITORY_LINK_PREFLIGHT_UNKNOWN: Unable to determine the existing repository link (${probe.reason}); continuing and relying on link creation conflict handling.`
      );
    }
  }

  const branchAssetMarker = buildBranchAssetMarker(branchDecision, inputs);
  const { envUids, ownership: environmentOwnership } = onboardingScope === 'full'
    ? await logger.phase('sync-environments', async () =>
        upsertEnvironments(inputs, dependencies, resourcesState, branchAssetMarker)
      )
    : { envUids: {} as Record<string, string>, ownership: {} };
  outputs['environment-uids-json'] = JSON.stringify(envUids);
  dependencies.core.setOutput('environment-uids-json', outputs['environment-uids-json']);

  if (inputs.environmentSyncEnabled && inputs.workspaceId && dependencies.internalIntegration) {
    const associations = Object.entries(envUids)
      .map(([envName, envUid]) => ({
        envUid,
        systemEnvId: inputs.systemEnvMap[envName] || ''
      }))
      .filter((entry) => entry.systemEnvId);
    if (associations.length > 0) {
      try {
        await dependencies.internalIntegration.associateSystemEnvironments(
          inputs.workspaceId,
          associations
        );
        outputs['environment-sync-status'] = 'success';
      } catch (error) {
        outputs['environment-sync-status'] = 'failed';
        const associationSummary = associations
          .map((entry) => `${entry.envUid}->${entry.systemEnvId}`)
          .join(', ');
        dependencies.core.warning(
          formatOrchestrationIssue({
            operation: 'System environment association',
            entity: `workspace ${inputs.workspaceId} (${associationSummary})`,
            cause: error,
            remediation: 'verify access-token/team/system-env mapping then rerun',
            mask
          })
        );
      }
    } else if (Object.keys(envUids).length > 0) {
      // Catalog indexes the git filesystem link without system-env associations, but the
      // Catalog UI system-environment filter (Prod/Stage/Dev) hides services that have no
      // mapping — operators then report "not in catalog" even when the link succeeded.
      const configuredKeys = Object.keys(inputs.systemEnvMap).filter((key) =>
        Boolean(String(inputs.systemEnvMap[key] ?? '').trim())
      );
      if (configuredKeys.length === 0) {
        dependencies.core.warning(
          'system-env-map-json is empty while environment-sync-enabled is true. ' +
            'Workspace↔git linking still registers the service in API Catalog, but Catalog ' +
            'system-environment filters (Prod/Stage/Dev) hide services until Postman environments ' +
            'are associated. Pass system-env-map-json like {"prod":"<system-env-uuid>"} or clear ' +
            'the Catalog system-environment filter to see the service.'
        );
      } else {
        dependencies.core.warning(
          `system-env-map-json keys (${configuredKeys.join(', ')}) did not match any synced ` +
            `environment (${Object.keys(envUids).join(', ')}). No system-environment associations ` +
            'were made; Catalog system-environment filters may hide this service.'
        );
      }
    }
  }

  if (
    inputs.workspaceId &&
    inputs.baselineCollectionId &&
    Object.keys(envUids).length > 0
  ) {
    const mockEnvUid = envUids.dev || envUids.prod || Object.values(envUids)[0];
    if (mockEnvUid) {
      let resolvedMockUrl = '';
      let resolvedMockVisibility: RequestedMockVisibility | '' = '';
      const mockName = `${assetProjectName} Mock`;

      if (inputs.mockUrl) {
        let mocks: MockRecord[];
        try {
          mocks = await dependencies.postman.listMocks();
        } catch (error) {
          throw new Error(
            formatOrchestrationIssue({
              operation: 'Explicit mock-url lookup',
              entity: `mock-url ${inputs.mockUrl} workspace ${inputs.workspaceId} collection ${inputs.baselineCollectionId} environment ${mockEnvUid}`,
              cause: error,
              remediation: 'verify the URL and mock access then rerun',
              mask
            }),
            { cause: error }
          );
        }
        const resolved = resolveExplicitMock(
          mocks,
          inputs.mockUrl,
          inputs.baselineCollectionId,
          mockEnvUid,
          inputs.mockVisibility
        );
        resolvedMockUrl = resolved.mockUrl;
        resolvedMockVisibility = resolved.visibility as RequestedMockVisibility;
        dependencies.core.info(`Reusing mock from explicit input: ${resolvedMockUrl}`);
      }

      if (!resolvedMockUrl && inputs.baselineCollectionId) {
        let discovered: MockRecord | null;
        try {
          discovered = await dependencies.postman.findMockByCollection(
            inputs.baselineCollectionId,
            mockEnvUid,
            mockName
          );
        } catch (error) {
          throw new Error(
            formatOrchestrationIssue({
              operation: 'Mock discovery',
              entity: `mock "${mockName}" workspace ${inputs.workspaceId} collection ${inputs.baselineCollectionId} environment ${mockEnvUid}`,
              cause: error,
              remediation: 'verify collection/environment access then rerun',
              mask
            }),
            { cause: error }
          );
        }
        if (discovered) {
          const resolved = requireMockVisibility(discovered, inputs.mockVisibility);
          resolvedMockUrl = resolved.mockUrl;
          resolvedMockVisibility = resolved.visibility as RequestedMockVisibility;
          dependencies.core.info(`Discovered existing mock for collection ${inputs.baselineCollectionId}: ${resolvedMockUrl}`);
        }
      }

      if (!resolvedMockUrl) {
        // Downstream mock create can ESOCKETTIMEDOUT under org load. Retry the
        // whole create-or-adopt cycle: createMock re-discovers by identity first,
        // so a POST that actually landed is adopted on retry, never duplicated.
        const mockEntity =
          `mock "${mockName}" workspace ${inputs.workspaceId} collection ${inputs.baselineCollectionId} environment ${mockEnvUid}`;
        const mockRemediation = 'verify collection/environment access then rerun';
        try {
          const mock = await retry(
            () => dependencies.postman.createMock(
              inputs.workspaceId,
              mockName,
              inputs.baselineCollectionId,
              mockEnvUid,
              inputs.mockVisibility
            ),
            {
              maxAttempts: 3,
              delayMs: 2000,
              backoffMultiplier: 2,
              shouldRetry: (error) => shouldRetryMockCreate(error),
              onRetry: ({ attempt, maxAttempts, error }) => {
                dependencies.core.warning(
                  formatOrchestrationIssue({
                    operation: `Mock create attempt ${attempt}/${maxAttempts}`,
                    entity: mockEntity,
                    cause: error,
                    remediation: mockRemediation,
                    mask,
                    detail: '; retrying'
                  })
                );
              }
            }
          );
          resolvedMockUrl = mock.url;
          resolvedMockVisibility = mock.visibility ?? inputs.mockVisibility;
          dependencies.core.info(`Created new mock: ${resolvedMockUrl}`);
        } catch (error) {
          throw new Error(
            formatOrchestrationIssue({
              operation: 'Mock create',
              entity: mockEntity,
              cause: error,
              remediation: mockRemediation,
              mask
            }),
            { cause: error }
          );
        }
      }

      outputs['mock-url'] = resolvedMockUrl;
      outputs['mock-visibility'] = resolvedMockVisibility;
      outputs['mock-auth-required'] = String(resolvedMockVisibility === 'private');
      dependencies.core.setOutput('mock-url', resolvedMockUrl);
      dependencies.core.setOutput('mock-visibility', resolvedMockVisibility);
      dependencies.core.setOutput('mock-auth-required', outputs['mock-auth-required']);
      if (resolvedMockVisibility === 'private') {
        if (!dependencies.postman.configurePrivateMockRuntimeAuth) {
          throw new Error(
            'PRIVATE_MOCK_RUNTIME_AUTH_UNAVAILABLE: The Postman client cannot configure runtime x-api-key injection.'
          );
        }
        const collectionTargets = [
          { role: 'baseline' as const, collectionUid: inputs.baselineCollectionId, kind: 'Baseline' as const },
          { role: 'smoke' as const, collectionUid: inputs.smokeCollectionId, kind: 'Smoke' as const },
          { role: 'contract' as const, collectionUid: inputs.contractCollectionId, kind: 'Contract' as const }
        ].filter((target) => Boolean(target.collectionUid));
        const prebuiltPlans = new Map<PrebuiltCollectionRole, PrivateMockPrebuiltPlan>();
        for (const target of collectionTargets) {
          const plan = await planPrivateMockPrebuiltArtifact({
            role: target.role,
            collectionId: target.collectionUid,
            expectedPath: `${inputs.artifactDir}/collections/${getCollectionDirectoryName(target.kind, assetProjectName)}`,
            artifactDir: inputs.artifactDir,
            prepared: preparedPrebuiltCollections.get(target.role)
          });
          if (plan) {
            prebuiltPlans.set(target.role, plan);
          }
        }

        const configured: string[] = [];
        const configuredUids = new Set<string>();
        for (const { role, collectionUid } of collectionTargets) {
          if (configuredUids.has(collectionUid)) {
            continue;
          }
          configuredUids.add(collectionUid);
          try {
            const plansForUid = collectionTargets
              .filter((target) => target.collectionUid === collectionUid)
              .map((target) => prebuiltPlans.get(target.role))
              .filter((plan): plan is PrivateMockPrebuiltPlan => Boolean(plan));
            const trustedRootScripts = plansForUid[0]?.rootScripts;
            if (trustedRootScripts && plansForUid.some(
              (plan) => JSON.stringify(plan.rootScripts) !== JSON.stringify(trustedRootScripts)
            )) {
              failPrebuiltCollections(
                `roles sharing collection ${collectionUid} disagree on trusted root scripts`
              );
            }
            if (trustedRootScripts) {
              await dependencies.postman.configurePrivateMockRuntimeAuth(
                collectionUid,
                trustedRootScripts
              );
            } else {
              await dependencies.postman.configurePrivateMockRuntimeAuth(collectionUid);
            }
            configured.push(collectionUid);
          } catch (error) {
            throw new Error(
              `PRIVATE_MOCK_AUTH_ROOT_PATCH: Failed to install managed root hook on ${role} collection ${collectionUid}: ${mask(causeText(error))}`,
              { cause: error }
            );
          }
        }
        // Keep repository bytes untouched until every cloud collection is
        // configured. A later PATCH failure therefore cannot leave a partial
        // local private-mock artifact that might be committed on retry.
        applyPrivateMockPrebuiltPlans([...prebuiltPlans.values()]);
        if (configured.length > 0) {
          (dependencies.core.notice ?? dependencies.core.info)(
            `Private mock: installed a request hook on ${configured.length} collection(s) that sends the ` +
            `${PRIVATE_MOCK_AUTH_VARIABLE} variable as x-api-key, and only to *.mock.pstmn.io hosts. ` +
            'The generated CI workflow supplies it from the POSTMAN_API_KEY secret. For manual runs in ' +
            'the Postman app, set that variable to a key with access to the mock. No key is stored in ' +
            'the collection, environment, outputs, or repository.'
          );
        }
      }
      if (inputs.mockEnvironmentEnabled && isCanonicalWriter) {
        const mockEnvironmentUid = await upsertMockEnvironment(
          inputs,
          dependencies,
          assetProjectName,
          resolvedMockUrl,
          resolvedMockVisibility === 'private'
        );
        outputs['mock-environment-uid'] = mockEnvironmentUid;
        outputs['mock-environment-status'] = mockEnvironmentUid ? 'success' : 'failed';
      } else if (inputs.mockEnvironmentEnabled) {
        dependencies.core.warning(
          'mock-environment-enabled is skipped for preview and channel runs so manual-validation environments cannot escape branch retention cleanup.'
        );
      }
    }
  }

  if (inputs.workspaceId && inputs.smokeCollectionId && Object.keys(envUids).length > 0) {
    const monitorEnvUid = envUids.prod || envUids.dev || Object.values(envUids)[0];
    const effectiveCron = inputs.monitorCron && inputs.monitorCron.trim() ? inputs.monitorCron.trim() : '';

    if (monitorEnvUid && inputs.monitorType !== 'cli') {
      let resolvedMonitorId = '';
      const monitorName = `${assetProjectName} - Smoke Monitor`;

      const monitorRemediation =
        'verify monitor IDs/access or set monitor-cron then rerun';

      if (inputs.monitorId) {
        const valid = await dependencies.postman.monitorExists(inputs.monitorId);
        if (valid) {
          resolvedMonitorId = inputs.monitorId;
          dependencies.core.info(`Reusing monitor from explicit input: ${resolvedMonitorId}`);
        } else {
          dependencies.core.warning(
            formatOrchestrationIssue({
              operation: 'Explicit monitor-id lookup',
              entity: `monitor-id ${inputs.monitorId} workspace ${inputs.workspaceId} collection ${inputs.smokeCollectionId} environment ${monitorEnvUid}`,
              cause: 'not found in Postman',
              remediation: monitorRemediation,
              mask,
              detail: '; falling through to discovery'
            })
          );
        }
      }

      if (!resolvedMonitorId && inputs.smokeCollectionId) {
        try {
          const discovered = await dependencies.postman.findMonitorByCollection(
            inputs.smokeCollectionId,
            monitorEnvUid,
            monitorName
          );
          if (discovered) {
            resolvedMonitorId = discovered.uid;
            dependencies.core.info(`Discovered existing monitor for collection ${inputs.smokeCollectionId}: ${resolvedMonitorId}`);
          }
        } catch (error) {
          throw new Error(
            formatOrchestrationIssue({
              operation: 'Monitor discovery',
              entity: `monitor "${monitorName}" workspace ${inputs.workspaceId} collection ${inputs.smokeCollectionId} environment ${monitorEnvUid}`,
              cause: error,
              remediation: monitorRemediation,
              mask
            }),
            { cause: error }
          );
        }
      }

      // Replace stable (name, environment) monitors when collection UID changed.
      // Replacement creates or adopts the desired monitor before deleting the
      // stale one. Every failure is fatal because falling through would recreate
      // the duplicate that this path exists to prevent.
      if (!resolvedMonitorId && inputs.smokeCollectionId && dependencies.postman.rebindMonitorByName) {
        try {
          const rebound = await dependencies.postman.rebindMonitorByName(
            monitorName,
            inputs.smokeCollectionId,
            monitorEnvUid,
            effectiveCron || undefined
          );
          if (rebound) {
            resolvedMonitorId = rebound.uid;
            dependencies.core.info(
              `Replaced stale monitor ${rebound.previousUid} ("${monitorName}") from collection ${rebound.previousCollectionUid} with ${rebound.uid} on ${inputs.smokeCollectionId}`
            );
          }
        } catch (error) {
          throw new Error(
            formatOrchestrationIssue({
              operation: 'Monitor rebind',
              entity: `monitor "${monitorName}" workspace ${inputs.workspaceId} collection ${inputs.smokeCollectionId} environment ${monitorEnvUid}`,
              cause: error,
              remediation: monitorRemediation,
              mask
            }),
            { cause: error }
          );
        }
      }

      if (!resolvedMonitorId) {
        try {
          resolvedMonitorId = await dependencies.postman.createMonitor(
            inputs.workspaceId,
            monitorName,
            inputs.smokeCollectionId,
            monitorEnvUid,
            effectiveCron || undefined
          );
          dependencies.core.info(`Created new monitor: ${resolvedMonitorId}${effectiveCron ? '' : ' (disabled — no cron configured; will trigger a one-time run)'}`);
        } catch (error) {
          throw new Error(
            formatOrchestrationIssue({
              operation: 'Monitor create',
              entity: `monitor "${monitorName}" workspace ${inputs.workspaceId} collection ${inputs.smokeCollectionId} environment ${monitorEnvUid}`,
              cause: error,
              remediation: monitorRemediation,
              mask
            }),
            { cause: error }
          );
        }
      }

      outputs['monitor-id'] = resolvedMonitorId;
      dependencies.core.setOutput('monitor-id', resolvedMonitorId);

      if (!effectiveCron && resolvedMonitorId) {
        try {
          await dependencies.postman.runMonitor(resolvedMonitorId);
          dependencies.core.info(`Triggered one-time run for monitor: ${resolvedMonitorId}`);
        } catch (error) {
          dependencies.core.warning(
            formatOrchestrationIssue({
              operation: 'Monitor one-time run',
              entity: `monitor ${resolvedMonitorId} name "${monitorName}" workspace ${inputs.workspaceId} collection ${inputs.smokeCollectionId} environment ${monitorEnvUid}`,
              cause: error,
              remediation: monitorRemediation,
              mask
            })
          );
        }
      }
    }
  }

  if (
    inputs.workspaceLinkEnabled &&
    inputs.workspaceId &&
    inputs.repoUrl &&
    dependencies.internalIntegration
  ) {
    try {
      if (skipRepositoryLinkPost) {
        outputs['workspace-link-status'] = 'success';
        dependencies.core.info(
          `workspace-link-status=success workspace-id=${inputs.workspaceId} repo=${inputs.repoUrl} (preflight already-target; link POST skipped)`
        );
      } else {
        await dependencies.internalIntegration.connectWorkspaceToRepository(
          inputs.workspaceId,
          inputs.repoUrl,
          repositoryLinkPreflightWasFree ? { preflightWasFree: true } : undefined
        );
        outputs['workspace-link-status'] = 'success';
        dependencies.core.info(
          `workspace-link-status=success workspace-id=${inputs.workspaceId} repo=${inputs.repoUrl}`
        );
      }
    } catch (error) {
      outputs['workspace-link-status'] = 'failed';
      const rawMessage =
        error instanceof Error ? error.message : String(error);
      // Preserve the exact unresolved race contract; do not wrap/prefix it at
      // the canonical finalize boundary. Non-contract link failures keep the
      // legacy "Workspace link failed:" warning/throw shape.
      const isUnresolvedContract = rawMessage.startsWith(
        'REPOSITORY_LINK_CONFLICT_UNRESOLVED:'
      );
      const message = isUnresolvedContract
        ? rawMessage
        : `Workspace link failed: ${rawMessage}`;
      // A canonical non-legacy run is the finalize boundary: reporting success
      // here would allow a later version tag to claim fully linked onboarding.
      if (branchDecision.tier === 'canonical') {
        if (isUnresolvedContract && error instanceof Error) {
          throw error;
        }
        throw new Error(message, { cause: error });
      }
      dependencies.core.warning(message);
    }
  }

  await logger.phase('export-artifacts', async () =>
    exportArtifacts(inputs, dependencies, envUids, assetProjectName, {
      isCanonicalWriter,
      workspaceLinkStatus: outputs['workspace-link-status'],
      priorWorkspaceId: resourcesState?.workspace?.id,
      existingSpecs: resourcesState?.cloudResources?.specs,
      mockEnvironmentUid: outputs['mock-environment-uid'] || undefined,
      releaseLabel,
      priorState: resourcesState,
      environmentOwnership,
      preparedPrebuiltCollections,
      privateMockAuth: outputs['mock-auth-required'] === 'true'
    })
  );

  const commit = await logger.phase('commit-and-push', async () =>
    commitAndPushGeneratedFiles(
      inputs,
      dependencies,
      outputs['mock-auth-required'] === 'true'
    )
  );
  outputs['commit-sha'] = commit.commitSha;
  if (commit.resolvedCurrentRef) {
    outputs['resolved-current-ref'] = commit.resolvedCurrentRef;
  }
  outputs['repo-sync-summary-json'] = createRepoSummary(outputs, envUids, commit.pushed);

  // Publish the native Spec Hub tag only after all repo-sync responsibilities
  // succeeded. A version tag therefore means full onboarding, not just upload.
  if (
    branchDecision.tier === 'canonical' &&
    inputs.specId &&
    inputs.specContentChanged !== false &&
    dependencies.postman.tagSpecVersion
  ) {
    const shortSha = (branchDecision.identity.headSha ?? '').slice(0, 7);
    const tagName = inputs.releaseLabel
      ? `${inputs.releaseLabel}${shortSha ? ` (${shortSha})` : ''}`
      : shortSha || `sync-${new Date().toISOString().slice(0, 10)}`;
    try {
      const tag = await dependencies.postman.tagSpecVersion(inputs.specId, tagName);
      outputs['spec-version-tag'] = tag.name || tagName;
      if (tag.id) {
        outputs['spec-version-url'] = `${resolveWebBaseUrl(inputs)}/workspace/${encodeURIComponent(inputs.workspaceId)}/specification/${encodeURIComponent(inputs.specId)}?tagId=${encodeURIComponent(tag.id)}&versionLabel=${encodeURIComponent(tag.name || tagName)}`;
      }
      dependencies.core.info(`Tagged spec version at finalize: ${tag.name || tagName}`);
    } catch (error) {
      const status = (error as { status?: number }).status;
      const specEntity = `spec ${inputs.specId} tag "${tagName}" workspace ${inputs.workspaceId}`;
      const specRemediation = 'inspect existing tags/access and rerun';
      if (status === 409) {
        let tags: Array<{ id: string; name: string }> = [];
        let listError: unknown;
        if (dependencies.postman.listSpecVersionTags) {
          try {
            tags = await dependencies.postman.listSpecVersionTags(inputs.specId);
          } catch (lookupError) {
            listError = lookupError;
          }
        }
        const latest = tags[0];
        if (
          !listError &&
          latest &&
          (latest.name === tagName || /\([0-9a-f]{7}\)$/.test(latest.name) || /^[0-9a-f]{7}$/.test(latest.name))
        ) {
          outputs['spec-version-tag'] = latest.name;
          outputs['spec-version-url'] = `${resolveWebBaseUrl(inputs)}/workspace/${encodeURIComponent(inputs.workspaceId)}/specification/${encodeURIComponent(inputs.specId)}?tagId=${encodeURIComponent(latest.id)}&versionLabel=${encodeURIComponent(latest.name)}`;
          dependencies.core.info(`Latest changelog group already tagged as "${latest.name}"; adopting.`);
        } else if (listError) {
          dependencies.core.warning(
            formatOrchestrationIssue({
              operation: 'Spec Hub tagging conflict',
              entity: specEntity,
              cause: `create=${causeText(error)}; listSpecVersionTags=${causeText(listError)}`,
              remediation: specRemediation,
              mask,
              detail: '; could not list existing tags to confirm adoption'
            })
          );
        } else {
          dependencies.core.warning(
            formatOrchestrationIssue({
              operation: 'Spec Hub tagging conflict',
              entity: specEntity,
              cause: error,
              remediation: specRemediation,
              mask,
              detail: '; latest changelog group already carries a hand-applied or nonmatching tag; leaving it in place'
            })
          );
        }
      } else {
        dependencies.core.warning(
          formatOrchestrationIssue({
            operation: 'Spec version tagging',
            entity: specEntity,
            cause: error,
            remediation: specRemediation,
            mask,
            detail: ' (non-fatal)'
          })
        );
      }
    }
  }

  // Branch-aware sync: surface the run's BranchDecision (inherited from
  // bootstrap via POSTMAN_BRANCH_DECISION or resolved locally) on executed runs.
  if (inputs.branchStrategy !== 'legacy' || branchDecision.reason === 'inherited') {
    outputs['sync-status'] = 'synced';
    outputs['branch-decision'] = serializeBranchDecision(branchDecision);
  }

  for (const [name, value] of Object.entries(outputs)) {
    dependencies.core.setOutput(name, value);
  }
  return outputs;
}

export async function resolvePostmanApiKeyAndTeamId(
  inputs: ResolvedInputs,
  actionCore: Pick<CoreLike, 'info' | 'setSecret' | 'warning'>,
  _actionExec: ExecLike,
  masker: SecretMasker,
  options: {
    allowApiKeyCreation?: boolean;
    persistGeneratedApiKeySecret?: boolean;
    env: NodeJS.ProcessEnv;
  }
): Promise<{ apiKey: string; teamId: string }> {
  let apiKey = inputs.postmanApiKey;
  let teamId = inputs.teamId;
  let keyValid = false;

  // The PMAK is only the access-token re-mint source (and, when none is
  // supplied, the createApiKey path below mints one for the generated CI's
  // `postman login --with-api-key`). Proactively validating it via `GET /me`
  // is NOT an identity fallback — team scope comes from the iapub session
  // identity below — it is a credential-validity check that preserves the
  // known-intended createApiKey reuse-vs-mint decision (don't mint a fresh
  // PMAK and overwrite the GitHub secret when the supplied one is usable) and
  // surfaces an invalid PMAK early. The session identity cannot validate the
  // PMAK, so this getMe is not redundant with it.
  if (apiKey) {
    const tempClient = new PostmanAssetsClient({
      apiKey,
      baseUrl: inputs.postmanApiBase,
      secretMasker: masker
    });
    try {
      const me = await tempClient.getMe();
      if (me && me.user) {
        keyValid = true;
      }
    } catch (error: unknown) {
      if (
        typeof error === 'object' &&
        error !== null &&
        'status' in error &&
        (error.status === 401 || error.status === 403)
      ) {
        const status = (error as { status: number }).status;
        actionCore.warning(
          formatOrchestrationIssue({
            operation: 'PMAK GET /me validation',
            entity: `status ${status}`,
            cause: error,
            remediation: 'replace postman-api-key or provide a valid postman-access-token then rerun',
            mask: masker
          })
        );
      } else {
        throw error;
      }
    }
  }

  if (!keyValid && options.allowApiKeyCreation === false) {
    apiKey = '';
    actionCore.info('Skipping Postman API key creation because onboarding-scope=spec-only.');
  } else if (!keyValid) {
    if (!inputs.postmanAccessToken) {
      throw new Error('postman-api-key is missing or invalid, and no postman-access-token provided to generate a new one.');
    }

    actionCore.info('Generating a new Postman API key using postman-access-token...');

    const internalIntegration = createInternalIntegrationAdapter({
      accessToken: inputs.postmanAccessToken,
      apiBaseUrl: inputs.postmanApiBase,
      backend: inputs.integrationBackend,
      bifrostBaseUrl: inputs.postmanBifrostBase,
      webBaseUrl: resolveWebBaseUrl(inputs),
      workerBaseUrl: inputs.postmanWorkerBase,
      orgMode: inputs.orgMode,
      teamId,
      secretMasker: masker
    });

    const keyName = `repo-sync-action-${Date.now()}`;
    apiKey = await internalIntegration.createApiKey(keyName);
    actionCore.setSecret(apiKey);

    const persistSecretRemediation =
      'grant Actions secrets write permission or set POSTMAN_API_KEY manually then rerun';

    if (inputs.provider === 'azure-devops') {
      if (options.persistGeneratedApiKeySecret ?? true) {
        actionCore.warning(
          'A new Postman API key was generated but automatic secret persistence is not supported for Azure DevOps. Set the POSTMAN_API_KEY pipeline secret variable manually.'
        );
      } else {
        actionCore.info('Skipping generated POSTMAN_API_KEY secret persistence for this run.');
      }
    } else if ((options.persistGeneratedApiKeySecret ?? true) && (inputs.githubToken || inputs.ghFallbackToken)) {
      actionCore.info('Persisting new Postman API key to GitHub repository secrets...');
      const ghToken = inputs.ghFallbackToken || inputs.githubToken;
      const repo = inputs.repository;
      if (repo) {
        try {
          await writeGitHubRepositorySecrets(
            repo,
            ghToken,
            [['POSTMAN_API_KEY', apiKey]],
            options.env
          );
        } catch (error: unknown) {
          actionCore.warning(
            formatOrchestrationIssue({
              operation: 'GitHub Actions secret persistence for POSTMAN_API_KEY',
              entity: `repository ${repo}`,
              cause: error,
              remediation: persistSecretRemediation,
              mask: masker
            })
          );
        }
      } else {
        actionCore.warning(
          formatOrchestrationIssue({
            operation: 'GitHub Actions secret persistence for POSTMAN_API_KEY',
            entity: 'repository (missing)',
            cause: 'repository context is empty',
            remediation: 'set repository context or persist POSTMAN_API_KEY manually then rerun',
            mask: masker
          })
        );
      }
    } else if (options.persistGeneratedApiKeySecret ?? true) {
      actionCore.warning(
        formatOrchestrationIssue({
          operation: 'GitHub Actions secret persistence for POSTMAN_API_KEY',
          entity: inputs.repository
            ? `repository ${inputs.repository}`
            : 'repository (unknown)',
          cause: 'no GitHub token provided',
          remediation: 'provide github-token/gh-fallback-token or set POSTMAN_API_KEY manually then rerun',
          mask: masker
        })
      );
    } else {
      actionCore.info('Skipping generated POSTMAN_API_KEY GitHub secret persistence for this run.');
    }
  }


  // Resolve team scope from the access-token session identity (iapub
  // /api/sessions/current — live-proven 200 for service-account tokens in both
  // non-org and org-mode teams, 2026-06-30). This replaces the legacy PMAK
  // `GET /me` / `getAutoDerivedTeamId` teamId derivation — no PMAK identity
  // call is needed for team scope. `resolveSessionIdentity` is memoized, so
  // when the credential preflight already ran (runAction / runCli) this is
  // free; when `resolvePostmanApiKeyAndTeamId` is called directly it resolves
  // on demand, and updates the memoized session identity as a side effect
  // (feeding reactive error advice).
  if (!teamId && inputs.postmanAccessToken) {
    const session =
      getMemoizedSessionIdentity() ??
      (await resolveSessionIdentity({
        iapubBaseUrl: inputs.postmanIapubBase,
        accessToken: inputs.postmanAccessToken
      }));
    if (session?.teamId) {
      teamId = String(session.teamId);
    }
  }

  // Auto-detect org-mode when not explicitly set, via the access-token gateway:
  // `ums GET /api/teams/<orgTeamId>/squads?settings=true&userRoles=true`
  // (live-proven 200 for org-mode SA 2026-06-30; `<orgTeamId>` is the session
  // team). A 200 with a non-empty squad list means the parent account is
  // org-mode; a 400 "Squad feature is not available for your team." is the
  // expected non-org signal (mirrors the legacy PMAK non-org 400). This
  // replaces the PMAK `GET /teams` enumeration — no PMAK identity call remains
  // here. The probe needs an access token (gateway envelope) and a team id
  // (path parameter from the session identity above).
  if (!inputs.orgMode && inputs.postmanAccessToken && teamId) {
    try {
      const tokenProvider = new AccessTokenProvider({
        accessToken: inputs.postmanAccessToken,
        apiKey,
        apiBaseUrl: inputs.postmanApiBase
      });
      // orgMode:false so x-entity-team-id is omitted on the probe — Bifrost
      // infers team context from the access token; the team id rides in the
      // path. configureTeamContext is intentionally not called.
      const gateway = new AccessTokenGatewayClient({
        tokenProvider,
        bifrostBaseUrl: inputs.postmanBifrostBase,
        // No fallback on the org-mode probe: the expected non-org 400 must
        // surface verbatim, not be re-fired against the /_api alias.
        refreshEmptyToken: false,
        fallbackOn: 'error',
        jitterRounding: 'floor',
        defaultInnerErrorStatus: 502,
        classifyInnerAuthError: false,
        refreshOnInnerAuthError: false,
        appVersionProvider: defaultPostmanAppVersionProvider,
        secretMasker: masker,
        onRetryEvent: (event) => {
          actionCore.info(
            `[postman retry] action=repo-sync class=${event.class} status=${event.status ?? 'none'} attempt=${event.attempt} delayMs=${event.delay}`
          );
        }
      });
      const squadsPayload = await gateway.requestJson<{ data?: unknown }>({
        service: 'ums',
        method: 'get',
        path: `/api/teams/${encodeURIComponent(teamId)}/squads?settings=true&userRoles=true`,
        fallback: 'none'
      });
      const squads = Array.isArray(squadsPayload?.data)
        ? squadsPayload.data.filter(
            (squad) =>
              typeof squad === 'object' &&
              squad !== null &&
              'id' in squad &&
              squad.id != null
          )
        : [];
      if (squads.length > 0) {
        inputs.orgMode = true;
        actionCore.info(
          `Org-mode auto-detected via ums squads (${squads.length} squad${squads.length === 1 ? '' : 's'} for team ${teamId}). x-entity-team-id will be included in Bifrost calls.`
        );
      }
    } catch (error: unknown) {
      // 400 "Squad feature is not available for your team." is the expected
      // non-org signal — leave orgMode false silently. Any other failure is
      // non-fatal: orgMode stays false (header omitted) which is safe, but
      // surface it so an org-mode team that failed to probe can be fixed by
      // setting org-mode explicitly.
      const isNonOrgSquads =
        error instanceof HttpError &&
        error.status === 400 &&
        /squad feature is not available/i.test(error.responseBody);
      if (!isNonOrgSquads) {
        actionCore.warning(
          formatOrchestrationIssue({
            operation: 'Org-mode auto-detection via ums squads',
            entity: `team ${teamId}`,
            cause: error,
            remediation: 'set org-mode and team-id explicitly then rerun',
            mask: masker
          })
        );
      }
    }
  } else if (!inputs.orgMode && inputs.postmanAccessToken) {
    actionCore.info(
      'Org-mode not set explicitly and ums squads auto-detection skipped (no team id resolved from the session identity); relying on Bifrost to infer team context from the access token. Set org-mode and team-id explicitly for org-mode teams.'
    );
  }

  return { apiKey, teamId };
}

export function createRepoSyncDependencies(
  inputs: ResolvedInputs,
  resolved: { apiKey: string; teamId: string },
  factories: RepoSyncDependencyFactories,
  options: { repository?: string; secretMasker?: SecretMasker } = {}
): RepoSyncDependencies {
  const repository = options.repository ?? inputs.repository;
  // Mutable masker so a mid-run re-minted access token is redacted by the same
  // instance already threaded into every client (AccessTokenProvider.onToken
  // calls mutableMasker.add).
  const mutableMasker = createMutableSecretMasker([
    resolved.apiKey,
    inputs.postmanAccessToken,
    inputs.adoToken,
    inputs.githubToken,
    inputs.ghFallbackToken,
    inputs.sslClientCert,
    inputs.sslClientKey,
    inputs.sslClientPassphrase,
    inputs.sslExtraCaCerts
  ]);
  const masker = mutableMasker.mask;

  // Access-token-ONLY asset routing. The onboarding pipeline mints the access
  // token in `postman-resolve-service-token-action`; PMAK exists only at that
  // mint boundary and for `AccessTokenProvider` re-mint — never as an asset
  // fallback. Every asset op here (env create/get/update, collection read,
  // mock, monitor) goes through the gateway `x-access-token` client. A missing
  // token is a hard error (run resolve-service-token), and a gateway failure
  // surfaces instead of silently routing through PMAK — a PMAK detour would
  // hide gateway bugs (the exact mask that let the mock 403 fester).
  if (!inputs.postmanAccessToken) {
    throw new Error(
      'postman-access-token is required and could not be minted from postman-api-key (see the warning above for the diagnosis). ' +
        'Provide a valid service-account postman-api-key so the action can mint one, or run postman-resolve-service-token-action and pass postman-access-token; PMAK is not used for asset operations.'
    );
  }
  const tokenProvider = new AccessTokenProvider({
    accessToken: inputs.postmanAccessToken,
    apiKey: resolved.apiKey,
    apiBaseUrl: inputs.postmanApiBase,
    onToken: (token) => {
      factories.core.setSecret(token);
      mutableMasker.add(token);
    }
  });
  const gateway = new AccessTokenGatewayClient({
    tokenProvider,
    bifrostBaseUrl: inputs.postmanBifrostBase,
    fallbackBaseUrl: inputs.postmanFallbackBase,
    refreshEmptyToken: false,
    fallbackOn: 'error',
    jitterRounding: 'floor',
    defaultInnerErrorStatus: 502,
    classifyInnerAuthError: false,
    refreshOnInnerAuthError: false,
    includeFallbackStatusInRetryEvent: true,
    appVersionProvider: defaultPostmanAppVersionProvider,
    teamId: resolved.teamId,
    orgMode: inputs.orgMode,
    secretMasker: masker,
    onRetryEvent: (event) => {
      factories.core.info(
        `[postman retry] action=repo-sync class=${event.class} status=${event.status ?? 'none'} attempt=${event.attempt} delayMs=${event.delay}`
      );
    }
  });
  const gatewayAssets = new PostmanGatewayAssetsClient({
    gateway,
    workspaceId: inputs.workspaceId
  });
  const postman: RepoSyncDependencies['postman'] = {
    // Environments via the `sync` service (live-probed): import (create), GET
    // /environment/:id/sync (read), PUT /environment/:id (update). No PMAK.
    createEnvironment: gatewayAssets.createEnvironment.bind(gatewayAssets),
    getEnvironment: gatewayAssets.getEnvironment.bind(gatewayAssets),
    updateEnvironment: gatewayAssets.updateEnvironment.bind(gatewayAssets),
    findEnvironmentByName: gatewayAssets.findEnvironmentByName.bind(gatewayAssets),
    // Collection read via one retry-free populated Sync GET — returns a full
    // v2.1 snapshot that the official runtime.models transform converts to v3
    // before repository materialization. PMAK is never used for reads.
    getCollection: gatewayAssets.getCollection.bind(gatewayAssets),
    // Mocks via the `mock` service, collection-based monitors via the `monitors`
    // service (jobTemplates). Both reference the collection by its full public
    // uid (the gateway services key access off it, exactly like the public REST
    // API); the bare model id 403s "request access from the collection editor".
    createMock: gatewayAssets.createMock.bind(gatewayAssets),
    configurePrivateMockRuntimeAuth: gatewayAssets.configurePrivateMockRuntimeAuth.bind(gatewayAssets),
    listMocks: gatewayAssets.listMocks.bind(gatewayAssets),
    mockExists: gatewayAssets.mockExists.bind(gatewayAssets),
    findMockByCollection: gatewayAssets.findMockByCollection.bind(gatewayAssets),
    createMonitor: gatewayAssets.createMonitor.bind(gatewayAssets),
    listMonitors: gatewayAssets.listMonitors.bind(gatewayAssets),
    monitorExists: gatewayAssets.monitorExists.bind(gatewayAssets),
    findMonitorByCollection: gatewayAssets.findMonitorByCollection.bind(gatewayAssets),
    rebindMonitorByName: gatewayAssets.rebindMonitorByName.bind(gatewayAssets),
    runMonitor: gatewayAssets.runMonitor.bind(gatewayAssets),
    listEnvironments: gatewayAssets.listEnvironments.bind(gatewayAssets),
    // GC path (preview/channel retention machine — lib/repo/preview-gc.ts).
    deleteEnvironment: gatewayAssets.deleteEnvironment.bind(gatewayAssets),
    deleteMock: gatewayAssets.deleteMock.bind(gatewayAssets),
    deleteMonitor: gatewayAssets.deleteMonitor.bind(gatewayAssets),
    deleteCollection: gatewayAssets.deleteCollection.bind(gatewayAssets),
    listCollections: gatewayAssets.listCollections.bind(gatewayAssets),
    listSpecifications: gatewayAssets.listSpecifications.bind(gatewayAssets),
    getSpecContent: gatewayAssets.getSpecContent.bind(gatewayAssets),
    listSpecCollections: gatewayAssets.listSpecCollections.bind(gatewayAssets),
    deleteSpec: gatewayAssets.deleteSpec.bind(gatewayAssets),
    tagSpecVersion: gatewayAssets.tagSpecVersion.bind(gatewayAssets),
    listSpecVersionTags: gatewayAssets.listSpecVersionTags.bind(gatewayAssets)
  };

  const repoMutation =
    repository &&
    (inputs.repoWriteMode === 'commit-only' || inputs.repoWriteMode === 'commit-and-push')
      ? new RepoMutationService({
          cwd: process.cwd(),
          provider: inputs.provider,
          repository,
          repoUrl: inputs.repoUrl || undefined,
          secretMasker: masker,
          execute: async (command, args) => {
            const result = await factories.exec.getExecOutput(command, args, {
              ignoreReturnCode: true
            });
            return {
              exitCode: result.exitCode,
              stdout: result.stdout,
              stderr: result.stderr
            };
          }
        })
      : undefined;

  const internalIntegration = createInternalIntegrationAdapter({
    accessToken: inputs.postmanAccessToken,
    getAccessToken: () => tokenProvider.current(),
    apiBaseUrl: inputs.postmanApiBase,
    backend: inputs.integrationBackend,
    bifrostBaseUrl: inputs.postmanBifrostBase,
    webBaseUrl: resolveWebBaseUrl(inputs),
    workerBaseUrl: inputs.postmanWorkerBase,
    orgMode: inputs.orgMode,
    teamId: resolved.teamId,
    secretMasker: masker,
    gateway
  });

  return {
    teamId: resolved.teamId,
    core: factories.core,
    postman,
    internalIntegration,
    repoMutation,
    secretMasker: masker
  };
}

/**
 * Resolve the run's immutable BranchDecision BEFORE any credential is
 * validated or minted (decide step of decide -> execute -> finalize). An
 * inherited POSTMAN_BRANCH_DECISION env decision (exported by bootstrap) wins
 * so one decision spans bootstrap, repo-sync, smoke-flow, and insights within
 * a single run.
 */
export function decideBranchTier(
  inputs: Pick<ResolvedInputs, 'branchStrategy' | 'canonicalBranch' | 'channels'>,
  env: NodeJS.ProcessEnv = process.env
): BranchDecision {
  return resolveEffectiveBranchDecision(
    {
      strategy: inputs.branchStrategy,
      identity: resolveBranchIdentity(env, { defaultBranch: inputs.canonicalBranch }),
      canonicalBranch: inputs.canonicalBranch,
      channels: parseChannelRules(inputs.channels)
    },
    env
  );
}

/**
 * Gated tier (publish-gate / fork-PR / tag): repo-sync writes canonical
 * artifacts (collections export, envs, mocks, monitors, workspace link, git
 * push), so a gated run skips the entire sync. No token is minted and no
 * Postman API is called: zero writes by construction.
 */
export function runGatedSkip(
  inputs: ResolvedInputs,
  decision: BranchDecision,
  actionCore: Pick<CoreLike, 'info' | 'setOutput'>
): RepoSyncOutputs {
  actionCore.info(
    `branch-aware sync: gated run (${decision.reason}) — repo-sync skipped, zero workspace writes`
  );
  const outputs = createOutputs(inputs);
  outputs['sync-status'] = 'skipped-branch-gate';
  outputs['branch-decision'] = serializeBranchDecision(decision);
  outputs['repo-sync-summary-json'] = JSON.stringify({
    status: 'skipped-branch-gate',
    reason: decision.reason
  });
  for (const [name, value] of Object.entries(outputs)) {
    actionCore.setOutput(name, value);
  }
  return outputs;
}

export async function runAction(
  actionCore: CoreLike = core,
  actionExec: ExecLike = exec
): Promise<RepoSyncOutputs> {
  activateWorkingDirectory(
    actionCore.getInput('working-directory'),
    process.env.GITHUB_WORKSPACE ?? process.cwd()
  );
  const inputs = readActionInputs(actionCore);
  if (inputs.generateCiWorkflowDefaulted) {
    actionCore.info(
      'working-directory is set; generate-ci-workflow defaulted to false. Use the root monorepo dispatcher workflow.'
    );
  }

  // Decide step (branch-aware sync): resolve the immutable BranchDecision from
  // provider CI env BEFORE any credential validation or token mint.
  const branchDecision = decideBranchTier(inputs);
  if (branchDecision.tier === 'gated') {
    return runGatedSkip(inputs, branchDecision, actionCore);
  }
  if (branchDecision.tier !== 'legacy') {
    actionCore.info(`branch-aware sync: tier=${branchDecision.tier} (${branchDecision.reason})`);
    process.env[BRANCH_DECISION_ENV] = serializeBranchDecision(branchDecision);
  }

  // PMAK-only runs: eagerly mint the short-lived access token from the service
  // -account PMAK so the whole access-token surface (credential preflight,
  // gateway asset ops, Bifrost linking, env sync) works exactly as when
  // postman-access-token is supplied. Mirrors bootstrap's runAction. A failed
  // mint warns with a live-probed diagnosis (personal key vs permission gap vs
  // invalid key) and falls through to the existing missing-token guard.
  await mintAccessTokenIfNeeded(inputs, {
    info: (message) => actionCore.info(message),
    warning: (message) => actionCore.warning(message),
    retryEvent: (event) => actionCore.info(
      `[postman retry] action=repo-sync class=${event.class} status=${event.status ?? 'none'} attempt=${event.attempt} delayMs=${event.delay}`
    )
  }, (secret) => actionCore.setSecret(secret));

  const masker = createSecretMasker([
    inputs.postmanApiKey,
    inputs.postmanAccessToken,
    inputs.adoToken,
    inputs.githubToken,
    inputs.ghFallbackToken,
    inputs.sslClientCert,
    inputs.sslClientKey,
    inputs.sslClientPassphrase,
    inputs.sslExtraCaCerts
  ]);

  // Proactive credential preflight: resolve and cross-check both identities
  // once, before any environment, mock, monitor, or link call. It does not
  // depend on the lazy org-mode auto-detect inside resolvePostmanApiKeyAndTeamId.
  await runCredentialPreflight({
    apiBaseUrl: inputs.postmanApiBase,
    iapubBaseUrl: inputs.postmanIapubBase,
    postmanApiKey: inputs.postmanApiKey,
    postmanAccessToken: inputs.postmanAccessToken,
    explicitTeamId: inputs.teamId || undefined,
    mode: inputs.credentialPreflight,
    mask: masker,
    log: {
      ...actionCore,
      retryEvent: (event) => actionCore.info(
        `[postman retry] action=repo-sync class=${event.class} status=${event.status ?? 'none'} attempt=${event.attempt} delayMs=${event.delay}`
      )
    }
  });

  const resolved = await resolvePostmanApiKeyAndTeamId(inputs, actionCore, actionExec, masker, {
    allowApiKeyCreation: inputs.onboardingScope === 'full',
    persistGeneratedApiKeySecret: inputs.onboardingScope === 'full',
    env: process.env
  });
  const repository = inputs.repository;
  const dependencies = createRepoSyncDependencies(
    inputs,
    resolved,
    {
      core: actionCore,
      exec: actionExec
    },
    {
      repository,
      secretMasker: masker
    }
  );

  if (inputs.environmentSyncEnabled && !dependencies.internalIntegration) {
    actionCore.warning(
      'Skipping system environment association because postman-access-token is not configured'
    );
  }
  if (inputs.workspaceLinkEnabled && !dependencies.internalIntegration) {
    actionCore.warning(
      'Skipping workspace linking because postman-access-token is not configured'
    );
  }

  await persistSslSecrets(inputs, actionCore, actionExec, repository);

  return runRepoSync(inputs, dependencies, { branchDecision });
}

/**
 * Observe the bundled postman-collection dynamic-variable registry from the
 * SHIPPED bytes. Runs every generator once and reports name -> defined-ness,
 * so the dist-artifact gate can prove the bundled Faker override (not just
 * the installed node_modules tree) still powers all dynamic variables.
 * Deterministic-failure surface only: no network, no credentials.
 */
export function observeBundledDynamicVariables(): {
  total: number;
  generators: number;
  failures: string[];
} {
  const failures: string[] = [];
  let generators = 0;
  for (const [name, definition] of Object.entries(
    dynamicVariables as Record<string, { generator?: () => unknown }>
  )) {
    if (typeof definition.generator !== 'function') {
      continue;
    }
    generators += 1;
    try {
      if (definition.generator() === undefined) {
        failures.push(`${name}: generator returned undefined`);
      }
    } catch (error) {
      failures.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { total: Object.keys(dynamicVariables).length, generators, failures };
}
