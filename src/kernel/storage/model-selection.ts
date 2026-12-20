/** Read 0.1 selections before schema validation so a pinned session cannot silently fall back. */
export function storedSelection(value: unknown) {
  if (!value || typeof value !== "object" || !("modelName" in value)) return value
  const { modelName, ...rest } = value
  if ("modelId" in rest && rest.modelId !== modelName) return null
  return { ...rest, modelId: modelName }
}
