# Changelog

All notable changes to the **PHP Graph** extension will be documented in this file.

## [1.0.0] - 2026-12-02

### Added
- **On-Demand `vendor/` Resolution (Composer PSR-4 & Classmap)**: Resolves referenced external `extends`, `implements`, and `use Trait` targets from `vendor/composer/autoload_psr4.php` and `autoload_classmap.php` without scanning all of `vendor/`, complete with an **External** filter toggle and source navigation into `vendor/`.
- **Expandable Card Members**: Click `▾ Show N more...` / `▲ Show less` on any card to display all properties and methods with automatic layout adjustment.
- **Diagnostics Output Channel**: Logs skipped/unparseable files with a **Show Details** action on warnings.

- **PHP Type Support**: Parses `class`, `interface`, `trait`, and `enum` declarations (PHP 8+), including typed properties, enum cases, and constructor property promotion.
- **UML Signatures & Syntax Coloring**: Displays property and method signatures with visibility (`+`, `-`, `#`) and syntax highlighting adapted to the active VS Code theme.
- **Relationships**: Resolves `extends`, `implements`, `use` (traits), property `association` (including union/intersection/nullable types and grouped `use` aliases), and optional method/constructor `dependency` edges.
- **Namespace Clustering & Edge Aggregation**: Groups types by namespace and merges parallel associations between the same two types.
- **Interactive Controls & Focus Mode**:
  - Custom searchable **Find type** dropdown and **Namespace** filter dropdown.
  - Pill toggles for **Methods**, **Associations**, **Dependencies**, **Hide isolated**, and **Namespaces**.
  - Click any card to highlight it in orange and connected relationships in blue; double-click to open the `.php` file at the declaration.
  - Resizable cards (`↔` button or drag right edge) to inspect long method signatures.
- **Workflow & Export**: Reusable panels, manual **Refresh** + auto-refresh on `.php` save, **Mermaid** copy, and standalone **SVG** export.
