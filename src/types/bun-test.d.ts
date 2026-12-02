// Minimal typings for the subset of bun:test this project uses.
// @types/bun is deliberately NOT installed (no-install rule).
// If you need another matcher, add it here with an accurate signature - never install types.
declare module "bun:test" {
  export function describe(name: string, fn: () => void): void;
  export function test(name: string, fn: () => void | Promise<void>): void;
  export interface Matchers<T> {
    toBe(expected: T): void;
    toEqual(expected: unknown): void;
    toBeNull(): void;
    toBeUndefined(): void;
    toBeDefined(): void;
    toBeTruthy(): void;
    toBeFalsy(): void;
    toContain(item: unknown): void;
    toHaveLength(length: number): void;
    toThrow(expected?: string | RegExp | Function): void;
    toBeInstanceOf(expected: Function): void;
    toBeGreaterThan(expected: number): void;
    toBeGreaterThanOrEqual(expected: number): void;
    toBeLessThan(expected: number): void;
    toMatch(expected: string | RegExp): void;
    not: Matchers<T>;
    resolves: Matchers<Awaited<T>>;
    rejects: Matchers<Awaited<T>>;
  }
  export function expect<T>(value: T): Matchers<T>;
  export function beforeEach(fn: () => void | Promise<void>): void;
  export function afterEach(fn: () => void | Promise<void>): void;
}
