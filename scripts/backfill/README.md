# Chrome bookmark backfill

Requires Node.js 22 or newer. Reads Chrome's `Bookmarks` JSON file, including nested folders, stable bookmark IDs, and creation timestamps.

Preview the first bookmark without credentials or network requests:

```sh
node scripts/backfill/chrome.mjs --dry-run --limit 1
```

The default file is `~/Library/Application Support/Google/Chrome/Default/Bookmarks`. Pass a path as the first argument to use another Chrome profile or a copied file. HTML bookmark exports are not supported.

Set `MAGPIE_URL` and `MAGPIE_INGEST_TOKEN` in the environment or the git-ignored repo-root `.dev.vars`. Existing environment variables take precedence.

```dotenv
MAGPIE_URL=https://magpie.<subdomain>.workers.dev
MAGPIE_INGEST_TOKEN=<ingest token>
```

After deployment, submit one bookmark for the live pipeline smoke test:

```sh
node scripts/backfill/chrome.mjs --limit 1
```

Once extraction, indexing, and MCP retrieval work, import the full file:

```sh
node scripts/backfill/chrome.mjs
```

Uploads run sequentially in batches of 50. The summary reports newly inserted saves/documents, skipped URLs, and workflows that failed to start. An HTTP, input, or dispatch failure exits with status 1. Rerunning the same command is safe: the server deduplicates existing saves and retries unconfirmed workflow dispatch. Dispatch confirmation does not mean extraction has completed; inspect Workflow/document status separately.

Run the offline CLI tests:

```sh
node --test scripts/backfill/chrome.test.mjs
```
