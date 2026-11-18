// Seam: how the generated Agent reaches a model.
//
// The Model Profile pins *what* the model is — provider, immutable model version,
// params — and the Environment supplies *where* it is and the secret that opens it
// (§9.3, `docs/runtime-adapter.md` §7.2). The generated `runtime/model.ts` is the
// one place those two facts meet, so it is tested as a pure function of the
// endpoint it is given: no Agent, no network, no environment.
//
// The endpoint override is what lets CI run the whole Run against a deterministic
// mock (#42, ADR-0003's open item): the app posts an OpenAI-compatible completion
// request at the URL the deployment supplies, and the model's identity in the audit
// trail stays the Model Profile's.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { MaterializedTree } from './support/generated-app.js';
import { materialize } from './support/generated-app.js';

interface ModelModule {
  modelFor(provider: string, model: string, endpoint?: { baseUrl?: string; apiKey?: string }): unknown;
}

interface ConfigModule {
  loadModelEnv(env?: Record<string, string | undefined>): { baseUrl?: string; apiKey?: string };
}

let tree: MaterializedTree;
let modelModule: ModelModule;
let configModule: ConfigModule;

beforeEach(async () => {
  tree = materialize();
  modelModule = await tree.load<ModelModule>('runtime/model.ts');
  configModule = await tree.load<ConfigModule>('runtime/config.ts');
});
afterEach(() => {
  tree.cleanup();
});

describe('the generated model resolution', () => {
  it('names the Model Profile provider/model when the deployment supplies no endpoint', () => {
    // The plain `provider/model` string is what a deployment whose provider resolves
    // from its own configuration (gateway, mounted credentials) is described by, and
    // it keeps the Profile the only thing that decides *which* model is called.
    expect(modelModule.modelFor('azure-openai', 'gpt-5.1', {})).toBe('azure-openai/gpt-5.1');
  });

  it('turns an endpoint the Environment supplies into an OpenAI-compatible model', () => {
    expect(
      modelModule.modelFor('azure-openai', 'gpt-5.1', { baseUrl: 'http://model.invalid/v1', apiKey: 'k' }),
    ).toEqual({ providerId: 'azure-openai', modelId: 'gpt-5.1', url: 'http://model.invalid/v1', apiKey: 'k' });
  });

  it('keeps the Profile identity when only the address moves', () => {
    const resolved = modelModule.modelFor('azure-openai', 'gpt-5.1', { baseUrl: 'http://model.invalid/v1' }) as {
      providerId: string;
      modelId: string;
      apiKey: string;
    };

    // A mock endpoint changes where the call goes; it cannot change which model the
    // Decision says produced the answer.
    expect(resolved.providerId).toBe('azure-openai');
    expect(resolved.modelId).toBe('gpt-5.1');
    // No secret is invented: an endpoint without a key sends the empty one it was given.
    expect(resolved.apiKey).toBe('');
  });

  it('reads the endpoint and secret from the deployment environment, and nothing else', () => {
    expect(configModule.loadModelEnv({})).toEqual({ baseUrl: undefined, apiKey: undefined });
    expect(configModule.loadModelEnv({ FDE_MODEL_BASE_URL: 'http://model.invalid/v1', FDE_MODEL_API_KEY: 'k' })).toEqual({
      baseUrl: 'http://model.invalid/v1',
      apiKey: 'k',
    });
    // Unrelated variables are not a model endpoint: `loadConfig`'s reader is the
    // only window into the environment, and it looks for two names.
    expect(configModule.loadModelEnv({ OPENAI_BASE_URL: 'http://elsewhere.invalid' })).toEqual({
      baseUrl: undefined,
      apiKey: undefined,
    });
  });
});
