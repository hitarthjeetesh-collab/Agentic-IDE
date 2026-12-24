import { readFileSync } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  UPDATE_CHUNK_BYTES,
  errorCodes,
  signedReleaseManifestSchema,
  type SignedReleaseManifest,
  type UpdateManifestParams,
  type UpdatePackageChunkParams,
  type UpdatePackageChunkResult,
} from '@agentic-ide/contracts';
import { RpcFailure } from '@agentic-ide/rpc';

/**
 * Serves signed desktop release metadata and package chunks from a directory
 * owned by the AI Box administrator. Layout:
 *
 *   <root>/<product>/<platform>/manifest.json
 *   <root>/<product>/<platform>/<package filename>
 *
 * The backend only transports signed bytes; signature, hash and semantic
 * verification happen on the desktop before anything is executed.
 */
export class UpdateFeed {
  constructor(readonly root: string) {}

  private directory(product: UpdateManifestParams['product'], platform: string): string {
    return path.join(this.root, product, platform);
  }

  private async readSignedManifest(
    product: UpdateManifestParams['product'],
    platform: string,
  ): Promise<SignedReleaseManifest | null> {
    const manifestPath = path.join(this.directory(product, platform), 'manifest.json');
    let raw: string;
    try {
      raw = readFileSync(manifestPath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw new RpcFailure(
        errorCodes.unavailable,
        `Could not read the update feed manifest: ${error instanceof Error ? error.message : String(error)}`,
        true,
      );
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw) as unknown;
    } catch {
      throw new RpcFailure(errorCodes.internal, 'The update feed manifest is not valid JSON', false);
    }
    const parsed = signedReleaseManifestSchema.safeParse(parsedJson);
    if (!parsed.success) {
      throw new RpcFailure(
        errorCodes.internal,
        `The update feed manifest is malformed: ${parsed.error.issues[0]?.message ?? 'invalid schema'}`,
        false,
      );
    }
    if (parsed.data.payload.product !== product || parsed.data.payload.platform !== platform) {
      throw new RpcFailure(
        errorCodes.internal,
        'The update feed manifest is for a different product or platform',
        false,
      );
    }
    return parsed.data;
  }

  async manifest(params: UpdateManifestParams): Promise<SignedReleaseManifest | null> {
    return this.readSignedManifest(params.product, params.platform);
  }

  async packageChunk(params: UpdatePackageChunkParams): Promise<UpdatePackageChunkResult> {
    if (
      !Number.isInteger(params.offset) ||
      params.offset < 0 ||
      !Number.isInteger(params.length) ||
      params.length < 1 ||
      params.length > UPDATE_CHUNK_BYTES
    ) {
      throw new RpcFailure(errorCodes.invalidParams, 'Invalid update package chunk range', false);
    }
    const manifest = await this.readSignedManifest(params.product, params.platform);
    if (!manifest) {
      throw new RpcFailure(errorCodes.notFound, 'No update package is available for this platform', false);
    }
    if (manifest.payload.version !== params.version) {
      throw new RpcFailure(errorCodes.notFound, 'That update version is no longer available', false);
    }
    const directory = this.directory(params.product, params.platform);
    const packagePath = path.join(directory, manifest.payload.package.filename);
    const relative = path.relative(directory, packagePath);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new RpcFailure(errorCodes.internal, 'The update feed package path is invalid', false);
    }
    let info;
    try {
      info = await stat(packagePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new RpcFailure(errorCodes.notFound, 'The update package file is missing from the AI Box feed', false);
      }
      throw new RpcFailure(
        errorCodes.unavailable,
        `Could not inspect the update package: ${error instanceof Error ? error.message : String(error)}`,
        true,
      );
    }
    if (!info.isFile() || info.size !== manifest.payload.package.size) {
      throw new RpcFailure(errorCodes.internal, 'The update package does not match its signed size', false);
    }
    if (params.offset >= info.size) {
      throw new RpcFailure(errorCodes.invalidParams, 'Update package offset is outside the package', false);
    }
    const requested = Math.min(params.length, UPDATE_CHUNK_BYTES, info.size - params.offset);
    const buffer = Buffer.allocUnsafe(requested);
    const handle = await open(packagePath, 'r');
    let total = 0;
    try {
      while (total < requested) {
        const { bytesRead } = await handle.read(buffer, total, requested - total, params.offset + total);
        if (bytesRead <= 0) break;
        total += bytesRead;
      }
    } finally {
      await handle.close();
    }
    if (total <= 0) {
      throw new RpcFailure(errorCodes.unavailable, 'Could not read bytes from the update package', true);
    }
    return {
      product: params.product,
      platform: params.platform,
      version: manifest.payload.version,
      offset: params.offset,
      data: buffer.subarray(0, total).toString('base64'),
      eof: params.offset + total >= info.size,
      size: info.size,
      sha256: manifest.payload.package.sha256,
    };
  }
}
