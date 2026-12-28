// Resolve Next.js/TypeScript app routes from plain-node regression tests.
//
// The app uses `@/` path aliases and Next's `next/server` subpath, while the
// route files are TypeScript. The test runner intentionally uses node (not a
// bundler), so this hook provides the two resolution rules needed to execute
// the real route modules against the hostile mock Supabase server.
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

function resolveFile(base) {
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`]) {
    if (existsSync(candidate)) return pathToFileURL(candidate).href;
  }
  return null;
}

export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'next/server') {
    return { url: pathToFileURL(`${ROOT}node_modules/next/server.js`).href, shortCircuit: true };
  }
  if (specifier.startsWith('@/')) {
    const url = resolveFile(`${ROOT}${specifier.slice(2)}`);
    if (url) return { url, shortCircuit: true };
  }

  const parent = context.parentURL ?? '';
  const fromTs = parent.endsWith('.ts') || parent.endsWith('.tsx');
  if (
    fromTs &&
    (specifier.startsWith('./') || specifier.startsWith('../')) &&
    !/\.[cm]?[jt]sx?$/.test(specifier)
  ) {
    const base = new URL(specifier, parent);
    for (const candidate of [`${base.href}.ts`, `${base.href}.tsx`, `${base.href}/index.ts`]) {
      if (existsSync(fileURLToPath(candidate))) return { url: candidate, shortCircuit: true };
    }
  }

  return nextResolve(specifier, context);
}

// Node can resolve TypeScript but does not execute it (and cannot load TSX at
// all). Use the repository's own TypeScript compiler in this test-only loader;
// Next's normal build remains responsible for production transpilation.
export async function load(url, context, nextLoad) {
  if (url.endsWith('.ts') || url.endsWith('.tsx')) {
    const filename = fileURLToPath(url);
    const source = await readFile(filename, 'utf8');
    const transformed = ts.transpileModule(source, {
      fileName: filename,
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
        esModuleInterop: true,
      },
    });
    return { format: 'module', source: transformed.outputText, shortCircuit: true };
  }
  return nextLoad(url, context);
}
