import {
  createSourceFile,
  ScriptTarget,
  SyntaxKind,
  type SourceFile,
  type Node,
  type ImportDeclaration,
  type ExportDeclaration,
  type VariableDeclaration,
  type FunctionDeclaration,
  type ClassDeclaration,
  type InterfaceDeclaration,
  type TypeAliasDeclaration,
  type MethodDeclaration,
  type ImportClause,
  type NamedImports,
  type StringLiteral,
} from 'typescript';
import {
  readFileSync,
  readdirSync,
  statSync,
  type Dirent,
} from 'node:fs';
import path from 'node:path';
import type {
  SymbolInfo,
  IntelligenceQueryParams,
  IntelligenceQueryResult,
} from '@agentic-ide/contracts';

const MAX_FILE_BYTES = 512 * 1024;
const EXCLUDED_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.next',
  'out',
  '.venv',
  'target',
]);
const EXCLUDED_FILES = new Set([
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lockb',
]);

const INDEXABLE_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.py',
  '.go',
  '.rs',
  '.java',
  '.rb',
]);

export interface FileDependency {
  from: string;
  to: string;
  kind: 'import' | 'export' | 're-export';
}

export interface FileIndex {
  path: string;
  language: string;
  symbols: SymbolInfo[];
  imports: string[];
  exports: string[];
  isTest: boolean;
  size: number;
  mtimeMs: number;
}

export type FileRole =
  | 'source'
  | 'test'
  | 'config'
  | 'entry'
  | 'library'
  | 'unknown';

export interface ArchitecturalBoundary {
  name: string;
  prefix: string;
  fileCount: number;
  roles: Record<FileRole, number>;
}

export interface ProjectIntelligence {
  projectRoot: string;
  files: Map<string, FileIndex>;
  dependencies: FileDependency[];
  roles: Map<string, FileRole>;
  boundaries: ArchitecturalBoundary[];
  indexedAt: string;
}

interface FileIndexCache {
  path: string;
  mtimeMs: number;
  contentHash: string;
  index: FileIndex;
}

function posInfo(sourceFile: SourceFile, node: Node): {
  line: number;
  column: number;
} {
  const { line, character } = sourceFile.getLineAndCharacterOfPosition(
    node.getStart(sourceFile),
  );
  return { line: line + 1, column: character + 1 };
}

function symbolId(relPath: string, sourceFile: SourceFile, node: Node, name: string): string {
  const { line, column } = posInfo(sourceFile, node);
  return `${relPath}:${line}:${column}:${name}`;
}

/**
 * AST-based project intelligence indexer.
 *
 * Uses the TypeScript compiler API to parse TypeScript/JavaScript files into
 * ASTs and extract symbols, imports, exports, and file relationships. Falls
 * back to line-based heuristics for non-TS/JS languages.
 *
 * Indexing is incremental: each file's mtime and content hash are stored, and
 * only files that changed (or are new) are re-indexed. Files that no longer
 * exist are removed from the index.
 *
 * The index is deterministic: given the same set of files it always produces
 * the same output, regardless of walk order.
 */
export class SymbolIndex {
  private readonly files = new Map<string, FileIndex>();
  private readonly dependencies = new Map<string, Set<FileDependency>>(); // from -> deps
  private readonly roles = new Map<string, FileRole>();
  private readonly contentHashes = new Map<string, string>(); // path -> hash
  private readonly mtimes = new Map<string, number>(); // path -> mtimeMs
  private indexedAt = '';

  /** Index (or re-index incrementally) a project root. */
  index(projectRoot: string): ProjectIntelligence {
    const filesOnDisk = this.collectFiles(projectRoot);

    // Remove files that no longer exist on disk.
    for (const relPath of this.files.keys()) {
      if (!filesOnDisk.has(relPath)) {
        this.files.delete(relPath);
        this.dependencies.delete(relPath);
        this.roles.delete(relPath);
        this.contentHashes.delete(relPath);
        this.mtimes.delete(relPath);
      }
    }

    // Re-index new or changed files.
    for (const relPath of [...filesOnDisk].sort()) {
      const full = path.join(projectRoot, relPath);
      let stat;
      try {
        stat = statSync(full);
      } catch {
        continue;
      }
      const cachedMtime = this.mtimes.get(relPath);
      if (cachedMtime !== undefined && cachedMtime === stat.mtimeMs) {
        continue;
      }
      const contentHash = this.hashFile(full);
      const cachedHash = this.contentHashes.get(relPath);
      if (cachedHash !== undefined && cachedHash === contentHash) {
        this.mtimes.set(relPath, stat.mtimeMs);
        continue;
      }

      const fileIndex = this.indexFile(relPath, full, projectRoot, stat);
      this.files.set(relPath, fileIndex);
      this.contentHashes.set(relPath, contentHash);
      this.mtimes.set(relPath, stat.mtimeMs);
    }

    // Rebuild dependency map and roles.
    this.dependencies.clear();
    this.roles.clear();
    for (const [relPath, fileIndex] of this.files) {
      const deps = new Set<FileDependency>();
      for (const specifier of fileIndex.imports) {
        const target = this.resolveImport(specifier, relPath, projectRoot);
        if (target && this.files.has(target)) {
          deps.add({ from: relPath, to: target, kind: 'import' });
        }
      }
      this.dependencies.set(relPath, deps);
      this.roles.set(relPath, this.classifyRole(relPath, fileIndex));
    }

    this.indexedAt = new Date().toISOString();
    return this.snapshot(projectRoot);
  }

  /** Re-index a single file (used when a file changes during editing). */
  reindexFile(relPath: string, projectRoot: string): FileIndex | null {
    const full = path.join(projectRoot, relPath);
    let stat;
    try {
      stat = statSync(full);
    } catch {
      this.files.delete(relPath);
      this.dependencies.delete(relPath);
      this.roles.delete(relPath);
      this.contentHashes.delete(relPath);
      this.mtimes.delete(relPath);
      return null;
    }
    const contentHash = this.hashFile(full);
    this.contentHashes.set(relPath, contentHash);
    this.mtimes.set(relPath, stat.mtimeMs);
    const fileIndex = this.indexFile(relPath, full, projectRoot, stat);
    this.files.set(relPath, fileIndex);
    return fileIndex;
  }

  query(params: IntelligenceQueryParams, projectRoot: string): IntelligenceQueryResult {
    if (this.files.size === 0) {
      this.index(projectRoot);
    }
    const q = params.query.toLowerCase();
    let results: SymbolInfo[] = [];
    for (const fileIndex of this.files.values()) {
      for (const symbol of fileIndex.symbols) {
        if (
          symbol.name.toLowerCase().includes(q) ||
          symbol.path.toLowerCase().includes(q) ||
          (symbol.signature ?? '').toLowerCase().includes(q)
        ) {
          results.push({ ...symbol, projectId: params.projectId });
        }
      }
    }
    results.sort((a, b) => {
      const aExact = a.name.toLowerCase() === q ? 0 : 1;
      const bExact = b.name.toLowerCase() === q ? 0 : 1;
      if (aExact !== bExact) return aExact - bExact;
      return a.path.localeCompare(b.path) || (a.line ?? 0) - (b.line ?? 0);
    });
    if (params.limit) results = results.slice(0, params.limit);
    return { symbols: results };
  }

  snapshot(projectRoot: string): ProjectIntelligence {
    return {
      projectRoot,
      files: new Map(this.files),
      dependencies: [...this.dependencies.values()].flatMap((deps) => [...deps]),
      roles: new Map(this.roles),
      boundaries: this.computeBoundaries(),
      indexedAt: this.indexedAt,
    };
  }

  findSymbolUsages(symbolName: string, projectRoot: string): SymbolInfo[] {
    if (this.files.size === 0) {
      this.index(projectRoot);
    }
    const results: SymbolInfo[] = [];
    for (const fileIndex of this.files.values()) {
      for (const symbol of fileIndex.symbols) {
        if (symbol.name === symbolName) {
          results.push({ ...symbol, projectId: '' });
        }
      }
    }
    return results.sort((a, b) =>
      a.path.localeCompare(b.path) || (a.line ?? 0) - (b.line ?? 0),
    );
  }

  dependentsOf(relPath: string): string[] {
    const result: string[] = [];
    for (const [from, deps] of this.dependencies) {
      for (const dep of deps) {
        if (dep.to === relPath) result.push(from);
      }
    }
    return result.sort();
  }

  dependenciesOf(relPath: string): string[] {
    const deps = this.dependencies.get(relPath);
    if (!deps) return [];
    return [...deps].map((d) => d.to).sort();
  }

  // ---------------------------------------------------------------- private

  private collectFiles(projectRoot: string): Set<string> {
    const result = new Set<string>();
    const walk = (dir: string): void => {
      let entries: Dirent[];
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (EXCLUDED_DIRS.has(entry.name)) continue;
          walk(full);
        } else if (entry.isFile()) {
          if (EXCLUDED_FILES.has(entry.name)) continue;
          const ext = path.extname(entry.name);
          if (!INDEXABLE_EXTENSIONS.has(ext)) continue;
          try {
            const info = statSync(full);
            if (info.size > MAX_FILE_BYTES) continue;
          } catch {
            continue;
          }
          result.add(path.relative(projectRoot, full));
        }
      }
    };
    walk(projectRoot);
    return result;
  }

  private indexFile(
    relPath: string,
    fullPath: string,
    projectRoot: string,
    stat: { mtimeMs: number; size: number },
  ): FileIndex {
    const ext = path.extname(relPath);
    const language = this.languageForExt(ext);
    let symbols: SymbolInfo[] = [];
    let imports: string[] = [];
    let exports: string[] = [];

    try {
      const content = readFileSync(fullPath, 'utf8');
      if (language === 'typescript' || language === 'javascript') {
        const parsed = this.parseTS(content, fullPath, relPath, projectRoot);
        symbols = parsed.symbols;
        imports = parsed.imports;
        exports = parsed.exports;
      } else {
        symbols = this.extractSymbolsFallback(content, relPath, projectRoot);
      }
    } catch {
      // Fall back to empty index for unreadable/parse-failing files.
    }

    return {
      path: relPath,
      language,
      symbols,
      imports,
      exports,
      isTest: this.isTestFile(relPath),
      size: stat.size,
      mtimeMs: stat.mtimeMs,
    };
  }

  private parseTS(
    content: string,
    fullPath: string,
    relPath: string,
    projectRoot: string,
  ): {
    symbols: SymbolInfo[];
    imports: string[];
    exports: string[];
  } {
    const sourceFile = createSourceFile(
      fullPath,
      content,
      ScriptTarget.Latest,
      true,
    );

    const symbols: SymbolInfo[] = [];
    const imports: string[] = [];
    const exports: string[] = [];

    const visit = (node: Node): void => {
      switch (node.kind) {
        case SyntaxKind.ImportDeclaration: {
          const imp = node as ImportDeclaration;
          const clause = imp.importClause as ImportClause | undefined;
          if (clause) {
            const namedBindings = clause.namedBindings;
            if (
              namedBindings &&
              namedBindings.kind === SyntaxKind.NamedImports
            ) {
              const ni = namedBindings as NamedImports;
              for (const el of ni.elements) {
                const name = el.propertyName?.text ?? (el.name as { text?: string }).text ?? 'default';
                symbols.push({
                  id: symbolId(relPath, sourceFile, node, name),
                  projectId: '',
                  path: relPath,
                  ...posInfo(sourceFile, node),
                  name,
                  kind: 'import',
                  signature: node.getText(sourceFile).slice(0, 200),
                });
              }
            }
            if (clause.name) {
              symbols.push({
                id: symbolId(relPath, sourceFile, node, clause.name.text),
                projectId: '',
                path: relPath,
                ...posInfo(sourceFile, node),
                name: clause.name.text,
                kind: 'import',
                signature: node.getText(sourceFile).slice(0, 200),
              });
            }
          }
          const moduleSpecifier = imp.moduleSpecifier;
          if (moduleSpecifier.kind === SyntaxKind.StringLiteral) {
            imports.push((moduleSpecifier as StringLiteral).text);
          }
          break;
        }
        case SyntaxKind.ExportDeclaration: {
          const exp = node as ExportDeclaration;
          if (exp.exportClause) {
            const ec = exp.exportClause;
            if (ec.kind === SyntaxKind.NamedExports) {
              for (const el of ec.elements) {
                exports.push(el.name.text);
              }
            } else if (ec.kind === SyntaxKind.NamespaceExport) {
              exports.push(`* as ${ec.name.text}`);
            }
          }
          if (
            exp.moduleSpecifier &&
            exp.moduleSpecifier.kind === SyntaxKind.StringLiteral
          ) {
            exports.push(`* from ${(exp.moduleSpecifier as StringLiteral).text}`);
          }
          break;
        }
        case SyntaxKind.ClassDeclaration: {
          const cls = node as ClassDeclaration;
          const name = cls.name?.text ?? 'AnonymousClass';
          symbols.push({
            id: symbolId(relPath, sourceFile, node, name),
            projectId: '',
            path: relPath,
            ...posInfo(sourceFile, node),
            name,
            kind: 'class',
            signature: node.getText(sourceFile).slice(0, 200),
          });
          break;
        }
        case SyntaxKind.FunctionDeclaration: {
          const fn = node as FunctionDeclaration;
          const name = fn.name?.text ?? 'AnonymousFunction';
          symbols.push({
            id: symbolId(relPath, sourceFile, node, name),
            projectId: '',
            path: relPath,
            ...posInfo(sourceFile, node),
            name,
            kind: 'function',
            signature: node.getText(sourceFile).slice(0, 200),
          });
          break;
        }
        case SyntaxKind.MethodDeclaration: {
          const method = node as MethodDeclaration;
          const name = (method.name as { text?: string })?.text ?? 'AnonymousMethod';
          symbols.push({
            id: symbolId(relPath, sourceFile, node, name),
            projectId: '',
            path: relPath,
            ...posInfo(sourceFile, node),
            name,
            kind: 'method' as SymbolInfo['kind'],
            signature: node.getText(sourceFile).slice(0, 200),
          });
          break;
        }
        case SyntaxKind.InterfaceDeclaration: {
          const iface = node as InterfaceDeclaration;
          symbols.push({
            id: symbolId(relPath, sourceFile, node, iface.name.text),
            projectId: '',
            path: relPath,
            ...posInfo(sourceFile, node),
            name: iface.name.text,
            kind: 'interface',
            signature: node.getText(sourceFile).slice(0, 200),
          });
          break;
        }
        case SyntaxKind.TypeAliasDeclaration: {
          const alias = node as TypeAliasDeclaration;
          symbols.push({
            id: symbolId(relPath, sourceFile, node, alias.name.text),
            projectId: '',
            path: relPath,
            ...posInfo(sourceFile, node),
            name: alias.name.text,
            kind: 'type',
            signature: node.getText(sourceFile).slice(0, 200),
          });
          break;
        }
        case SyntaxKind.VariableDeclaration: {
          const vd = node as VariableDeclaration;
          const name = (vd.name as { text?: string }).text ?? 'AnonymousVar';
          symbols.push({
            id: symbolId(relPath, sourceFile, node, name),
            projectId: '',
            path: relPath,
            ...posInfo(sourceFile, node),
            name,
            kind: 'variable',
            signature: node.getText(sourceFile).slice(0, 200),
          });
          break;
        }
      }
      node.forEachChild((child) => visit(child));
    };
    visit(sourceFile);

    return { symbols, imports, exports };
  }

  private extractSymbolsFallback(
    content: string,
    relPath: string,
    projectRoot: string,
  ): SymbolInfo[] {
    const symbols: SymbolInfo[] = [];
    const lines = content.split('\n');
    const declRe =
      /^(?:export\s+)?(?:async\s+)?(?:function\s+(\w+)|class\s+(\w+)|interface\s+(\w+)|type\s+(\w+)|const\s+(\w+)\s*=|let\s+(\w+)\s*=|var\s+(\w+)\s*=|import\s+(?:(\w+)| \{[^}]*\})\s+from)/;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line) continue;
      const m = line.match(declRe);
      if (!m) continue;
      const name =
        m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5] ?? m[6] ?? m[7] ?? m[8];
      if (!name) continue;
      let kind: SymbolInfo['kind'] = 'variable';
      if (m[2]) kind = 'class';
      else if (m[3]) kind = 'interface';
      else if (m[1]) kind = 'function';
      else if (m[4]) kind = 'type';
      else if (m[8]) kind = 'import';
      const nameIndex = line.indexOf(name);
      symbols.push({
        id: `${relPath}:${i + 1}:${name}`,
        projectId: '',
        path: relPath,
        line: i + 1,
        column: nameIndex === -1 ? 0 : nameIndex + 1,
        name,
        kind,
        signature: line.trim().slice(0, 200),
      });
    }
    return symbols;
  }

  private languageForExt(ext: string): string {
    switch (ext) {
      case '.ts':
      case '.tsx':
        return 'typescript';
      case '.js':
      case '.jsx':
      case '.mjs':
      case '.cjs':
        return 'javascript';
      case '.py':
        return 'python';
      case '.go':
        return 'go';
      case '.rs':
        return 'rust';
      case '.java':
        return 'java';
      case '.rb':
        return 'ruby';
      default:
        return 'text';
    }
  }

  private isTestFile(relPath: string): boolean {
    const base = path.basename(relPath).toLowerCase();
    return (
      base.endsWith('.test.ts') ||
      base.endsWith('.test.js') ||
      base.endsWith('.spec.ts') ||
      base.endsWith('.spec.js') ||
      base.startsWith('test-') ||
      base.startsWith('spec-') ||
      relPath.toLowerCase().includes('/tests/') ||
      relPath.toLowerCase().includes('/__tests__/')
    );
  }

  private classifyRole(relPath: string, fileIndex: FileIndex): FileRole {
    if (fileIndex.isTest) return 'test';
    const lower = relPath.toLowerCase();
    if (
      lower.includes('package.json') ||
      lower.includes('tsconfig') ||
      lower.includes('.eslintrc') ||
      lower.includes('webpack') ||
      lower.includes('vite.config')
    ) {
      return 'config';
    }
    const base = path.basename(lower);
    if (
      base === 'index.ts' ||
      base === 'index.js' ||
      base === 'main.ts' ||
      base === 'main.js' ||
      base === 'app.ts' ||
      base === 'app.js'
    ) {
      return 'entry';
    }
    if (fileIndex.symbols.length === 0) return 'config';
    return 'source';
  }

  private computeBoundaries(): ArchitecturalBoundary[] {
    const dirFiles = new Map<string, string[]>();
    for (const relPath of this.files.keys()) {
      const dir = path.dirname(relPath);
      if (!dirFiles.has(dir)) dirFiles.set(dir, []);
      dirFiles.get(dir)!.push(relPath);
    }
    const boundaries: ArchitecturalBoundary[] = [];
    for (const [dir, files] of dirFiles) {
      const roles: Record<FileRole, number> = {
        source: 0,
        test: 0,
        config: 0,
        entry: 0,
        library: 0,
        unknown: 0,
      };
      for (const file of files) {
        const role = this.roles.get(file) ?? 'unknown';
        roles[role] += 1;
      }
      boundaries.push({
        name: dir === '.' ? 'root' : dir,
        prefix: dir,
        fileCount: files.length,
        roles,
      });
    }
    boundaries.sort((a, b) => b.fileCount - a.fileCount);
    return boundaries;
  }

  private resolveImport(
    specifier: string,
    fromRelPath: string,
    projectRoot: string,
  ): string | null {
    if (specifier.startsWith('.') || specifier.startsWith('/')) {
      const fromDir = path.dirname(path.join(projectRoot, fromRelPath));
      const resolved = path.resolve(fromDir, specifier);
      let rel = path.relative(projectRoot, resolved);
      // Try appending extensions.
      const candidates = [rel, `${rel}.ts`, `${rel}.tsx`, `${rel}.js`, `${rel}.jsx`, `${rel}/index.ts`, `${rel}/index.js`];
      for (const c of candidates) {
        if (this.files.has(c)) return c;
      }
      return null;
    }
    // Bare module specifier (node_modules package) - not a project file.
    return null;
  }

  private hashFile(fullPath: string): string {
    const crypto = require('node:crypto');
    const content = readFileSync(fullPath);
    return crypto.createHash('sha256').update(content).digest('hex');
  }
}
