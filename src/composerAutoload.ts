import { access, readFile } from "node:fs/promises";
import { join, normalize } from "node:path";
import { analyzePhpSources, type PhpModel, type PhpSourceFile } from "./phpModel.js";

export interface ComposerAutoloadIndex {
  psr4: Map<string, string[]>;
  classmap: Map<string, string>;
}

const vendorFileCache = new Map<string, string>();

function unescapePhpSingleQuoted(value: string): string {
  return value.replace(/\\\\/g, "\\").replace(/\\'/g, "'");
}

function resolveComposerPathExpr(expr: string, vendorDir: string, baseDir: string): string | undefined {
  const trimmed = expr.trim();
  const varMatch = /^\$(vendorDir|baseDir)\s*\.\s*['"]([^'"]+)['"]$/.exec(trimmed);
  if (varMatch) {
    const root = varMatch[1] === "vendorDir" ? vendorDir : baseDir;
    const rel = unescapePhpSingleQuoted(varMatch[2]).replace(/^[/\\]+/, "");
    return normalize(join(root, rel));
  }
  const directMatch = /^['"]([^'"]+)['"]$/.exec(trimmed);
  if (directMatch) {
    return normalize(unescapePhpSingleQuoted(directMatch[1]));
  }
  return undefined;
}

export function parseComposerAutoloadPsr4(
  content: string,
  vendorDir: string,
  baseDir: string,
): Map<string, string[]> {
  const map = new Map<string, string[]>();
  const entryRegex = /'([^']+)'\s*=>\s*array\(([^)]*)\)/g;
  for (const match of content.matchAll(entryRegex)) {
    const prefix = unescapePhpSingleQuoted(match[1]).replace(/^\\+/, "");
    const rawPaths = match[2].split(",").map(s => s.trim()).filter(Boolean);
    const resolvedPaths = rawPaths
      .map(expr => resolveComposerPathExpr(expr, vendorDir, baseDir))
      .filter((p): p is string => Boolean(p));
    if (prefix && resolvedPaths.length > 0) {
      map.set(prefix, resolvedPaths);
    }
  }
  return map;
}

export function parseComposerClassmap(
  content: string,
  vendorDir: string,
  baseDir: string,
): Map<string, string> {
  const map = new Map<string, string>();
  const entryRegex = /'([^']+)'\s*=>\s*([^,\n)]+)/g;
  for (const match of content.matchAll(entryRegex)) {
    const className = unescapePhpSingleQuoted(match[1]).replace(/^\\+/, "");
    const resolved = resolveComposerPathExpr(match[2], vendorDir, baseDir);
    if (className && resolved) {
      map.set(className, resolved);
    }
  }
  return map;
}

async function readTextIfExists(filePath: string): Promise<string | undefined> {
  try {
    return await readFile(filePath, "utf8");
  } catch {
    return undefined;
  }
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

export async function loadComposerAutoloadIndex(workspaceRoot: string): Promise<ComposerAutoloadIndex | undefined> {
  const vendorDir = join(workspaceRoot, "vendor");
  const composerDir = join(vendorDir, "composer");
  const [psr4Content, classmapContent] = await Promise.all([
    readTextIfExists(join(composerDir, "autoload_psr4.php")),
    readTextIfExists(join(composerDir, "autoload_classmap.php")),
  ]);
  if (!psr4Content && !classmapContent) {
    return undefined;
  }
  return {
    psr4: psr4Content ? parseComposerAutoloadPsr4(psr4Content, vendorDir, workspaceRoot) : new Map(),
    classmap: classmapContent ? parseComposerClassmap(classmapContent, vendorDir, workspaceRoot) : new Map(),
  };
}

export async function resolveVendorTypePath(
  fqn: string,
  index: ComposerAutoloadIndex,
): Promise<string | undefined> {
  const normalizedFqn = fqn.replace(/^\\+/, "");
  const classmapHit = index.classmap.get(normalizedFqn);
  if (classmapHit && await fileExists(classmapHit)) {
    return classmapHit;
  }

  // Match longest PSR-4 namespace prefix first
  const sortedPrefixes = [...index.psr4.keys()].sort((a, b) => b.length - a.length);
  for (const prefix of sortedPrefixes) {
    if (!normalizedFqn.startsWith(prefix)) {
      continue;
    }
    const relativeClass = normalizedFqn.slice(prefix.length).replace(/\\/g, "/");
    if (!relativeClass) continue;
    for (const basePath of index.psr4.get(prefix) ?? []) {
      const candidate = normalize(join(basePath, `${relativeClass}.php`));
      if (await fileExists(candidate)) {
        return candidate;
      }
    }
  }
  return undefined;
}

export async function loadReferencedVendorSources(
  initialModel: PhpModel,
  workspaceRoot: string,
  existingPaths: Set<string>,
  maxDepth = 2,
  maxVendorFiles = 40,
): Promise<PhpSourceFile[]> {
  const index = await loadComposerAutoloadIndex(workspaceRoot);
  if (!index) {
    return [];
  }

  const vendorSources: PhpSourceFile[] = [];
  const loadedPaths = new Set(existingPaths);
  let pendingExternalIds = initialModel.types
    .filter(t => t.isExternal)
    .map(t => t.qualifiedName);

  for (let depth = 0; depth < maxDepth && pendingExternalIds.length > 0; depth++) {
    if (vendorSources.length >= maxVendorFiles) {
      break;
    }
    const uniqueIds = [...new Set(pendingExternalIds)];
    const resolvedPaths = await Promise.all(
      uniqueIds.map(async id => ({ id, path: await resolveVendorTypePath(id, index) })),
    );

    const newlyLoaded: PhpSourceFile[] = [];
    for (const { path } of resolvedPaths) {
      if (!path || loadedPaths.has(path) || vendorSources.length >= maxVendorFiles) {
        continue;
      }
      loadedPaths.add(path);
      let content = vendorFileCache.get(path);
      if (content === undefined) {
        content = await readTextIfExists(path);
        if (content !== undefined) {
          vendorFileCache.set(path, content);
        }
      }
      if (content !== undefined) {
        const source = { path, content };
        vendorSources.push(source);
        newlyLoaded.push(source);
      }
    }

    if (newlyLoaded.length === 0 || depth + 1 >= maxDepth) {
      break;
    }
    const subModel = analyzePhpSources(newlyLoaded);
    pendingExternalIds = subModel.types
      .filter(t => t.isExternal)
      .map(t => t.qualifiedName);
  }

  return vendorSources;
}
