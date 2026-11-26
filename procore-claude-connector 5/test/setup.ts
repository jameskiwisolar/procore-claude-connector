// Baseline test configuration. Individual tests may override and call resetConfigForTests().
process.env.PUBLIC_BASE_URL = "https://mcp.test";
process.env.PROCORE_CLIENT_ID = "mock-procore-client";
process.env.PROCORE_CLIENT_SECRET = "mock-procore-secret";
process.env.PROCORE_LOGIN_BASE = "http://127.0.0.1:1";
process.env.PROCORE_API_BASE = "http://127.0.0.1:1";
process.env.ENCRYPTION_KEY = "a".repeat(64);
delete process.env.ENCRYPTION_KEY_PREVIOUS;
process.env.ALLOWED_EMAIL_DOMAINS = "kiwisolar.co.nz";
process.env.ALLOWED_COMPANY_IDS = "598134325732609";
process.env.ALLOWED_REDIRECT_URIS =
  "https://claude.ai/api/mcp/auth_callback,https://claude.com/api/mcp/auth_callback,http://localhost/callback,http://127.0.0.1/callback";
delete process.env.ENABLE_REDIS_HARDENING;
