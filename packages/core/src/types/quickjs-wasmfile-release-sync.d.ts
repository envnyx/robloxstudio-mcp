// The QuickJS variant package declares these subpaths only through its
// package.json "exports" map, which "moduleResolution": "node" does not read.
declare module '@jitl/quickjs-wasmfile-release-sync/ffi' {
  export { QuickJSFFI } from '@jitl/quickjs-wasmfile-release-sync/dist/ffi';
}

declare module '@jitl/quickjs-wasmfile-release-sync/emscripten-module' {
  import ModuleLoader from '@jitl/quickjs-wasmfile-release-sync/dist/emscripten-module';
  export default ModuleLoader;
}
