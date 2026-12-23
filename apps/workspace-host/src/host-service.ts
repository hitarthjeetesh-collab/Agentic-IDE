import { randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { atomicWriteFile } from './atomic-file';
import { ProjectSession } from './project';
import type { WorkspaceChange } from './workspace';

interface RegistryEntry {
  id: string;
  name: string;
  root: string;
  createdAt: string;
}

interface RegistryFile {
  v: 1;
  projects: RegistryEntry[];
}

export interface WorkspaceHostOptions {
  deviceId: string;
  name: string;
  profileRoot: string;
  maxFileBytes?: number;
}

export interface OpenedProject {
  projectId: string;
  name: string;
  root: string;
  session: ProjectSession;
}

export interface HostChangeEvent {
  projectId: string;
  change: WorkspaceChange;
}

/**
 * Desktop-side owner of open projects. Project identifiers live in the local
 * profile rather than in the repository, so opening the same folder again maps
 * to the same backend project without adding IDE metadata to the user's files.
 */
export class WorkspaceHostService {
  readonly deviceId: string;
  readonly name: string;
  readonly profileRoot: string;
  private readonly maxFileBytes: number | undefined;
  private readonly open = new Map<string, OpenedProject>();
  private readonly unsubscribers = new Map<string, () => void>();
  private readonly listeners = new Set<(event: HostChangeEvent) => void>();
  private registry: RegistryFile = { v: 1, projects: [] };
  private initialized = false;
  private openTail: Promise<unknown> = Promise.resolve();

  constructor(options: WorkspaceHostOptions) {
    this.deviceId = options.deviceId;
    this.name = options.name;
    this.profileRoot = options.profileRoot;
    this.maxFileBytes = options.maxFileBytes;
  }

  private get registryPath(): string {
    return path.join(this.profileRoot, 'projects.json');
  }

  private projectProfile(id: string): string {
    return path.join(this.profileRoot, 'projects', id);
  }

  private async initialize(): Promise<void> {
    if (this.initialized) return;
    await mkdir(this.profileRoot, { recursive: true });
    try {
      const parsed = JSON.parse(await readFile(this.registryPath, 'utf8')) as RegistryFile;
      if (parsed.v !== 1 || !Array.isArray(parsed.projects)) throw new Error('Unsupported project registry');
      this.registry = parsed;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      this.registry = { v: 1, projects: [] };
    }
    this.initialized = true;
  }

  private async persistRegistry(): Promise<void> {
    await mkdir(this.profileRoot, { recursive: true });
    await atomicWriteFile(this.registryPath, Buffer.from(`${JSON.stringify(this.registry, null, 2)}\n`, 'utf8'));
  }

  subscribe(listener: (event: HostChangeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  openProject(root: string, name?: string): Promise<OpenedProject> {
    const operation = this.openTail.then(() => this.performOpen(root, name));
    this.openTail = operation.catch(() => undefined);
    return operation;
  }

  private async performOpen(root: string, name?: string): Promise<OpenedProject> {
    await this.initialize();
    // Resolve now so duplicate detection works before the session exists.
    const realRoot = await realpath(root).catch(() => null);
    if (!realRoot) throw new Error(`Project directory does not exist: ${root}`);

    const existing = this.open.get(realRoot);
    if (existing) return existing;

    let entry = this.registry.projects.find((project) => project.root === realRoot);
    let registryChanged = false;
    if (!entry) {
      entry = {
        id: randomUUID(),
        name: name ?? path.basename(realRoot) ?? 'Project',
        root: realRoot,
        createdAt: new Date().toISOString(),
      };
      this.registry.projects.push(entry);
      registryChanged = true;
    } else if (name && entry.name !== name) {
      entry = { ...entry, name };
      this.registry.projects = this.registry.projects.map((project) => (project.id === entry!.id ? entry! : project));
      registryChanged = true;
    }

    const session = await ProjectSession.open(realRoot, {
      id: entry.id,
      profileDir: this.projectProfile(entry.id),
      ...(this.maxFileBytes !== undefined ? { maxFileBytes: this.maxFileBytes } : {}),
    });
    if (registryChanged) await this.persistRegistry();

    const opened: OpenedProject = { projectId: entry.id, name: entry.name, root: realRoot, session };
    const unsubscribe = session.subscribe((change) => {
      for (const listener of this.listeners) listener({ projectId: opened.projectId, change });
    });
    this.unsubscribers.set(opened.projectId, unsubscribe);
    this.open.set(realRoot, opened);
    return opened;
  }

  getProject(projectId: string): OpenedProject | null {
    for (const project of this.open.values()) {
      if (project.projectId === projectId) return project;
    }
    return null;
  }

  listProjects(): Array<{ projectId: string; name: string; root: string }> {
    return [...this.open.values()].map(({ projectId, name, root }) => ({ projectId, name, root }));
  }

  closeProject(projectId: string): boolean {
    for (const [root, project] of this.open) {
      if (project.projectId !== projectId) continue;
      this.unsubscribers.get(projectId)?.();
      this.unsubscribers.delete(projectId);
      project.session.close();
      this.open.delete(root);
      return true;
    }
    return false;
  }

  closeAll(): void {
    for (const project of this.open.values()) project.session.close();
    this.open.clear();
    this.unsubscribers.clear();
  }
}
