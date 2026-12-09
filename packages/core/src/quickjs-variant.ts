/// <reference path="./types/quickjs-wasmfile-release-sync.d.ts" />
// QuickJS build used by Code Mode: the release, sync WebAssembly variant.
// The package's own default export loads these two files with import(),
// which Jest's CommonJS runtime cannot run; static imports work under both
// Jest and Node ESM, and resolve to the same files.
import moduleLoader from '@jitl/quickjs-wasmfile-release-sync/emscripten-module';
import { QuickJSFFI } from '@jitl/quickjs-wasmfile-release-sync/ffi';
import type { newQuickJSWASMModuleFromVariant } from 'quickjs-emscripten-core';

type SyncVariant = Exclude<Parameters<typeof newQuickJSWASMModuleFromVariant>[0], PromiseLike<unknown> | { default: unknown }>;

export const quickJSVariant: SyncVariant = {
  type: 'sync',
  importFFI: async () => QuickJSFFI,
  importModuleLoader: async () => moduleLoader,
};
