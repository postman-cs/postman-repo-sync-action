import {
  parsePostmanRegion,
  parsePostmanStack,
  resolvePostmanEndpoints
} from '@postman-cs/automation-core';
import { POSTMAN_ENDPOINT_PROFILES } from './postman/base-urls.js';
import { environmentFileName } from './postman/environment-yaml.js';
import type { GitProvider } from './repo/context.js';

export const DEFAULT_POSTMAN_CLI_INSTALL_URL = POSTMAN_ENDPOINT_PROFILES.prod.cliInstallUrl;
export const DEFAULT_POSTMAN_CLI_WINDOWS_INSTALL_URL =
  POSTMAN_ENDPOINT_PROFILES.prod.cliWindowsInstallUrl;

export type CiRunnerOs = 'linux' | 'windows';

type CiWorkflowTemplateOptions = {
  projectName?: string;
  postmanCliInstallUrl?: string;
  postmanCliWindowsInstallUrl?: string;
  postmanRegion?: string;
  runnerOs?: CiRunnerOs;
  /**
   * A private mock refuses anonymous calls, so the generated run steps forward the
   * CI POSTMAN_API_KEY secret as the private-mock variable. The hook installed on
   * the collection only sends it to *.mock.pstmn.io hosts, so it stays inert for
   * runs that target a real environment.
   */
  privateMockAuth?: boolean;
};

/** Kept in sync with PRIVATE_MOCK_AUTH_VARIABLE in lib/postman/postman-gateway-assets-client.ts. */
const PRIVATE_MOCK_AUTH_VARIABLE = 'postmanPrivateMockApiKey';

function validateHttpsInstallUrl(url: string): string {
  const safeUrlPattern = /^https:\/\/[A-Za-z0-9.-]+\/[A-Za-z0-9._~/?=&%-]+$/;
  if (!safeUrlPattern.test(url)) {
    throw new Error(
      `postman-cli-install-url must be an https URL with safe characters; got: ${url}`
    );
  }
  return url;
}

export interface GcWorkflowTemplateOptions {
  postmanRegion?: string;
  postmanStack?: string;
}

function resolveCiRunnerOs(runnerOsOption: string | undefined): CiRunnerOs {
  const runnerOs = String(runnerOsOption || '').trim() || 'linux';
  if (runnerOs === 'linux' || runnerOs === 'windows') {
    return runnerOs;
  }
  throw new Error('ci-runner-os must be one of: linux, windows; got: ' + runnerOs);
}

function expectedEnvironmentFileName(projectName: string | undefined): string {
  const name = String(projectName || '').trim();
  return name ? environmentFileName(name, 'prod') : '';
}

function rubyStringLiteral(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

function powershellStringLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

export function renderCiWorkflowTemplate(options: CiWorkflowTemplateOptions = {}): string {
  const runnerOs = resolveCiRunnerOs(options.runnerOs);
  if (runnerOs === 'windows') {
    throw new Error('ci-runner-os=windows is currently supported for azure-devops workflows only');
  }
  const rawUrl =
    String(options.postmanCliInstallUrl || '').trim() || DEFAULT_POSTMAN_CLI_INSTALL_URL;
  const installUrl = validateHttpsInstallUrl(rawUrl);
  const postmanRegion = parsePostmanRegion(options.postmanRegion);
  return buildCiWorkflowLines(
    installUrl,
    postmanRegion,
    options.privateMockAuth === true,
    options.projectName
  ).join('\n');
}

function buildCiWorkflowLines(
  installUrl: string,
  postmanRegion: string,
  privateMockAuth: boolean,
  projectName?: string
): string[] {
  const expectedEnvironment = expectedEnvironmentFileName(projectName);
  return [
  'name: CI/CD Pipeline',
  'on:',
  '  push:',
  '    branches: [main]',
  '  pull_request:',
  '    branches: [main]',
  '  schedule:',
  '    - cron: "0 */6 * * *"',
  'concurrency:',
  '  group: postman-onboard-${{ github.head_ref || github.ref_name }}',
  '  cancel-in-progress: false',
  'jobs:',
  '  test:',
  '    runs-on: ubuntu-latest',
  '    env:',
  "      HAS_SSL_CERT: ${{ secrets.POSTMAN_SSL_CLIENT_CERT_B64 != '' }}",
  '    steps:',
  '      - uses: actions/checkout@v5',
  '      - name: Install Postman CLI',
  '        env:',
  `          POSTMAN_CLI_INSTALL_URL: ${installUrl}`,
  '        run: curl -fsSL "$POSTMAN_CLI_INSTALL_URL" | sh',
  '      - name: Login to Postman CLI',
  '        env:',
  '          POSTMAN_API_KEY: ${{ secrets.POSTMAN_API_KEY }}',
  '        run: postman login --with-api-key "$POSTMAN_API_KEY"' +
    (postmanRegion === 'eu' ? ' --region eu' : ''),
  '      - name: Resolve Postman Resource IDs',
  '        run: |',
  '          ruby <<\'RUBY\'',
  "          require 'yaml'",
  "          config = YAML.load_file('.postman/resources.yaml') || {}",
  "          cloud = config.fetch('canonical', config.fetch('cloudResources', {}))",
  "          collections = cloud.fetch('collections', {})",
  "          environments = cloud.fetch('environments', {})",
  "          smoke = collections.find { |path, _| path.include?('[Smoke]') }&.last",
  "          contract = collections.find { |path, _| path.include?('[Contract]') }&.last",
  `          expected_environment = ${rubyStringLiteral(expectedEnvironment)}`,
  "          environment = environments.find { |path, _| File.basename(path) == expected_environment }&.last unless expected_environment.empty?",
  "          environment ||= environments.find { |path, _| File.basename(path) == 'prod.postman_environment.json' }&.last",
  // A repo whose environments are named only `stage` or `dev` has no prod file to
  // match, and aborting there would break generated CI that worked before the YAML
  // migration. One environment is unambiguous, so use it; two or more without a
  // prod match is a real ambiguity and still aborts.
  "          environment ||= environments.values.first if environments.size == 1",
  "          missing = []",
  "          missing << '[Smoke] collection' unless smoke",
  "          missing << '[Contract] collection' unless contract",
  "          missing << (expected_environment.empty? ? 'environment' : expected_environment) unless environment",
  "          abort(\"Missing Postman resource IDs in .postman/resources.yaml: #{missing.join(', ')}\") unless missing.empty?",
  "          File.open(ENV.fetch('GITHUB_ENV'), 'a') do |file|",
  "            file.puts(\"POSTMAN_SMOKE_COLLECTION_UID=#{smoke}\")",
  "            file.puts(\"POSTMAN_CONTRACT_COLLECTION_UID=#{contract}\")",
  "            file.puts(\"POSTMAN_ENVIRONMENT_UID=#{environment}\")",
  "          end",
  '          RUBY',
  '      - name: Decode SSL certificates',
  "        if: ${{ env.HAS_SSL_CERT == 'true' }}",
  '        env:',
  '          POSTMAN_SSL_CLIENT_CERT_B64: ${{ secrets.POSTMAN_SSL_CLIENT_CERT_B64 }}',
  '          POSTMAN_SSL_CLIENT_KEY_B64: ${{ secrets.POSTMAN_SSL_CLIENT_KEY_B64 }}',
  '          POSTMAN_SSL_EXTRA_CA_CERTS_B64: ${{ secrets.POSTMAN_SSL_EXTRA_CA_CERTS_B64 }}',
  '        run: |',
  '          mkdir -p "$RUNNER_TEMP/postman-ssl"',
  '          printf %s "$POSTMAN_SSL_CLIENT_CERT_B64" | base64 -d > "$RUNNER_TEMP/postman-ssl/client.crt"',
  '          printf %s "$POSTMAN_SSL_CLIENT_KEY_B64" | base64 -d > "$RUNNER_TEMP/postman-ssl/client.key"',
  '          if [ -n "$POSTMAN_SSL_EXTRA_CA_CERTS_B64" ]; then',
  '            printf %s "$POSTMAN_SSL_EXTRA_CA_CERTS_B64" | base64 -d > "$RUNNER_TEMP/postman-ssl/ca.crt"',
  '          fi',
  '      - name: Run Smoke Tests',
  '        env:',
  "          CI_ENVIRONMENT: ${{ vars.CI_ENVIRONMENT || 'Production' }}",
  '          POSTMAN_SSL_CLIENT_PASSPHRASE: ${{ secrets.POSTMAN_SSL_CLIENT_PASSPHRASE }}',
  ...(privateMockAuth ? ['          POSTMAN_API_KEY: ${{ secrets.POSTMAN_API_KEY }}'] : []),
  '        run: |',
  '          CMD=(postman collection run "$POSTMAN_SMOKE_COLLECTION_UID"',
  '            -e "$POSTMAN_ENVIRONMENT_UID"',
  '            --report-events',
  '            --env-var "CI_ENVIRONMENT=$CI_ENVIRONMENT")',
  ...(privateMockAuth
    ? ['            CMD+=(--env-var "' + PRIVATE_MOCK_AUTH_VARIABLE + '=$POSTMAN_API_KEY")']
    : []),
  "          if [ -f \"$RUNNER_TEMP/postman-ssl/client.crt\" ]; then",
  '            CMD+=(--ssl-client-cert "$RUNNER_TEMP/postman-ssl/client.crt"',
  '              --ssl-client-key "$RUNNER_TEMP/postman-ssl/client.key")',
  '            if [ -n "$POSTMAN_SSL_CLIENT_PASSPHRASE" ]; then',
  '              CMD+=(--ssl-client-passphrase "$POSTMAN_SSL_CLIENT_PASSPHRASE")',
  '            fi',
  '            if [ -f "$RUNNER_TEMP/postman-ssl/ca.crt" ]; then',
  '              CMD+=(--ssl-extra-ca-certs "$RUNNER_TEMP/postman-ssl/ca.crt")',
  '            fi',
  '          fi',
  '          "${CMD[@]}"',
  '      - name: Run Contract Tests',
  '        env:',
  "          CI_ENVIRONMENT: ${{ vars.CI_ENVIRONMENT || 'Production' }}",
  '          POSTMAN_SSL_CLIENT_PASSPHRASE: ${{ secrets.POSTMAN_SSL_CLIENT_PASSPHRASE }}',
  ...(privateMockAuth ? ['          POSTMAN_API_KEY: ${{ secrets.POSTMAN_API_KEY }}'] : []),
  '        run: |',
  '          CMD=(postman collection run "$POSTMAN_CONTRACT_COLLECTION_UID"',
  '            -e "$POSTMAN_ENVIRONMENT_UID"',
  '            --report-events',
  '            --env-var "CI_ENVIRONMENT=$CI_ENVIRONMENT")',
  ...(privateMockAuth
    ? ['            CMD+=(--env-var "' + PRIVATE_MOCK_AUTH_VARIABLE + '=$POSTMAN_API_KEY")']
    : []),
  "          if [ -f \"$RUNNER_TEMP/postman-ssl/client.crt\" ]; then",
  '            CMD+=(--ssl-client-cert "$RUNNER_TEMP/postman-ssl/client.crt"',
  '              --ssl-client-key "$RUNNER_TEMP/postman-ssl/client.key")',
  '            if [ -n "$POSTMAN_SSL_CLIENT_PASSPHRASE" ]; then',
  '              CMD+=(--ssl-client-passphrase "$POSTMAN_SSL_CLIENT_PASSPHRASE")',
  '            fi',
  '            if [ -f "$RUNNER_TEMP/postman-ssl/ca.crt" ]; then',
  '              CMD+=(--ssl-extra-ca-certs "$RUNNER_TEMP/postman-ssl/ca.crt")',
  '            fi',
  '          fi',
  '          "${CMD[@]}"',
  ''
  ];
}

export const CI_WORKFLOW_TEMPLATE = renderCiWorkflowTemplate();

function buildAdoWindowsCollectionRunLines(
  displayName: string,
  collectionEnvironmentName: 'POSTMAN_SMOKE_COLLECTION_UID' | 'POSTMAN_CONTRACT_COLLECTION_UID',
  privateMockAuth: boolean
): string[] {
  return [
    '  - pwsh: |',
    "      $ErrorActionPreference = 'Stop'",
    '      function Resolve-AdoOptional([string]$Value) {',
    "        if ($Value -match '^\\$\\([^)]+\\)$') { return '' }",
    '        return $Value',
    '      }',
    `      $collectionUid = $env:${collectionEnvironmentName}`,
    '      $ciEnvironment = Resolve-AdoOptional $env:CI_ENVIRONMENT',
    "      if ([string]::IsNullOrWhiteSpace($ciEnvironment)) { $ciEnvironment = 'Production' }",
    '      $responseTimeThreshold = Resolve-AdoOptional $env:RESPONSE_TIME_THRESHOLD',
    "      if ([string]::IsNullOrWhiteSpace($responseTimeThreshold)) { $responseTimeThreshold = '10000' }",
    `      $arguments = @('collection', 'run', $collectionUid, '-e', $env:POSTMAN_ENVIRONMENT_UID, '--report-events', '--env-var', "CI_ENVIRONMENT=$ciEnvironment", '--env-var', "RESPONSE_TIME_THRESHOLD=$responseTimeThreshold")`,
    ...(privateMockAuth
      ? [`      $arguments += @('--env-var', "${PRIVATE_MOCK_AUTH_VARIABLE}=$env:POSTMAN_API_KEY")`]
      : []),
    "      $sslRoot = Join-Path $env:AGENT_TEMPDIRECTORY 'postman-ssl'",
    "      $clientCert = Join-Path $sslRoot 'client.crt'",
    "      $clientKey = Join-Path $sslRoot 'client.key'",
    "      $caCert = Join-Path $sslRoot 'ca.crt'",
    '      if (Test-Path -LiteralPath $clientCert) {',
    "        $arguments += @('--ssl-client-cert', $clientCert, '--ssl-client-key', $clientKey)",
    '        $passphrase = Resolve-AdoOptional $env:POSTMAN_SSL_CLIENT_PASSPHRASE',
    '        if (-not [string]::IsNullOrWhiteSpace($passphrase)) {',
    "          $arguments += @('--ssl-client-passphrase', $passphrase)",
    '        }',
    '        if (Test-Path -LiteralPath $caCert) {',
    "          $arguments += @('--ssl-extra-ca-certs', $caCert)",
    '        }',
    '      }',
    '      & postman @arguments',
    `      if ($LASTEXITCODE -ne 0) { throw '${displayName} failed with exit code ' + $LASTEXITCODE }`,
    `    displayName: ${displayName}`,
    '    env:',
    `      ${collectionEnvironmentName}: $(${collectionEnvironmentName})`,
    '      POSTMAN_ENVIRONMENT_UID: $(POSTMAN_ENVIRONMENT_UID)',
    '      CI_ENVIRONMENT: $(CI_ENVIRONMENT)',
    '      RESPONSE_TIME_THRESHOLD: $(RESPONSE_TIME_THRESHOLD)',
    '      POSTMAN_SSL_CLIENT_PASSPHRASE: $(POSTMAN_SSL_CLIENT_PASSPHRASE)',
    ...(privateMockAuth ? ['      POSTMAN_API_KEY: $(POSTMAN_API_KEY)'] : [])
  ];
}

function buildAdoWindowsCiWorkflowLines(
  installUrl: string,
  postmanRegion: string,
  privateMockAuth: boolean,
  projectName?: string
): string[] {
  const expectedEnvironment = expectedEnvironmentFileName(projectName);
  return [
    'trigger:',
    '  branches:',
    '    include:',
    '      - main',
    'schedules:',
    '  - cron: "0 */6 * * *"',
    '    displayName: Scheduled run',
    '    branches:',
    '      include:',
    '        - main',
    '    always: true',
    'pool:',
    '  vmImage: windows-latest',
    'steps:',
    '  - checkout: self',
    '    persistCredentials: true',
    '  - pwsh: |',
    "      $ErrorActionPreference = 'Stop'",
    '      if (-not (Get-Command postman -ErrorAction SilentlyContinue)) {',
    '        [System.Net.ServicePointManager]::SecurityProtocol = 3072',
    '        Invoke-Expression ((New-Object System.Net.WebClient).DownloadString($env:POSTMAN_CLI_INSTALL_URL))',
    '      }',
    '      & postman --version',
    "      if ($LASTEXITCODE -ne 0) { throw 'Postman CLI installation failed' }",
    '    displayName: Install Postman CLI',
    '    env:',
    `      POSTMAN_CLI_INSTALL_URL: ${installUrl}`,
    '  - pwsh: |',
    "      $ErrorActionPreference = 'Stop'",
    "      $arguments = @('login', '--with-api-key', $env:POSTMAN_API_KEY)",
    ...(postmanRegion === 'eu' ? ["      $arguments += @('--region', 'eu')"] : []),
    '      & postman @arguments',
    "      if ($LASTEXITCODE -ne 0) { throw 'Postman CLI login failed' }",
    '    displayName: Login to Postman CLI',
    '    env:',
    '      POSTMAN_API_KEY: $(POSTMAN_API_KEY)',
    '  - pwsh: |',
    "      $ErrorActionPreference = 'Stop'",
    "      $section = ''",
    "      $smoke = ''",
    "      $contract = ''",
    "      $environment = ''",
    "      $fallbackEnvironment = ''",
    '      $environmentCount = 0',
    `      $expectedEnvironment = ${powershellStringLiteral(expectedEnvironment)}`,
    "      foreach ($line in Get-Content -LiteralPath '.postman/resources.yaml') {",
    "        if ($line -match '^  (collections|environments|specs):\\s*$') { $section = $Matches[1]; continue }",
    "        if ($line -notmatch '^    (.+?):\\s+(.+?)\\s*$') { continue }",
    "        $rawKey = $Matches[1].Trim()",
    "        if ($rawKey.StartsWith(\"'\") -and $rawKey.EndsWith(\"'\")) {",
    "          $key = $rawKey.Substring(1, $rawKey.Length - 2) -replace \"''\", \"'\"",
    "        } elseif ($rawKey.StartsWith('\"') -and $rawKey.EndsWith('\"')) {",
    "          $key = $rawKey.Substring(1, $rawKey.Length - 2)",
    "        } else {",
    "          $key = $rawKey",
    "        }",
    "        $value = $Matches[2].Trim().Trim(\"'\").Trim('\"')",
    "        if ($section -eq 'collections' -and $key -match '\\[Smoke\\]') { $smoke = $value }",
    "        if ($section -eq 'collections' -and $key -match '\\[Contract\\]') { $contract = $value }",
    "        if ($section -eq 'environments') {",
    '          $environmentCount += 1',
    "          if ([string]::IsNullOrWhiteSpace($fallbackEnvironment)) { $fallbackEnvironment = $value }",
    "          $fileName = [IO.Path]::GetFileName($key)",
    "          if ($fileName -eq $expectedEnvironment) { $environment = $value }",
    "          if ([string]::IsNullOrWhiteSpace($environment) -and $fileName -eq 'prod.postman_environment.json') { $environment = $value }",
    '        }',
    '      }',
    // Matches the Ruby resolvers: a single environment is unambiguous, so use it
    // rather than aborting a pipeline that worked before the YAML migration.
    '      if ([string]::IsNullOrWhiteSpace($environment) -and $environmentCount -eq 1) { $environment = $fallbackEnvironment }',
    "      $missing = @()",
    "      if ([string]::IsNullOrWhiteSpace($smoke)) { $missing += '[Smoke] collection' }",
    "      if ([string]::IsNullOrWhiteSpace($contract)) { $missing += '[Contract] collection' }",
    "      if ([string]::IsNullOrWhiteSpace($environment)) { $missing += $(if ($expectedEnvironment) { $expectedEnvironment } else { 'environment' }) }",
    "      if ($missing.Count) { throw ('Missing Postman resource IDs in .postman/resources.yaml: ' + ($missing -join ', ')) }",
    '      Write-Host "##vso[task.setvariable variable=POSTMAN_SMOKE_COLLECTION_UID]$smoke"',
    '      Write-Host "##vso[task.setvariable variable=POSTMAN_CONTRACT_COLLECTION_UID]$contract"',
    '      Write-Host "##vso[task.setvariable variable=POSTMAN_ENVIRONMENT_UID]$environment"',
    '    displayName: Resolve Postman Resource IDs',
    '  - pwsh: |',
    "      $ErrorActionPreference = 'Stop'",
    '      function Resolve-AdoOptional([string]$Value) {',
    "        if ($Value -match '^\\$\\([^)]+\\)$') { return '' }",
    '        return $Value',
    '      }',
    "      $sslRoot = Join-Path $env:AGENT_TEMPDIRECTORY 'postman-ssl'",
    '      New-Item -ItemType Directory -Path $sslRoot -Force | Out-Null',
    "      [IO.File]::WriteAllBytes((Join-Path $sslRoot 'client.crt'), [Convert]::FromBase64String($env:POSTMAN_SSL_CLIENT_CERT_B64))",
    "      [IO.File]::WriteAllBytes((Join-Path $sslRoot 'client.key'), [Convert]::FromBase64String($env:POSTMAN_SSL_CLIENT_KEY_B64))",
    '      $extraCa = Resolve-AdoOptional $env:POSTMAN_SSL_EXTRA_CA_CERTS_B64',
    '      if (-not [string]::IsNullOrWhiteSpace($extraCa)) {',
    "        [IO.File]::WriteAllBytes((Join-Path $sslRoot 'ca.crt'), [Convert]::FromBase64String($extraCa))",
    '      }',
    "    condition: ne(variables['POSTMAN_SSL_CLIENT_CERT_B64'], '')",
    '    displayName: Decode SSL certificates',
    '    env:',
    '      POSTMAN_SSL_CLIENT_CERT_B64: $(POSTMAN_SSL_CLIENT_CERT_B64)',
    '      POSTMAN_SSL_CLIENT_KEY_B64: $(POSTMAN_SSL_CLIENT_KEY_B64)',
    '      POSTMAN_SSL_EXTRA_CA_CERTS_B64: $(POSTMAN_SSL_EXTRA_CA_CERTS_B64)',
    ...buildAdoWindowsCollectionRunLines('Run Smoke Tests', 'POSTMAN_SMOKE_COLLECTION_UID', privateMockAuth),
    ...buildAdoWindowsCollectionRunLines('Run Contract Tests', 'POSTMAN_CONTRACT_COLLECTION_UID', privateMockAuth),
    ''
  ];
}

function buildAdoCiWorkflowLines(
  installUrl: string,
  postmanRegion: string,
  privateMockAuth: boolean,
  projectName?: string
): string[] {
  const expectedEnvironment = expectedEnvironmentFileName(projectName);
  return [
  'trigger:',
  '  branches:',
  '    include:',
  '      - main',
  'schedules:',
  '  - cron: "0 */6 * * *"',
  '    displayName: Scheduled run',
  '    branches:',
  '      include:',
  '        - main',
  '    always: true',
  'pool:',
  '  vmImage: ubuntu-latest',
  'steps:',
  '  - checkout: self',
  '    persistCredentials: true',
  '  - script: curl -fsSL "$POSTMAN_CLI_INSTALL_URL" | sh',
  '    displayName: Install Postman CLI',
  '    env:',
  `      POSTMAN_CLI_INSTALL_URL: ${installUrl}`,
  '  - script: postman login --with-api-key "$POSTMAN_API_KEY"' +
    (postmanRegion === 'eu' ? ' --region eu' : ''),
  '    displayName: Login to Postman CLI',
  '    env:',
  '      POSTMAN_API_KEY: $(POSTMAN_API_KEY)',
  '  - script: |',
  "      ruby <<'RUBY'",
  "      require 'yaml'",
  "      config = YAML.load_file('.postman/resources.yaml') || {}",
  "      cloud = config.fetch('canonical', config.fetch('cloudResources', {}))",
  "      collections = cloud.fetch('collections', {})",
  "      environments = cloud.fetch('environments', {})",
  "      smoke = collections.find { |path, _| path.include?('[Smoke]') }&.last",
  "      contract = collections.find { |path, _| path.include?('[Contract]') }&.last",
  `      expected_environment = ${rubyStringLiteral(expectedEnvironment)}`,
  "      environment = environments.find { |path, _| File.basename(path) == expected_environment }&.last unless expected_environment.empty?",
  "      environment ||= environments.find { |path, _| File.basename(path) == 'prod.postman_environment.json' }&.last",
  // See the GitHub resolver: one environment is unambiguous, two or more without a
  // prod match still aborts.
  "      environment ||= environments.values.first if environments.size == 1",
  "      missing = []",
  "      missing << '[Smoke] collection' unless smoke",
  "      missing << '[Contract] collection' unless contract",
  "      missing << (expected_environment.empty? ? 'environment' : expected_environment) unless environment",
  "      abort(\"Missing Postman resource IDs in .postman/resources.yaml: #{missing.join(', ')}\") unless missing.empty?",
  "      puts \"##vso[task.setvariable variable=POSTMAN_SMOKE_COLLECTION_UID]#{smoke}\"",
  "      puts \"##vso[task.setvariable variable=POSTMAN_CONTRACT_COLLECTION_UID]#{contract}\"",
  "      puts \"##vso[task.setvariable variable=POSTMAN_ENVIRONMENT_UID]#{environment}\"",
  '      RUBY',
  '    displayName: Resolve Postman Resource IDs',
  '  - script: |',
  '      mkdir -p "$(Agent.TempDirectory)/postman-ssl"',
  '      printf %s "$POSTMAN_SSL_CLIENT_CERT_B64" | base64 -d > "$(Agent.TempDirectory)/postman-ssl/client.crt"',
  '      printf %s "$POSTMAN_SSL_CLIENT_KEY_B64" | base64 -d > "$(Agent.TempDirectory)/postman-ssl/client.key"',
  '      normalize_azure_optional_var() {',
  '        local name="$1"',
  '        local value="${!name:-}"',
  "        local unresolved_prefix='$'",
  '        unresolved_prefix="${unresolved_prefix}("',
  '        if [[ "$value" == "$unresolved_prefix"*")" ]]; then',
  '          printf -v "$name" %s ""',
  '        fi',
  '      }',
  '      normalize_azure_optional_var POSTMAN_SSL_EXTRA_CA_CERTS_B64',
  '      if [ -n "$POSTMAN_SSL_EXTRA_CA_CERTS_B64" ]; then',
  '        printf %s "$POSTMAN_SSL_EXTRA_CA_CERTS_B64" | base64 -d > "$(Agent.TempDirectory)/postman-ssl/ca.crt"',
  '      fi',
  "    condition: ne(variables['POSTMAN_SSL_CLIENT_CERT_B64'], '')",
  '    displayName: Decode SSL certificates',
  '    env:',
  '      POSTMAN_SSL_CLIENT_CERT_B64: $(POSTMAN_SSL_CLIENT_CERT_B64)',
  '      POSTMAN_SSL_CLIENT_KEY_B64: $(POSTMAN_SSL_CLIENT_KEY_B64)',
  '      POSTMAN_SSL_EXTRA_CA_CERTS_B64: $(POSTMAN_SSL_EXTRA_CA_CERTS_B64)',
  '  - script: |',
  '      normalize_azure_optional_var() {',
  '        local name="$1"',
  '        local value="${!name:-}"',
  "        local unresolved_prefix='$'",
  '        unresolved_prefix="${unresolved_prefix}("',
  '        if [[ "$value" == "$unresolved_prefix"*")" ]]; then',
  '          printf -v "$name" %s ""',
  '        fi',
  '      }',
  '      normalize_azure_optional_var CI_ENVIRONMENT',
  '      normalize_azure_optional_var POSTMAN_SSL_CLIENT_PASSPHRASE',
  '      CMD=(postman collection run "$POSTMAN_SMOKE_COLLECTION_UID"',
  '        -e "$POSTMAN_ENVIRONMENT_UID"',
  '        --report-events',
  '        --env-var "CI_ENVIRONMENT=${CI_ENVIRONMENT:-Production}")',
  ...(privateMockAuth
    ? ['        CMD+=(--env-var "' + PRIVATE_MOCK_AUTH_VARIABLE + '=$POSTMAN_API_KEY")']
    : []),
  '      if [ -f "$(Agent.TempDirectory)/postman-ssl/client.crt" ]; then',
  '        CMD+=(--ssl-client-cert "$(Agent.TempDirectory)/postman-ssl/client.crt"',
  '          --ssl-client-key "$(Agent.TempDirectory)/postman-ssl/client.key")',
  '        if [ -n "$POSTMAN_SSL_CLIENT_PASSPHRASE" ]; then',
  '          CMD+=(--ssl-client-passphrase "$POSTMAN_SSL_CLIENT_PASSPHRASE")',
  '        fi',
  '        if [ -f "$(Agent.TempDirectory)/postman-ssl/ca.crt" ]; then',
  '          CMD+=(--ssl-extra-ca-certs "$(Agent.TempDirectory)/postman-ssl/ca.crt")',
  '        fi',
  '      fi',
  '      "${CMD[@]}"',
  '    displayName: Run Smoke Tests',
  '    env:',
  '      CI_ENVIRONMENT: $(CI_ENVIRONMENT)',
  '      POSTMAN_SSL_CLIENT_PASSPHRASE: $(POSTMAN_SSL_CLIENT_PASSPHRASE)',
  ...(privateMockAuth ? ['      POSTMAN_API_KEY: $(POSTMAN_API_KEY)'] : []),
  '  - script: |',
  '      normalize_azure_optional_var() {',
  '        local name="$1"',
  '        local value="${!name:-}"',
  "        local unresolved_prefix='$'",
  '        unresolved_prefix="${unresolved_prefix}("',
  '        if [[ "$value" == "$unresolved_prefix"*")" ]]; then',
  '          printf -v "$name" %s ""',
  '        fi',
  '      }',
  '      normalize_azure_optional_var CI_ENVIRONMENT',
  '      normalize_azure_optional_var POSTMAN_SSL_CLIENT_PASSPHRASE',
  '      CMD=(postman collection run "$POSTMAN_CONTRACT_COLLECTION_UID"',
  '        -e "$POSTMAN_ENVIRONMENT_UID"',
  '        --report-events',
  '        --env-var "CI_ENVIRONMENT=${CI_ENVIRONMENT:-Production}")',
  ...(privateMockAuth
    ? ['        CMD+=(--env-var "' + PRIVATE_MOCK_AUTH_VARIABLE + '=$POSTMAN_API_KEY")']
    : []),
  '      if [ -f "$(Agent.TempDirectory)/postman-ssl/client.crt" ]; then',
  '        CMD+=(--ssl-client-cert "$(Agent.TempDirectory)/postman-ssl/client.crt"',
  '          --ssl-client-key "$(Agent.TempDirectory)/postman-ssl/client.key")',
  '        if [ -n "$POSTMAN_SSL_CLIENT_PASSPHRASE" ]; then',
  '          CMD+=(--ssl-client-passphrase "$POSTMAN_SSL_CLIENT_PASSPHRASE")',
  '        fi',
  '        if [ -f "$(Agent.TempDirectory)/postman-ssl/ca.crt" ]; then',
  '          CMD+=(--ssl-extra-ca-certs "$(Agent.TempDirectory)/postman-ssl/ca.crt")',
  '        fi',
  '      fi',
  '      "${CMD[@]}"',
  '    displayName: Run Contract Tests',
  '    env:',
  '      CI_ENVIRONMENT: $(CI_ENVIRONMENT)',
  '      POSTMAN_SSL_CLIENT_PASSPHRASE: $(POSTMAN_SSL_CLIENT_PASSPHRASE)',
  ...(privateMockAuth ? ['      POSTMAN_API_KEY: $(POSTMAN_API_KEY)'] : []),
  ''
  ];
}

export function renderGcWorkflowTemplate(options: GcWorkflowTemplateOptions = {}): string {
  const postmanRegion = parsePostmanRegion(options.postmanRegion);
  const postmanStack = parsePostmanStack(options.postmanStack);
  resolvePostmanEndpoints(postmanStack, postmanRegion);
  const endpointArgs = [
    ...(postmanRegion !== 'us' ? [`--postman-region ${postmanRegion}`] : []),
    ...(postmanStack !== 'prod' ? [`--postman-stack ${postmanStack}`] : [])
  ];
  const endpointSuffix = endpointArgs.length > 0 ? ` ${endpointArgs.join(' ')}` : '';
  return [
  'name: Postman Preview GC',
  'on:',
  // The delete event takes no branches/tags filter (GitHub only allows one on
  // merge_group, push, pull_request, pull_request_target, and workflow_run).
  // The previous ["**"] was a match-everything wildcard, so dropping it leaves
  // the trigger behaviour unchanged.
  '  delete:',
  '  pull_request:',
  '    types: [closed]',
  '  schedule:',
  '    - cron: "0 2 * * *"',
  '  workflow_dispatch:',
  '    inputs:',
  '      branch:',
  '        description: Branch name to GC (optional, otherwise sweep by TTL/branch-existence)',
  '        required: false',
  'concurrency:',
  '  group: postman-preview-gc-${{ github.ref_name }}',
  '  cancel-in-progress: false',
  'jobs:',
  '  gc:',
  '    runs-on: ubuntu-latest',
  '    if: github.event_name != \'pull_request\' || github.event.pull_request.head.repo.full_name == github.repository',
  '    steps:',
  '      - uses: actions/checkout@v5',
  '        with:',
  '          fetch-depth: 0',
  '      - name: Run Postman preview GC (provider-neutral cli.cjs gc)',
  '        env:',
  '          POSTMAN_API_KEY: ${{ secrets.POSTMAN_API_KEY }}',
  '          POSTMAN_ACCESS_TOKEN: ${{ secrets.POSTMAN_ACCESS_TOKEN }}',
  '          POSTMAN_WORKSPACE_ID: ${{ vars.POSTMAN_WORKSPACE_ID }}',
  '          REPO_URL: https://github.com/${{ github.repository }}',
  '        run: |',
  '          set -euo pipefail',
  '          # The repo-sync action bundles a provider-neutral gc command (cli.cjs gc)',
  '          # that uses the Postman access token for inventory/deletion and the',
  '          # provider ambient credential (GITHUB_TOKEN via git ls-remote) for branch existence.',
  '          # Daily scheduled run is the retention executor (TTL contract of last resort).',
  '          if [ -n "${{ inputs.branch }}" ]; then',
  `            npx @postman-cs/onboarding-repo-sync gc --branch "\${{ inputs.branch }}" --workspace-id "$POSTMAN_WORKSPACE_ID" --repo-url "$REPO_URL"${endpointSuffix}`,
  '          else',
  `            npx @postman-cs/onboarding-repo-sync gc --workspace-id "$POSTMAN_WORKSPACE_ID" --repo-url "$REPO_URL"${endpointSuffix}`,
  '          fi',
  '      - name: Orphan audit summary (job summary)',
  '        if: always()',
  '        run: |',
  '          echo "### Preview GC orphan audit" >> "$GITHUB_STEP_SUMMARY"',
  '          echo "Marker-guarded deletion only — strangers (no marker) are never deleted. See gc-summary-json for structured counts." >> "$GITHUB_STEP_SUMMARY"',
  ''
  ].join('\n');
}

export const GC_WORKFLOW_TEMPLATE = renderGcWorkflowTemplate();

export function getCiWorkflowTemplate(
  provider: GitProvider,
  options: CiWorkflowTemplateOptions = {}
): string {
  const runnerOs = resolveCiRunnerOs(options.runnerOs);
  if (provider === 'azure-devops') {
    const rawUrl = runnerOs === 'windows'
      ? String(options.postmanCliWindowsInstallUrl || '').trim() || DEFAULT_POSTMAN_CLI_WINDOWS_INSTALL_URL
      : String(options.postmanCliInstallUrl || '').trim() || DEFAULT_POSTMAN_CLI_INSTALL_URL;
    const postmanRegion = parsePostmanRegion(options.postmanRegion);
    const installUrl = validateHttpsInstallUrl(rawUrl);
    const privateMockAuth = options.privateMockAuth === true;
    return (runnerOs === 'windows'
      ? buildAdoWindowsCiWorkflowLines(installUrl, postmanRegion, privateMockAuth, options.projectName)
      : buildAdoCiWorkflowLines(installUrl, postmanRegion, privateMockAuth, options.projectName)
    ).join('\n');
  }
  return renderCiWorkflowTemplate(options);
}
