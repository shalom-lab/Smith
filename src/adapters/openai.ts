/** Subpath entry: OpenAI-compatible model adapters. Prefer `smith-agent-harness/adapters/openai`. */
export * from "../model/openai-compatible.js"
export * from "../model/openai-protocol.js"
export * from "../model/openai-responses.js"
export { OpenAITransport, ModelResponseError, readJson, readSseData, isEventStream, safeProviderDiagnostic } from "../model/openai-transport.js"
export * from "../model/test-model.js"
export { OpenAICompatibleEmbeddings } from "../model/embeddings.js"
export { modelErrorKinds, type ModelErrorKind } from "../interfaces/result.js"
export { classifyModelError, ModelRequestError } from "../model/errors.js"
