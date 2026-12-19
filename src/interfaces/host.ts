/** 宿主提供的消息端口，用于在不同线程之间传递命令和结果。浏览器 Worker 和 MessagePort 都可接入。 */
export interface WorkerPort extends EventTarget {
  postMessage(message: unknown): void
  start?(): void
}
