import { Engine } from "php-parser";
import { resolve } from "node:path";

export type PhpTypeKind = "class" | "interface" | "trait" | "enum";
export type RelationshipKind = "extends" | "implements" | "trait" | "association" | "dependency";
export type MemberVisibility = "+" | "-" | "#" | "~";

export interface PhpField {
  name: string;
  type: string;
  visibility: MemberVisibility;
}

export interface PhpMethodParameter {
  name: string;
  type: string;
}

export interface PhpMethod {
  name: string;
  returnType: string;
  parameters: PhpMethodParameter[];
  visibility: MemberVisibility;
  isConstructor?: boolean;
}

export interface PhpType {
  id: string;
  name: string;
  qualifiedName: string;
  namespaceName: string;
  sourcePath: string;
  kind: PhpTypeKind;
  isExternal?: boolean;
  fields: PhpField[];
  methods: PhpMethod[];
  referencedTypes: string[];
}

export interface PhpRelationship {
  source: string;
  target: string;
  kind: RelationshipKind;
  label?: string;
}

export interface AggregatedRelationship {
  source: string;
  target: string;
  kind: RelationshipKind;
  labels: string[];
}

export interface DiagramFilterOptions {
  showAssociations: boolean;
  showDependencies: boolean;
  showMethods: boolean;
  showExternal: boolean;
  hideIsolated: boolean;
  selectedNamespace: string;
  groupByNamespace: boolean;
}

export interface PhpModel {
  types: PhpType[];
  relationships: PhpRelationship[];
  parsedFiles: number;
  failedFiles: string[];
  fileErrors?: Array<{ path: string; error: string }>;
}

export interface PhpSourceFile {
  path: string;
  content: string;
}

interface AstNode {
  kind: string;
  [key: string]: unknown;
}

interface SourceMetadata {
  namespacePath: string;
  imports: Map<string, string>;
}

const parser = new Engine({
  parser: { extractDoc: false, php7: true, version: "8.4" },
  ast: { withPositions: false },
});

function isAstNode(value: unknown): value is AstNode {
  return typeof value === "object" && value !== null && "kind" in value && typeof (value as AstNode).kind === "string";
}

function normalizeNamespace(raw: string): string {
  return raw.replace(/^\\+|\\+$/g, "").replace(/\\+/g, "\\");
}

function identifierName(node: unknown): string {
  if (typeof node === "string") return node;
  if (isAstNode(node) && typeof node.name === "string") return node.name;
  return "";
}

function toVisibility(vis: unknown, defaultVis: MemberVisibility = "+"): MemberVisibility {
  if (vis === "public") return "+";
  if (vis === "protected") return "#";
  if (vis === "private") return "-";
  return defaultVis;
}

function promotedParameterVisibility(param: AstNode): MemberVisibility | undefined {
  if (typeof param.visibility === "string") {
    return toVisibility(param.visibility);
  }
  const flags = typeof param.flags === "number" ? param.flags : 0;
  if (flags & 1) return "+";
  if (flags & 2) return "#";
  if (flags & 4) return "-";
  return undefined;
}

function formatPhpType(typeNode: unknown, nullable = false): string {
  if (!isAstNode(typeNode)) return "";
  let formatted = "";
  if (typeNode.kind === "uniontype" && Array.isArray(typeNode.types)) {
    formatted = typeNode.types.map(t => formatPhpType(t)).filter(Boolean).join("|");
  } else if (typeNode.kind === "intersectiontype" && Array.isArray(typeNode.types)) {
    formatted = typeNode.types.map(t => formatPhpType(t)).filter(Boolean).join("&");
  } else if (typeof typeNode.name === "string") {
    formatted = typeNode.name;
  } else if (typeof typeNode.raw === "string") {
    formatted = typeNode.raw;
  }
  if (!formatted) return "";
  return nullable && !formatted.startsWith("?") && !formatted.includes("|") ? `?${formatted}` : formatted;
}

function parseUseGroups(nodes: unknown[]): Map<string, string> {
  const imports = new Map<string, string>();
  for (const node of nodes) {
    if (!isAstNode(node) || node.kind !== "usegroup") continue;
    if (node.type === "function" || node.type === "const") continue;
    const prefix = typeof node.name === "string" ? normalizeNamespace(node.name) : "";
    const items = Array.isArray(node.items) ? node.items : [];
    for (const item of items) {
      if (!isAstNode(item) || item.kind !== "useitem") continue;
      if (item.type === "function" || item.type === "const") continue;
      const itemName = typeof item.name === "string" ? normalizeNamespace(item.name) : "";
      if (!itemName) continue;
      const fqn = prefix ? `${prefix}\\${itemName}` : itemName;
      const alias = identifierName(item.alias) || fqn.split("\\").at(-1)!;
      imports.set(alias, fqn);
    }
  }
  return imports;
}

function extractBodyMembers(
  body: unknown[],
  kind: PhpTypeKind,
): {
  fields: PhpField[];
  methods: PhpMethod[];
  traitNames: string[];
} {
  const fields: PhpField[] = [];
  const methods: PhpMethod[] = [];
  const traitNames: string[] = [];

  for (const member of body) {
    if (!isAstNode(member)) continue;

    if (member.kind === "traituse" && Array.isArray(member.traits)) {
      for (const t of member.traits) {
        const name = identifierName(t);
        if (name) traitNames.push(name);
      }
      continue;
    }

    if (member.kind === "propertystatement" && Array.isArray(member.properties)) {
      const visibility = toVisibility(member.visibility, "+");
      for (const prop of member.properties) {
        if (!isAstNode(prop) || prop.kind !== "property") continue;
        const name = identifierName(prop.name);
        if (!name) continue;
        const type = formatPhpType(prop.type, Boolean(prop.nullable));
        fields.push({ name: `$${name}`, type, visibility });
      }
      continue;
    }

    if (member.kind === "enumcase") {
      const name = identifierName(member.name);
      if (name) {
        fields.push({ name, type: "case", visibility: "+" });
      }
      continue;
    }

    if (member.kind === "method") {
      const name = identifierName(member.name);
      if (!name) continue;
      const isConstructor = name === "__construct";
      const visibility = toVisibility(member.visibility, kind === "interface" ? "+" : "+");
      const returnType = formatPhpType(member.type, Boolean(member.nullable));
      const args = Array.isArray(member.arguments) ? member.arguments : [];
      const parameters: PhpMethodParameter[] = [];

      for (const arg of args) {
        if (!isAstNode(arg) || arg.kind !== "parameter") continue;
        const pName = identifierName(arg.name);
        let pType = formatPhpType(arg.type, Boolean(arg.nullable));
        if (arg.variadic && pType) {
          pType = `${pType}...`;
        }
        parameters.push({ name: pName ? `$${pName}` : "", type: pType });

        // PHP 8 Constructor Property Promotion
        if (isConstructor) {
          const promotedVis = promotedParameterVisibility(arg);
          if (promotedVis && pName) {
            fields.push({ name: `$${pName}`, type: pType, visibility: promotedVis });
          }
        }
      }

      methods.push({
        name,
        returnType,
        parameters,
        visibility,
        ...(isConstructor ? { isConstructor: true } : {}),
      });
    }
  }

  return { fields, methods, traitNames };
}

function extractTypeIdentifiers(typeText: string): string[] {
  return typeText.match(/\\?[A-Za-z_][\w]*(?:\\[A-Za-z_][\w]*)*/g) ?? [];
}

function resolveType(
  rawName: string,
  metadata: SourceMetadata,
  byQualifiedName: Map<string, PhpType>,
  byQualifiedNameLower: Map<string, PhpType>,
  bySimpleName: Map<string, PhpType[]>,
): PhpType | undefined {
  const getByFqn = (fqn: string): PhpType | undefined =>
    byQualifiedName.get(fqn) ?? byQualifiedNameLower.get(fqn.toLowerCase());

  const isRooted = rawName.startsWith("\\");
  const name = normalizeNamespace(rawName);
  if (!name) return undefined;

  if (isRooted) {
    return getByFqn(name);
  }

  const direct = getByFqn(name);
  if (direct) return direct;

  const firstSegment = name.split("\\")[0];
  const rest = name.includes("\\") ? name.slice(firstSegment.length + 1) : "";
  const imported = metadata.imports.get(firstSegment)
    ?? [...metadata.imports.entries()].find(([k]) => k.toLowerCase() === firstSegment.toLowerCase())?.[1];
  if (imported) {
    const candidate = rest ? `${imported}\\${rest}` : imported;
    const resolved = getByFqn(candidate);
    if (resolved) return resolved;
  }

  if (metadata.namespacePath) {
    const sameNs = getByFqn(`${metadata.namespacePath}\\${name}`);
    if (sameNs) return sameNs;
  }

  if (!name.includes("\\")) {
    const matches = bySimpleName.get(name.toLowerCase()) ?? [];
    return matches.length === 1 ? matches[0] : undefined;
  }
  return undefined;
}

function resolveExternalFqn(
  rawName: string,
  metadata: SourceMetadata,
): { fqn: string; name: string; namespaceName: string } | undefined {
  const isRooted = rawName.startsWith("\\");
  const name = normalizeNamespace(rawName);
  if (!name) return undefined;

  let fqn = name;
  if (!isRooted) {
    const firstSegment = name.split("\\")[0];
    const rest = name.includes("\\") ? name.slice(firstSegment.length + 1) : "";
    const imported = metadata.imports.get(firstSegment)
      ?? [...metadata.imports.entries()].find(([k]) => k.toLowerCase() === firstSegment.toLowerCase())?.[1];
    if (imported) {
      fqn = rest ? `${imported}\\${rest}` : imported;
    } else if (metadata.namespacePath) {
      fqn = `${metadata.namespacePath}\\${name}`;
    }
  }

  const parts = fqn.split("\\");
  const simpleName = parts.at(-1)!;
  const namespaceName = parts.slice(0, -1).join("\\");
  return { fqn, name: simpleName, namespaceName };
}

function resolveAllTypes(
  typeText: string,
  metadata: SourceMetadata,
  byQualifiedName: Map<string, PhpType>,
  byQualifiedNameLower: Map<string, PhpType>,
  bySimpleName: Map<string, PhpType[]>,
): PhpType[] {
  const resolved = new Map<string, PhpType>();
  for (const candidate of extractTypeIdentifiers(typeText)) {
    const target = resolveType(candidate, metadata, byQualifiedName, byQualifiedNameLower, bySimpleName);
    if (target) {
      resolved.set(target.id, target);
    }
  }
  return [...resolved.values()];
}

export function analyzePhpSources(files: PhpSourceFile[]): PhpModel {
  const types: PhpType[] = [];
  const failedFiles: string[] = [];
  const fileErrors: Array<{ path: string; error: string }> = [];
  const parsedEntries: Array<{
    ownerId: string;
    metadata: SourceMetadata;
    extendsNames: string[];
    implementsNames: string[];
    traitNames: string[];
  }> = [];
  const metadataByTypeId = new Map<string, SourceMetadata>();
  let parsedFiles = 0;

  for (const file of files) {
    try {
      const ast = parser.parseCode(file.content, file.path) as unknown as AstNode;
      const topChildren = Array.isArray(ast.children) ? ast.children : [];
      const topImports = parseUseGroups(topChildren);

      const processScope = (nodes: unknown[], nsPath: string, inheritedImports: Map<string, string>): void => {
        const localImports = new Map([...inheritedImports, ...parseUseGroups(nodes)]);
        const metadata: SourceMetadata = { namespacePath: nsPath, imports: localImports };

        for (const node of nodes) {
          if (!isAstNode(node)) continue;
          if (node.kind === "namespace") {
            const subNs = typeof node.name === "string" ? normalizeNamespace(node.name) : "";
            const subChildren = Array.isArray(node.children) ? node.children : [];
            processScope(subChildren, subNs, localImports);
            continue;
          }

          if (
            node.kind !== "class"
            && node.kind !== "interface"
            && node.kind !== "trait"
            && node.kind !== "enum"
          ) {
            continue;
          }
          if (node.kind === "class" && node.isAnonymous) {
            continue;
          }

          const name = identifierName(node.name);
          if (!name) continue;
          const qualifiedName = nsPath ? `${nsPath}\\${name}` : name;
          const body = Array.isArray(node.body) ? node.body : [];
          const { fields, methods, traitNames } = extractBodyMembers(body, node.kind);
          const referencedTypes = methods.flatMap(m => [
            ...(m.returnType && m.returnType !== "void" && m.returnType !== "never" ? [m.returnType] : []),
            ...m.parameters.map(p => p.type),
          ]);

          const typeObj: PhpType = {
            id: qualifiedName,
            name,
            qualifiedName,
            namespaceName: nsPath,
            sourcePath: file.path,
            kind: node.kind,
            fields,
            methods,
            referencedTypes,
          };
          types.push(typeObj);
          metadataByTypeId.set(typeObj.id, metadata);

          const extendsNames: string[] = [];
          if (Array.isArray(node.extends)) {
            for (const ext of node.extends) {
              const extName = identifierName(ext);
              if (extName) extendsNames.push(extName);
            }
          } else if (isAstNode(node.extends)) {
            const extName = identifierName(node.extends);
            if (extName) extendsNames.push(extName);
          }

          const implementsNames: string[] = [];
          if (Array.isArray(node.implements)) {
            for (const impl of node.implements) {
              const implName = identifierName(impl);
              if (implName) implementsNames.push(implName);
            }
          }

          parsedEntries.push({
            ownerId: typeObj.id,
            metadata,
            extendsNames,
            implementsNames,
            traitNames,
          });
        }
      };

      processScope(topChildren, "", topImports);
      parsedFiles += 1;
    } catch (error) {
      failedFiles.push(file.path);
      fileErrors.push({
        path: file.path,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const byQualifiedName = new Map(types.map(t => [t.qualifiedName, t]));
  const byQualifiedNameLower = new Map(types.map(t => [t.qualifiedName.toLowerCase(), t]));
  const bySimpleName = new Map<string, PhpType[]>();
  for (const type of types) {
    const key = type.name.toLowerCase();
    const matches = bySimpleName.get(key) ?? [];
    matches.push(type);
    bySimpleName.set(key, matches);
  }

  const getOrCreateExternalTarget = (
    rawName: string,
    metadata: SourceMetadata,
    expectedKind: PhpTypeKind,
  ): PhpType | undefined => {
    const local = resolveType(rawName, metadata, byQualifiedName, byQualifiedNameLower, bySimpleName);
    if (local) return local;
    const ext = resolveExternalFqn(rawName, metadata);
    if (!ext) return undefined;
    const existing = byQualifiedName.get(ext.fqn) ?? byQualifiedNameLower.get(ext.fqn.toLowerCase());
    if (existing) return existing;
    const stub: PhpType = {
      id: ext.fqn,
      name: ext.name,
      qualifiedName: ext.fqn,
      namespaceName: ext.namespaceName,
      sourcePath: "",
      kind: expectedKind,
      isExternal: true,
      fields: [],
      methods: [],
      referencedTypes: [],
    };
    byQualifiedName.set(stub.qualifiedName, stub);
    byQualifiedNameLower.set(stub.qualifiedName.toLowerCase(), stub);
    return stub;
  };

  const relationships: PhpRelationship[] = [];
  for (const entry of parsedEntries) {
    const owner = byQualifiedName.get(entry.ownerId);
    const extendsKind: PhpTypeKind = owner?.kind === "interface" ? "interface" : "class";
    for (const extName of entry.extendsNames) {
      const target = getOrCreateExternalTarget(extName, entry.metadata, extendsKind);
      if (target && target.id !== entry.ownerId) {
        relationships.push({ source: entry.ownerId, target: target.id, kind: "extends" });
      }
    }
    for (const implName of entry.implementsNames) {
      const target = getOrCreateExternalTarget(implName, entry.metadata, "interface");
      if (target && target.id !== entry.ownerId) {
        relationships.push({ source: entry.ownerId, target: target.id, kind: "implements" });
      }
    }
    for (const traitName of entry.traitNames) {
      const target = getOrCreateExternalTarget(traitName, entry.metadata, "trait");
      if (target && target.id !== entry.ownerId) {
        relationships.push({ source: entry.ownerId, target: target.id, kind: "trait" });
      }
    }
  }

  const emptyMetadata: SourceMetadata = { namespacePath: "", imports: new Map() };
  for (const owner of types) {
    const metadata = metadataByTypeId.get(owner.id) ?? emptyMetadata;
    for (const field of owner.fields) {
      for (const target of resolveAllTypes(field.type, metadata, byQualifiedName, byQualifiedNameLower, bySimpleName)) {
        if (target.id !== owner.id) {
          relationships.push({ source: owner.id, target: target.id, kind: "association", label: field.name });
        }
      }
    }
    for (const typeText of owner.referencedTypes) {
      for (const target of resolveAllTypes(typeText, metadata, byQualifiedName, byQualifiedNameLower, bySimpleName)) {
        if (target.id !== owner.id) {
          relationships.push({ source: owner.id, target: target.id, kind: "dependency" });
        }
      }
    }
  }

  const uniqueRelationships = new Map<string, PhpRelationship>();
  for (const relationship of relationships) {
    uniqueRelationships.set(
      `${relationship.source}\0${relationship.target}\0${relationship.kind}\0${relationship.label ?? ""}`,
      relationship,
    );
  }

  return {
    types: [...byQualifiedName.values()].sort((left, right) => left.qualifiedName.localeCompare(right.qualifiedName)),
    relationships: [...uniqueRelationships.values()],
    parsedFiles,
    failedFiles,
    fileErrors,
  };
}

export function focusPhpModel(model: PhpModel, sourcePath: string): PhpModel {
  const normalizePath = (path: string): string => {
    const resolved = resolve(path);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  const focusPath = normalizePath(sourcePath);
  const focusedTypes = model.types.filter(type => normalizePath(type.sourcePath) === focusPath);
  const focusedIds = new Set(focusedTypes.map(type => type.id));
  const relationships = model.relationships.filter(relationship => (
    focusedIds.has(relationship.source) || focusedIds.has(relationship.target)
  ));
  const visibleIds = new Set(focusedIds);
  for (const relationship of relationships) {
    visibleIds.add(relationship.source);
    visibleIds.add(relationship.target);
  }

  return {
    ...model,
    types: model.types.filter(type => visibleIds.has(type.id)),
    relationships,
  };
}

export function aggregateRelationships(relationships: PhpRelationship[]): AggregatedRelationship[] {
  const grouped = new Map<string, AggregatedRelationship>();
  for (const relationship of relationships) {
    const key = `${relationship.source}\0${relationship.target}\0${relationship.kind}`;
    let entry = grouped.get(key);
    if (!entry) {
      entry = {
        source: relationship.source,
        target: relationship.target,
        kind: relationship.kind,
        labels: [],
      };
      grouped.set(key, entry);
    }
    if (relationship.label && !entry.labels.includes(relationship.label)) {
      entry.labels.push(relationship.label);
    }
  }
  return [...grouped.values()];
}

export function filterPhpModel(
  model: PhpModel,
  options: Pick<DiagramFilterOptions, "showAssociations" | "showDependencies" | "hideIsolated" | "selectedNamespace"> & { showExternal?: boolean },
): { types: PhpType[]; relationships: PhpRelationship[] } {
  const showExternal = options.showExternal ?? true;
  const externalIds = showExternal
    ? new Set<string>()
    : new Set(model.types.filter(t => t.isExternal).map(t => t.id));

  let relationships = model.relationships.filter(relationship => {
    if (!options.showAssociations && relationship.kind === "association") return false;
    if (!options.showDependencies && relationship.kind === "dependency") return false;
    if (!showExternal && (externalIds.has(relationship.source) || externalIds.has(relationship.target))) return false;
    return true;
  });

  let types = showExternal ? model.types : model.types.filter(t => !t.isExternal);
  if (options.selectedNamespace) {
    const nsTypeIds = new Set(
      types.filter(type => type.namespaceName === options.selectedNamespace).map(type => type.id),
    );
    relationships = relationships.filter(relationship =>
      nsTypeIds.has(relationship.source) || nsTypeIds.has(relationship.target),
    );
    const visibleIds = new Set(nsTypeIds);
    for (const relationship of relationships) {
      visibleIds.add(relationship.source);
      visibleIds.add(relationship.target);
    }
    types = types.filter(type => visibleIds.has(type.id));
  }

  if (options.hideIsolated) {
    const connectedIds = new Set<string>();
    for (const relationship of relationships) {
      connectedIds.add(relationship.source);
      connectedIds.add(relationship.target);
    }
    types = types.filter(type => connectedIds.has(type.id));
  }

  return { types, relationships };
}

export function toMermaidDiagram(types: PhpType[], relationships: AggregatedRelationship[]): string {
  const safeId = (id: string): string => id.replace(/[^A-Za-z0-9_]/g, "_");
  const lines = ["classDiagram"];
  for (const type of types) {
    const id = safeId(type.id);
    lines.push(`  class ${id}["${type.name}"] {`);
    if (type.kind !== "class") {
      lines.push(`    <<${type.kind}>>`);
    }
    for (const field of type.fields) {
      lines.push(`    ${field.visibility}${field.type ? `${field.type} ` : ""}${field.name}`);
    }
    for (const method of type.methods) {
      const params = method.parameters.map(param => `${param.type}${param.name ? ` ${param.name}` : ""}`).join(", ");
      const ret = method.returnType ? ` ${method.returnType}` : "";
      lines.push(`    ${method.visibility}${method.name}(${params})${ret}`);
    }
    lines.push("  }");
  }
  for (const rel of relationships) {
    const src = safeId(rel.source);
    const dst = safeId(rel.target);
    if (rel.kind === "extends") {
      lines.push(`  ${dst} <|-- ${src}`);
    } else if (rel.kind === "implements") {
      lines.push(`  ${dst} <|.. ${src}`);
    } else if (rel.kind === "trait") {
      lines.push(`  ${src} ..> ${dst} : uses trait`);
    } else if (rel.kind === "dependency") {
      lines.push(`  ${src} ..> ${dst} : uses`);
    } else {
      const label = rel.labels.length > 0 ? ` : ${rel.labels.join(", ")}` : "";
      lines.push(`  ${src} --> ${dst}${label}`);
    }
  }
  return lines.join("\n");
}
