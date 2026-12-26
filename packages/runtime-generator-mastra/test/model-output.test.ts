// Seam: what counts as a model answer.
//
// #44: a reasoning model can spend its whole `maxOutputTokens` on reasoning and
// return `finish_reason=length` with empty content, and Mastra does not fail that
// call — its structured-output check returns early on empty text and yields no
// object. The generated `runtime/model-output.ts` is the one place that decides
// whether a call answered, so it is tested as a pure function of the result it is
// given: no Agent, no network. What the decision does to the Run — a failed Run, a
// `status=failed` Decision, no empty `text.done` — is `test/run-e2e.test.ts`'s.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { MaterializedTree } from './support/generated-app.js';
import { materialize } from './support/generated-app.js';

interface ModelOutputModule {
  answeredText(
    result: { text: string; object: unknown; finishReason: string | undefined; usage?: { outputTokens?: number; reasoningTokens?: number } },
    context: { step: string; maxOutputTokens?: number },
  ): string;
}

interface Failure {
  code: string;
  message: string;
  retryable: boolean;
  details?: Record<string, unknown>;
}

let tree: MaterializedTree;
let modelOutput: ModelOutputModule;

beforeEach(async () => {
  tree = materialize();
  modelOutput = await tree.load<ModelOutputModule>('runtime/model-output.ts');
});
afterEach(() => {
  tree.cleanup();
});

/** The `ApiError` the call threw, or a failure of the test if it returned. */
const failureOf = (call: () => unknown): Failure => {
  try {
    call();
  } catch (error) {
    return error as Failure;
  }
  throw new Error('expected the call to fail');
};

describe('the generated answer check', () => {
  it('passes through the text of a call that answered', () => {
    const text = '{"claimId":"C-1001","outcome":"approve"}';
    const answered = modelOutput.answeredText({ text, object: { claimId: 'C-1001', outcome: 'approve' }, finishReason: 'stop' }, { step: 'triage' });

    expect(answered).toBe(text);
  });

  it('fails a call that stopped at its budget, naming the finish reason, the tokens spent and the budget', () => {
    // The #44 wire: every token went to reasoning, nothing to the answer.
    const failure = failureOf(() =>
      modelOutput.answeredText(
        { text: '', object: undefined, finishReason: 'length', usage: { outputTokens: 2000, reasoningTokens: 2000 } },
        { step: 'triage', maxOutputTokens: 2000 },
      ),
    );

    expect(failure).toMatchObject({
      code: 'internal',
      retryable: false,
      details: { reason: 'model_output_truncated', finish_reason: 'length', max_output_tokens: 2000, output_tokens: 2000, reasoning_tokens: 2000 },
    });
    expect(failure.message).toBe(
      'step triage: the model spent its whole output budget before it answered (finish_reason=length, completion_tokens=2000, reasoning_tokens=2000, maxOutputTokens=2000)',
    );
  });

  it('fails a call that ended any other way with no structured output, with whatever the endpoint did report', () => {
    const failure = failureOf(() => modelOutput.answeredText({ text: '', object: undefined, finishReason: 'stop' }, { step: 'triage' }));

    expect(failure).toMatchObject({ code: 'internal', details: { reason: 'model_output_missing', finish_reason: 'stop' } });
    expect(failure.message).toBe('step triage: the model returned no structured output (finish_reason=stop)');
  });

  it('reads a missing finish reason as unknown rather than dropping it from the facts', () => {
    const failure = failureOf(() => modelOutput.answeredText({ text: '', object: null, finishReason: undefined }, { step: 'triage', maxOutputTokens: 1500 }));

    expect(failure).toMatchObject({ details: { reason: 'model_output_missing', finish_reason: 'unknown', max_output_tokens: 1500 } });
    expect(failure.message).toBe('step triage: the model returned no structured output (finish_reason=unknown, maxOutputTokens=1500)');
  });
});
