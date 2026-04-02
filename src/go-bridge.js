const wasmScriptPath = '/go/wasm_exec.js';
const wasmBinaryPath = '/go/main.wasm';

let loadPromise;

function loadClassicScript(src) {
  return new Promise((resolve, reject) => {
    const existing = document.querySelector(`script[data-wasm-script="${src}"]`);
    if (existing) {
      existing.addEventListener('load', () => resolve(), { once: true });
      existing.addEventListener('error', () => reject(new Error(`Failed to load ${src}`)), { once: true });
      if (window.Go) resolve();
      return;
    }

    const script = document.createElement('script');
    script.src = src;
    script.async = true;
    script.dataset.wasmScript = src;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error(`Failed to load ${src}`));
    document.head.appendChild(script);
  });
}

async function instantiateGoWasm() {
  await loadClassicScript(wasmScriptPath);

  if (typeof window.Go !== 'function') {
    throw new Error('wasm_exec.js loaded but Go runtime is unavailable.');
  }

  const go = new window.Go();
  let result;
  if (WebAssembly.instantiateStreaming) {
    try {
      result = await WebAssembly.instantiateStreaming(fetch(wasmBinaryPath), go.importObject);
    } catch {
      const response = await fetch(wasmBinaryPath);
      const bytes = await response.arrayBuffer();
      result = await WebAssembly.instantiate(bytes, go.importObject);
    }
  } else {
    const response = await fetch(wasmBinaryPath);
    const bytes = await response.arrayBuffer();
    result = await WebAssembly.instantiate(bytes, go.importObject);
  }

  go.run(result.instance);

  const start = performance.now();
  while (!globalThis.sqlideGo) {
    if (performance.now() - start > 3000) {
      throw new Error('Timed out waiting for Go/Wasm bridge to become ready.');
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  return {
    splitScript(sql) {
      const raw = globalThis.sqlideGo.splitScript(sql);
      return raw ? JSON.parse(raw) : [];
    },
    pickStatement(sql, start, end) {
      const raw = globalThis.sqlideGo.pickStatement(sql, start, end);
      return raw ? JSON.parse(raw) : null;
    },
    starterSQL() {
      return globalThis.sqlideGo.starterSQL();
    },
  };
}

export async function loadGoBridge() {
  if (!loadPromise) {
    loadPromise = instantiateGoWasm();
  }
  return loadPromise;
}
