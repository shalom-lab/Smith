import type { InputRoute } from "../../interfaces/session.js"

/** An input bound to a route may only join a task running on that provider, model and endpoint. */
export function sameInputRoute(actual: InputRoute | undefined, expected: InputRoute | undefined): boolean {
  return !expected || (!!actual && actual.providerId === expected.providerId && actual.modelName === expected.modelName &&
    (expected.routeKey === undefined || expected.routeKey === actual.routeKey))
}
