import type {
  CredentialStore,
  Model,
  Models,
  ModelThinkingLevel,
  Provider,
} from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
import type { ModelRef } from "@earendil-works/pi-durable";
import { readPrivateOAuthCredential } from "./credentials.ts";

export const SUPPORTED_PROVIDERS = [
  "faux",
  "anthropic",
  "openai",
  "openai-codex",
  "openrouter",
  "google",
] as const;

export type SupportedProvider = (typeof SUPPORTED_PROVIDERS)[number];

export const THINKING_LEVELS: readonly ModelThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

export function isThinkingLevel(value: string): value is ModelThinkingLevel {
  return (THINKING_LEVELS as readonly string[]).includes(value);
}

export const DEFAULT_MODEL_BY_PROVIDER: Record<SupportedProvider, string> = {
  faux: "faux-1",
  anthropic: "claude-sonnet-4-6",
  openai: "gpt-5.4",
  "openai-codex": "gpt-6-astra",
  openrouter: "anthropic/claude-sonnet-4.6",
  google: "gemini-2.5-pro",
};

const DEFAULT_THINKING_BY_PROVIDER: Record<SupportedProvider, ModelThinkingLevel> = {
  faux: "off",
  anthropic: "medium",
  openai: "medium",
  "openai-codex": "medium",
  openrouter: "medium",
  google: "medium",
};

const API_KEY_ENV_BY_PROVIDER: Partial<Record<SupportedProvider, string>> = {
  anthropic: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
  google: "GEMINI_API_KEY",
};

export interface ModelSelection {
  model: ModelRef;
  thinkingLevel: ModelThinkingLevel;
}

export function resolveModelSelection(
  env: Record<string, string | undefined> = process.env,
): ModelSelection {
  const providerRaw = env.WORK_AGENT_PROVIDER?.trim() || "anthropic";
  if (!(SUPPORTED_PROVIDERS as readonly string[]).includes(providerRaw)) {
    throw new Error(
      `WORK_AGENT_PROVIDER must be one of: ${SUPPORTED_PROVIDERS.join(", ")} (got ${providerRaw})`,
    );
  }
  const provider = providerRaw as SupportedProvider;
  const modelId = env.WORK_AGENT_MODEL?.trim() || DEFAULT_MODEL_BY_PROVIDER[provider];
  const thinkingRaw = env.WORK_AGENT_THINKING?.trim() || DEFAULT_THINKING_BY_PROVIDER[provider];
  if (!isThinkingLevel(thinkingRaw)) {
    throw new Error(
      `WORK_AGENT_THINKING must be one of: ${THINKING_LEVELS.join(", ")} (got ${thinkingRaw})`,
    );
  }
  return {
    model: { provider, modelId },
    thinkingLevel: thinkingRaw,
  };
}

type OpenRouterApi = "openai-completions" | "anthropic-messages";

function withOpenRouterFallbackModels(
  base: Provider<OpenRouterApi>,
  modelIds: readonly string[],
): Provider<OpenRouterApi> {
  const existing = new Set(base.getModels().map((m) => m.id));
  const missing = [...new Set(modelIds.filter((id) => id && !existing.has(id)))];
  if (missing.length === 0) {
    return base;
  }
  const fallbacks: Model<"openai-completions">[] = missing.map((modelId) => ({
    type: "chat",
    id: modelId,
    name: modelId,
    api: "openai-completions",
    baseUrl: base.baseUrl ?? "https://openrouter.ai/api/v1",
    provider: "openrouter",
    reasoning: true,
    thinkingLevelMap: {
      off: null,
      minimal: "minimal",
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
      max: null,
    },
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 400_000,
    maxTokens: 65_536,
    compat: {
      thinkingFormat: "openrouter",
      supportsStrictMode: true,
      sendSessionAffinityHeaders: true,
    },
  }));
  const getAll = base.getAllModels?.bind(base);
  return {
    ...base,
    getModels: () => [...base.getModels(), ...fallbacks],
    ...(getAll ? { getAllModels: () => [...getAll(), ...fallbacks] } : {}),
  };
}

function registerProvider(
  models: ReturnType<typeof createModels>,
  provider: string,
  env: Record<string, string | undefined>,
  openrouterModelIds: readonly string[],
): void {
  switch (provider) {
    case "faux": {
      const faux = fauxProvider();
      const response = () => {
        faux.appendResponses([response]);
        return fauxAssistantMessage("Synthetic response; no live provider was called.");
      };
      faux.setResponses([response]);
      models.setProvider(faux.provider);
      return;
    }
    case "openai-codex":
      models.setProvider(openaiCodexProvider());
      return;
    case "anthropic":
      if (!env.ANTHROPIC_API_KEY?.trim()) throw new Error("Explicit ANTHROPIC_API_KEY required");
      models.setProvider(anthropicProvider());
      return;
    case "openai":
      if (!env.OPENAI_API_KEY?.trim()) throw new Error("Explicit OPENAI_API_KEY required");
      models.setProvider(openaiProvider());
      return;
    case "openrouter":
      if (!env.OPENROUTER_API_KEY?.trim()) throw new Error("Explicit OPENROUTER_API_KEY required");
      models.setProvider(withOpenRouterFallbackModels(openrouterProvider(), openrouterModelIds));
      return;
    case "google":
      if (!env.GEMINI_API_KEY?.trim()) throw new Error("Explicit GEMINI_API_KEY required");
      models.setProvider(googleProvider());
      return;
    default:
      throw new Error(`Unsupported provider: ${provider}`);
  }
}

export function buildAgentModels(
  credentials: CredentialStore,
  provider: string,
  env: Record<string, string | undefined> = process.env,
  modelId?: string,
  extraModels: readonly ModelRef[] = [],
): Models {
  const models = createModels({ credentials });
  const refs: Array<{ provider: string; modelId?: string }> = [
    { provider, modelId },
    ...extraModels,
  ];
  const providers = [...new Set(refs.map((ref) => ref.provider))];
  const openrouterIds = refs
    .filter((ref) => ref.provider === "openrouter" && ref.modelId)
    .map((ref) => ref.modelId as string);

  for (const name of providers) {
    registerProvider(models, name, env, openrouterIds);
  }
  return models;
}

/**
 * Verifies provider credentials without acquiring the exclusive owner.sqlite lock,
 * so doctor checks work even while a Work Agent process is running.
 */
export async function checkModelReadiness(
  selection: ModelSelection,
  stateDir: string,
  env: Record<string, string | undefined> = process.env,
): Promise<string> {
  const { provider, modelId } = selection.model;
  if (provider === "faux") {
    return `Pi model ${provider}/${modelId} (synthetic test provider)`;
  }
  if (provider === "openai-codex") {
    const credential = await readPrivateOAuthCredential(stateDir);
    if (!credential) {
      throw new Error(
        `OAuth authentication is missing for openai-codex in ${stateDir}; run \`task login\``,
      );
    }
    return `Pi model ${provider}/${modelId} has local oauth authentication`;
  }
  const envVar = API_KEY_ENV_BY_PROVIDER[provider as SupportedProvider];
  if (!envVar) {
    throw new Error(`Unsupported provider: ${provider}`);
  }
  if (!env[envVar]?.trim()) {
    throw new Error(`Pi authentication is missing for ${provider}; set ${envVar}`);
  }
  return `Pi model ${provider}/${modelId} has ${envVar} configured`;
}
