import { flow, StepError, task, type TaskContext } from "@renderinc/sdk/workflows";

const retry = { maxRetries: 2, waitDurationMs: 500, backoffScaling: 2 };

type DocSnippet = {
  source: string;
  note: string;
};

type AnalyzedFinding = {
  source: string;
  insight: string;
  taskRunId: string | undefined;
};

function searchDocs(topic: string): DocSnippet[] {
  return [
    { source: "docs", note: `Core concepts and durable execution for ${topic}` },
    { source: "benchmarks", note: `Latency and replay profile for ${topic}` },
  ];
}

function validateSources(topic: string, docs: DocSnippet[]): DocSnippet[] {
  if (docs.length === 0) {
    throw new Error(`No sources found for ${topic}`);
  }
  return docs;
}

/**
 * Isolated Task invoked from the Flow via `ctx.invoke`.
 * Runs in its own compute container with default retry policy.
 */
const analyzeSource = task(
  {
    name: "analyzeSource",
    retry: { maxRetries: 2, waitDurationMs: 500, backoffScaling: 2 },
  },
  async (ctx: TaskContext, topic: string, doc: DocSnippet): Promise<AnalyzedFinding> => ({
    source: doc.source,
    insight: `[${doc.source}] ${doc.note} (${topic})`,
    taskRunId: ctx.metadata.taskRunId,
  }),
);

function synthesize(
  topic: string,
  flowRunId: string | undefined,
  findings: AnalyzedFinding[],
) {
  const hasModelKey = Boolean(process.env.OPENAI_API_KEY || process.env.ANTHROPIC_API_KEY);
  return {
    topic,
    flowRunId,
    mode: hasModelKey ? "model-ready" : "zero-key-demo",
    taskRunIds: findings.map((f) => f.taskRunId),
    summary: `Brief for "${topic}":\n${findings.map((f) => `- ${f.insight}`).join("\n")}`,
  };
}

/**
 * Durable Flow showcasing:
 * 1. Checkpointed steps (`ctx.step`) with per-step retries
 * 2. Catchable `StepError` fallback
 * 3. Durable sleep (`ctx.sleep`)
 * 4. Parallel isolated task invocation (`Promise.all` + `ctx.invoke`)
 * 5. Final synthesis step with `ctx.metadata.flowRunId`
 */
flow({ name: "researchAgent" }, async (ctx, topic: string = "render workflows") => {
  const rawDocs = await ctx.step("searchDocs", searchDocs, [topic], { retry });

  let docs: DocSnippet[];
  try {
    docs = await ctx.step("validateSources", validateSources, [topic, rawDocs], { retry });
  } catch (error) {
    if (!(error instanceof StepError)) throw error;
    docs = await ctx.step("fallbackSources", () => [
      { source: "fallback", note: `Fallback overview for ${topic}` },
    ]);
  }

  // Durable sleep (minimum 5s; suspends compute in deployed environments)
  await ctx.sleep("5s");

  // Fan out to isolated Task containers in parallel
  const findings = await Promise.all(
    docs.map((doc) => ctx.invoke(analyzeSource, [topic, doc])),
  );

  return await ctx.step("synthesize", synthesize, [topic, ctx.metadata.flowRunId, findings]);
});
