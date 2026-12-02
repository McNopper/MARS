// Hand-written minimal ambient types for the platform APIs this project uses.
// @types/bun and @types/node are deliberately NOT installed (no-install rule).
// If you need another Bun API, add a small, accurate declaration here - never install types.
declare interface BunServer {
  port: number;
  hostname: string;
  stop(closeActiveConnections?: boolean): Promise<void>;
  requestIP(request: Request): { address: string; family: string; port: number } | null;
}
declare const Bun: {
  serve(options: {
    hostname?: string;
    port: number;
    fetch: (request: Request, server: BunServer) => Response | Promise<Response>;
  }): BunServer;
  file(path: string): {
    text(): Promise<string>;
    exists(): Promise<boolean>;
    delete(): Promise<void>;
  };
  write(path: string, data: string): Promise<number>;
  /** Glob file matching (Bun.Glob). scanSync yields paths relative to `cwd`. */
  Glob: new (pattern: string) => {
    scanSync(options?: { cwd?: string; onlyFiles?: boolean; dot?: boolean }): Iterable<string>;
  };
};
declare const process: {
  pid: number;
  env: Record<string, string | undefined>;
  argv: string[];
  exit(code?: number): never;
};
interface ImportMeta {
  url: string;
  /** Absolute directory of the current module. */
  dir: string;
  main: boolean;
}
