declare module 'bun:sqlite' {
  export interface Statement<Result = Record<string, unknown>> {
    run(...values: unknown[]): unknown
    all(...values: unknown[]): Result[]
    get(...values: unknown[]): Result | null
  }

  export class Database {
    constructor(filename: string, options?: { readonly?: boolean })
    exec(sql: string): void
    query<Result = Record<string, unknown>>(sql: string): Statement<Result>
    transaction<Args extends unknown[], Result>(
      callback: (...args: Args) => Result,
    ): (...args: Args) => Result
    close(): void
  }
}

interface BunFile extends Blob {
  exists(): Promise<boolean>
}

declare const Bun: {
  file(path: string): BunFile
  write(path: string, contents: string | ArrayBuffer | ArrayBufferView | Blob): Promise<number>
  Glob: new (pattern: string) => {
    scan(options: { cwd: string }): AsyncIterable<string>
  }
}
