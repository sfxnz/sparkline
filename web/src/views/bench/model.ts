// Pure logic behind the benchmark screens, split by domain and re-exported here as one barrel.
// No React, no stores: every rule here is unit-tested in model.test.ts.
export * from './model/catalog';
export * from './model/compare';
export * from './model/competition';
export * from './model/format';
export * from './model/json';
export * from './model/meta';
export * from './model/params';
export * from './model/soak';
