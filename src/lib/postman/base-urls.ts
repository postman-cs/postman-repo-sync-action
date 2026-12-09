import {
  EMULATOR_PROFILE_ENV,
  EMULATOR_PROFILE_NAME,
  applyEmulatorEndpointOverrides,
  parsePostmanRegion,
  parsePostmanStack,
  resolvePostmanEndpoints,
  type EndpointEnvironment,
  type PostmanRegion,
  type PostmanStack
} from '@postman-cs/automation-core';

export {
  EMULATOR_PROFILE_ENV,
  EMULATOR_PROFILE_NAME,
  parsePostmanRegion,
  parsePostmanStack
};
export type { EndpointEnvironment, PostmanRegion, PostmanStack };

export interface PostmanEndpointProfile {
  apiBaseUrl: string;
  bifrostBaseUrl: string;
  fallbackBaseUrl: string;
  cliInstallUrl: string;
  cliWindowsInstallUrl: string;
  iapubBaseUrl: string;
  workerBaseUrl: string;
}

const DEFAULT_WORKER_BASE_URL = 'https://catalog-admin.postman-account2009.workers.dev';

function projectEndpointProfile(
  stack: PostmanStack,
  region: PostmanRegion = 'us'
): PostmanEndpointProfile {
  const endpoints = resolvePostmanEndpoints(stack, region);
  return {
    apiBaseUrl: endpoints.apiBaseUrl,
    bifrostBaseUrl: endpoints.bifrostBaseUrl,
    fallbackBaseUrl: endpoints.fallbackBaseUrl,
    cliInstallUrl: endpoints.cliInstallUrl,
    cliWindowsInstallUrl: endpoints.cliWindowsInstallUrl,
    iapubBaseUrl: endpoints.iapubBaseUrl,
    workerBaseUrl: DEFAULT_WORKER_BASE_URL
  };
}

export const POSTMAN_ENDPOINT_PROFILES: Record<PostmanStack, PostmanEndpointProfile> = {
  prod: projectEndpointProfile('prod', 'us'),
  beta: projectEndpointProfile('beta', 'us')
};

export const ENDPOINT_OVERRIDE_ENV = {
  apiBaseUrl: 'POSTMAN_TEST_API_BASE_URL',
  bifrostBaseUrl: 'POSTMAN_TEST_BIFROST_BASE_URL',
  fallbackBaseUrl: 'POSTMAN_TEST_FALLBACK_BASE_URL',
  iapubBaseUrl: 'POSTMAN_TEST_IAPUB_BASE_URL',
  workerBaseUrl: 'POSTMAN_TEST_WORKER_BASE_URL',
  cliInstallUrl: 'POSTMAN_TEST_CLI_INSTALL_URL',
  cliWindowsInstallUrl: 'POSTMAN_TEST_CLI_WINDOWS_INSTALL_URL'
} as const;

export function resolvePostmanEndpointProfile(
  stack: PostmanStack,
  region: PostmanRegion = 'us',
  env: EndpointEnvironment = process.env
): PostmanEndpointProfile {
  const live = projectEndpointProfile(stack, region);
  return applyEmulatorEndpointOverrides(live, ENDPOINT_OVERRIDE_ENV, env);
}
