import type { AIConfig, AIEndpoint } from "@readany/core/types";
import { expect, it, vi } from "vitest";
import { resolveActiveAIConfig } from "./resolve-active-ai-config";

const selected: AIEndpoint = {
  id: "a",
  name: "A",
  baseUrl: "https://a.invalid",
  provider: "openai",
  apiKey: "",
  models: ["model"],
  modelsFetched: true,
  supportsTools: false,
};
const other: AIEndpoint = { ...selected, id: "b", baseUrl: "https://b.invalid", apiKey: "other" };
const aiConfig: AIConfig = {
  activeModel: "model",
  activeEndpointId: selected.id,
  endpoints: [selected, other],
  temperature: 0.7,
  maxTokens: 2048,
  slidingWindowSize: 8,
};

it("does not try another endpoint when the selected key is unavailable", async () => {
  const getEndpointById = vi.fn(async (id: string) => (id === selected.id ? selected : other));
  expect(
    await resolveActiveAIConfig({ aiConfig, loadApiKeys: async () => {}, getEndpointById }),
  ).toBeNull();
  expect(getEndpointById).toHaveBeenCalledExactlyOnceWith("a");
});

it("retains the endpoint, model and tool preference chosen at send time", async () => {
  const state = {
    aiConfig,
    loadApiKeys: async () => {
      state.aiConfig = { ...aiConfig, activeEndpointId: "b", activeModel: "other" };
    },
    getEndpointById: async () => ({ ...selected, apiKey: "selected" }),
  };
  const config = await resolveActiveAIConfig(state);
  expect(config?.activeEndpointId).toBe("a");
  expect(config?.activeModel).toBe("model");
  expect(config?.endpoints[0]).toMatchObject({ apiKey: "selected", supportsTools: false });
});

it("requires a fresh send if the endpoint URL changes while loading credentials", async () => {
  const config = await resolveActiveAIConfig({
    aiConfig,
    loadApiKeys: async () => {},
    getEndpointById: async () => ({ ...selected, baseUrl: other.baseUrl, apiKey: "selected" }),
  });
  expect(config).toBeNull();
});
