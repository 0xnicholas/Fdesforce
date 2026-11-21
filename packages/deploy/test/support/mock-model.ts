/**
 * A deterministic model endpoint, for the bundle smoke (#42, ADR-0003).
 *
 * The reference deployment pins `azure-openai/gpt-5.1` in its Model Profile, and CI
 * must not call a vendor: the pipeline has to be deterministic and offline. So the
 * deployment is pointed at this endpoint with the same environment variables a
 * customer deployment uses (`FDE_MODEL_BASE_URL` / `FDE_MODEL_API_KEY`), and the
 * model is served by an OpenAI-compatible chat completion whose answer is *derived
 * from the prompt*: it cites the first evidence line the app sent.
 *
 * That is what makes the citation assertion worth making. A canned answer would
 * pass whether or not the retrieval reached the model; this one can only produce
 * `source_ref@version` if the prompt carried the retrieval snapshot, so a Run that
 * returns a real citation proves the whole §11.1 path.
 *
 * `@fde/runtime-generator-mastra`'s end-to-end suite has its own stub of this shape
 * rather than importing this one: a test helper shared across packages couples their
 * releases, and the two decide "hold the call" differently (here the test flips a
 * switch; there the stub reads the prompt).
 */

export interface ModelRequest {
  path: string;
  authorization: string;
  body: {
    model?: string;
    // A string, or content parts once structured output is injected into the prompt
    // (`jsonPromptInjection: 'auto'`, #43) rather than sent as a strict response_format.
    messages?: Array<{ role: string; content: string | Array<{ type: string; text?: string }> }>;
    response_format?: { type?: string; json_schema?: { schema?: unknown } };
  };
}

export interface MockModel {
  /** The OpenAI-compatible base URL the app is given as `FDE_MODEL_BASE_URL`. */
  url: string;
  requests: ModelRequest[];
  /** Calls the client abandoned before the answer: the abort signal reaching the model. */
  aborted: number;
  stop(): Promise<void>;
}

/** The evidence line the prompt template renders: `entity_id [source_ref@version]: content`. */
const EVIDENCE = /(\S+) \[(\S+)@([^\]]+)\]: /;

/** The prompt as text, whether the client sent a string or content parts. */
const promptText = (content: string | Array<{ type: string; text?: string }> | undefined): string => {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((part) => part.text ?? '').join('\n');
  return '';
};

export interface MockModelOptions {
  /**
   * Hold the call open instead of answering, for the Run a test needs in flight.
   * The prompt is what the caller can decide on: the Run input reaches the model only
   * through the evidence it retrieved.
   */
  hold?: (prompt: string) => boolean;
}

export async function startMockModel(options: MockModelOptions = {}): Promise<MockModel> {
  const { createServer } = await import('node:http');
  const requests: ModelRequest[] = [];
  let aborted = 0;

  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as ModelRequest['body'];
    requests.push({
      path: request.url ?? '/',
      authorization: String(request.headers['authorization'] ?? ''),
      body,
    });

    // `response` close, not `request` close: the request stream is already drained
    // here, so its own close happened before this listener could exist.
    response.on('close', () => {
      if (!response.writableEnded) aborted += 1;
    });

    const prompt = promptText(body.messages?.find((message) => message.role === 'user')?.content);
    if (options.hold?.(prompt) === true) return;

    const cited = EVIDENCE.exec(prompt);
    const answer = {
      claimId: 'C-1001',
      amount: 1200,
      outcome: 'approve',
      rationale: cited === null ? 'no context was retrieved' : `approved on the strength of ${cited[1]}`,
      // Cited from the prompt, so the Run can only return it if the retrieval made it
      // into the model call — and the citation then names a real retrieved item.
      citedSources: cited === null ? [] : [`${cited[2]}@${cited[3]}`],
    };

    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify({
        id: 'chatcmpl-deterministic',
        object: 'chat.completion',
        created: 1,
        model: body.model ?? 'gpt-5.1',
        choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(answer) }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 64, completion_tokens: 32, total_tokens: 96 },
      }),
    );
  });

  server.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('the mock model did not bind a port');

  return {
    url: `http://127.0.0.1:${address.port}/v1`,
    requests,
    get aborted(): number {
      return aborted;
    },
    stop: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
