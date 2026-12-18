# WhichSitesUse

## Database migrations

- While a feature is in early development, put its schema changes in one migration rather than many small ones.
- Once the feature is live, small focused migrations for later improvements are fine, since they make rollback easier.

## MCP and API access

- Every new feature must be usable through the MCP server and the API, not only the UI. Ship its MCP tools and API endpoints in the same PR as the feature.
