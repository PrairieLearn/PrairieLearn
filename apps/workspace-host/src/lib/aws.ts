import { fromNodeProviderChain } from '@aws-sdk/credential-providers';

import { makeAwsConfigProvider } from '@prairielearn/aws';

import { config } from './config.js';

const awsConfigProvider = makeAwsConfigProvider({
  credentials: fromNodeProviderChain(),
  getClientConfig: () => ({
    region: config.awsRegion,
  }),
  getS3ClientConfig: () => ({}),
});

export const makeAwsClientConfig = awsConfigProvider.makeAwsClientConfig;
export const makeS3ClientConfig = awsConfigProvider.makeS3ClientConfig;
