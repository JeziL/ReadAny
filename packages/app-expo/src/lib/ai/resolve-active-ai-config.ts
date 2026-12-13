import type { AIConfig } from "@readany/core/types";
import { providerRequiresApiKey } from "@readany/core/utils/api";
import type { SettingsState } from "@/stores/settings-store";

export async function resolveActiveAIConfig(
  state: Pick<SettingsState, "aiConfig" | "loadApiKeys" | "getEndpointById">,
): Promise<AIConfig | null> {
  // The reader chose this endpoint and model before the secure-storage await.
  const config = state.aiConfig;
  const selected = config.endpoints.find((item) => item.id === config.activeEndpointId);
  if (!selected || !config.activeModel) return null;
  await state.loadApiKeys();
  const endpoint = await state.getEndpointById(selected.id);
  if (
    !endpoint ||
    endpoint.id !== selected.id ||
    endpoint.baseUrl !== selected.baseUrl ||
    endpoint.provider !== selected.provider ||
    (providerRequiresApiKey(selected.provider) && !endpoint.apiKey)
  )
    return null;

  return {
    ...config,
    endpoints: config.endpoints.map((candidate) =>
      candidate.id === selected.id ? { ...candidate, apiKey: endpoint.apiKey } : candidate,
    ),
  };
}
