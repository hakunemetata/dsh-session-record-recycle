/**
 * Error type shared by the host service and its HTTP routes.
 * `message` is safe to show in the owner-only UI; `cause` is for local logs.
 */
export class RecycleError extends Error {
  constructor(code, message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "RecycleError";
    this.code = code;
    this.status = Number.isInteger(options.status) ? options.status : 400;
    this.details = options.details;
  }
}

export function errorDetails(error) {
  if (error instanceof RecycleError) {
    return {
      status: error.status,
      body: {
        ok: false,
        code: error.code,
        error: error.message,
        ...(error.details === undefined ? {} : { details: error.details }),
      },
    };
  }
  return {
    status: 500,
    body: {
      ok: false,
      code: "internal-error",
      error: error instanceof Error ? error.message : String(error),
    },
  };
}
