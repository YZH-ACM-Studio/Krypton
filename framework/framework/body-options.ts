/**
 * Body parsing for urlencoded, JSON and multipart requests.
 *
 * qs turns more than `arrayLimit` repeated form fields into an object. Its default of 20
 * broke any checkbox list with 21+ ticks, e.g. a contest star roster failed with
 * 「字段 uids 验证失败」. qs also defaults `parameterLimit` to 1000 and silently discards
 * trailing `&`-delimited pairs past that ceiling unless `throwOnLimitExceeded` is enabled.
 * Lists here cover contest participants and school rosters, so both limits sit well above
 * them; `formLimit` still bounds the whole body, and oversized parameter counts fail fast.
 */
export const FORM_ARRAY_LIMIT = 10000;
export const FORM_PARAMETER_LIMIT = FORM_ARRAY_LIMIT + 1000;

export const BODY_OPTIONS = {
    multipart: true,
    jsonLimit: '8mb',
    formLimit: '8mb',
    queryString: {
        arrayLimit: FORM_ARRAY_LIMIT,
        parameterLimit: FORM_PARAMETER_LIMIT,
        throwOnLimitExceeded: true,
    },
} as const;
