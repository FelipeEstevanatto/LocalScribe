// Rebuild the checked-in worker binary only when woof-kernels.c changes.
// Tested with @oven/zig-win32-x64 0.12.0-dev.1286.
const compiler = process.env.ZIG ?? 'zig';
const result = Bun.spawnSync([compiler, 'cc', '-target', 'wasm32-freestanding', '-O3',
  '-msimd128', '-nostdlib', '-Wl,--entry=pack',
  '-Wl,--export=__heap_base', '-Wl,--strip-all', 'src/tts/native/woof-kernels.c',
  '-o', 'src/tts/native/woof-kernels.wasm'], { stdout: 'inherit', stderr: 'inherit' });
if (!result.success) throw Error('Woof kernel compilation failed');
const binary = await Bun.file('src/tts/native/woof-kernels.wasm').arrayBuffer();
if (!WebAssembly.validate(binary)) throw Error('Invalid Woof WebAssembly module');
