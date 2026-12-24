import { z } from 'zod';

/**
 * Shared update contracts used by the Desktop updater now and by a future
 * AI Box updater. The manifest/signing/history/progress shapes are deliberately
 * product-neutral; only the release feed and installer policy select a product.
 */

export const UPDATE_FAILURE_MESSAGE =
  "Oops, the update didn't work. We've restored your previous version. Would you like to try again?";

export const UPDATE_CHUNK_BYTES = 256 * 1024;

const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/, 'Expected a lowercase SHA-256 hex digest');

export const updateProductSchema = z.enum(['desktop', 'ai-box']);
export type UpdateProduct = z.infer<typeof updateProductSchema>;

export const updatePlatformSchema = z
  .string()
  .min(3)
  .max(64)
  .regex(/^[a-z0-9]+-[a-z0-9_]+$/, 'Expected a platform identifier such as win32-x64');

export const updateVersionSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?$/, 'Expected a semantic version');

export const releaseFileSchema = z
  .object({
    path: z
      .string()
      .min(1)
      .max(4096)
      .refine(
        (value) =>
          !value.startsWith('/') &&
          !value.includes('\\') &&
          !/^[a-zA-Z]:/.test(value) &&
          !/[\u0000-\u001f\u007f]/.test(value) &&
          !value.endsWith('/') &&
          !value.split('/').some((segment) => segment === '' || segment === '.' || segment === '..'),
        'Unsafe release file path',
      ),
    size: z.number().int().min(0).max(2 * 1024 * 1024 * 1024),
    sha256: sha256Schema,
  })
  .strict();

export type ReleaseFile = z.infer<typeof releaseFileSchema>;

export const releaseManifestPayloadSchema = z
  .object({
    manifestVersion: z.literal(1),
    product: updateProductSchema,
    version: updateVersionSchema,
    platform: updatePlatformSchema,
    releasedAt: z.string().min(1).max(64),
    notes: z.string().max(8000),
    package: z
      .object({
        filename: z
          .string()
          .min(1)
          .max(200)
          .regex(/^[A-Za-z0-9._-]+$/, 'Unsafe package filename'),
        size: z.number().int().positive().max(2 * 1024 * 1024 * 1024),
        sha256: sha256Schema,
      })
      .strict(),
    files: z.array(releaseFileSchema).min(1).max(20_000),
    /** Main entry point inside the extracted release directory. */
    entry: z.string().min(1).max(4096),
    /** Script executed by the updater to verify the staged release starts cleanly. */
    healthCheck: z.string().min(1).max(4096),
    buildId: z.string().min(1).max(128),
  })
  .strict();

export type ReleaseManifestPayload = z.infer<typeof releaseManifestPayloadSchema>;

export const signedReleaseManifestSchema = z
  .object({
    payload: releaseManifestPayloadSchema,
    signature: z
      .object({
        algorithm: z.literal('ed25519'),
        keyId: z.string().min(1).max(128),
        value: z.string().min(1).max(256),
      })
      .strict(),
  })
  .strict();

export type SignedReleaseManifest = z.infer<typeof signedReleaseManifestSchema>;

export interface UpdateManifestParams {
  product: UpdateProduct;
  platform: string;
  currentVersion?: string | undefined;
}

export const updateManifestParamsSchema = z
  .object({
    product: updateProductSchema,
    platform: updatePlatformSchema,
    currentVersion: updateVersionSchema.optional(),
  })
  .strict();

export interface UpdatePackageChunkParams {
  product: UpdateProduct;
  platform: string;
  version: string;
  offset: number;
  length: number;
}

export const updatePackageChunkParamsSchema = z
  .object({
    product: updateProductSchema,
    platform: updatePlatformSchema,
    version: updateVersionSchema,
    offset: z.number().int().min(0).max(2 * 1024 * 1024 * 1024),
    length: z.number().int().min(1).max(UPDATE_CHUNK_BYTES),
  })
  .strict();

export interface UpdatePackageChunkResult {
  product: UpdateProduct;
  platform: string;
  version: string;
  offset: number;
  /** Base64-encoded chunk bytes. */
  data: string;
  eof: boolean;
  size: number;
  sha256: string;
}

export type DesktopUpdateState =
  | 'idle'
  | 'checking'
  | 'up-to-date'
  | 'available'
  | 'downloading'
  | 'verifying'
  | 'staging'
  | 'installing'
  | 'health-checking'
  | 'activating'
  | 'installed'
  | 'failed';

export interface UpdateProgress {
  phase: 'downloading' | 'verifying' | 'staging' | 'installing' | 'health-checking' | 'activating';
  message: string;
  bytesDone?: number;
  bytesTotal?: number;
  percent?: number;
}

export interface UpdateAvailableInfo {
  version: string;
  currentVersion: string;
  platform: string;
  notes: string;
  releasedAt: string;
  packageSize: number;
  sha256: string;
  buildId: string;
}

export const updateReadyInfoSchema = z
  .object({
    version: z.string().min(1).max(64),
    previousVersion: z.string().min(1).max(64),
    installedAt: z.string().min(1).max(64),
    transactionId: z.string().min(1).max(128),
    installDir: z.string().min(1).max(4096),
  })
  .strict();

export interface UpdateReadyInfo {
  version: string;
  previousVersion: string;
  installedAt: string;
  transactionId: string;
  installDir: string;
}

export const updateFailureInfoSchema = z
  .object({
    message: z.string().min(1),
    code: z.string().min(1),
    detail: z.string(),
    transactionId: z.string().min(1),
    occurredAt: z.string().min(1),
    stage: z.string().min(1),
    diagnosticsPath: z.string().min(1),
    previousVersion: z.string().min(1),
    attemptedVersion: z.string().optional(),
  })
  .strict();

export interface UpdateFailureInfo {
  /** Always the exact user-facing rollback message. */
  message: string;
  code: string;
  detail: string;
  transactionId: string;
  occurredAt: string;
  stage: string;
  diagnosticsPath: string;
  previousVersion: string;
  attemptedVersion?: string | undefined;
}

export interface UpdateHistoryEntry {
  id: string;
  transactionId: string;
  version: string;
  previousVersion: string;
  startedAt: string;
  endedAt: string;
  outcome: 'installed' | 'rolled-back' | 'cancelled' | 'failed' | 'interrupted';
  failedStage?: string | undefined;
  errorCode?: string | undefined;
  errorMessage?: string | undefined;
  manifestVerified: boolean;
  packageVerified: boolean;
  filesVerified: boolean;
  healthCheck?: string | undefined;
  aiBoxCheck?: string | undefined;
  diagnosticsPath?: string | undefined;
}

export interface UpdateStatus {
  currentVersion: string;
  platform: string;
  /** Directory of the committed active version, when it differs from the built-in install. */
  activeInstallDir: string | null;
  state: DesktopUpdateState;
  available: UpdateAvailableInfo | null;
  progress: UpdateProgress | null;
  ready: UpdateReadyInfo | null;
  failure: UpdateFailureInfo | null;
  dismissedVersion: string | null;
  lastCheckedAt: string | null;
  lastCheckError: string | null;
  history: UpdateHistoryEntry[];
  busy: boolean;
}

export const updateHistoryEntrySchema = z
  .object({
    id: z.string().min(1),
    transactionId: z.string().min(1),
    version: z.string().min(1),
    previousVersion: z.string().min(1),
    startedAt: z.string().min(1),
    endedAt: z.string().min(1),
    outcome: z.enum(['installed', 'rolled-back', 'cancelled', 'failed', 'interrupted']),
    failedStage: z.string().optional(),
    errorCode: z.string().optional(),
    errorMessage: z.string().optional(),
    manifestVerified: z.boolean(),
    packageVerified: z.boolean(),
    filesVerified: z.boolean(),
    healthCheck: z.string().optional(),
    aiBoxCheck: z.string().optional(),
    diagnosticsPath: z.string().optional(),
  })
  .strict();

export const systemHealthResultSchema = z
  .object({
    ok: z.literal(true),
    name: z.string().min(1),
    version: z.string().min(1),
    time: z.string().min(1),
  })
  .strict();

export type SystemHealthResult = z.infer<typeof systemHealthResultSchema>;
