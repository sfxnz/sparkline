// Pure logic behind the tool-calling evaluation (tool-eval-bench) views, split by domain and re-exported as a barrel.
// No React, no stores: every rule here is unit-tested in model.test.ts.
export * from './model/board';
export * from './model/format';
export * from './model/parse';
export * from './model/stats';
export * from './model/types';
