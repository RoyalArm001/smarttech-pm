# SmartTech PM — Google Gemini (MCP) Connection Guide

SmartTech PM exposes a standard remote **MCP Streamable HTTP (`2025-11-25`)** server at:

```text
https://bebest.am/mcp
```

Because **Google Gemini** connects via manual MCP client configuration (personal Bearer token created with mandatory 2FA) rather than Claude's built-in OAuth Custom Connector UI, follow the step-by-step instructions below.

## Prerequisites
1. **Mandatory 2FA:** Enable TOTP 2FA in SmartTech PM (`Settings → Security`).
2. **Account Permission:** Your role must be permitted in `Admin Panel → Claude AI / MCP → Access & Permissions`, **or** Super Admin must grant you an individual `Allow` override in `Admin Panel → Claude AI / MCP → Employee Connections` (without changing your role).
3. **Personal MCP Tokens Enabled:** Super Admin must enable **Allow personal MCP tokens** in `Admin Panel → Claude AI / MCP → Access & Permissions`.

## Option 1 — Gemini CLI (`~/.gemini/settings.json`)
1. Open **Settings → Integrations → Claude AI & Gemini / MCP**.
2. In **Personal MCP API Token**, click **Gemini CLI**, select scopes (`pm.read` recommended by default), enter your 6-digit 2FA code, and click **Create MCP Token**.
3. Click **Copy ready Gemini CLI JSON** (or manually paste into `~/.gemini/settings.json`):

```json
{
  "mcpServers": {
    "smarttech-pm": {
      "httpUrl": "https://bebest.am/mcp",
      "headers": {
        "Authorization": "Bearer YOUR_PERSONAL_MCP_TOKEN"
      }
    }
  }
}
```

4. Restart Gemini CLI and run `/mcp` to confirm `smarttech-pm` is connected.

## Option 2 — Antigravity / Gemini Code Assist (VS Code / JetBrains)
1. Open **Settings → Integrations → Claude AI & Gemini / MCP**.
2. Create a Personal MCP Token using the **Antigravity** or **Gemini Code Assist** preset and your 6-digit 2FA code.
3. Open **MCP Servers → Manage MCP Servers → View raw config** (or IDE MCP settings) and paste the ready JSON:

```json
{
  "mcpServers": {
    "smarttech-pm": {
      "serverUrl": "https://bebest.am/mcp",
      "headers": {
        "Authorization": "Bearer YOUR_PERSONAL_MCP_TOKEN"
      }
    }
  }
}
```

4. Refresh/reload MCP servers and test by asking Gemini to list your SmartTech PM projects or tasks.

## Note About `gemini.google.com` Web Chat
Google's standard browser chat (`gemini.google.com`) does not yet allow adding arbitrary external MCP URLs. SmartTech PM already permits official Google/Gemini CORS origins (`https://gemini.google.com`, `https://aistudio.google.com`, `https://idx.google.com`, `https://codeassist.google.com`) for forward compatibility; today, use **Gemini CLI**, **Antigravity**, or **Gemini Code Assist**.

## Security & Revocation
- All Gemini MCP requests enforce the exact same RBAC, per-employee scopes, rate limits, and audit logging as Claude AI.
- Tokens can be revoked immediately in **Settings → Integrations** or **Admin Panel → Claude AI / MCP → Employee Connections**.
