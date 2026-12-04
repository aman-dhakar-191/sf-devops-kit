# Logging in

Every command logs in before it runs. Pick one of two ways and keep the values in
repository or environment secrets.

## Auth URL (quickest)

1. Log in once on your machine: `sf org login web --alias prod` (add `--instance-url https://test.salesforce.com` for a sandbox).
2. Print the auth URL: `sf org display --target-org prod --verbose --json`, and copy `result.sfdxAuthUrl` (it starts with `force://`).
3. Save it as a secret, for example `SFDX_AUTH_URL`, and pass `auth-url: ${{ secrets.SFDX_AUTH_URL }}`.

The URL holds a refresh token, so treat it like a password. It stops working when that
user's session is revoked or the connected app's refresh token policy expires it.

## JWT bearer flow (recommended for production)

No refresh token to leak or expire; access is tied to a certificate you control.

1. Make a key and certificate:
   ```sh
   openssl req -x509 -newkey rsa:2048 -nodes -keyout server.key -out server.crt -days 730 -subj "/CN=sf-devops-kit"
   ```
2. In Setup, create an External Client App (or a connected app) with OAuth enabled, **Use digital signatures** with `server.crt`, and the `api`, `refresh_token, offline_access` and `web` scopes.
3. Pre-authorize the CI user: set the app's policy to *Admin approved users are pre-authorized* and add the user's profile or a permission set.
4. Save the consumer key as `SF_CLIENT_ID`, the contents of `server.key` as `SF_JWT_KEY`, and the username as a variable or secret.
5. Pass them:
   ```yaml
   jwt-client-id: ${{ secrets.SF_CLIENT_ID }}
   jwt-key: ${{ secrets.SF_JWT_KEY }}
   username: ${{ vars.SF_USERNAME }}
   instance-url: https://login.salesforce.com   # https://test.salesforce.com for sandboxes, or your My Domain URL
   ```

The key is written to a private temp file only for the login and deleted right after.
