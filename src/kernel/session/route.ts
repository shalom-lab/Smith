import type { ModelRoute } from "../../interfaces/task.js"

/** 绑定了模型连接的消息只能并入使用同一服务商、模型和地址的任务。 */
export function sameRoute(actual: ModelRoute | undefined, expected: ModelRoute | undefined): boolean {
  return !expected || (!!actual && actual.providerId === expected.providerId && actual.modelId === expected.modelId &&
    (!expected.fromHost || actual.fromHost === true) && (expected.routeKey === undefined || expected.routeKey === actual.routeKey))
}
