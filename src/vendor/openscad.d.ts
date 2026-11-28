/** Emscripten glue for the OpenSCAD WebAssembly engine (untyped, any). */
declare function OpenSCADFactory(options?: Record<string, unknown>): Promise<any>;
export default OpenSCADFactory;
