// An expected failure with a code clients can act on. Business logic throws
// these without knowing about GraphQL; the GraphQL layer converts them.
export type AppErrorCode = "BAD_USER_INPUT" | "FORBIDDEN" | "NOT_FOUND" | "CONFLICT" | "SERVICE_UNAVAILABLE" | "MODEL_REFUSED";

export class AppError extends Error {
  constructor(
    message: string,
    readonly code: AppErrorCode,
  ) {
    super(message);
    this.name = "AppError";
  }
}
