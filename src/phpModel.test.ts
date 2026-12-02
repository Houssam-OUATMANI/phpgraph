import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadReferencedVendorSources,
  parseComposerAutoloadPsr4,
  parseComposerClassmap,
} from "./composerAutoload.ts";
import {
  aggregateRelationships,
  analyzePhpSources,
  filterPhpModel,
  focusPhpModel,
  toMermaidDiagram,
} from "./phpModel.ts";

describe("analyzePhpSources", () => {
  test("finds inheritance, implementations, traits, enums, promoted properties, and associations", () => {
    const model = analyzePhpSources([
      {
        path: "OrderService.php",
        content: `<?php
namespace App\\Service;
use App\\Domain\\{Order, User as Account};
use App\\Contracts\\Runnable;
use App\\Traits\\Loggable;

class OrderService extends BaseService implements Runnable {
    use Loggable;
    private Order $primary;
    protected ?Account $owner = null;
    public function __construct(private Repo $repo, int $limit = 10) {}
    public function process(Order|Account $target): void {}
}`,
      },
      {
        path: "BaseService.php",
        content: `<?php
namespace App\\Service;
abstract class BaseService {}`,
      },
      {
        path: "Domain.php",
        content: `<?php
namespace App\\Domain;
class Order {}
class User {}
enum Status: string { case OPEN = 'open'; }`,
      },
      {
        path: "Contracts.php",
        content: `<?php
namespace App\\Contracts;
interface Runnable { public function run(): void; }`,
      },
      {
        path: "Traits.php",
        content: `<?php
namespace App\\Traits;
trait Loggable { public function log(string $msg): void {} }`,
      },
      {
        path: "Repo.php",
        content: `<?php
namespace App\\Service;
use App\\Domain\\Order;
interface Repo { public function find(int $id): ?Order; }`,
      },
    ]);

    expect(model.failedFiles).toEqual([]);
    expect(model.types.map(t => [t.qualifiedName, t.kind])).toEqual([
      ["App\\Contracts\\Runnable", "interface"],
      ["App\\Domain\\Order", "class"],
      ["App\\Domain\\Status", "enum"],
      ["App\\Domain\\User", "class"],
      ["App\\Service\\BaseService", "class"],
      ["App\\Service\\OrderService", "class"],
      ["App\\Service\\Repo", "interface"],
      ["App\\Traits\\Loggable", "trait"],
    ]);

    expect(model.relationships).toEqual(expect.arrayContaining([
      { source: "App\\Service\\OrderService", target: "App\\Service\\BaseService", kind: "extends" },
      { source: "App\\Service\\OrderService", target: "App\\Contracts\\Runnable", kind: "implements" },
      { source: "App\\Service\\OrderService", target: "App\\Traits\\Loggable", kind: "trait" },
      { source: "App\\Service\\OrderService", target: "App\\Domain\\Order", kind: "association", label: "$primary" },
      { source: "App\\Service\\OrderService", target: "App\\Domain\\User", kind: "association", label: "$owner" },
      { source: "App\\Service\\OrderService", target: "App\\Service\\Repo", kind: "association", label: "$repo" },
      { source: "App\\Service\\OrderService", target: "App\\Domain\\Order", kind: "dependency" },
      { source: "App\\Service\\OrderService", target: "App\\Domain\\User", kind: "dependency" },
      { source: "App\\Service\\Repo", target: "App\\Domain\\Order", kind: "dependency" },
    ]));

    const service = model.types.find(t => t.id === "App\\Service\\OrderService")!;
    expect(service.fields.map(f => `${f.visibility}${f.name}:${f.type}`)).toEqual([
      "-$primary:Order",
      "#$owner:?Account",
      "-$repo:Repo",
    ]);

    const focused = focusPhpModel(model, "OrderService.php");
    expect(focused.types.map(t => t.id)).not.toContain("App\\Domain\\Status");
  });

  test("keeps successfully parsed files when another file has syntax errors", () => {
    const model = analyzePhpSources([
      { path: "Broken.php", content: "<?php class Broken {" },
      { path: "Valid.php", content: "<?php namespace Ok; class Valid {}" },
    ]);

    expect(model.types.map(t => t.qualifiedName)).toEqual(["Ok\\Valid"]);
    expect(model.failedFiles).toEqual(["Broken.php"]);
    expect(model.parsedFiles).toBe(1);
  });

  test("aggregates parallel associations, filters by namespace, and generates Mermaid", () => {
    const model = analyzePhpSources([
      {
        path: "Service.php",
        content: `<?php
namespace App;
use Domain\\Order;
class Service {
  private Order $primary;
  private Order $secondary;
  public function handle(Order $o): void {}
}`,
      },
      {
        path: "Order.php",
        content: "<?php namespace Domain; class Order {}",
      },
      {
        path: "Orphan.php",
        content: "<?php namespace Util; class Orphan {}",
      },
    ]);

    const aggregated = aggregateRelationships(model.relationships);
    expect(aggregated).toEqual(expect.arrayContaining([
      { source: "App\\Service", target: "Domain\\Order", kind: "association", labels: ["$primary", "$secondary"] },
      { source: "App\\Service", target: "Domain\\Order", kind: "dependency", labels: [] },
    ]));

    const filtered = filterPhpModel(model, {
      showAssociations: true,
      showDependencies: false,
      hideIsolated: true,
      selectedNamespace: "App",
    });
    expect(filtered.types.map(t => t.qualifiedName)).toEqual(["App\\Service", "Domain\\Order"]);

    const mermaid = toMermaidDiagram(filtered.types, aggregateRelationships(filtered.relationships));
    expect(mermaid).toContain("classDiagram");
    expect(mermaid).toContain("App_Service --> Domain_Order : $primary, $secondary");
    expect(mermaid).toContain("+handle(Order $o) void");
  });

  test("parses PHP 8.2-8.4 Symfony constructs (readonly class, typed constants, DNF types, property hooks, asymmetric visibility)", () => {
    const model = analyzePhpSources([
      {
        path: "ModernController.php",
        content: `<?php
namespace App\\Controller;
use App\\Service\\OrderService;

#[Route('/orders')]
readonly class ModernController {
    public const string VERSION = '1.0';
    public private(set) string $label = 'ok';
    public string $computed { get => $this->label; }

    public function __construct(
        #[Autowire] private OrderService $orders,
    ) {}

    public function handle((OrderService&Countable)|null $target): void {
        $fn = $this->handle(...);
        $x = new OrderService()->process();
    }
}`,
      },
      {
        path: "OrderService.php",
        content: "<?php namespace App\\Service; class OrderService { public function process(): void {} }",
      },
    ]);

    expect(model.failedFiles).toEqual([]);
    expect(model.types.map(t => t.qualifiedName)).toEqual([
      "App\\Controller\\ModernController",
      "App\\Service\\OrderService",
    ]);
    expect(model.relationships).toEqual(expect.arrayContaining([
      { source: "App\\Controller\\ModernController", target: "App\\Service\\OrderService", kind: "association", label: "$orders" },
      { source: "App\\Controller\\ModernController", target: "App\\Service\\OrderService", kind: "dependency" },
    ]));
  });

  test("resolves external/vendor extends & implements stubs and case-insensitive local types", () => {
    const model = analyzePhpSources([
      {
        path: "UserController.php",
        content: `<?php
namespace App\\Controller;
use Symfony\\Bundle\\FrameworkBundle\\Controller\\AbstractController;
use App\\Entity\\User;

class UserController extends AbstractController implements \\JsonSerializable {
    private user $owner;
}`,
      },
      {
        path: "User.php",
        content: "<?php namespace App\\Entity; class User {}",
      },
    ]);

    expect(model.relationships).toEqual(expect.arrayContaining([
      { source: "App\\Controller\\UserController", target: "Symfony\\Bundle\\FrameworkBundle\\Controller\\AbstractController", kind: "extends" },
      { source: "App\\Controller\\UserController", target: "JsonSerializable", kind: "implements" },
      { source: "App\\Controller\\UserController", target: "App\\Entity\\User", kind: "association", label: "$owner" },
    ]));

    const withoutExternal = filterPhpModel(model, {
      showAssociations: true,
      showDependencies: false,
      showExternal: false,
      hideIsolated: false,
      selectedNamespace: "",
    });
    expect(withoutExternal.types.some(t => t.isExternal)).toBe(false);
    expect(withoutExternal.relationships.some(r => r.kind === "extends" || r.kind === "implements")).toBe(false);
  });

  test("resolves referenced vendor files on-demand via Composer PSR-4 and classmap", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "phpgraph-composer-"));
    try {
      const vendorDir = join(tempRoot, "vendor");
      const composerDir = join(vendorDir, "composer");
      const sfDir = join(vendorDir, "symfony", "framework-bundle", "Controller");
      mkdirSync(composerDir, { recursive: true });
      mkdirSync(sfDir, { recursive: true });

      const abstractCtrlPath = join(sfDir, "AbstractController.php");
      writeFileSync(
        abstractCtrlPath,
        "<?php\nnamespace Symfony\\Bundle\\FrameworkBundle\\Controller;\nabstract class AbstractController { public function json(): void {} }",
      );

      const psr4Php = `<?php
$vendorDir = dirname(__DIR__);
$baseDir = dirname($vendorDir);
return array(
    'Symfony\\\\Bundle\\\\FrameworkBundle\\\\' => array($vendorDir . '/symfony/framework-bundle'),
);`;
      writeFileSync(join(composerDir, "autoload_psr4.php"), psr4Php);

      const parsedPsr4 = parseComposerAutoloadPsr4(psr4Php, vendorDir, tempRoot);
      expect(parsedPsr4.get("Symfony\\Bundle\\FrameworkBundle\\")).toEqual([
        join(vendorDir, "symfony", "framework-bundle"),
      ]);

      const classmap = parseComposerClassmap(
        "return array('App\\\\Kernel' => $baseDir . '/src/Kernel.php');",
        vendorDir,
        tempRoot,
      );
      expect(classmap.get("App\\Kernel")).toBe(join(tempRoot, "src", "Kernel.php"));

      const localFile = join(tempRoot, "src", "HomeController.php");
      const initial = analyzePhpSources([
        {
          path: localFile,
          content: "<?php\nnamespace App\\Controller;\nuse Symfony\\Bundle\\FrameworkBundle\\Controller\\AbstractController;\nclass HomeController extends AbstractController {}",
        },
      ]);

      const vendorSources = await loadReferencedVendorSources(initial, tempRoot, new Set([localFile]));
      expect(vendorSources.map(s => s.path)).toEqual([abstractCtrlPath]);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
