import type { Result } from "./result.js"

/** 存储驱动之间可以传递的 JSON 数据，包括基本值、数组和对象。 */
export type JsonValue =
  | null | boolean | number | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue }

/** 批量写入中的一项修改：为一个键保存 JSON 值，或删除这个键。 */
export type StorageChange = { key: string; value: JsonValue } | { key: string; remove: true }

/** 宿主提供的键值存储。上层用同样的方法保存配置和记录，具体实现可以使用内存、IndexedDB 或 SQLite。 */
export interface IStorage {
  /** 同一 JavaScript 环境内，多个包装对象共用一个后端时，可用相同标识协调写入。 */
  readonly coordinationId?: string
  /** 读取一个键。读取成功但键不存在时，返回成功结果，data 为 null。 */
  get(key: string): Promise<Result<JsonValue | null>>
  set(key: string, value: JsonValue): Promise<Result<void>>
  /** 可选原子写入。仅当当前值与先前 get 的快照相同才写入，否则返回 409。null 包括不存在的键。 */
  compareAndSet?(key: string, expected: JsonValue, value: JsonValue): Promise<Result<void>>
  remove(key: string): Promise<Result<void>>
  /** 可选能力。列出以指定文字开头的键，区分大小写。 */
  keys?(prefix: string): Promise<Result<string[]>>
  /** 一次提交一组关联修改，例如值和索引。要么全部成功，要么所有键都保持原状。 */
  applyBatch?(changes: readonly StorageChange[]): Promise<Result<void>>
}

/** SQLite 存储驱动向宿主借用的数据库操作。打开数据库、准备语句是同步的，语句读写可以异步完成。 */
export interface SQLiteDatabase {
  /** 返回稳定的主数据库绝对路径，例如 node:sqlite 提供的路径。 */
  location?(): string | null
  exec(sql: string): void | SQLiteDatabase
  prepare(sql: string): {
    get(...parameters: string[]): unknown
    run(...parameters: string[]): unknown
    all?(...parameters: string[]): unknown
  }
}

/** 打开浏览器数据库的设置。可指定数据库名，或传入宿主提供的 IndexedDB 工厂。 */
export interface IndexedDBOptions {
  name?: string
  factory?: IDBFactory
  /** 数据库升级时，在同一事务中按宿主规则处理已有记录。 */
  version?: number
  upgrade?: (records: IDBObjectStore, oldVersion: number) => void
}

/** 宿主选好的存储组合。config 存配置，records 存记录，close 用于释放资源。 */
export interface HostStorage {
  config: IStorage
  records: IStorage
  backend: "sqlite" | "indexeddb" | "web-storage" | "memory"
  close(): void
}
