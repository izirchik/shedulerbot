import { Render } from "@renderinc/sdk";

const topic = process.argv[2] ?? "render workflows";
const render = new Render();

if (process.env.RENDER_USE_LOCAL_DEV === "true") {
  const run = await render.workflows.runTask("researchAgent", [topic]);
  console.log(JSON.stringify(run, null, 2));
} else {
  const slug = process.env.WORKFLOW_SLUG ?? "research-agent-workflow";
  const run = await render.workflows.runFlow(`${slug}/researchAgent`, [topic]);
  console.log(JSON.stringify(run, null, 2));
}
