export const HOST_NAME = "com.chrome_gateway.bridge";
export const EXTENSION_ID = "aokdkmfjdhnnanohjogdjmffnacmohjk";
export const DEFAULT_PORT = 18765;
export const REPO_URL = "https://github.com/leezhuuuuu/ChromeGateway";
export const RELEASE_API_URL =
  "https://api.github.com/repos/leezhuuuuu/ChromeGateway/releases/latest";
export const EXTENSION_VERSION = "1.0.0";

export const MAX_RESPONSE_BYTES = 10 * 1024 * 1024; // 10 MB
export const MAX_SNIFF_DOMAINS = 150;
export const MAX_REQUESTS_PER_DOMAIN = 50;
export const MAX_AUDIT_LOGS = 30;

export const STORAGE_KEYS = {
  ENABLED: "cg_enabled",
  CUSTOM_PROMPT: "cg_custom_prompt",
  SITE_SKILLS: "cg_site_skills",
};

// Headers worth capturing from outgoing browser requests for Mode A & Mode B auto-injection
export const AUTH_HEADER_ALLOWLIST = new Set([
  "authorization",
  "proxy-authorization",
  "x-csrf-token",
  "x-xsrf-token",
  "csrf-token",
  "xsrf-token",
  "x-token",
  "x-auth-token",
  "x-access-token",
  "x-api-key",
  "api-key",
  "x-session-id",
  "x-session-token",
  "x-tenant-id",
  "x-org-id",
  "x-workspace-id",
  "x-client-id",
  "x-app-id",
  "x-requested-with",
  "x-twitter-auth-type",
  "x-twitter-active-user",
  "x-twitter-client-language",
  "x-github-api-version",
  "notion-audit-log-platform",
  "x-notion-active-user-header",
]);

export const IGNORED_CUSTOM_HEADERS = new Set([
  "x-client-data",
  "x-browser-channel",
  "x-browser-year",
  "x-browser-validation",
  "x-browser-copyright",
  "x-chrome-connected",
  "x-chrome-id-consistency-request",
]);

export const FORBIDDEN_FETCH_HEADERS = new Set([
  "origin",
  "referer",
  "cookie",
  "host",
  "content-length",
  "connection",
  "user-agent",
  "accept-encoding",
]);
