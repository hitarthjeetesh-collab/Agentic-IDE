export type WorkspaceErrorCode =
  | 'INVALID_PATH'
  | 'OUTSIDE_PROJECT'
  | 'NOT_FOUND'
  | 'ALREADY_EXISTS'
  | 'REVISION_CONFLICT'
  | 'FILE_TOO_LARGE'
  | 'NOT_TEXT'
  | 'GIT_ERROR'
  | 'INVALID_ARGUMENT';

export class WorkspaceError extends Error {
  constructor(
    readonly code: WorkspaceErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'WorkspaceError';
  }
}

export function toRpcError(error: unknown): {
  code: string;
  message: string;
  retryable: boolean;
  data?: unknown;
} {
  if (error instanceof WorkspaceError) {
    switch (error.code) {
      case 'REVISION_CONFLICT':
        return { code: 'CONFLICT', message: error.message, retryable: false, data: error.details };
      case 'NOT_FOUND':
        return { code: 'NOT_FOUND', message: error.message, retryable: false };
      case 'INVALID_PATH':
      case 'OUTSIDE_PROJECT':
      case 'ALREADY_EXISTS':
      case 'FILE_TOO_LARGE':
      case 'NOT_TEXT':
      case 'INVALID_ARGUMENT':
        return { code: 'INVALID_PARAMS', message: error.message, retryable: false };
      case 'GIT_ERROR':
        return { code: 'INTERNAL', message: error.message, retryable: false };
    }
  }
  return {
    code: 'INTERNAL',
    message: error instanceof Error ? error.message : 'Unknown error',
    retryable: false,
  };
}
