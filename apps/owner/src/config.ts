/** Public addresses, set when the app is built (owner-app.md, release step 3). They have no default: a build without them says so. */
const url = (value: string | undefined) => value?.replace(/\/+$/, "") ?? "";
export const DASHBOARD_URL = url(process.env.EXPO_PUBLIC_DASHBOARD_URL);
export const API_URL = url(process.env.EXPO_PUBLIC_API_URL);
export const configured = DASHBOARD_URL !== "" && API_URL !== "";
