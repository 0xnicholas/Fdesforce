// Seam: the Run's audit evidence, as a pure function.
//
// The contract owes one `phase=run` Decision per terminating Run, and that Decision
// is what an auditor has instead of the prompt (`docs/decision-audit-binding.md` §8,
// `docs/runtime-contract.md` §6.5): every retrieval snapshot the Run used, the final
// answer's digest, and the model and prompt that produced it. The retrieved items
// the answer *cited* are the difference between "it retrieved something" and "this
// is what the answer rests on", so they are evidence too — as `graph_entity` entries
// naming the item's `entity_id`, `version` and `source_ref` (§4.1, §4.2's
// `as: citations`).
//
// None of that needs a network or a workflow: the module takes the Run's retrieval
// snapshots and its answer and returns the evidence and the Decision. That is why it
// is tested here — the HTTP path around it is boot.test.ts's, and the payload's wire
// validity is the context-service's own (C4).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { MaterializedTree } from './support/generated-app.js';
import { materialize } from './support/generated-app.js';

interface RetrievalItem {
  entity_id: string;
  type: string;
  content: string;
  score: number;
  source_ref: string;
  version: string;
  classification?: 'public' | 'internal' | 'confidential' | 'restricted';
}

interface Snapshot {
  retrieval_id: string;
  snapshot_digest: string;
  items: RetrievalItem[];
  degraded?: boolean;
}

interface Citation {
  entity_id: string;
  version: string;
  source_ref: string;
  retrieval_id: string;
}

type Evidence = Record<string, unknown>;

interface Decision {
  decision_id: string;
  run_id: string;
  tenant_id: string;
  capability_id: string;
  decision_type: string;
  phase: string;
  status: string;
  actor: Record<string, unknown>;
  rationale: string;
  trace_id: string;
  timestamp: string;
  evidence?: Evidence[];
  model?: Record<string, unknown>;
  prompt_version?: string;
  input_digest?: string;
  output_digest?: string;
  classification?: string;
  [key: string]: unknown;
}

interface EvidenceModule {
  answerOf(result: unknown): Record<string, unknown>;
  citedValues(answer: unknown): unknown[];
  snapshotsOf(
    steps: Record<string, { status?: string; output?: unknown } | undefined>,
    stepIds: readonly string[],
  ): Snapshot[];
  citationsOf(snapshots: readonly Snapshot[], values: readonly unknown[]): Citation[];
  citationsFor(snapshots: readonly Snapshot[], answer: unknown): Citation[];
  retrievalEvidence(snapshots: readonly Snapshot[]): Evidence[];
  citationEvidence(citations: readonly Citation[]): Evidence[];
  strictestClassification(snapshots: readonly Snapshot[]): string | undefined;
  runDecision(input: Record<string, unknown>): Decision;
}

const item = (overrides: Partial<RetrievalItem> = {}): RetrievalItem => ({
  entity_id: 'fde:acme:claim:C-1001',
  type: 'Claim',
  content: 'Claim C-#### for 1,200 EUR',
  score: 0.9,
  source_ref: 'claims-db://public.claims/C-1001',
  version: '3',
  ...overrides,
});

const snapshot = (overrides: Partial<Snapshot> = {}): Snapshot => ({
  retrieval_id: 'ret_01ARZ3NDEKTSV4RRFFQ69G5FAV',
  snapshot_digest: `sha256:${'a'.repeat(64)}`,
  items: [item()],
  ...overrides,
});

const DECISION_BASE = {
  decision_id: 'dec_01ARZ3NDEKTSV4RRFFQ69G5FAV',
  run_id: 'run_01ARZ3NDEKTSV4RRFFQ69G5FAV',
  tenant_id: 'acme',
  capability_id: 'document-triage',
  status: 'succeeded',
  actor: { type: 'user', id: 'adjuster-1', display: 'Ada Adjuster' },
  trace_id: '4bf92f3577b34da6a3ce929d0e0e4736',
  timestamp: '2026-11-15T08:00:00.000Z',
  rationale: 'read-only triage answered from the retrieved context',
  input_digest: `sha256:${'b'.repeat(64)}`,
} as const;

let tree: MaterializedTree;
let evidence: EvidenceModule;

beforeEach(async () => {
  tree = materialize();
  evidence = await tree.load<EvidenceModule>('runtime/evidence.ts');
});
afterEach(() => {
  tree.cleanup();
});

describe('the answer a Run publishes', () => {
  it('publishes an object answer as itself', () => {
    expect(evidence.answerOf({ outcome: 'approve' })).toEqual({ outcome: 'approve' });
  });

  it('keeps a non-object answer instead of dropping it', () => {
    // A workflow's output is its last step's output, and a Tool may answer with a
    // string or a list. `RunStatus.output` is an open object, so the value is carried
    // under `value` — an auditor has to be able to recompute `output_digest` from it.
    expect(evidence.answerOf('approved')).toEqual({ value: 'approved' });
    expect(evidence.answerOf([1, 2])).toEqual({ value: [1, 2] });
    // Nothing to publish is an empty object, not `{value: undefined}`.
    expect(evidence.answerOf(undefined)).toEqual({});
  });
});

describe('the values an answer cites', () => {
  it('reads the cited sources the prompt asks for, and nothing else in the answer', () => {
    expect(evidence.citedValues({ outcome: 'approve', citedSources: ['claims-db://public.claims/C-1001@3'] })).toEqual([
      'claims-db://public.claims/C-1001@3',
    ]);
    // An answer with no citation field cites nothing: the projection does not
    // invent a citation, and it does not scan the answer for anything stringy.
    expect(evidence.citedValues({ outcome: 'approve', rationale: 'claims-db://x@1' })).toEqual([]);
    expect(evidence.citedValues('not an answer')).toEqual([]);
    expect(evidence.citedValues(undefined)).toEqual([]);
  });
});

describe('resolving citations against the Run’s retrieval snapshots', () => {
  it('resolves a `source_ref@version` string to the item it names', () => {
    const [citation] = evidence.citationsOf([snapshot()], ['claims-db://public.claims/C-1001@3']);

    expect(citation).toEqual({
      entity_id: 'fde:acme:claim:C-1001',
      version: '3',
      source_ref: 'claims-db://public.claims/C-1001',
      retrieval_id: 'ret_01ARZ3NDEKTSV4RRFFQ69G5FAV',
    });
  });

  it('resolves an entity id, and an object citation, to the same item', () => {
    const byEntity = evidence.citationsOf([snapshot()], ['fde:acme:claim:C-1001']);
    const byObject = evidence.citationsOf(
      [snapshot()],
      [{ entity_id: 'fde:acme:claim:C-1001', source_ref: 'claims-db://public.claims/C-1001', version: '3' }],
    );

    expect(byEntity).toEqual(byObject);
    expect(byEntity).toHaveLength(1);
  });

  it('resolves nothing for a citation the Run did not retrieve', () => {
    // A hallucinated citation must not become evidence: the audit trail records
    // what was retrieved, not what the model claimed it read.
    expect(evidence.citationsOf([snapshot()], ['claims-db://public.policies/P-9999@1'])).toEqual([]);
  });

  it('resolves nothing when a citation is ambiguous across snapshots', () => {
    const first = snapshot();
    const second = snapshot({ retrieval_id: 'ret_01ARZ3NDEKTSV4RRFFQ69G5FB0' });

    // Two snapshots that both contain the cited item cannot say which one the answer
    // rests on, and a guess would be a citation the evidence cannot support.
    expect(evidence.citationsOf([first, second], ['claims-db://public.claims/C-1001@3'])).toEqual([]);
  });

  it('collapses a citation the answer repeats', () => {
    const [citation] = evidence.citationsOf(
      [snapshot()],
      ['claims-db://public.claims/C-1001@3', 'fde:acme:claim:C-1001'],
    );

    expect(citation?.entity_id).toBe('fde:acme:claim:C-1001');
    expect(evidence.citationsOf([snapshot()], ['claims-db://public.claims/C-1001@3', 'claims-db://public.claims/C-1001@3'])).toHaveLength(1);
  });

  it('keeps the answer order, so the citations read like the answer does', () => {
    const claim = item({ entity_id: 'fde:acme:claim:C-1001', source_ref: 'claims-db://public.claims/C-1001', version: '3' });
    const policy = item({ entity_id: 'fde:acme:policy:P-2001', source_ref: 'claims-db://public.policies/P-2001', version: '1' });
    const both = snapshot({ items: [claim, policy] });

    expect(
      evidence.citationsFor([both], {
        citedSources: ['claims-db://public.policies/P-2001@1', 'claims-db://public.claims/C-1001@3'],
      }),
    ).toEqual([
      { entity_id: 'fde:acme:policy:P-2001', version: '1', source_ref: 'claims-db://public.policies/P-2001', retrieval_id: 'ret_01ARZ3NDEKTSV4RRFFQ69G5FAV' },
      { entity_id: 'fde:acme:claim:C-1001', version: '3', source_ref: 'claims-db://public.claims/C-1001', retrieval_id: 'ret_01ARZ3NDEKTSV4RRFFQ69G5FAV' },
    ]);
  });
});

describe('reading the snapshots out of the workflow step results', () => {
  it('takes the snapshots of the steps the plan names, and only the ones that succeeded', () => {
    const steps: Record<string, { status?: string; output?: unknown } | undefined> = {
      // Mastra also stores the workflow input under `input`; the reader must not care.
      input: { status: 'success', output: { query: 'claim C-1001' } },
      context: { status: 'success', output: snapshot() },
      refused: { status: 'failed', output: snapshot({ retrieval_id: 'ret_01ARZ3NDEKTSV4RRFFQ69G5FB0' }) },
      triage: { status: 'success', output: { outcome: 'approve' } },
    };

    // A step that failed retrieved nothing, whatever is left in its output: evidence
    // for a call the Run did not complete would be a false account of it.
    expect(evidence.snapshotsOf(steps, ['context', 'refused', 'triage'])).toEqual([snapshot()]);
  });

  it('ignores a step result that is not a Retrieval Snapshot', () => {
    expect(evidence.snapshotsOf({ context: { status: 'success', output: { items: [] } } }, ['context'])).toEqual([]);
    expect(evidence.snapshotsOf({}, ['context'])).toEqual([]);
  });
});

describe('the evidence a run Decision carries', () => {
  it('names every retrieval snapshot, in the order the Run made them', () => {
    const first = snapshot();
    const second = snapshot({ retrieval_id: 'ret_01ARZ3NDEKTSV4RRFFQ69G5FB0', snapshot_digest: `sha256:${'c'.repeat(64)}` });

    expect(evidence.retrievalEvidence([first, second])).toEqual([
      { type: 'retrieval', retrieval_id: first.retrieval_id, snapshot_digest: first.snapshot_digest },
      { type: 'retrieval', retrieval_id: second.retrieval_id, snapshot_digest: second.snapshot_digest },
    ]);
  });

  it('names a cited item as a graph entity: entity, version, source and the snapshot', () => {
    const [materialised] = evidence.citationsOf([snapshot()], ['claims-db://public.claims/C-1001@3']);

    expect(evidence.citationEvidence([materialised as Citation])).toEqual([
      {
        type: 'graph_entity',
        entity_id: 'fde:acme:claim:C-1001',
        version: '3',
        source_ref: 'claims-db://public.claims/C-1001',
        retrieval_id: 'ret_01ARZ3NDEKTSV4RRFFQ69G5FAV',
      },
    ]);
  });

  it('takes the strictest classification over what was retrieved, and treats unclassified as restricted', () => {
    expect(evidence.strictestClassification([snapshot({ items: [item({ classification: 'public' })] })])).toBe('public');
    expect(
      evidence.strictestClassification([
        snapshot({ items: [item({ classification: 'public' }), item({ classification: 'confidential' })] }),
        snapshot({ retrieval_id: 'ret_01ARZ3NDEKTSV4RRFFQ69G5FB0', items: [item()] }),
      ]),
    ).toBe('restricted');
    // Nothing retrieved is nothing to classify; the field is omitted, not defaulted.
    expect(evidence.strictestClassification([])).toBeUndefined();
  });
});

describe('the `phase=run` Decision', () => {
  it('records the snapshots, the cited items, the answer digest, the model and the prompt', () => {
    const snapshots = [snapshot()];
    const answer = { claimId: 'C-1001', outcome: 'approve', rationale: 'covered', citedSources: ['claims-db://public.claims/C-1001@3'] };
    const citations = evidence.citationsFor(snapshots, answer);

    const decision = evidence.runDecision({
      ...DECISION_BASE,
      snapshots,
      citations,
      output: answer,
      step_id: 'triage',
      model: { provider: 'azure-openai', model: 'gpt-5.1', version: '2026-10-01' },
      prompt_version: 'triage-agent@sha256:6b1e',
    });

    expect(decision).toMatchObject({
      decision_id: DECISION_BASE.decision_id,
      run_id: DECISION_BASE.run_id,
      tenant_id: 'acme',
      capability_id: 'document-triage',
      decision_type: 'runtime',
      phase: 'run',
      status: 'succeeded',
      actor: DECISION_BASE.actor,
      trace_id: DECISION_BASE.trace_id,
      timestamp: DECISION_BASE.timestamp,
      input_digest: DECISION_BASE.input_digest,
      model: { provider: 'azure-openai', model: 'gpt-5.1', version: '2026-10-01' },
      prompt_version: 'triage-agent@sha256:6b1e',
    });
    expect(decision['output_digest']).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(decision['classification']).toBe('restricted');
    // §8 requires the field of a production Decision; nothing fell back here.
    expect(decision['fallback_used']).toBe(false);

    expect(decision.evidence).toEqual([
      { type: 'retrieval', retrieval_id: 'ret_01ARZ3NDEKTSV4RRFFQ69G5FAV', snapshot_digest: `sha256:${'a'.repeat(64)}` },
      {
        type: 'graph_entity',
        entity_id: 'fde:acme:claim:C-1001',
        version: '3',
        source_ref: 'claims-db://public.claims/C-1001',
        retrieval_id: 'ret_01ARZ3NDEKTSV4RRFFQ69G5FAV',
      },
      { type: 'run_artifact', run_id: DECISION_BASE.run_id, step_id: 'triage', path: 'final_answer', digest: decision['output_digest'] },
    ]);

    // A run Decision is a summary, not an action: §6.2 says it carries no
    // invocation, no action and no parent.
    expect(decision).not.toHaveProperty('invocation_id');
    expect(decision).not.toHaveProperty('action');
    expect(decision).not.toHaveProperty('parent_decision_id');
  });

  it('digests the answer the way §6.5 does: the `{status, value}` envelope, not the bare answer', async () => {
    const answer = { outcome: 'deny', citedSources: [] };
    const decision = evidence.runDecision({ ...DECISION_BASE, snapshots: [snapshot()], citations: [], output: answer });
    const canonical = await tree.load<{ sha256Digest(value: unknown): string }>('runtime/canonical.ts');

    // A digest of the bare answer and a digest of the documented envelope differ, so
    // asserting against the envelope is what pins the §6.5 rule rather than "some hash".
    expect(decision['output_digest']).toBe(canonical.sha256Digest({ status: 'ok', value: answer }));
    expect(decision['output_digest']).not.toBe(canonical.sha256Digest(answer));
  });

  it('records a failed Run: the error is the digest and no answer artifact is claimed', () => {
    const decision = evidence.runDecision({
      ...DECISION_BASE,
      status: 'failed',
      rationale: 'the Run failed before an answer was produced',
      error: { code: 'timeout', message: 'run deadline exceeded', retryable: true },
      snapshots: [snapshot()],
      citations: [],
    });

    expect(decision.status).toBe('failed');
    expect(decision['output_digest']).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect((decision.evidence ?? []).some((entry) => entry['type'] === 'run_artifact')).toBe(false);
    expect(decision['model']).toBeUndefined();
  });

  it('omits evidence rather than writing an empty list', () => {
    const decision = evidence.runDecision({ ...DECISION_BASE, snapshots: [], citations: [] });

    expect(decision).not.toHaveProperty('evidence');
    expect(decision).not.toHaveProperty('classification');
    // No model produced an answer, so no model is named — and no fallback either.
    expect(decision).not.toHaveProperty('model');
    expect(decision).not.toHaveProperty('fallback_used');
    expect(decision).toHaveProperty('decision_id');
  });
});
