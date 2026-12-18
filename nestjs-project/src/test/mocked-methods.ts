/**
 * Typed mock of a class or interface: every method becomes a
 * `jest.MockedFunction` property.
 *
 * Prefer this over `jest.Mocked<T>`, which is defined as `{ ... } & T` and so
 * keeps the original method declarations. That makes
 * `expect(mock.method)` trip `@typescript-eslint/unbound-method`.
 */
export type MockedMethods<T> = {
  [K in keyof T]: T[K] extends (...args: any[]) => any
    ? jest.MockedFunction<T[K]>
    : T[K];
};
