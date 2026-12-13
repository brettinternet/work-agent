// Synthetic subprocess fixture for SIGKILL crash-recovery verification.
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import {
  createRegistry,
  defineExtension,
  defineTool,
  Harness,
  UserEntry,
} from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { openStore } from "../src/storage/store.ts";

const send = (payload: Record<string, unknown>) => {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
};

const [directory, mode, phase] = process.argv.slice(2);
if (!directory || !mode || !phase) {
  process.exit(2);
}

const hold = () => new Promise<never>(() => {});
const faux = fauxProvider();
faux.setResponses(
  phase === "first"
    ? [
        async () => {
          if (mode === "generation") {
            send({ stage: "generation" });
            return hold();
          }
          return fauxAssistantMessage(fauxToolCall("synthetic_action", {}), {
            stopReason: "toolUse",
          });
        },
      ]
    : [fauxAssistantMessage("Recovered synthetic answer")],
);
const models = createModels();
models.setProvider(faux.provider);
const model = { provider: faux.provider.id, modelId: faux.provider.getModels()[0]!.id };

const registry = createRegistry();
const tool = defineTool({
  name: "synthetic_action",
  description: "Synthetic crash-test action",
  parameters: Type.Object({}),
  replay: mode === "safe" ? "safe" : "unsafe",
  execute: async () => {
    send({ stage: "tool" });
    if (phase === "first") return hold();
    return { output: [{ type: "text", text: "Synthetic tool result" }] };
  },
});
registry.install(defineExtension({ name: "crash-test", tools: [tool] }));

const store = await openStore(directory);
const harness = await Harness.open(store.storage, { models, registry }, context);
const root = await harness.root(context, { agent: { model } });
const submission = await root.submit(
  {
    type: "input",
    requestId: "stable-crash-input",
    content: "Synthetic input",
  },
  context,
);
send({ submission: submission.id });
const result = await submission.wait(context);
const entries = (await root.entries({}, 100, undefined, context)).items;
send({
  status: result.status,
  users: entries.filter(UserEntry.is).length,
  interrupted: entries.some(
    (entry) => entry.kind === "pi.tool-result" && JSON.stringify(entry).includes("interrupted"),
  ),
});
await harness.close(context);
await store.release();
