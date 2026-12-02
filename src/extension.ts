import { randomBytes } from "node:crypto";
import { basename } from "node:path";
import * as vscode from "vscode";
import { graphlib, layout } from "@dagrejs/dagre";
import type { Edge as DagreEdge, Graph as DagreGraph } from "@dagrejs/graphlib";
import { loadReferencedVendorSources } from "./composerAutoload.js";
import {
  aggregateRelationships,
  analyzePhpSources,
  filterPhpModel,
  focusPhpModel,
  toMermaidDiagram,
  type AggregatedRelationship,
  type DiagramFilterOptions,
  type PhpModel,
  type PhpType,
} from "./phpModel.js";

const excludedFiles = "{**/.git/**,**/node_modules/**,**/vendor/**,**/var/cache/**}";
const outputChannel = vscode.window.createOutputChannel("PHP Graph");
const minCardWidth = 320;
const maxCardWidth = 960;
const maxVisibleFields = 7;
const maxVisibleMethods = 6;
const layoutDirections = ["BT", "LR", "TB", "RL"] as const;
type LayoutDirection = typeof layoutDirections[number];

interface DiagramScope {
  key: string;
  title: string;
  scopeLabel: string;
  focusPath?: string;
  workspaceRoot?: string;
  getUris: () => PromiseLike<vscode.Uri[]>;
}

const activePanels = new Map<string, { panel: vscode.WebviewPanel; refresh: () => Promise<void> }>();

type NodeData =
  | { kind: "type"; type: PhpType; width: number; height: number; x?: number; y?: number }
  | { kind: "cluster"; label: string; clusterLabelPos?: string; width?: number; height?: number; x?: number; y?: number };

type DiagramGraph = DagreGraph<
  {
    width?: number;
    height?: number;
    rankdir: string;
    nodesep: number;
    ranksep: number;
    edgesep: number;
    marginx: number;
    marginy: number;
    acyclicer?: string;
  },
  NodeData,
  { kind: AggregatedRelationship["kind"]; labels: string[]; points?: Array<{ x: number; y: number }> }
>;

export function activate(context: vscode.ExtensionContext): void {
  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  context.subscriptions.push(
    outputChannel,
    vscode.commands.registerCommand("phpGraph.showDiagram", showProjectDiagram),
    vscode.commands.registerCommand("phpGraph.showFileDiagram", showFileDiagram),
    vscode.workspace.onDidSaveTextDocument(document => {
      if (!document.fileName.toLowerCase().endsWith(".php") || activePanels.size === 0) {
        return;
      }
      if (saveTimer) {
        clearTimeout(saveTimer);
      }
      saveTimer = setTimeout(() => {
        for (const entry of activePanels.values()) {
          void entry.refresh();
        }
      }, 350);
    }),
  );
}

export function deactivate(): void {
  activePanels.clear();
}

async function showProjectDiagram(resource?: vscode.Uri): Promise<void> {
  if (resource) {
    const stat = await vscode.workspace.fs.stat(resource).then(undefined, () => undefined);
    if (stat && (stat.type & vscode.FileType.Directory) !== 0) {
      const folderName = basename(resource.fsPath) || resource.fsPath;
      const folderRoot = vscode.workspace.getWorkspaceFolder(resource)?.uri.fsPath
        ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      await showDiagram({
        key: `folder:${resource.fsPath}`,
        title: `PHP Graph — ${folderName}`,
        scopeLabel: folderName,
        workspaceRoot: folderRoot,
        getUris: () => vscode.workspace.findFiles(
          new vscode.RelativePattern(resource, "**/*.php"),
          excludedFiles,
        ),
      });
      return;
    }
  }

  if (!vscode.workspace.workspaceFolders?.length) {
    void vscode.window.showErrorMessage("PHP Graph requires an open workspace.");
    return;
  }

  await showDiagram({
    key: "workspace",
    title: "PHP Graph — Workspace",
    scopeLabel: "Workspace",
    workspaceRoot: vscode.workspace.workspaceFolders[0].uri.fsPath,
    getUris: () => vscode.workspace.findFiles("**/*.php", excludedFiles),
  });
}

async function showFileDiagram(resource?: vscode.Uri): Promise<void> {
  const uri = resource ?? vscode.window.activeTextEditor?.document.uri;
  if (!uri || !uri.fsPath.toLowerCase().endsWith(".php")) {
    void vscode.window.showErrorMessage("Open or select a PHP source file to show its diagram.");
    return;
  }

  const workspaceFolder = vscode.workspace.getWorkspaceFolder(uri);
  const fileName = basename(uri.fsPath);
  await showDiagram({
    key: `file:${uri.fsPath}`,
    title: `PHP Graph — ${fileName}`,
    scopeLabel: fileName,
    focusPath: uri.fsPath,
    workspaceRoot: workspaceFolder?.uri.fsPath,
    getUris: async () => {
      if (!workspaceFolder) {
        return [uri];
      }
      const found = await vscode.workspace.findFiles(
        new vscode.RelativePattern(workspaceFolder, "**/*.php"),
        excludedFiles,
      );
      // Always include the focused file itself even if it lives inside vendor/ or an excluded folder
      if (!found.some(item => item.fsPath.toLowerCase() === uri.fsPath.toLowerCase())) {
        found.push(uri);
      }
      return found;
    },
  });
}

async function loadModelForScope(
  scope: DiagramScope,
): Promise<{ model: PhpModel; skippedFiles: number } | undefined> {
  const uris = await scope.getUris();
  if (uris.length === 0) {
    void vscode.window.showWarningMessage("PHP Graph did not find any PHP source files in this scope.");
    return undefined;
  }

  const decoder = new TextDecoder("utf-8");
  const activeDocument = vscode.window.activeTextEditor?.document;
  const readResults: Array<
    { uri: vscode.Uri; content: string } | { uri: vscode.Uri; error: unknown }
  > = await Promise.all(uris.map(async uri => {
    try {
      return {
        uri,
        content: activeDocument?.uri.toString() === uri.toString()
          ? activeDocument.getText()
          : decoder.decode(await vscode.workspace.fs.readFile(uri)),
      };
    } catch (error) {
      console.error(`[PHP Graph] Could not read ${uri.fsPath}.`, error);
      return { uri, error };
    }
  }));
  const sources = readResults.flatMap(result => {
    if ("error" in result) {
      return [];
    }
    return [{ path: result.uri.fsPath, content: result.content }];
  });
  const unreadableFiles = readResults.length - sources.length;
  if (sources.length === 0) {
    void vscode.window.showErrorMessage(`PHP Graph could not read any of the ${uris.length} PHP source files.`);
    return undefined;
  }

  const initialModel = analyzePhpSources(sources);
  let fullModel = initialModel;
  if (scope.workspaceRoot) {
    const baseForVendor = scope.focusPath
      ? focusPhpModel(initialModel, scope.focusPath)
      : initialModel;
    const existingPaths = new Set(sources.map(s => s.path));
    const vendorSources = await loadReferencedVendorSources(baseForVendor, scope.workspaceRoot, existingPaths);
    if (vendorSources.length > 0) {
      const vendorPathSet = new Set(vendorSources.map(s => s.path.toLowerCase()));
      fullModel = analyzePhpSources([...sources, ...vendorSources]);
      for (const type of fullModel.types) {
        if (vendorPathSet.has(type.sourcePath.toLowerCase())) {
          type.isExternal = true;
        }
      }
    }
  }

  const model = scope.focusPath
    ? focusPhpModel(fullModel, scope.focusPath)
    : fullModel;
  const skippedFiles = fullModel.failedFiles.length + unreadableFiles;

  const errorDetails: string[] = [];
  for (const res of readResults) {
    if ("error" in res) {
      errorDetails.push(`Read error: ${res.uri.fsPath} — ${res.error instanceof Error ? res.error.message : String(res.error)}`);
    }
  }
  for (const err of fullModel.fileErrors ?? []) {
    errorDetails.push(`Parse error: ${err.path} — ${err.error}`);
  }
  if (errorDetails.length > 0) {
    outputChannel.clear();
    outputChannel.appendLine(`[PHP Graph] Skipped ${errorDetails.length} file(s):`);
    for (const line of errorDetails) {
      outputChannel.appendLine(`  - ${line}`);
    }
  }

  if (model.types.length === 0) {
    void vscode.window.showErrorMessage(
      fullModel.parsedFiles === 0
        ? `PHP Graph could not parse any of the ${uris.length} PHP files.`
        : scope.focusPath
          ? `PHP Graph found no class, interface, trait, or enum declarations in ${basename(scope.focusPath)}.`
          : "PHP Graph did not find any class, interface, trait, or enum declarations in the readable PHP files.",
    );
    return undefined;
  }

  return { model, skippedFiles };
}

async function showDiagram(scope: DiagramScope): Promise<void> {
  const existing = activePanels.get(scope.key);
  if (existing) {
    existing.panel.reveal(vscode.ViewColumn.Active);
    await existing.refresh();
    return;
  }

  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: "PHP Graph: analyzing PHP sources",
      cancellable: false,
    },
    async () => {
      const loaded = await loadModelForScope(scope);
      if (!loaded) {
        return;
      }

      let { model, skippedFiles } = loaded;
      if (skippedFiles > 0) {
        void vscode.window.showWarningMessage(
          `PHP Graph skipped ${skippedFiles} PHP file(s) that could not be read or parsed.`,
          "Show Details",
        ).then(choice => {
          if (choice === "Show Details") {
            outputChannel.show(true);
          }
        });
      }

      let allNamespaces = [...new Set(model.types.map(type => type.namespaceName).filter(Boolean))].sort();
      const options: DiagramFilterOptions = {
        showAssociations: true,
        showDependencies: Boolean(scope.focusPath),
        showMethods: true,
        showExternal: true,
        hideIsolated: false,
        selectedNamespace: "",
        groupByNamespace: allNamespaces.length >= 2,
      };
      let direction: LayoutDirection = "BT";
      const nodeWidths = new Map<string, number>();
      const expandedNodes = new Set<string>();

      const panel = vscode.window.createWebviewPanel(
        "phpGraph.diagram",
        scope.title,
        vscode.ViewColumn.Active,
        {
          enableScripts: true,
          localResourceRoots: [],
        },
      );

      const render = (): void => {
        const filtered = filterPhpModel(model, options);
        const aggregated = aggregateRelationships(filtered.relationships);
        panel.webview.html = renderDiagramHtml(
          filtered.types,
          aggregated,
          allNamespaces,
          options,
          nodeWidths,
          expandedNodes,
          skippedFiles,
          scope.scopeLabel,
          direction,
        );
      };

      const refresh = async (): Promise<void> => {
        const reloaded = await loadModelForScope(scope);
        if (!reloaded) {
          return;
        }
        model = reloaded.model;
        skippedFiles = reloaded.skippedFiles;
        allNamespaces = [...new Set(model.types.map(type => type.namespaceName).filter(Boolean))].sort();
        if (options.selectedNamespace && !allNamespaces.includes(options.selectedNamespace)) {
          options.selectedNamespace = "";
        }
        render();
      };

      activePanels.set(scope.key, { panel, refresh });

      const messageListener = panel.webview.onDidReceiveMessage(async (message: unknown) => {
        if (isRelayoutMessage(message)) {
          direction = nextLayoutDirection(direction);
          render();
          return;
        }
        if (isRefreshMessage(message)) {
          await refresh();
          return;
        }
        if (isCopyMermaidMessage(message)) {
          const filtered = filterPhpModel(model, options);
          const aggregated = aggregateRelationships(filtered.relationships);
          await vscode.env.clipboard.writeText(toMermaidDiagram(filtered.types, aggregated));
          void vscode.window.showInformationMessage("PHP Graph: Mermaid diagram copied to clipboard.");
          return;
        }
        if (isExportSvgMessage(message)) {
          await exportSvgFile(message.svg, scope.scopeLabel);
          return;
        }
        if (isSetOptionsMessage(message)) {
          if (typeof message.showAssociations === "boolean") {
            options.showAssociations = message.showAssociations;
          }
          if (typeof message.showDependencies === "boolean") {
            options.showDependencies = message.showDependencies;
          }
          if (typeof message.showMethods === "boolean") {
            options.showMethods = message.showMethods;
          }
          if (typeof message.showExternal === "boolean") {
            options.showExternal = message.showExternal;
          }
          if (typeof message.hideIsolated === "boolean") {
            options.hideIsolated = message.hideIsolated;
          }
          if (typeof message.groupByNamespace === "boolean") {
            options.groupByNamespace = message.groupByNamespace;
          }
          if (typeof message.selectedNamespace === "string") {
            options.selectedNamespace = allNamespaces.includes(message.selectedNamespace) ? message.selectedNamespace : "";
          }
          render();
          return;
        }
        if (isOpenFileMessage(message)) {
          await openTypeSource(message.sourcePath, message.typeName);
          return;
        }
        if (isSetNodeWidthMessage(message)) {
          const clamped = Math.max(minCardWidth, Math.min(maxCardWidth, Math.round(message.width)));
          nodeWidths.set(message.id, clamped);
          return;
        }
        if (isToggleExpandMembersMessage(message)) {
          if (expandedNodes.has(message.id)) {
            expandedNodes.delete(message.id);
          } else {
            expandedNodes.add(message.id);
          }
          render();
        }
      });

      panel.onDidDispose(() => {
        messageListener.dispose();
        activePanels.delete(scope.key);
      });

      render();
    },
  );
}

async function exportSvgFile(svgMarkup: string, scopeLabel: string): Promise<void> {
  const defaultName = `${scopeLabel.replace(/[^a-zA-Z0-9._-]/g, "_")}.svg`;
  const targetUri = await vscode.window.showSaveDialog({
    defaultUri: vscode.Uri.file(defaultName),
    filters: { "SVG Image": ["svg"] },
  });
  if (!targetUri) {
    return;
  }
  await vscode.workspace.fs.writeFile(targetUri, new TextEncoder().encode(svgMarkup));
  void vscode.window.showInformationMessage(`PHP Graph: exported ${basename(targetUri.fsPath)}.`);
}

async function openTypeSource(sourcePath: string, typeName?: string): Promise<void> {
  if (!sourcePath) {
    return;
  }
  try {
    const uri = vscode.Uri.file(sourcePath);
    const document = await vscode.workspace.openTextDocument(uri);
    const editor = await vscode.window.showTextDocument(document, {
      viewColumn: vscode.ViewColumn.One,
      preserveFocus: false,
    });
    const simpleName = typeName?.split("\\").at(-1);
    if (simpleName) {
      const escaped = simpleName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const match = new RegExp(`\\b(?:class|interface|trait|enum)\\s+${escaped}\\b`).exec(document.getText());
      if (match) {
        const position = document.positionAt(match.index);
        editor.selection = new vscode.Selection(position, position);
        editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenter);
      }
    }
  } catch (error) {
    console.error(`[PHP Graph] Could not open ${sourcePath}.`, error);
    void vscode.window.showErrorMessage(`PHP Graph could not open "${sourcePath}".`);
  }
}

function renderDiagramHtml(
  types: PhpType[],
  relationships: AggregatedRelationship[],
  allNamespaces: string[],
  options: DiagramFilterOptions,
  nodeWidths: Map<string, number>,
  expandedNodes: Set<string>,
  failedFiles: number,
  scopeLabel: string,
  direction: LayoutDirection,
): string {
  const graph: DiagramGraph = new graphlib.Graph({ directed: true, multigraph: true, compound: true });
  graph.setGraph({
    rankdir: direction,
    nodesep: 56,
    ranksep: 104,
    edgesep: 28,
    marginx: 48,
    marginy: 48,
    acyclicer: "greedy",
  });
  graph.setDefaultEdgeLabel(() => ({ kind: "association", labels: [] }));

  const visibleNamespaces = [...new Set(types.map(type => type.namespaceName).filter(Boolean))];
  const useClusters = options.groupByNamespace && visibleNamespaces.length >= 2;
  if (useClusters) {
    for (const ns of visibleNamespaces) {
      graph.setNode(`ns:${ns}`, { kind: "cluster", label: ns, clusterLabelPos: "top" });
    }
  }

  for (const type of types) {
    const isExpandedMembers = expandedNodes.has(type.id);
    const fieldLimit = isExpandedMembers ? type.fields.length : maxVisibleFields;
    const shownFields = Math.min(type.fields.length, fieldLimit);
    const hasFieldToggle = type.fields.length > maxVisibleFields;
    const fieldRowsCount = shownFields + (hasFieldToggle ? 1 : 0);
    const visibleMethods = options.showMethods ? type.methods : [];
    const methodLimit = isExpandedMembers ? visibleMethods.length : maxVisibleMethods;
    const shownMethods = Math.min(visibleMethods.length, methodLimit);
    const hasMethodToggle = visibleMethods.length > maxVisibleMethods;
    const methodRowsCount = shownMethods + (hasMethodToggle ? 1 : 0);
    const fieldsBottom = fieldRowsCount > 0 ? 66 + fieldRowsCount * 22 + 6 : 58;
    const height = methodRowsCount > 0
      ? fieldsBottom + 8 + methodRowsCount * 22 + 8
      : fieldRowsCount > 0 ? fieldsBottom + 2 : 72;
    const cardWidth = Math.max(minCardWidth, Math.min(maxCardWidth, nodeWidths.get(type.id) ?? minCardWidth));
    graph.setNode(type.id, { kind: "type", type, width: cardWidth, height });
    if (useClusters && type.namespaceName) {
      graph.setParent(type.id, `ns:${type.namespaceName}`);
    }
  }

  for (const [index, relationship] of relationships.entries()) {
    graph.setEdge(
      relationship.source,
      relationship.target,
      { kind: relationship.kind, labels: relationship.labels },
      `${relationship.kind}-${index}`,
    );
  }

  if (types.length > 0) {
    layout(graph);
  }

  const dimensions = graph.graph();
  const width = Math.max(600, Math.ceil(dimensions.width ?? 1000));
  const height = Math.max(400, Math.ceil(dimensions.height ?? 700));

  const clusters = useClusters
    ? visibleNamespaces.map(ns => {
      const node = graph.node(`ns:${ns}`);
      if (!node || node.x === undefined || node.y === undefined || !node.width || !node.height) {
        return "";
      }
      const x = node.x - node.width / 2;
      const y = node.y - node.height / 2;
      return `<g class="cluster"><rect x="${x}" y="${y}" width="${node.width}" height="${node.height}" rx="10"/><text x="${x + 12}" y="${y + 20}">${escapeHtml(ns)}</text></g>`;
    }).join("")
    : "";

  const edges = graph.edges().map((edge: DagreEdge) => {
    const relation = graph.edge(edge);
    const points = relation.points ?? [];
    if (points.length < 2) {
      return "";
    }
    const path = buildSmoothPath(points);
    const middle = points[Math.floor(points.length / 2)];
    const label = formatEdgeLabel(relation.kind, relation.labels);
    const tooltip = relation.labels.length > 0
      ? `${relation.kind}: ${relation.labels.join(", ")}`
      : relation.kind;
    return `<g class="edge ${escapeHtml(relation.kind)}" data-source="${escapeHtml(edge.v)}" data-target="${escapeHtml(edge.w)}"><path d="${path}" marker-end="url(#${relation.kind}-arrow)"/><text x="${middle.x}" y="${middle.y - 7}">${escapeHtml(label)}</text><title>${escapeHtml(tooltip)}</title></g>`;
  }).join("");

  const nodes = types.map(type => {
    const node = graph.node(type.id);
    if (!node || node.kind !== "type" || node.x === undefined || node.y === undefined) {
      throw new Error(`PHP Graph layout did not position "${type.id}".`);
    }
    const x = node.x - node.width / 2;
    const y = node.y - node.height / 2;
    const maxChars = Math.max(38, Math.floor((node.width - 28) / 6.7));
    const isExpandedMembers = expandedNodes.has(type.id);
    const fieldLimit = isExpandedMembers ? type.fields.length : maxVisibleFields;
    const fields = type.fields.slice(0, fieldLimit);
    const hasFieldToggle = type.fields.length > maxVisibleFields;
    const fieldRowsCount = fields.length + (hasFieldToggle ? 1 : 0);
    const fieldRows = fields.map((field, index) => renderFieldRow(field, 76 + index * 22, maxChars)).join("");
    const extraFields = hasFieldToggle
      ? isExpandedMembers
        ? `<text class="field more-fields toggle-members" data-id="${escapeHtml(type.id)}" x="14" y="${76 + fields.length * 22}">▲ Show less<title>Click to collapse fields &amp; methods</title></text>`
        : `<text class="field more-fields toggle-members" data-id="${escapeHtml(type.id)}" x="14" y="${76 + fields.length * 22}">▾ Show ${type.fields.length - fields.length} more...<title>Click to show all fields &amp; methods</title></text>`
      : "";

    const visibleMethods = options.showMethods ? type.methods : [];
    const methodLimit = isExpandedMembers ? visibleMethods.length : maxVisibleMethods;
    const methods = visibleMethods.slice(0, methodLimit);
    const hasMethodToggle = visibleMethods.length > maxVisibleMethods;
    const fieldsBottom = fieldRowsCount > 0 ? 66 + fieldRowsCount * 22 + 6 : 58;
    const methodDivider = methods.length > 0 && fieldRowsCount > 0
      ? `<line class="method-divider" x1="0" y1="${fieldsBottom}" x2="${node.width}" y2="${fieldsBottom}"/>`
      : "";
    const methodsStartY = fieldsBottom + 18;
    const methodRows = methods.map((method, index) => renderMethodRow(method, methodsStartY + index * 22, maxChars)).join("");
    const extraMethods = hasMethodToggle
      ? isExpandedMembers
        ? `<text class="field more-fields toggle-members" data-id="${escapeHtml(type.id)}" x="14" y="${methodsStartY + methods.length * 22}">▲ Show less<title>Click to collapse fields &amp; methods</title></text>`
        : `<text class="field more-fields toggle-members" data-id="${escapeHtml(type.id)}" x="14" y="${methodsStartY + methods.length * 22}">▾ Show ${visibleMethods.length - methods.length} more...<title>Click to show all fields &amp; methods</title></text>`
      : "";

    const hasTruncated = type.name.length > Math.max(36, maxChars - 2)
      || fields.some(f => (`${f.name}: ${f.type}`).length > maxChars)
      || methods.some(m => (`${m.name}(${m.parameters.map(p => (p.name ? `${p.type} ${p.name}` : p.type)).join(", ")})${m.returnType ? `: ${m.returnType}` : ""}`).length > maxChars);
    const isExpanded = node.width > minCardWidth;
    const fitBtn = `<g class="card-fit-btn${hasTruncated || isExpanded ? " has-overflow" : ""}" transform="translate(${node.width - 28}, 10)"><rect width="20" height="18" rx="4"/><path d="M5,9 L15,9 M7,6.5 L4.5,9 L7,11.5 M13,6.5 L15.5,9 L13,11.5" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/><title>Click to expand / collapse card width</title></g>`;
    const grip = `<g class="resize-grip" transform="translate(${node.width - 6}, ${Math.max(24, node.height / 2 - 10)})"><line x1="0" y1="0" x2="0" y2="20"/><line x1="3" y1="3" x2="3" y2="17"/></g>`;

    const stereotypeText = type.isExternal ? `«external ${type.kind}»` : `«${type.kind}»`;
    const externalClass = type.isExternal ? " is-external" : "";
    const titleTooltip = type.isExternal
      ? `${type.qualifiedName} (external / vendor type)`
      : `${type.qualifiedName} (double-click to open)`;

    return `<g class="node ${type.kind}${externalClass}" data-id="${escapeHtml(type.id)}" data-name="${escapeHtml(type.name)}" data-source-path="${escapeHtml(type.sourcePath)}" data-x="${node.x}" data-y="${node.y}" data-w="${node.width}" data-h="${node.height}" data-methods-y="${methodsStartY}" transform="translate(${x},${y})"><rect class="card-bg" width="${node.width}" height="${node.height}" rx="7"/><text class="stereotype" x="14" y="21">${stereotypeText}</text><text class="type-name" x="14" y="47">${escapeHtml(shorten(type.name, Math.max(36, maxChars - 2)))}</text><line class="header-divider" x1="0" y1="58" x2="${node.width}" y2="58"/><g class="fields-group">${fieldRows}</g>${extraFields}${methodDivider}<g class="methods-group">${methodRows}</g>${extraMethods}${fitBtn}${grip}<rect class="resize-handle" x="${node.width - 10}" y="0" width="14" height="${node.height}" rx="2"><title>Drag right edge to resize · Double-click to fit</title></rect><title>${escapeHtml(titleTooltip)}</title></g>`;
  }).join("");

  const cardDetailsJson = JSON.stringify(
    Object.fromEntries(types.map(type => {
      const isExpandedMembers = expandedNodes.has(type.id);
      const visibleMethods = options.showMethods ? type.methods : [];
      return [
        type.id,
        {
          name: type.name,
          fields: isExpandedMembers ? type.fields : type.fields.slice(0, maxVisibleFields),
          methods: isExpandedMembers ? visibleMethods : visibleMethods.slice(0, maxVisibleMethods),
        },
      ];
    })),
  ).replace(/</g, "\\u003c");

  const emptyState = types.length === 0
    ? `<text class="empty-state" x="${width / 2}" y="${height / 2}" text-anchor="middle">No types match the current filters.</text>`
    : "";

  const searchData = JSON.stringify(
    types.map(type => ({ id: type.id, name: type.name, kind: type.kind, pkg: type.namespaceName })),
  ).replace(/</g, "\\u003c");

  const namespaceItems = [
    `<button type="button" class="dropdown-item${options.selectedNamespace === "" ? " is-active" : ""}" role="option" data-pkg="">All namespaces (${allNamespaces.length})</button>`,
    ...allNamespaces.map(ns =>
      `<button type="button" class="dropdown-item${options.selectedNamespace === ns ? " is-active" : ""}" role="option" data-pkg="${escapeHtml(ns)}">${escapeHtml(ns)}</button>`,
    ),
  ].join("");

  const activeNamespaceLabel = options.selectedNamespace || `All namespaces (${allNamespaces.length})`;

  const namespaceControls = allNamespaces.length >= 2
    ? `<div class="dropdown-wrap" id="package-dropdown">
         <button type="button" class="dropdown-trigger" id="package-trigger" aria-haspopup="listbox" aria-expanded="false" title="Filter by namespace">
           <span class="dropdown-label">${escapeHtml(activeNamespaceLabel)}</span>
           <svg class="select-chevron" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>
         </button>
         <div class="dropdown-menu" id="package-menu" role="listbox" hidden>${namespaceItems}</div>
       </div>
       <label class="toggle" title="Group classes by namespace"><input type="checkbox" id="toggle-clusters"${options.groupByNamespace ? " checked" : ""}><span class="toggle-dot" aria-hidden="true"></span><span>Namespaces</span></label>`
    : "";

  const nonce = randomBytes(16).toString("base64");
  const warning = failedFiles
    ? `<p class="warning">${failedFiles} PHP file(s) could not be read or parsed and were skipped.</p>`
    : "";
  const csp = `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="${csp}">
  <title>PHP Graph</title>
  <style nonce="${nonce}">
    :root { color-scheme: light dark; }
    * { box-sizing: border-box; }
    body { margin: 0; height: 100vh; display: flex; flex-direction: column; overflow: hidden; color: var(--vscode-foreground); background: var(--vscode-editor-background); font: 13px var(--vscode-font-family); }
    header { position: relative; z-index: 2; display: flex; flex-wrap: wrap; align-items: center; gap: 8px 10px; padding: 8px 14px; border-bottom: 1px solid var(--vscode-panel-border); background: var(--vscode-editorWidget-background, var(--vscode-editor-background)); }
    .brand { display: flex; align-items: center; gap: 8px; margin-right: 4px; }
    h1 { margin: 0; font-size: 13px; font-weight: 600; letter-spacing: 0.01em; }
    .scope-badge { padding: 2px 7px; border-radius: 999px; font-size: 11px; font-weight: 500; color: var(--vscode-badge-foreground, var(--vscode-foreground)); background: var(--vscode-badge-background, rgba(127, 127, 127, 0.16)); border: 1px solid var(--vscode-panel-border); }
    .summary { color: var(--vscode-descriptionForeground); font-size: 11.5px; }
    .legend { margin-left: auto; color: var(--vscode-descriptionForeground); font-size: 11px; text-align: right; line-height: 1.35; opacity: 0.85; }
    .warning { margin: 0; padding: 6px 14px; font-size: 12px; color: var(--vscode-editorWarning-foreground); border-bottom: 1px solid var(--vscode-panel-border); }
    .toolbar-group { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
    .divider { width: 1px; height: 18px; background: var(--vscode-panel-border); margin: 0 2px; }
    .search-wrap { position: relative; display: flex; align-items: center; }
    .search-icon { position: absolute; left: 8px; pointer-events: none; color: var(--vscode-descriptionForeground); }
    input[type="search"] { height: 28px; width: 185px; padding: 0 8px 0 26px; color: var(--vscode-input-foreground); background: var(--vscode-input-background, var(--vscode-editor-background)); border: 1px solid var(--vscode-input-border, var(--vscode-panel-border)); border-radius: 6px; font: inherit; font-size: 12px; transition: border-color 0.12s ease; }
    input[type="search"]:hover { border-color: var(--vscode-focusBorder); }
    .dropdown-wrap { position: relative; display: inline-flex; align-items: center; }
    .dropdown-trigger { max-width: 215px; padding-right: 26px !important; position: relative; }
    .dropdown-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .select-chevron { position: absolute; right: 8px; pointer-events: none; color: var(--vscode-descriptionForeground); }
    .dropdown-menu { position: absolute; top: calc(100% + 4px); left: 0; z-index: 10; min-width: 220px; max-width: 320px; max-height: 280px; overflow-y: auto; display: grid; gap: 1px; padding: 4px; border-radius: 6px; background: var(--vscode-menu-background, var(--vscode-editorWidget-background)); border: 1px solid var(--vscode-menu-border, var(--vscode-panel-border)); box-shadow: 0 6px 18px var(--vscode-widget-shadow, rgba(0, 0, 0, 0.35)); }
    .dropdown-menu[hidden] { display: none; }
    .dropdown-item { width: 100%; height: auto !important; min-height: 26px; display: flex; align-items: center; justify-content: space-between; gap: 8px; text-align: left; padding: 4px 8px !important; color: var(--vscode-menu-foreground, var(--vscode-foreground)) !important; background: transparent !important; border: 0 !important; border-radius: 4px !important; cursor: pointer; font: inherit; font-size: 12px; }
    .dropdown-item:hover, .dropdown-item.is-focused { color: var(--vscode-menu-selectionForeground, var(--vscode-foreground)) !important; background: var(--vscode-menu-selectionBackground, var(--vscode-list-hoverBackground)) !important; }
    .dropdown-item.is-active::after { content: "✓"; font-size: 11px; color: var(--vscode-focusBorder); flex-shrink: 0; }
    .dropdown-item-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .dropdown-item-meta { font-size: 10.5px; color: var(--vscode-descriptionForeground); flex-shrink: 0; max-width: 110px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .dropdown-empty { padding: 6px 8px; font-size: 11.5px; color: var(--vscode-descriptionForeground); }
    .toggle { position: relative; display: inline-flex; align-items: center; gap: 6px; height: 28px; padding: 0 10px; border-radius: 6px; font-size: 12px; cursor: pointer; user-select: none; color: var(--vscode-descriptionForeground); background: var(--vscode-editor-background); border: 1px solid var(--vscode-panel-border); transition: all 0.12s ease; }
    .toggle:hover { color: var(--vscode-foreground); border-color: var(--vscode-focusBorder); }
    .toggle input { position: absolute; opacity: 0; width: 0; height: 0; margin: 0; }
    .toggle-dot { width: 8px; height: 8px; border-radius: 999px; border: 1.5px solid var(--vscode-descriptionForeground); background: transparent; transition: all 0.12s ease; flex-shrink: 0; }
    .toggle:has(input:checked) { color: var(--vscode-foreground); border-color: var(--vscode-focusBorder); background: color-mix(in srgb, var(--vscode-focusBorder) 14%, var(--vscode-editor-background)); }
    .toggle:has(input:checked) .toggle-dot { border-color: var(--vscode-focusBorder); background: var(--vscode-focusBorder); box-shadow: 0 0 0 2px color-mix(in srgb, var(--vscode-focusBorder) 22%, transparent); }
    .toggle:has(input:focus-visible) { outline: 1px solid var(--vscode-focusBorder); outline-offset: 1px; }
    header button { height: 28px; display: inline-flex; align-items: center; gap: 5px; padding: 0 10px; color: var(--vscode-foreground); background: var(--vscode-editor-background); border: 1px solid var(--vscode-panel-border); border-radius: 6px; cursor: pointer; font: inherit; font-size: 12px; transition: all 0.12s ease; }
    header button:hover { background: var(--vscode-toolbar-hoverBackground, var(--vscode-list-hoverBackground)); border-color: var(--vscode-focusBorder); }
    header button:active { transform: translateY(0.5px); }
    .btn-group { display: inline-flex; align-items: center; }
    .btn-group button { border-radius: 0; margin-left: -1px; }
    .btn-group button:first-child { margin-left: 0; border-top-left-radius: 6px; border-bottom-left-radius: 6px; }
    .btn-group button:last-child { border-top-right-radius: 6px; border-bottom-right-radius: 6px; }
    .btn-group button:hover { z-index: 1; }
    header button:focus-visible, input:focus-visible, select:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 1px; }
    .canvas { flex: 1; position: relative; overflow: hidden; }
    svg#diagram { display: block; width: 100%; height: 100%; user-select: none; }
    .context-menu { position: fixed; z-index: 3; display: grid; min-width: 160px; padding: 4px; border-radius: 6px; background: var(--vscode-menu-background); border: 1px solid var(--vscode-menu-border, var(--vscode-panel-border)); box-shadow: 0 6px 18px var(--vscode-widget-shadow, rgba(0, 0, 0, 0.35)); }
    .context-menu[hidden] { display: none; }
    .context-menu button { text-align: left; padding: 6px 10px; color: var(--vscode-menu-foreground); background: transparent; border: 0; border-radius: 4px; cursor: pointer; font: inherit; font-size: 12px; }
    .context-menu button:hover { color: var(--vscode-menu-selectionForeground, var(--vscode-menu-foreground)); background: var(--vscode-menu-selectionBackground); }
    #diagram { cursor: grab; }
    #diagram.panning { cursor: grabbing; }
    .cluster rect { fill: var(--vscode-sideBar-background, rgba(127, 127, 127, 0.06)); stroke: var(--vscode-panel-border); stroke-width: 1; stroke-dasharray: 4 3; }
    .cluster text { fill: var(--vscode-symbolIcon-namespaceForeground, var(--vscode-symbolIcon-packageForeground, var(--vscode-descriptionForeground))); font-size: 11px; font-weight: 600; font-family: var(--vscode-editor-font-family); }
    .node { cursor: pointer; transition: opacity 0.12s ease; }
    .node rect.card-bg { fill: var(--vscode-editorWidget-background); stroke: var(--vscode-panel-border); stroke-width: 1.5; transition: stroke 0.12s ease, stroke-width 0.12s ease; }
    .node.is-external rect.card-bg { stroke-dasharray: 5 3; opacity: 0.85; }
    .node.is-highlighted rect.card-bg { stroke: var(--vscode-charts-orange, #e8912d); stroke-width: 2; }
    .node.is-selected rect.card-bg { stroke: var(--vscode-charts-orange, #f59e0b); stroke-width: 2.5; }
    .node .resize-handle { fill: transparent; cursor: ew-resize; transition: fill 0.12s ease; }
    .node .resize-grip line { stroke: var(--vscode-descriptionForeground); stroke-width: 1.5; stroke-linecap: round; opacity: 0; transition: opacity 0.12s ease, stroke 0.12s ease; }
    .node:hover .resize-grip line { opacity: 0.55; }
    .node.resizing .resize-grip line, .node:has(.resize-handle:hover) .resize-grip line { opacity: 1; stroke: var(--vscode-focusBorder); }
    .node.resizing .resize-handle, .node .resize-handle:hover { fill: color-mix(in srgb, var(--vscode-focusBorder) 22%, transparent); }
    .node .card-fit-btn { cursor: pointer; opacity: 0; transition: opacity 0.12s ease; color: var(--vscode-descriptionForeground); }
    .node .card-fit-btn.has-overflow { opacity: 0.65; }
    .node:hover .card-fit-btn { opacity: 1; }
    .node .card-fit-btn rect { fill: var(--vscode-editor-background); stroke: var(--vscode-panel-border); stroke-width: 1; }
    .node .card-fit-btn:hover rect { stroke: var(--vscode-focusBorder); fill: var(--vscode-toolbar-hoverBackground, var(--vscode-list-hoverBackground)); }
    .node .card-fit-btn:hover { color: var(--vscode-foreground); }
    .node text { fill: var(--vscode-foreground); font-family: var(--vscode-editor-font-family); }
    .node .stereotype { fill: var(--vscode-symbolIcon-keywordForeground, var(--vscode-descriptionForeground)); font-size: 11px; }
    .node .type-name { font-size: 14px; font-weight: 600; }
    .node.class .type-name { fill: var(--vscode-symbolIcon-classForeground, var(--vscode-foreground)); }
    .node.interface .type-name { fill: var(--vscode-symbolIcon-interfaceForeground, var(--vscode-textLink-foreground)); }
    .node.trait .type-name { fill: var(--vscode-symbolIcon-structForeground, var(--vscode-charts-green, var(--vscode-foreground))); }
    .node.enum .type-name { fill: var(--vscode-symbolIcon-enumeratorForeground, var(--vscode-foreground)); }
    .node .field { font-size: 11px; }
    .node .field .vis { fill: var(--vscode-symbolIcon-operatorForeground, var(--vscode-descriptionForeground)); }
    .node .field .field-name { fill: var(--vscode-symbolIcon-fieldForeground, var(--vscode-symbolIcon-variableForeground, var(--vscode-foreground))); }
    .node .field .field-sep { fill: var(--vscode-descriptionForeground); }
    .node .field .field-type { fill: var(--vscode-symbolIcon-typeParameterForeground, var(--vscode-symbolIcon-classForeground, var(--vscode-textLink-foreground))); }
    .node .field .field-primitive { fill: var(--vscode-symbolIcon-keywordForeground, var(--vscode-textLink-foreground)); }
    .node .field .method-name { fill: var(--vscode-symbolIcon-methodForeground, var(--vscode-symbolIcon-functionForeground, var(--vscode-charts-yellow, var(--vscode-foreground)))); }
    .node .more-fields { fill: var(--vscode-descriptionForeground); }
    .node .toggle-members { fill: var(--vscode-textLink-foreground, var(--vscode-descriptionForeground)); cursor: pointer; font-weight: 500; }
    .node .toggle-members:hover { text-decoration: underline; }
    .node line { stroke: var(--vscode-panel-border); }
    .edge { transition: opacity 0.12s ease; }
    .edge path { fill: none; stroke: var(--vscode-descriptionForeground); stroke-width: 1.5; transition: stroke 0.12s ease, stroke-width 0.12s ease; }
    .edge.implements path { stroke-dasharray: 6 4; }
    .edge.trait path { stroke-dasharray: 6 3; }
    .edge.dependency path { stroke-dasharray: 3 3; opacity: 0.8; }
    .edge text { fill: var(--vscode-descriptionForeground); font-size: 10px; text-anchor: middle; paint-order: stroke; stroke: var(--vscode-editor-background); stroke-width: 4px; stroke-linejoin: round; }
    .edge.is-highlighted path { stroke: var(--vscode-charts-blue, #3b82f6); stroke-width: 2.2; opacity: 1; }
    .edge.is-highlighted.extends path { marker-end: url(#extends-arrow-active); }
    .edge.is-highlighted.implements path { marker-end: url(#implements-arrow-active); }
    .edge.is-highlighted.trait path { marker-end: url(#trait-arrow-active); }
    .edge.is-highlighted.association path { marker-end: url(#association-arrow-active); }
    .edge.is-highlighted.dependency path { marker-end: url(#dependency-arrow-active); }
    .edge.is-highlighted text { fill: var(--vscode-charts-blue, #3b82f6); font-weight: 600; }
    svg.has-selection .node:not(.is-highlighted) { opacity: 0.18; }
    svg.has-selection .edge:not(.is-highlighted) { opacity: 0.1; }
    svg.has-selection .cluster { opacity: 0.45; }
    .empty-state { fill: var(--vscode-descriptionForeground); font-size: 14px; }
    @media (max-width: 900px) { .legend { margin-left: 0; text-align: left; } }
  </style>
</head>
<body>
  <header>
    <div class="brand">
      <h1>PHP Graph</h1>
      <span class="scope-badge">${escapeHtml(scopeLabel)}</span>
      <span class="summary">${types.length} types · ${relationships.length} edges${failedFiles ? ` · ${failedFiles} skipped` : ""}</span>
    </div>
    <span class="divider" aria-hidden="true"></span>
    <div class="toolbar-group">
      <div class="dropdown-wrap" id="search-dropdown">
        <div class="search-wrap">
          <svg class="search-icon" viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><circle cx="6.5" cy="6.5" r="4.5" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M10 10l3.5 3.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>
          <input type="search" id="search" placeholder="Find type..." autocomplete="off" aria-label="Find type" aria-expanded="false">
        </div>
        <div class="dropdown-menu" id="search-results" role="listbox" hidden></div>
      </div>
      <label class="toggle" title="Show method signatures"><input type="checkbox" id="toggle-methods"${options.showMethods ? " checked" : ""}><span class="toggle-dot" aria-hidden="true"></span><span>Methods</span></label>
      <label class="toggle" title="Show property associations"><input type="checkbox" id="toggle-associations"${options.showAssociations ? " checked" : ""}><span class="toggle-dot" aria-hidden="true"></span><span>Associations</span></label>
      <label class="toggle" title="Show constructor/method dependencies"><input type="checkbox" id="toggle-dependencies"${options.showDependencies ? " checked" : ""}><span class="toggle-dot" aria-hidden="true"></span><span>Dependencies</span></label>
      <label class="toggle" title="Show external/vendor parent classes &amp; interfaces"><input type="checkbox" id="toggle-external"${options.showExternal ? " checked" : ""}><span class="toggle-dot" aria-hidden="true"></span><span>External</span></label>
      <label class="toggle" title="Hide types with no visible relationships"><input type="checkbox" id="toggle-isolated"${options.hideIsolated ? " checked" : ""}><span class="toggle-dot" aria-hidden="true"></span><span>Hide isolated</span></label>
      ${namespaceControls}
    </div>
    <span class="divider" aria-hidden="true"></span>
    <div class="toolbar-group">
      <button id="refresh" aria-label="Refresh diagram" title="Re-scan PHP files">Refresh</button>
      <button id="relayout" aria-label="Re-layout diagram" title="Cycle layout direction">Layout: ${direction}</button>
      <div class="btn-group">
        <button id="zoom-out" aria-label="Zoom out">−</button>
        <button id="fit" aria-label="Fit diagram">Fit</button>
        <button id="zoom-in" aria-label="Zoom in">+</button>
      </div>
      <div class="btn-group">
        <button id="copy-mermaid" aria-label="Copy Mermaid" title="Copy diagram as Mermaid classDiagram">Mermaid</button>
        <button id="export-svg" aria-label="Export SVG" title="Save diagram as SVG">SVG</button>
      </div>
    </div>
    <span class="legend">Click: focus · Double-click: open<br>Wheel: zoom · Drag: pan</span>
  </header>
  ${warning}
  <div class="canvas" id="canvas">
    <svg id="diagram" xmlns="http://www.w3.org/2000/svg" width="100%" height="100%" viewBox="0 0 ${width} ${height}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="PHP UML class diagram">
      <defs>
        <marker id="extends-arrow" markerWidth="12" markerHeight="12" refX="10" refY="6" orient="auto" markerUnits="strokeWidth"><path d="M1,1 L10,6 L1,11 Z" fill="var(--vscode-editor-background)" stroke="var(--vscode-descriptionForeground)"/></marker>
        <marker id="implements-arrow" markerWidth="12" markerHeight="12" refX="10" refY="6" orient="auto" markerUnits="strokeWidth"><path d="M1,1 L10,6 L1,11 Z" fill="var(--vscode-editor-background)" stroke="var(--vscode-descriptionForeground)"/></marker>
        <marker id="trait-arrow" markerWidth="10" markerHeight="10" refX="9" refY="5" orient="auto" markerUnits="strokeWidth"><path d="M1,1 L9,5 L1,9" fill="none" stroke="var(--vscode-descriptionForeground)" stroke-width="1.5"/></marker>
        <marker id="association-arrow" markerWidth="10" markerHeight="10" refX="9" refY="5" orient="auto" markerUnits="strokeWidth"><path d="M0,1 L9,5 L0,9 Z" fill="var(--vscode-descriptionForeground)"/></marker>
        <marker id="dependency-arrow" markerWidth="10" markerHeight="10" refX="9" refY="5" orient="auto" markerUnits="strokeWidth"><path d="M1,1 L9,5 L1,9" fill="none" stroke="var(--vscode-descriptionForeground)" stroke-width="1.5"/></marker>
        <marker id="extends-arrow-active" markerWidth="12" markerHeight="12" refX="10" refY="6" orient="auto" markerUnits="strokeWidth"><path d="M1,1 L10,6 L1,11 Z" fill="var(--vscode-editor-background)" stroke="var(--vscode-charts-blue, #3b82f6)"/></marker>
        <marker id="implements-arrow-active" markerWidth="12" markerHeight="12" refX="10" refY="6" orient="auto" markerUnits="strokeWidth"><path d="M1,1 L10,6 L1,11 Z" fill="var(--vscode-editor-background)" stroke="var(--vscode-charts-blue, #3b82f6)"/></marker>
        <marker id="trait-arrow-active" markerWidth="10" markerHeight="10" refX="9" refY="5" orient="auto" markerUnits="strokeWidth"><path d="M1,1 L9,5 L1,9" fill="none" stroke="var(--vscode-charts-blue, #3b82f6)" stroke-width="1.5"/></marker>
        <marker id="association-arrow-active" markerWidth="10" markerHeight="10" refX="9" refY="5" orient="auto" markerUnits="strokeWidth"><path d="M0,1 L9,5 L0,9 Z" fill="var(--vscode-charts-blue, #3b82f6)"/></marker>
        <marker id="dependency-arrow-active" markerWidth="10" markerHeight="10" refX="9" refY="5" orient="auto" markerUnits="strokeWidth"><path d="M1,1 L9,5 L1,9" fill="none" stroke="var(--vscode-charts-blue, #3b82f6)" stroke-width="1.5"/></marker>
      </defs>
      <g class="clusters">${clusters}</g>
      <g class="edges">${edges}</g>
      <g class="nodes">${nodes}</g>
      ${emptyState}
    </svg>
  </div>
  <div id="context-menu" class="context-menu" role="menu" hidden>
    <button role="menuitem" data-action="relayout">Re-layout (${direction})</button>
    <button role="menuitem" data-action="zoom-in">Zoom in</button>
    <button role="menuitem" data-action="zoom-out">Zoom out</button>
    <button role="menuitem" data-action="fit">Fit diagram</button>
    <button role="menuitem" data-action="clear-focus">Clear focus</button>
  </div>
  <script nonce="${nonce}">
    const svg = document.getElementById("diagram");
    const canvas = document.getElementById("canvas");
    const menu = document.getElementById("context-menu");
    const searchInput = document.getElementById("search");
    const vscode = acquireVsCodeApi();
    const original = { x: 0, y: 0, width: ${width}, height: ${height} };
    const nodeElements = [...svg.querySelectorAll(".node")];
    const edgeElements = [...svg.querySelectorAll(".edge")];

    function getFitBox() {
      const rect = canvas.getBoundingClientRect();
      const cw = Math.max(1, rect.width);
      const ch = Math.max(1, rect.height);
      const pad = 24;
      const scale = Math.min(cw / (original.width + pad * 2), ch / (original.height + pad * 2));
      const viewW = cw / Math.max(0.02, scale);
      const viewH = ch / Math.max(0.02, scale);
      return {
        x: original.x + (original.width - viewW) / 2,
        y: original.y + (original.height - viewH) / 2,
        w: viewW,
        h: viewH,
      };
    }

    const restoredState = vscode.getState();
    let view = restoredState && typeof restoredState.w === "number" && Number.isFinite(restoredState.w) && restoredState.w > 0
      ? { x: restoredState.x, y: restoredState.y, w: restoredState.w, h: restoredState.h }
      : getFitBox();
    let selectedId = typeof restoredState?.selectedId === "string" ? restoredState.selectedId : "";

    function saveViewState() {
      vscode.setState({ x: view.x, y: view.y, w: view.w, h: view.h, selectedId });
    }

    function applyView() {
      svg.setAttribute("viewBox", [view.x, view.y, view.w, view.h].join(" "));
      saveViewState();
    }

    function screenToSvg(clientX, clientY) {
      const rect = svg.getBoundingClientRect();
      const scale = Math.min(rect.width / view.w, rect.height / view.h);
      const renderedW = view.w * scale;
      const renderedH = view.h * scale;
      const offsetX = rect.left + (rect.width - renderedW) / 2;
      const offsetY = rect.top + (rect.height - renderedH) / 2;
      return {
        x: view.x + (clientX - offsetX) / scale,
        y: view.y + (clientY - offsetY) / scale,
        scale,
      };
    }

    function zoomAt(factor, clientX, clientY) {
      const pt = screenToSvg(clientX, clientY);
      const minW = Math.min(260, original.width / 6);
      const maxW = Math.max(original.width * 3, getFitBox().w * 2);
      const nextW = Math.max(minW, Math.min(maxW, view.w / factor));
      const ratio = nextW / view.w;
      const nextH = view.h * ratio;
      view.x = pt.x - (pt.x - view.x) * ratio;
      view.y = pt.y - (pt.y - view.y) * ratio;
      view.w = nextW;
      view.h = nextH;
      applyView();
    }

    function zoomFromCenter(factor) {
      const rect = canvas.getBoundingClientRect();
      zoomAt(factor, rect.left + rect.width / 2, rect.top + rect.height / 2);
    }

    function fitToScreen() {
      view = getFitBox();
      applyView();
    }

    function focusNode(nodeEl) {
      if (!nodeEl) return;
      const cx = Number(nodeEl.dataset.x);
      const cy = Number(nodeEl.dataset.y);
      const rect = canvas.getBoundingClientRect();
      const targetScale = Math.max(0.85, Math.min(1.15, rect.width / 900));
      view.w = Math.max(300, rect.width / targetScale);
      view.h = Math.max(200, rect.height / targetScale);
      view.x = cx - view.w / 2;
      view.y = cy - view.h / 2;
      applyView();
    }

    function applySelection(id) {
      selectedId = id || "";
      const hasMatch = selectedId && nodeElements.some(n => n.dataset.id === selectedId);
      if (!hasMatch) {
        selectedId = "";
        svg.classList.remove("has-selection");
        for (const n of nodeElements) n.classList.remove("is-highlighted", "is-selected");
        for (const e of edgeElements) e.classList.remove("is-highlighted");
        saveViewState();
        return;
      }

      const connectedNodes = new Set([selectedId]);
      for (const e of edgeElements) {
        const match = e.dataset.source === selectedId || e.dataset.target === selectedId;
        e.classList.toggle("is-highlighted", match);
        if (match) {
          connectedNodes.add(e.dataset.source);
          connectedNodes.add(e.dataset.target);
        }
      }
      for (const n of nodeElements) {
        n.classList.toggle("is-highlighted", connectedNodes.has(n.dataset.id));
        n.classList.toggle("is-selected", n.dataset.id === selectedId);
      }
      svg.classList.add("has-selection");
      saveViewState();
    }

    applyView();
    if (selectedId) applySelection(selectedId);

    function exportDiagramSvg() {
      const clone = svg.cloneNode(true);
      clone.setAttribute("width", String(original.width));
      clone.setAttribute("height", String(original.height));
      clone.setAttribute("viewBox", [0, 0, original.width, original.height].join(" "));
      clone.classList.remove("has-selection", "panning");
      const styleEl = document.createElementNS("http://www.w3.org/2000/svg", "style");
      styleEl.textContent = [
        "svg { background: #1e1e1e; font-family: sans-serif; }",
        ".cluster rect { fill: rgba(127,127,127,0.08); stroke: #666; stroke-dasharray: 4 3; }",
        ".cluster text { fill: #aaa; font-size: 11px; font-weight: 600; }",
        ".node rect.card-bg { fill: #252526; stroke: #555; stroke-width: 1.5; }",
        ".node.class .type-name { fill: #ee9d28; }",
        ".node.interface .type-name { fill: #75beff; }",
        ".node.trait .type-name { fill: #89d185; }",
        ".node.enum .type-name { fill: #cca700; }",
        ".node text { fill: #e0e0e0; font-family: monospace; }",
        ".node .stereotype { fill: #b180d7; font-size: 11px; }",
        ".node .type-name { font-size: 14px; font-weight: 600; }",
        ".node .field { font-size: 11px; }",
        ".node .field .vis { fill: #999; }",
        ".node .field .field-name { fill: #9cdcfe; }",
        ".node .field .field-sep { fill: #888; }",
        ".node .field .field-type { fill: #4ec9b0; }",
        ".node .field .field-primitive { fill: #569cd6; }",
        ".node .field .method-name { fill: #dcdcaa; }",
        ".node line { stroke: #555; }",
        ".edge path { fill: none; stroke: #999; stroke-width: 1.5; }",
        ".edge.implements path { stroke-dasharray: 6 4; }",
        ".edge.trait path { stroke-dasharray: 6 3; }",
        ".edge.dependency path { stroke-dasharray: 3 3; }",
        ".edge text { fill: #bbb; font-size: 10px; text-anchor: middle; paint-order: stroke; stroke: #1e1e1e; stroke-width: 4px; }",
      ].join("\\n");
      clone.insertBefore(styleEl, clone.firstChild);
      const markup = '<?xml version="1.0" encoding="UTF-8"?>\\n' + new XMLSerializer().serializeToString(clone);
      vscode.postMessage({ type: "exportSvg", svg: markup });
    }

    function runAction(action) {
      if (action === "zoom-in") zoomFromCenter(1.25);
      if (action === "zoom-out") zoomFromCenter(1 / 1.25);
      if (action === "fit") fitToScreen();
      if (action === "clear-focus") applySelection("");
      if (action === "relayout") vscode.postMessage({ type: "relayout" });
      if (action === "refresh") vscode.postMessage({ type: "refresh" });
      if (action === "copy-mermaid") vscode.postMessage({ type: "copyMermaid" });
      if (action === "export-svg") exportDiagramSvg();
      menu.hidden = true;
    }

    document.getElementById("zoom-in").addEventListener("click", () => runAction("zoom-in"));
    document.getElementById("zoom-out").addEventListener("click", () => runAction("zoom-out"));
    document.getElementById("fit").addEventListener("click", () => runAction("fit"));
    document.getElementById("relayout").addEventListener("click", () => runAction("relayout"));
    document.getElementById("refresh").addEventListener("click", () => runAction("refresh"));
    document.getElementById("copy-mermaid").addEventListener("click", () => runAction("copy-mermaid"));
    document.getElementById("export-svg").addEventListener("click", () => runAction("export-svg"));

    function postOptions(partial) {
      vscode.postMessage({ type: "setOptions", ...partial });
    }
    document.getElementById("toggle-methods").addEventListener("change", event => {
      postOptions({ showMethods: event.target.checked });
    });
    document.getElementById("toggle-associations").addEventListener("change", event => {
      postOptions({ showAssociations: event.target.checked });
    });
    document.getElementById("toggle-dependencies").addEventListener("change", event => {
      postOptions({ showDependencies: event.target.checked });
    });
    document.getElementById("toggle-external").addEventListener("change", event => {
      postOptions({ showExternal: event.target.checked });
    });
    document.getElementById("toggle-isolated").addEventListener("change", event => {
      postOptions({ hideIsolated: event.target.checked });
    });
    const clusterToggle = document.getElementById("toggle-clusters");
    if (clusterToggle) {
      clusterToggle.addEventListener("change", event => {
        postOptions({ groupByNamespace: event.target.checked });
      });
    }

    const packageDropdown = document.getElementById("package-dropdown");
    const packageTrigger = document.getElementById("package-trigger");
    const packageMenu = document.getElementById("package-menu");
    if (packageDropdown && packageTrigger && packageMenu) {
      packageTrigger.addEventListener("click", event => {
        event.stopPropagation();
        const nextOpen = packageMenu.hidden;
        packageMenu.hidden = !nextOpen;
        packageTrigger.setAttribute("aria-expanded", String(nextOpen));
        searchResults.hidden = true;
      });
      packageMenu.addEventListener("click", event => {
        const item = event.target instanceof Element ? event.target.closest("button[data-pkg]") : null;
        if (!item) return;
        packageMenu.hidden = true;
        packageTrigger.setAttribute("aria-expanded", "false");
        view = getFitBox();
        saveViewState();
        postOptions({ selectedNamespace: item.dataset.pkg });
      });
    }

    const searchItems = ${searchData};
    const searchDropdown = document.getElementById("search-dropdown");
    const searchResults = document.getElementById("search-results");
    let searchActiveIndex = -1;

    function selectTypeById(id, label) {
      const nodeEl = nodeElements.find(n => n.dataset.id === id);
      if (nodeEl) {
        if (label) searchInput.value = label;
        applySelection(nodeEl.dataset.id);
        focusNode(nodeEl);
      }
      searchResults.hidden = true;
      searchInput.setAttribute("aria-expanded", "false");
      searchActiveIndex = -1;
    }

    function renderSearchResults(query) {
      const q = query.trim().toLowerCase();
      const matches = q
        ? searchItems.filter(item =>
          item.name.toLowerCase().includes(q) || item.id.toLowerCase().includes(q)
        )
        : searchItems;
      const limited = matches.slice(0, 25);
      searchResults.innerHTML = "";
      searchActiveIndex = -1;
      if (limited.length === 0) {
        const empty = document.createElement("div");
        empty.className = "dropdown-empty";
        empty.textContent = "No matching type";
        searchResults.appendChild(empty);
      } else {
        for (const item of limited) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "dropdown-item" + (item.id === selectedId ? " is-active" : "");
          btn.setAttribute("role", "option");
          btn.dataset.id = item.id;
          const nameSpan = document.createElement("span");
          nameSpan.className = "dropdown-item-name";
          nameSpan.textContent = item.name;
          const metaSpan = document.createElement("span");
          metaSpan.className = "dropdown-item-meta";
          metaSpan.textContent = item.pkg || item.kind;
          btn.append(nameSpan, metaSpan);
          btn.addEventListener("mousedown", event => {
            event.preventDefault();
            selectTypeById(item.id, item.name);
          });
          searchResults.appendChild(btn);
        }
      }
      searchResults.hidden = false;
      searchInput.setAttribute("aria-expanded", "true");
    }

    function updateSearchHighlight() {
      const items = [...searchResults.querySelectorAll(".dropdown-item")];
      items.forEach((el, idx) => el.classList.toggle("is-focused", idx === searchActiveIndex));
      if (searchActiveIndex >= 0 && items[searchActiveIndex]) {
        items[searchActiveIndex].scrollIntoView({ block: "nearest" });
      }
    }

    searchInput.addEventListener("focus", () => {
      if (packageMenu) {
        packageMenu.hidden = true;
        packageTrigger?.setAttribute("aria-expanded", "false");
      }
      renderSearchResults(searchInput.value);
    });
    searchInput.addEventListener("input", () => {
      renderSearchResults(searchInput.value);
    });
    searchInput.addEventListener("keydown", event => {
      const items = [...searchResults.querySelectorAll(".dropdown-item")];
      if (event.key === "ArrowDown") {
        event.preventDefault();
        if (searchResults.hidden) renderSearchResults(searchInput.value);
        if (items.length > 0) {
          searchActiveIndex = (searchActiveIndex + 1) % items.length;
          updateSearchHighlight();
        }
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        if (items.length > 0) {
          searchActiveIndex = (searchActiveIndex - 1 + items.length) % items.length;
          updateSearchHighlight();
        }
      } else if (event.key === "Enter") {
        event.preventDefault();
        const chosen = searchActiveIndex >= 0 ? items[searchActiveIndex] : items[0];
        if (chosen && chosen.dataset.id) {
          selectTypeById(chosen.dataset.id, chosen.querySelector(".dropdown-item-name")?.textContent || "");
        }
      } else if (event.key === "Escape") {
        searchResults.hidden = true;
        searchInput.setAttribute("aria-expanded", "false");
        if (!searchInput.value) applySelection("");
        searchInput.blur();
      }
    });

    menu.addEventListener("click", event => {
      const target = event.target instanceof Element ? event.target.closest("button[data-action]") : null;
      if (target) runAction(target.dataset.action);
    });
    svg.addEventListener("contextmenu", event => {
      event.preventDefault();
      menu.hidden = false;
      menu.style.left = Math.max(8, Math.min(event.clientX, window.innerWidth - menu.offsetWidth - 8)) + "px";
      menu.style.top = Math.max(8, Math.min(event.clientY, window.innerHeight - menu.offsetHeight - 8)) + "px";
    });
    document.addEventListener("click", event => {
      if (!menu.contains(event.target)) menu.hidden = true;
      if (packageDropdown && !packageDropdown.contains(event.target)) {
        packageMenu.hidden = true;
        packageTrigger?.setAttribute("aria-expanded", "false");
      }
      if (searchDropdown && !searchDropdown.contains(event.target)) {
        searchResults.hidden = true;
        searchInput.setAttribute("aria-expanded", "false");
      }
    });
    document.addEventListener("keydown", event => {
      if (event.key === "Escape") {
        menu.hidden = true;
        if (packageMenu) {
          packageMenu.hidden = true;
          packageTrigger?.setAttribute("aria-expanded", "false");
        }
        searchResults.hidden = true;
        if (document.activeElement !== searchInput) applySelection("");
      }
    });

    svg.addEventListener("wheel", event => {
      event.preventDefault();
      if (event.altKey) {
        const rect = svg.getBoundingClientRect();
        const scale = Math.min(rect.width / view.w, rect.height / view.h);
        const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
        view.x += delta / scale;
        applyView();
      } else {
        zoomAt(Math.exp(-event.deltaY * 0.002), event.clientX, event.clientY);
      }
    }, { passive: false });

    function isPrimitivePhpType(type) {
      const clean = (type || "").replace(/^\\?/, "").replace(/\\.\\.\\.$/, "").trim();
      return /^(?:bool|boolean|int|integer|float|double|string|array|object|callable|iterable|mixed|void|never|null|false|true|self|static|parent)$/.test(clean);
    }
    function shortenText(val, maxLen) {
      return val.length > maxLen ? val.slice(0, Math.max(1, maxLen - 3)) + "..." : val;
    }
    function svgSpan(cls, text) {
      const t = document.createElementNS("http://www.w3.org/2000/svg", "tspan");
      t.setAttribute("class", cls);
      t.textContent = text;
      return t;
    }

    const cardDetails = ${cardDetailsJson};

    function applyCardWidth(nodeEl, newWidth) {
      const clamped = Math.max(${minCardWidth}, Math.min(${maxCardWidth}, Math.round(newWidth)));
      const prevW = Number(nodeEl.dataset.w) || ${minCardWidth};
      const centerX = Number(nodeEl.dataset.x);
      const halfH = (Number(nodeEl.dataset.h) || 72) / 2;
      const yPos = Number(nodeEl.dataset.y) - halfH;
      nodeEl.dataset.w = String(clamped);
      nodeEl.setAttribute("transform", "translate(" + (centerX - clamped / 2) + "," + yPos + ")");

      const bg = nodeEl.querySelector("rect.card-bg");
      if (bg) bg.setAttribute("width", String(clamped));
      const handle = nodeEl.querySelector("rect.resize-handle");
      if (handle) handle.setAttribute("x", String(clamped - 10));
      const grip = nodeEl.querySelector("g.resize-grip");
      if (grip) {
        const halfHVal = Number(nodeEl.dataset.h) || 72;
        grip.setAttribute("transform", "translate(" + (clamped - 6) + "," + Math.max(24, halfHVal / 2 - 10) + ")");
      }
      const fitBtnEl = nodeEl.querySelector("g.card-fit-btn");
      if (fitBtnEl) {
        fitBtnEl.setAttribute("transform", "translate(" + (clamped - 28) + ", 10)");
      }
      for (const line of nodeEl.querySelectorAll("line.header-divider, line.method-divider")) {
        line.setAttribute("x2", String(clamped));
      }

      const details = cardDetails[nodeEl.dataset.id];
      if (!details) return;
      const maxChars = Math.max(38, Math.floor((clamped - 28) / 6.7));
      const titleEl = nodeEl.querySelector(".type-name");
      if (titleEl) titleEl.textContent = shortenText(details.name, Math.max(36, maxChars - 2));

      const fieldsGroup = nodeEl.querySelector(".fields-group");
      if (fieldsGroup) {
        fieldsGroup.innerHTML = "";
        details.fields.forEach((field, idx) => {
          const text = document.createElementNS("http://www.w3.org/2000/svg", "text");
          text.setAttribute("class", "field");
          text.setAttribute("x", "14");
          text.setAttribute("y", String(76 + idx * 22));
          const availType = Math.max(8, maxChars - (field.name.length + 2));
          const dName = shortenText(field.name, maxChars - 4);
          const dType = field.type ? shortenText(field.type, availType) : "";
          text.appendChild(svgSpan("vis", field.visibility + " "));
          text.appendChild(svgSpan("field-name", dName));
          if (dType) {
            text.appendChild(svgSpan("field-sep", ": "));
            text.appendChild(svgSpan(isPrimitivePhpType(field.type) ? "field-primitive" : "field-type", dType));
          }
          fieldsGroup.appendChild(text);
        });
      }

      const methodsGroup = nodeEl.querySelector(".methods-group");
      const methodsStartY = Number(nodeEl.dataset.methodsY) || 76;
      if (methodsGroup) {
        methodsGroup.innerHTML = "";
        details.methods.forEach((method, idx) => {
          const text = document.createElementNS("http://www.w3.org/2000/svg", "text");
          text.setAttribute("class", "field");
          text.setAttribute("x", "14");
          text.setAttribute("y", String(methodsStartY + idx * 22));
          const paramStr = method.parameters.map(p => (p.type ? (p.name ? p.type + " " + p.name : p.type) : p.name)).join(", ");
          const retSuffix = method.returnType ? ": " + method.returnType : "";
          const rawSig = method.name + "(" + paramStr + ")" + retSuffix;
          text.appendChild(svgSpan("vis", method.visibility + " "));
          if (rawSig.length <= maxChars) {
            text.appendChild(svgSpan("method-name", method.name));
            text.appendChild(svgSpan("field-sep", "("));
            method.parameters.forEach((p, pIdx) => {
              if (pIdx > 0) text.appendChild(svgSpan("field-sep", ", "));
              if (p.type) {
                text.appendChild(svgSpan(isPrimitivePhpType(p.type) ? "field-primitive" : "field-type", p.type));
                if (p.name) text.appendChild(svgSpan("field-name", " " + p.name));
              } else if (p.name) {
                text.appendChild(svgSpan("field-name", p.name));
              }
            });
            text.appendChild(svgSpan("field-sep", ")"));
            if (method.returnType) {
              text.appendChild(svgSpan("field-sep", ": "));
              text.appendChild(svgSpan(isPrimitivePhpType(method.returnType) ? "field-primitive" : "field-type", method.returnType));
            }
          } else {
            const compactParams = method.parameters.map(p => p.type || p.name).join(", ");
            const availParams = Math.max(3, maxChars - method.name.length - retSuffix.length - 2);
            const shownParams = compactParams.length > availParams ? shortenText(compactParams, availParams) : compactParams;
            text.appendChild(svgSpan("method-name", shortenText(method.name, Math.max(18, maxChars - 16))));
            text.appendChild(svgSpan("field-sep", "("));
            text.appendChild(svgSpan("field-type", shownParams));
            text.appendChild(svgSpan("field-sep", ")"));
            if (method.returnType) {
              text.appendChild(svgSpan("field-sep", ": "));
              text.appendChild(svgSpan(isPrimitivePhpType(method.returnType) ? "field-primitive" : "field-type", shortenText(method.returnType, 16)));
            }
          }
          methodsGroup.appendChild(text);
        });
      }
      return prevW !== clamped;
    }

    function computeIdealCardWidth(nodeEl) {
      const details = cardDetails[nodeEl.dataset.id];
      if (!details) return ${minCardWidth};
      let maxLen = details.name.length + 4;
      for (const f of details.fields) {
        maxLen = Math.max(maxLen, f.name.length + (f.type ? f.type.length + 2 : 0) + 2);
      }
      for (const m of details.methods) {
        const pStr = m.parameters.map(p => (p.type ? (p.name ? p.type + " " + p.name : p.type) : p.name)).join(", ");
        const rStr = m.returnType ? ": " + m.returnType : "";
        maxLen = Math.max(maxLen, m.name.length + pStr.length + rStr.length + 4);
      }
      return Math.max(${minCardWidth}, Math.min(${maxCardWidth}, Math.ceil(maxLen * 6.7 + 32)));
    }

    let resizingState = null;
    for (const handle of svg.querySelectorAll(".resize-handle")) {
      handle.addEventListener("pointerdown", event => {
        if (event.button !== 0) return;
        event.stopPropagation();
        event.preventDefault();
        const nodeEl = handle.closest(".node");
        if (!nodeEl) return;
        const rect = svg.getBoundingClientRect();
        const scale = Math.min(rect.width / view.w, rect.height / view.h);
        resizingState = {
          pointerId: event.pointerId,
          nodeEl,
          startX: event.clientX,
          startWidth: Number(nodeEl.dataset.w) || ${minCardWidth},
          scale: scale || 1,
        };
        nodeEl.classList.add("resizing");
        handle.setPointerCapture(event.pointerId);
      });
      handle.addEventListener("pointermove", event => {
        if (!resizingState || event.pointerId !== resizingState.pointerId) return;
        event.stopPropagation();
        const dx = (event.clientX - resizingState.startX) / resizingState.scale;
        applyCardWidth(resizingState.nodeEl, resizingState.startWidth + dx);
      });
      const finishResize = event => {
        if (!resizingState || event.pointerId !== resizingState.pointerId) return;
        event.stopPropagation();
        const { nodeEl } = resizingState;
        nodeEl.classList.remove("resizing");
        resizingState = null;
        vscode.postMessage({ type: "setNodeWidth", id: nodeEl.dataset.id, width: Number(nodeEl.dataset.w) });
      };
      handle.addEventListener("pointerup", finishResize);
      handle.addEventListener("pointercancel", finishResize);
      handle.addEventListener("dblclick", event => {
        event.stopPropagation();
        const nodeEl = handle.closest(".node");
        if (!nodeEl) return;
        const currentW = Number(nodeEl.dataset.w) || ${minCardWidth};
        const idealW = computeIdealCardWidth(nodeEl);
        const targetW = currentW >= idealW - 4 && currentW > ${minCardWidth} ? ${minCardWidth} : idealW;
        applyCardWidth(nodeEl, targetW);
        vscode.postMessage({ type: "setNodeWidth", id: nodeEl.dataset.id, width: targetW });
      });
    }

    for (const fitBtnEl of svg.querySelectorAll(".card-fit-btn")) {
      fitBtnEl.addEventListener("pointerdown", event => {
        event.stopPropagation();
      });
      fitBtnEl.addEventListener("click", event => {
        event.stopPropagation();
        const nodeEl = fitBtnEl.closest(".node");
        if (!nodeEl) return;
        const currentW = Number(nodeEl.dataset.w) || ${minCardWidth};
        const idealW = computeIdealCardWidth(nodeEl);
        const targetW = currentW >= idealW - 4 && currentW > ${minCardWidth} ? ${minCardWidth} : idealW;
        applyCardWidth(nodeEl, targetW);
        vscode.postMessage({ type: "setNodeWidth", id: nodeEl.dataset.id, width: targetW });
      });
    }

    for (const toggleEl of svg.querySelectorAll(".toggle-members")) {
      toggleEl.addEventListener("pointerdown", event => {
        event.stopPropagation();
      });
      toggleEl.addEventListener("click", event => {
        event.stopPropagation();
        if (toggleEl.dataset.id) {
          vscode.postMessage({ type: "toggleExpandMembers", id: toggleEl.dataset.id });
        }
      });
    }

    let activePointerId;
    let pointerDownTarget = null;
    let dragStartX = 0;
    let dragStartY = 0;
    let dragStartViewX = 0;
    let dragStartViewY = 0;
    let dragMoved = false;
    let horizontalOnlyDrag = false;

    svg.addEventListener("pointerdown", event => {
      if (event.button !== 0) return;
      event.preventDefault();
      activePointerId = event.pointerId;
      pointerDownTarget = event.target;
      dragStartX = event.clientX;
      dragStartY = event.clientY;
      dragStartViewX = view.x;
      dragStartViewY = view.y;
      dragMoved = false;
      horizontalOnlyDrag = event.altKey;
      svg.classList.add("panning");
      svg.setPointerCapture(event.pointerId);
    });

    svg.addEventListener("pointermove", event => {
      if (event.pointerId !== activePointerId) return;
      const dx = event.clientX - dragStartX;
      const dy = event.clientY - dragStartY;
      if (Math.abs(dx) > 4 || Math.abs(dy) > 4) {
        dragMoved = true;
      }
      const rect = svg.getBoundingClientRect();
      const scale = Math.min(rect.width / view.w, rect.height / view.h);
      if (!scale) return;
      view.x = dragStartViewX - dx / scale;
      if (!horizontalOnlyDrag) {
        view.y = dragStartViewY - dy / scale;
      }
      applyView();
    });

    function stopPanning(event) {
      if (event.pointerId !== activePointerId) return;
      activePointerId = undefined;
      svg.classList.remove("panning");
      if (!dragMoved) {
        const nodeEl = pointerDownTarget instanceof Element ? pointerDownTarget.closest(".node") : null;
        if (nodeEl) {
          if (event.ctrlKey || event.metaKey) {
            vscode.postMessage({
              type: "openFile",
              sourcePath: nodeEl.dataset.sourcePath,
              typeName: nodeEl.dataset.id,
            });
          } else {
            applySelection(selectedId === nodeEl.dataset.id ? "" : nodeEl.dataset.id);
          }
        } else {
          applySelection("");
        }
      }
    }
    svg.addEventListener("pointerup", stopPanning);
    svg.addEventListener("pointercancel", stopPanning);
    svg.addEventListener("lostpointercapture", stopPanning);

    svg.addEventListener("dblclick", event => {
      const nodeEl = event.target instanceof Element ? event.target.closest(".node") : null;
      if (nodeEl && nodeEl.dataset.sourcePath) {
        vscode.postMessage({
          type: "openFile",
          sourcePath: nodeEl.dataset.sourcePath,
          typeName: nodeEl.dataset.id,
        });
      }
    });
  </script>
</body>
</html>`;
}

function isPrimitivePhpType(type: string): boolean {
  const clean = type.replace(/^\?/, "").replace(/\.\.\.$/, "").trim();
  return /^(?:bool|boolean|int|integer|float|double|string|array|object|callable|iterable|mixed|void|never|null|false|true|self|static|parent)$/.test(clean);
}

function renderFieldRow(field: PhpType["fields"][number], y: number, maxContentLen: number): string {
  const prefix = `${field.name}: `;
  const availableTypeLen = Math.max(8, maxContentLen - prefix.length);
  const displayName = shorten(field.name, maxContentLen - 4);
  const displayType = field.type ? shorten(field.type, availableTypeLen) : "";
  const typeClass = isPrimitivePhpType(field.type) ? "field-primitive" : "field-type";
  const typePart = displayType
    ? `<tspan class="field-sep">: </tspan><tspan class="${typeClass}">${escapeHtml(displayType)}</tspan>`
    : "";
  return `<text class="field" x="14" y="${y}"><tspan class="vis">${escapeHtml(field.visibility)} </tspan><tspan class="field-name">${escapeHtml(displayName)}</tspan>${typePart}</text>`;
}

function renderMethodRow(method: PhpType["methods"][number], y: number, maxContentLen: number): string {
  const paramStr = method.parameters
    .map(p => (p.type ? (p.name ? `${p.type} ${p.name}` : p.type) : p.name))
    .join(", ");
  const retSuffix = method.returnType ? `: ${method.returnType}` : "";
  const rawSig = `${method.name}(${paramStr})${retSuffix}`;

  if (rawSig.length <= maxContentLen) {
    const paramParts = method.parameters.map((param, index) => {
      const sep = index > 0 ? `<tspan class="field-sep">, </tspan>` : "";
      if (param.type) {
        const pTypeClass = isPrimitivePhpType(param.type) ? "field-primitive" : "field-type";
        const pName = param.name ? `<tspan class="field-name"> ${escapeHtml(param.name)}</tspan>` : "";
        return `${sep}<tspan class="${pTypeClass}">${escapeHtml(param.type)}</tspan>${pName}`;
      }
      return param.name ? `${sep}<tspan class="field-name">${escapeHtml(param.name)}</tspan>` : "";
    }).join("");
    const retClass = isPrimitivePhpType(method.returnType) ? "field-primitive" : "field-type";
    const retPart = method.returnType
      ? `<tspan class="field-sep">: </tspan><tspan class="${retClass}">${escapeHtml(method.returnType)}</tspan>`
      : "";
    return `<text class="field" x="14" y="${y}"><tspan class="vis">${escapeHtml(method.visibility)} </tspan><tspan class="method-name">${escapeHtml(method.name)}</tspan><tspan class="field-sep">(</tspan>${paramParts}<tspan class="field-sep">)</tspan>${retPart}</text>`;
  }

  const compactParams = method.parameters.map(p => p.type || p.name).join(", ");
  const availableParams = Math.max(3, maxContentLen - method.name.length - retSuffix.length - 2);
  const shownParams = compactParams.length > availableParams ? shorten(compactParams, availableParams) : compactParams;
  const retClass = isPrimitivePhpType(method.returnType) ? "field-primitive" : "field-type";
  const retPart = method.returnType
    ? `<tspan class="field-sep">: </tspan><tspan class="${retClass}">${escapeHtml(shorten(method.returnType, 16))}</tspan>`
    : "";
  return `<text class="field" x="14" y="${y}"><tspan class="vis">${escapeHtml(method.visibility)} </tspan><tspan class="method-name">${escapeHtml(shorten(method.name, Math.max(18, maxContentLen - 16)))}</tspan><tspan class="field-sep">(</tspan><tspan class="field-type">${escapeHtml(shownParams)}</tspan><tspan class="field-sep">)</tspan>${retPart}</text>`;
}

function buildSmoothPath(points: Array<{ x: number; y: number }>): string {
  if (points.length === 2) {
    return `M${points[0].x},${points[0].y} L${points[1].x},${points[1].y}`;
  }
  const commands = [`M${points[0].x},${points[0].y}`];
  for (let i = 1; i < points.length - 1; i++) {
    const midX = (points[i].x + points[i + 1].x) / 2;
    const midY = (points[i].y + points[i + 1].y) / 2;
    commands.push(`Q${points[i].x},${points[i].y} ${midX},${midY}`);
  }
  const last = points[points.length - 1];
  commands.push(`L${last.x},${last.y}`);
  return commands.join(" ");
}

function formatEdgeLabel(kind: AggregatedRelationship["kind"], labels: string[]): string {
  if (kind === "dependency") {
    return "uses";
  }
  if (kind === "trait") {
    return "uses trait";
  }
  if (kind !== "association") {
    return kind;
  }
  if (labels.length === 0) {
    return "association";
  }
  if (labels.length === 1) {
    return labels[0];
  }
  if (labels.length === 2) {
    return `${labels[0]}, ${labels[1]}`;
  }
  return `${labels[0]}, ${labels[1]} (+${labels.length - 2})`;
}

function isRelayoutMessage(message: unknown): message is { type: "relayout" } {
  return typeof message === "object"
    && message !== null
    && "type" in message
    && message.type === "relayout";
}

function isRefreshMessage(message: unknown): message is { type: "refresh" } {
  return typeof message === "object"
    && message !== null
    && "type" in message
    && message.type === "refresh";
}

function isCopyMermaidMessage(message: unknown): message is { type: "copyMermaid" } {
  return typeof message === "object"
    && message !== null
    && "type" in message
    && message.type === "copyMermaid";
}

function isExportSvgMessage(message: unknown): message is { type: "exportSvg"; svg: string } {
  return typeof message === "object"
    && message !== null
    && "type" in message
    && message.type === "exportSvg"
    && "svg" in message
    && typeof message.svg === "string";
}

function isSetOptionsMessage(
  message: unknown,
): message is { type: "setOptions" } & Partial<DiagramFilterOptions> {
  return typeof message === "object"
    && message !== null
    && "type" in message
    && message.type === "setOptions";
}

function isOpenFileMessage(
  message: unknown,
): message is { type: "openFile"; sourcePath: string; typeName?: string } {
  return typeof message === "object"
    && message !== null
    && "type" in message
    && message.type === "openFile"
    && "sourcePath" in message
    && typeof message.sourcePath === "string";
}

function isSetNodeWidthMessage(
  message: unknown,
): message is { type: "setNodeWidth"; id: string; width: number } {
  return typeof message === "object"
    && message !== null
    && "type" in message
    && message.type === "setNodeWidth"
    && "id" in message
    && typeof message.id === "string"
    && "width" in message
    && typeof message.width === "number";
}

function isToggleExpandMembersMessage(
  message: unknown,
): message is { type: "toggleExpandMembers"; id: string } {
  return typeof message === "object"
    && message !== null
    && "type" in message
    && message.type === "toggleExpandMembers"
    && "id" in message
    && typeof message.id === "string";
}

function nextLayoutDirection(direction: LayoutDirection): LayoutDirection {
  const index = layoutDirections.indexOf(direction);
  return layoutDirections[(index + 1) % layoutDirections.length];
}

function shorten(value: string, maximumLength: number): string {
  return value.length > maximumLength ? `${value.slice(0, maximumLength - 3)}...` : value;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, character => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "\"": "&quot;",
    "'": "&#39;",
  })[character]!);
}
