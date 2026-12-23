import type {
  IntelligenceQueryParams,
  IntelligenceQueryResult,
  SymbolInfo,
} from '@agentic-ide/contracts';
import { SymbolIndex, type FileIndex, type ProjectIntelligence } from './symbol-index';

/**
 * Project intelligence backed by an AST-based, incremental symbol index.
 *
 * The indexer understands classes, functions, methods, interfaces, types,
 * variables, imports, exports, file dependencies, tests, and architectural
 * boundaries. Indexing is incremental: only changed or new files are
 * re-parsed, and deleted files are removed.
 */
export class Intelligence {
  private readonly index = new SymbolIndex();

  /**
   * Index (or incrementally re-index) a project root. Returns the number of
   * files currently in the index.
   */
  indexProject(projectRoot: string): number {
    const intel = this.index.index(projectRoot);
    return intel.files.size;
  }

  /** Re-index a single changed file. Returns the updated file index or null. */
  reindexFile(relPath: string, projectRoot: string): FileIndex | null {
    return this.index.reindexFile(relPath, projectRoot);
  }

  query(params: IntelligenceQueryParams, projectRoot: string): IntelligenceQueryResult {
    return this.index.query(params, projectRoot);
  }

  /** Full project intelligence snapshot (structure, dependencies, boundaries). */
  snapshot(projectRoot: string): ProjectIntelligence {
    return this.index.snapshot(projectRoot);
  }

  /** Files that reference a given symbol name across the project. */
  findSymbolUsages(symbolName: string, projectRoot: string): SymbolInfo[] {
    return this.index.findSymbolUsages(symbolName, projectRoot);
  }

  /** Files that import/depend on the given file (relative to project root). */
  dependentsOf(relPath: string): string[] {
    return this.index.dependentsOf(relPath);
  }

  /** Files that the given file imports/depends on. */
  dependenciesOf(relPath: string): string[] {
    return this.index.dependenciesOf(relPath);
  }
}
