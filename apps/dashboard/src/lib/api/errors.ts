export {
  ApiError, kindForStatus, defaultMessage, READ_ONLY_MESSAGE, CALENDAR_UNAVAILABLE, isApiError, isSlotTaken,
  isStaleRevision, isDealChanged, isStaleRelease, isReplyConflict, isSettingsChanged, errorFromBody, API_ERRORS,
  demoErrorBody, demoError, demoValidationError, threadNotFound, contactNotFound, proposalNotFound, runNotFound,
  type ApiErrorKind,
} from "@zs/client";
