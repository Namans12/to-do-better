/** Recognises what went wrong on the server, and words it for the user. */


function getErrorMessage(error: unknown) {
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && error && "message" in error) {
    const message = (error as { message?: unknown }).message;
    return typeof message === "string" ? message : "";
  }
  return "";
}

/** The request never got an answer, so the change is still worth retrying. */
export function isNetworkError(error: unknown) {
  return /failed to fetch|fetch failed|load failed|networkerror|network (error|request failed)/i.test(
    getErrorMessage(error)
  );
}

export function isAuthError(error: unknown) {
  return /jwt|refresh token|sign in to use live sync|live sync session has expired/i.test(
    getErrorMessage(error)
  );
}

export function isMissingColumnOrRelationError(error: unknown) {
  const message = getErrorMessage(error).toLowerCase();
  return (
    message.includes("could not find the") ||
    message.includes("column") ||
    message.includes("relation") ||
    message.includes("does not exist")
  );
}

function isDuplicateTodoTitleConstraintError(error: unknown) {
  const message = getErrorMessage(error).toLowerCase();
  return message.includes("todos_user_group_title_active_unique");
}

function isDuplicateGroupNameConstraintError(error: unknown) {
  const message = getErrorMessage(error).toLowerCase();
  return message.includes("groups_user_name_unique");
}

export function toRepositoryError(action: string, error: unknown) {
  const message = getErrorMessage(error).trim();
  const lowerMessage = message.toLowerCase();
  if (
    lowerMessage.includes("auth-token") ||
    lowerMessage.includes("lock broken") ||
    lowerMessage.includes("not released within")
  ) {
    return new Error("Live sync is still starting up. Please wait a moment and try again.");
  }
  if (
    lowerMessage.includes("sign in to use live sync") ||
    lowerMessage.includes("jwt") ||
    lowerMessage.includes("refresh token") ||
    lowerMessage.includes("session")
  ) {
    return new Error("Your live sync session has expired. Sign in again and retry.");
  }
  if (isMissingColumnOrRelationError(error)) {
    return new Error("Your Supabase schema is out of date. Re-run the latest schema and try again.");
  }
  if (isDuplicateTodoTitleConstraintError(error)) {
    return new Error("A task with this title already exists in this group.");
  }
  if (isDuplicateGroupNameConstraintError(error)) {
    return new Error(
      "A group with this name already exists (including in Trash). Restore or permanently delete it first."
    );
  }
  return new Error(message ? `Failed to ${action}. ${message}` : `Failed to ${action}.`);
}
